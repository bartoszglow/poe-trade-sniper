import { Logger } from '@nestjs/common';
import WebSocket from 'ws';
import type { EngineStatusDetailCode, NetworkOutcome, SessionState } from '@poe-sniper/shared';
import type { AppConfig } from '../config/env.js';
import { errorMessage } from '../util/error-message.js';
import type { NetworkLog } from '../network/network-log.service.js';
import {
  GuardTrippedError,
  NoSessionError,
  type TradeApiClient,
  type TradeSearchRef,
} from '../trade-api/trade-api.client.js';
import type { DetectionEngine, EngineCallbacks, EngineContext } from './detection-engine.js';
import { splitIntoFetchBatches } from '../trade-api/fetch-batches.js';
import { parseLiveMessage, reconnectDelayForClose } from './live-message.js';

type WsConfig = Pick<
  AppConfig,
  | 'POE_BASE_URL'
  | 'WS_HANDSHAKE_TIMEOUT_MS'
  | 'WS_RECONNECT_LADDER_MS'
  | 'WS_STABLE_CONNECTION_MS'
  | 'WS_RATE_LIMIT_BACKOFF_MS'
  | 'WS_RECONNECT_JITTER_RATIO'
  | 'MAX_FRESH_IDS_PER_TICK'
  | 'LIVE_FETCH_HOLD_MS'
  | 'LIVE_FETCH_MAX_ATTEMPTS'
  | 'LIVE_QUEUE_MAX'
>;

/**
 * Status detail shown while GGG is rate-limiting the live socket (a 1013 close).
 * The SearchManager matches this EXACT string to keep surfacing it even while the
 * poll engine covers detection, so the operator can see WS is waiting to reconnect
 * (poll normally owns the displayed status). Keep it a stable constant.
 */
export const WS_RATE_LIMITED_DETAIL: EngineStatusDetailCode = 'ws-rate-limited';

/** The slice of the safety guard the engine needs (kept narrow for tests). */
export interface WsConnectGate {
  allowWsConnect(detail: string): boolean;
  wsConnectDelayMs(): number;
  hasHttpHeadroom(): boolean;
}

export function liveWebSocketUrl(baseUrl: string, search: TradeSearchRef): string {
  return `${baseUrl.replace(/^http/, 'ws')}/api/trade2/live/${search.realm}/${encodeURIComponent(search.league)}/${search.searchId}`;
}

function socketHeaders(session: SessionState): Record<string, string> {
  const cookieHeader = Object.entries(session.cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  return {
    Cookie: cookieHeader,
    'User-Agent': session.userAgent,
    Origin: 'https://www.pathofexile.com',
  };
}

/**
 * Push detection over the trade2 live websocket — one persistent connection
 * per search, mimicking a single browser trade tab. It NEVER gives up: every
 * close (including 1013 "Try Again Later") just schedules a reconnect on the
 * backoff ladder, resetting only after a stable connection. The SearchManager
 * runs a poll engine alongside it to cover the reconnect gaps, so there is no
 * detection hole and no connection churn that would trip GGG's 1013 backoff.
 */
export class WsEngine implements DetectionEngine {
  readonly kind = 'ws';

  private readonly logger = new Logger(WsEngine.name);
  private socket: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** Backoff ladder index — reset after a connection proves stable. */
  private reconnectAttempt = 0;
  /** When the current connection opened — gates the ladder reset. */
  private connectedAtMs = 0;
  private stopped = false;
  private context: EngineContext | null = null;
  private callbacks: EngineCallbacks | null = null;
  /** Ids buffered from live frames, drained in one in-flight fetch (burst coalescing). */
  private pendingIds: string[] = [];
  private fetchInFlight = false;
  /** Failed tries per queued key; an entry exists only while a key is being retried. */
  private readonly fetchAttempts = new Map<string, number>();
  /** What each queued key's frame announced; read by the fetch log line. */
  private readonly announcedCounts = new Map<string, number>();
  /** Last listing-frame timestamp — for the reaction-time / burst-size debug log. */
  private lastListingFrameAtMs = 0;

  constructor(
    private readonly config: WsConfig,
    private readonly tradeApi: Pick<TradeApiClient, 'fetchListings'>,
    private readonly sessionProvider: () => SessionState | null,
    private readonly connectGate: WsConnectGate,
    private readonly networkLog: Pick<NetworkLog, 'record'>,
  ) {}

  start(context: EngineContext, callbacks: EngineCallbacks): void {
    this.context = context;
    this.callbacks = callbacks;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.socket?.terminate();
    this.socket = null;
    this.pendingIds = [];
    this.fetchAttempts.clear();
    this.announcedCounts.clear();
    this.callbacks?.onStatus('stopped', null);
  }

  private connect(): void {
    if (this.stopped || !this.context || !this.callbacks) return;
    const session = this.sessionProvider();
    if (!session) {
      // Keep retrying — the session may load shortly after boot (boot probe).
      // Poll coverage in the SearchManager handles detection meanwhile.
      this.callbacks.onStatus('degraded', 'no-session');
      this.recordWs('ws-closed', null, 'no session — retrying');
      this.scheduleReconnect(this.config.WS_RECONNECT_LADDER_MS[0] ?? 1_000);
      return;
    }
    const waitMs = this.connectGate.wsConnectDelayMs();
    if (waitMs > 0) {
      // 'connecting', not 'degraded': queueing is not a drop, but poll must cover it.
      this.callbacks.onStatus('connecting', null);
      this.scheduleReconnect(
        waitMs + Math.floor(Math.random() * waitMs * this.config.WS_RECONNECT_JITTER_RATIO),
      );
      return;
    }
    if (!this.connectGate.allowWsConnect(this.context.search.searchId)) {
      // No retry timer on purpose: the guard stays tripped until the operator
      // resets it; the SearchManager restarts engines afterwards.
      this.callbacks.onStatus('degraded', 'guard-halted');
      this.recordWs('ws-closed', null, 'safety guard tripped');
      return;
    }

    this.callbacks.onStatus('connecting', null);
    this.recordWs('ws-connecting', null, null);
    const socket = new WebSocket(liveWebSocketUrl(this.config.POE_BASE_URL, this.context.search), {
      headers: socketHeaders(session),
      handshakeTimeout: this.config.WS_HANDSHAKE_TIMEOUT_MS,
    });
    this.socket = socket;

    socket.on('open', () => {
      // Don't reset the ladder yet: a connect→instant-drop loop would otherwise
      // hammer the fastest rung. The reset happens on close, only if stable.
      this.connectedAtMs = Date.now();
      this.callbacks?.onStatus('active', 'live websocket connected');
      this.recordWs('ws-open', null, null);
      // No client-initiated keepalive ping. A real browser CANNOT send ws ping
      // frames (the WebSocket JS API exposes no ping), so GGG's live endpoint
      // treats a client ping as a protocol/policy violation and closes with
      // 1008 — which is exactly what killed every connection at the 30s ping
      // mark. We mimic the browser: stay silent and let `ws` auto-pong GGG's
      // server-side pings, which is what keeps the connection alive.
    });

    socket.on('message', (data: Buffer) => {
      // Defense-in-depth: an unexpected throw here must never crash the process.
      // handleMessage is now synchronous (buffer + kick a fire-and-forget drain);
      // the drain isolates its own async fetch failures.
      try {
        this.handleMessage(data.toString());
      } catch (error) {
        this.logger.warn(
          `[${this.context?.correlationId}] live message handling failed: ${errorMessage(error)}`,
        );
      }
    });

    socket.on('error', (error: Error) => {
      this.logger.warn(`[${this.context?.correlationId}] socket error: ${error.message}`);
    });

    socket.on('close', (code: number) => {
      if (this.stopped) return;
      const wasStable =
        this.connectedAtMs > 0 &&
        Date.now() - this.connectedAtMs >= this.config.WS_STABLE_CONNECTION_MS;
      this.connectedAtMs = 0;
      if (wasStable) this.reconnectAttempt = 0;

      // Persistent reconnect — never give up. The close code is the diagnostic:
      // 1006 = dropped without handshake (typical GGG periodic drop), 1013 = server
      // says back off (long wait, poll covers), 1000 = clean.
      const baseDelayMs = reconnectDelayForClose(
        code,
        this.config.WS_RECONNECT_LADDER_MS,
        this.reconnectAttempt,
        this.config.WS_RATE_LIMIT_BACKOFF_MS,
      );
      // Proportional jitter so a fleet-wide 1013 doesn't resync every search into
      // one reconnect burst that re-trips the limit (fast retries stay ~fast).
      const delayMs =
        baseDelayMs +
        Math.floor(Math.random() * baseDelayMs * this.config.WS_RECONNECT_JITTER_RATIO);
      this.reconnectAttempt += 1;
      if (code === 1013) {
        // Rate-limited: a distinct, stable message the SearchManager surfaces even
        // under poll coverage, and we stop the fast-retry churn (wait ~5 min).
        this.callbacks?.onStatus('degraded', WS_RATE_LIMITED_DETAIL);
      } else {
        // The close code + delay stay in the Network view (recordWs below); the UI
        // status shows a localized "reconnecting", never a raw close code.
        this.callbacks?.onStatus('degraded', 'ws-reconnecting');
      }
      this.recordWs('ws-closed', code, `reconnecting in ${Math.round(delayMs / 1000)}s`);
      this.scheduleReconnect(delayMs);
    });
  }

  private recordWs(outcome: NetworkOutcome, status: number | null, detail: string | null): void {
    if (!this.context) return;
    this.networkLog.record({
      at: new Date().toISOString(),
      channel: 'ws',
      method: 'WS',
      url: liveWebSocketUrl(this.config.POE_BASE_URL, this.context.search),
      policy: 'live',
      correlationId: this.context.correlationId,
      status,
      durationMs: null,
      outcome,
      detail,
      rateLimit: null,
    });
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
  }

  private handleMessage(text: string): void {
    if (!this.context || !this.callbacks) return;
    // Record every raw frame for Network-view visibility: GGG sends an {"auth":true}
    // ack on connect, then {"count":<n>,"result":"<jwt>"} frames (PoE1's {"new":[ids]}
    // is the legacy fallback). Logging the raw payload makes "connected but silent"
    // diagnosable (no auth = no feed). The count leads, so the cut never loses it.
    const message = parseLiveMessage(text);
    const countNote = message && message.count !== null ? `count=${message.count} ` : '';
    this.recordWs('ws-frame', null, `${countNote}${text.slice(0, 200)}`);
    if (!message) return;
    const { keys: newIds, count } = message;
    if (count !== null && newIds.length === 1) this.announcedCounts.set(newIds[0]!, count);

    // Reaction-time instrumentation: the gap since the last listing frame + the queue
    // depth sizes real bursts (small gaps with a fetch in-flight = a burst being coalesced).
    const nowMs = Date.now();
    const sinceLastMs = this.lastListingFrameAtMs > 0 ? nowMs - this.lastListingFrameAtMs : -1;
    this.lastListingFrameAtMs = nowMs;
    this.logger.debug(
      `[${this.context.correlationId}] live listing: ${newIds.length} id(s), count ${count ?? '?'}, +${sinceLastMs}ms, ` +
        `${this.pendingIds.length} queued, fetch ${this.fetchInFlight ? 'in-flight' : 'idle'}`,
    );

    // One fetch in flight at a time; frames that land meanwhile queue up. A PoE2 frame
    // carries a live token that must be fetched alone (fetch-batches.ts), so a burst of k
    // frames costs k governor-spaced calls, and each result is delivered as it arrives.
    // Legacy plain ids still share a call. The FIRST frame fires immediately.
    // Newest first: when the budget is tight, the freshest listing is the one still buyable.
    this.pendingIds.unshift(...newIds);
    const overflow = this.pendingIds.splice(this.config.LIVE_QUEUE_MAX);
    if (overflow.length > 0) {
      for (const key of overflow) this.forget(key);
      this.callbacks.onDropped(overflow.length);
    }
    void this.drainPendingFetches();
  }

  /** Drain buffered live ids in batches, one fetch at a time; ids that arrive during a
   *  fetch are picked up by the same loop (single-threaded → no lost ids, no double-drain). */
  private async drainPendingFetches(): Promise<void> {
    if (this.fetchInFlight || !this.context || !this.callbacks) return;
    // Stable refs — survive the awaits (and TS's post-await re-widening of `this.*`).
    const { context, callbacks } = this;
    this.fetchInFlight = true;
    try {
      while (this.pendingIds.length > 0 && !this.stopped) {
        if (!this.connectGate.hasHttpHeadroom()) {
          await this.hold();
          continue;
        }
        const [batch = []] = splitIntoFetchBatches(
          this.pendingIds,
          this.config.MAX_FRESH_IDS_PER_TICK,
        );
        this.pendingIds.splice(0, batch.length);
        try {
          const { listings, unfetched, rejected } = await this.tradeApi.fetchListings(
            context.search,
            batch,
            context.correlationId,
          );
          if (this.stopped) return;
          this.logFetchYield(batch, listings.length);
          if (listings.length > 0) callbacks.onListings(listings);
          const givenUp = rejected.length + this.requeue(batch, unfetched);
          if (givenUp > 0) callbacks.onDropped(givenUp);
          if (unfetched.length > 0) await this.hold();
        } catch (error) {
          // One failed call must not strand the tokens queued behind it.
          this.logger.warn(`[${context.correlationId}] live fetch failed: ${errorMessage(error)}`);
          if (error instanceof GuardTrippedError || error instanceof NoSessionError) {
            callbacks.onDropped(batch.length + this.pendingIds.length);
            this.pendingIds.length = 0;
            this.fetchAttempts.clear();
            this.announcedCounts.clear();
          } else {
            const givenUp = this.requeue(batch, batch);
            if (givenUp > 0) callbacks.onDropped(givenUp);
          }
        }
      }
    } finally {
      this.fetchInFlight = false;
    }
  }

  /** Answers "how many listings per live fetch" from app.log; never carries a key. */
  private logFetchYield(batch: string[], received: number): void {
    const counts = batch.map((key) => this.announcedCounts.get(key));
    const announced = counts.every((count) => count !== undefined)
      ? counts.reduce((total, count) => total + count, 0)
      : '?';
    this.logger.log(
      `[${this.context?.correlationId}] live fetch: ${batch.length} key(s), ` +
        `announced ${announced}, received ${received}`,
    );
  }

  private forget(key: string): void {
    this.fetchAttempts.delete(key);
    this.announcedCounts.delete(key);
  }

  private hold(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.config.LIVE_FETCH_HOLD_MS));
  }

  /**
   * Puts unanswered keys behind the newer ones. Returns how many ran out of tries
   * and were given up on.
   */
  private requeue(batch: string[], unfetched: string[]): number {
    const unanswered = new Set(unfetched);
    let givenUp = 0;
    for (const key of batch) {
      const attempts = (this.fetchAttempts.get(key) ?? 0) + 1;
      if (!unanswered.has(key)) {
        this.forget(key);
      } else if (attempts >= this.config.LIVE_FETCH_MAX_ATTEMPTS) {
        this.forget(key);
        givenUp += 1;
      } else {
        this.fetchAttempts.set(key, attempts);
        this.pendingIds.push(key);
      }
    }
    return givenUp;
  }
}
