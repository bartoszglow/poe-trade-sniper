import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  type LeagueInfo,
  type Listing,
  type NetworkOutcome,
  type SessionState,
  type StatDictionaryEntry,
  tradeSearchPageUrl,
} from '@poe-sniper/shared';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { errorMessage } from '../util/error-message.js';
import { GUARD_WINDOW_MS, OutboundGuard } from '../guard/outbound-guard.js';
import { NetworkLog } from '../network/network-log.service.js';
import { normalizeListing } from '../items/item-normalizer.js';
import { RateLimitGovernor } from '../ratelimit/rate-limit-governor.js';
import { SessionService } from '../session/session.service.js';
import { splitIntoFetchBatches } from './fetch-batches.js';
import {
  decodeSelfContainedSearchId,
  isSelfContainedSearchId,
} from './self-contained-search-id.js';

export interface TradeSearchRef {
  realm: string;
  league: string;
  searchId: string;
}

export type SearchSort = Record<string, 'asc' | 'desc'>;

export interface SearchExecution {
  ids: string[];
  total: number;
  /** True when GGG answered 429 — the governor has already paused everything. */
  rateLimited: boolean;
  /** GGG's own clock at answer time (`Date` header), comparable with `indexed`. */
  serverTimeMs?: number;
}

/** A price-check listing, straight from /fetch (unnormalized; #37). */
export interface RawTradeListing {
  price: { amount: number; currency: string } | null;
  seller: string | null;
  indexedAt: string | null;
  /** GGG's pre-templated buy whisper for this listing, when present. */
  whisper: string | null;
}

interface RawTradeResult {
  listing?: {
    price?: { amount?: number; currency?: string } | null;
    account?: { name?: string } | null;
    indexed?: string | null;
    // TODO(verify): observed on the /fetch listing object (same object we already
    // read hideout_token from in the detection normalizer); confirm live shape.
    whisper?: string | null;
  } | null;
}

export class TradeApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** GGG error body `error.code` when present — lets callers classify the failure. */
    readonly gggCode: number | null = null,
  ) {
    super(message);
    this.name = 'TradeApiError';
  }
}

export interface FetchOutcome {
  listings: Listing[];
  /** Keys that got no answer for a passing reason. */
  unfetched: string[];
  /** Keys that will not yield a listing, however often asked. */
  rejected: string[];
}

/** Statuses that can clear on their own (403/405 seen during short GGG outages). */
function isRetryableFetchStatus(status: number): boolean {
  return status === 403 || status === 405 || status === 429 || status >= 500;
}

export class NoSessionError extends Error {
  constructor() {
    super('no PoE session — import or paste cookies first');
    this.name = 'NoSessionError';
  }
}

/** Background work gave up waiting for room: live traffic is using the budget. */
export class BusyError extends Error {
  constructor() {
    super('the app is busy with live traffic — retry later');
    this.name = 'BusyError';
  }
}

export class GuardTrippedError extends Error {
  constructor() {
    super('safety guard tripped — all GGG traffic halted until operator reset');
    this.name = 'GuardTrippedError';
  }
}

export type FetchFunction = typeof fetch;
export const HTTP_FETCH = Symbol('HTTP_FETCH');

/** /api/trade2/fetch hard cap per call (api-notes, verified 2026-06-11). */
const FETCH_IDS_PER_CALL = 10;

/**
 * Gap between fetches of work that can wait: the fetch budget is shared with live
 * hits, and its short rule allows 16 in 12 s (api-notes 2026-12-08).
 */
const DEFERRABLE_FETCH_SPACING_MS = 2_000;

/** Rate-limit policy keys — search/fetch/whisper/account budgets are separate. */
const POLICY_SEARCH = 'search';
const POLICY_FETCH = 'fetch';
const POLICY_WHISPER = 'whisper';
const POLICY_ACCOUNT = 'account';
const POLICY_DATA = 'data';
const POLICY_EXCHANGE = 'exchange';

/** The Referer the whisper endpoint expects — the search's trade page. Delegates
 *  to the shared url builder so the format lives in exactly one place. */
export function searchPageUrl(baseUrl: string, search: TradeSearchRef): string {
  return tradeSearchPageUrl(search.realm, search.league, search.searchId, baseUrl);
}

/**
 * The ONLY module that talks to pathofexile.com. Owns the header discipline;
 * every call passes the rate-limit governor, carries a deadline, and logs
 * with a correlation id (never cookies).
 */
@Injectable()
export class TradeApiClient {
  private readonly logger = new Logger(TradeApiClient.name);
  private readonly fetchFn: FetchFunction;
  private lastDeferrableFetchMs = 0;

  // Explicit @Inject on every param: tsx/esbuild emits no decorator metadata,
  // so implicit type-based injection breaks under the dev runner.
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SessionService) private readonly sessionService: SessionService,
    @Inject(RateLimitGovernor) private readonly governor: RateLimitGovernor,
    @Inject(OutboundGuard) private readonly guard: OutboundGuard,
    @Inject(NetworkLog) private readonly networkLog: NetworkLog,
    @Optional() @Inject(HTTP_FETCH) fetchFn: FetchFunction | null,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  /** GET /api/trade2/search/<realm>/<league>/<id> → the search's query JSON. */
  async resolveQuery(search: TradeSearchRef, correlationId: string): Promise<unknown> {
    // A self-contained id carries its query and 404s on resolve (api-notes 2026-12-08).
    if (isSelfContainedSearchId(search.searchId)) {
      const query = decodeSelfContainedSearchId(search.searchId);
      if (query === null) throw new TradeApiError(400, 'resolve: unreadable search id');
      return query;
    }
    const url = `${this.config.POE_BASE_URL}/api/trade2/search/${search.realm}/${encodeURIComponent(search.league)}/${search.searchId}`;
    const response = await this.request(POLICY_SEARCH, 0, url, {}, correlationId, {
      searchId: search.searchId,
    });
    if (!response.ok) {
      throw new TradeApiError(
        response.status,
        `resolve ${search.searchId}: HTTP ${response.status}`,
      );
    }
    const payload = (await response.json()) as { query?: unknown };
    if (!payload.query) {
      throw new TradeApiError(response.status, `resolve ${search.searchId}: no query in response`);
    }
    return payload.query;
  }

  /** POST the query, newest-first unless told otherwise — id diffing is then trivial. */
  async executeSearch(
    search: TradeSearchRef,
    query: unknown,
    correlationId: string,
    sort: SearchSort = { indexed: 'desc' },
  ): Promise<SearchExecution> {
    const url = `${this.config.POE_BASE_URL}/api/trade2/search/${search.realm}/${encodeURIComponent(search.league)}`;
    const response = await this.request(
      POLICY_SEARCH,
      0,
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, sort }),
      },
      correlationId,
      { searchId: search.searchId },
    );
    if (response.status === 429) {
      return { ids: [], total: 0, rateLimited: true };
    }
    if (!response.ok) {
      throw new TradeApiError(response.status, `search POST: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { result?: string[]; total?: number };
    const serverTimeMs = Date.parse(response.headers.get('date') ?? '');
    return {
      ids: payload.result ?? [],
      total: payload.total ?? 0,
      rateLimited: false,
      ...(Number.isNaN(serverTimeMs) ? {} : { serverTimeMs }),
    };
  }

  /**
   * Batched /fetch (see fetch-batches.ts for what may share a call), governor-spaced.
   * Never loses a key silently: whatever yields no listing for a fault comes back as
   * `unfetched` (worth another try) or `rejected` (final). A key GGG simply has no
   * listing for any more is neither.
   */
  async fetchListings(
    search: TradeSearchRef,
    listingIds: string[],
    correlationId: string,
  ): Promise<FetchOutcome> {
    const outcome: FetchOutcome = { listings: [], unfetched: [], rejected: [] };
    const batches = splitIntoFetchBatches(listingIds, this.config.FETCH_BATCH_SIZE);
    for (const [batchIndex, batch] of batches.entries()) {
      const url = `${this.config.POE_BASE_URL}/api/trade2/fetch/${batch.join(',')}?query=${search.searchId}&realm=${search.realm}`;
      let payload: { result?: unknown[] };
      try {
        const response = await this.request(
          POLICY_FETCH,
          this.config.FETCH_SPACING_MS,
          url,
          {},
          correlationId,
          { searchId: search.searchId },
        );
        if (response.status === 429) {
          // Governor is paused already; leave this batch and the rest to the caller.
          this.logger.warn(`[${correlationId}] fetch rate-limited`);
          outcome.unfetched.push(...batches.slice(batchIndex).flat());
          break;
        }
        if (!response.ok) {
          this.logger.warn(`[${correlationId}] fetch failed: HTTP ${response.status}`);
          const target = isRetryableFetchStatus(response.status)
            ? outcome.unfetched
            : outcome.rejected;
          target.push(...batch);
          continue;
        }
        payload = (await response.json()) as { result?: unknown[] };
      } catch (error) {
        // These two stop all traffic; the caller must know, not retry.
        if (error instanceof GuardTrippedError || error instanceof NoSessionError) throw error;
        this.logger.warn(`[${correlationId}] fetch failed: ${errorMessage(error)}`);
        outcome.unfetched.push(...batch);
        continue;
      }
      const entries = payload.result ?? [];
      // Some nulls are listings that sold meanwhile. ALL null is also what GGG sends
      // for a query it does not accept, so it is reported (api-notes 2026-07-05).
      if (entries.length > 0 && entries.every((entry) => entry === null)) {
        this.logger.warn(`[${correlationId}] fetch returned no listing for ${batch.length} key(s)`);
        outcome.rejected.push(...batch);
        continue;
      }
      const detectedAt = new Date().toISOString();
      for (const entry of entries) {
        if (entry === null) continue;
        // One malformed listing from the undocumented GGG payload must never
        // take down detection — log the offender (id only, no body) and skip.
        // TODO(verify): capture the real shape that breaks the normalizer and
        // teach it to parse it (docs/integration/api-notes.md).
        try {
          outcome.listings.push(normalizeListing(entry, search.searchId, detectedAt));
        } catch (error) {
          const listingId = (entry as { id?: string }).id ?? '(unknown)';
          this.logger.warn(
            `[${correlationId}] skipped unparseable listing ${listingId}: ${errorMessage(error)}`,
          );
          outcome.rejected.push(listingId);
        }
      }
    }
    return outcome;
  }

  /**
   * Browser-free hideout travel. The `X-Requested-With: XMLHttpRequest`
   * header is decisive — without it (and a search-page Referer) the endpoint
   * answers 403 code 6 even from a logged-in context. Also bypasses the
   * client-side "In demand. Teleport Anyway?" modal (api-notes).
   */
  async travel(hideoutToken: string, search: TradeSearchRef, correlationId: string): Promise<void> {
    const response = await this.request(
      POLICY_WHISPER,
      this.config.TRAVEL_MIN_SPACING_MS,
      `${this.config.POE_BASE_URL}/api/trade2/whisper`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: searchPageUrl(this.config.POE_BASE_URL, search),
        },
        body: JSON.stringify({ token: hideoutToken }),
      },
      correlationId,
    );
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      let gggCode: number | null = null;
      try {
        const payload = (await response.json()) as { error?: { code?: number; message?: string } };
        if (payload.error?.message) {
          gggCode = payload.error.code ?? null;
          detail = `${detail}: ${payload.error.message} (code ${payload.error.code ?? '?'})`;
        }
      } catch {
        // non-JSON error body — keep the bare status
      }
      throw new TradeApiError(response.status, `travel: ${detail}`, gggCode);
    }
    const payload = (await response.json()) as { success?: boolean };
    if (payload.success !== true) {
      throw new TradeApiError(response.status, 'travel: response did not confirm success');
    }
  }

  /**
   * League list — `{result: [{id, realm, text}]}` where `id` is the URL
   * league segment. Verified live 2026-06-12 (api-notes).
   */
  async fetchLeagues(correlationId: string): Promise<LeagueInfo[]> {
    const response = await this.request(
      POLICY_DATA,
      0,
      `${this.config.POE_BASE_URL}/api/trade2/data/leagues`,
      {},
      correlationId,
    );
    if (!response.ok) {
      throw new TradeApiError(response.status, `leagues: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      result?: Array<{ id?: string; text?: string }>;
    };
    return (payload.result ?? [])
      .filter((entry): entry is { id: string; text?: string } => typeof entry.id === 'string')
      .map((entry) => ({ id: entry.id, text: entry.text ?? entry.id }));
  }

  /**
   * Stat dictionary — `{result: [{id, entries: [{id, text, type}]}]}`,
   * flattened to one list. Static game data; callers cache it.
   */
  async fetchStatsDictionary(correlationId: string): Promise<StatDictionaryEntry[]> {
    const response = await this.request(
      POLICY_DATA,
      0,
      `${this.config.POE_BASE_URL}/api/trade2/data/stats`,
      {},
      correlationId,
    );
    if (!response.ok) {
      throw new TradeApiError(response.status, `stats: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      result?: Array<{ entries?: Array<{ id?: string; text?: string; type?: string }> }>;
    };
    const entries: StatDictionaryEntry[] = [];
    for (const group of payload.result ?? []) {
      for (const entry of group.entries ?? []) {
        if (typeof entry.id === 'string' && typeof entry.text === 'string') {
          entries.push({ id: entry.id, text: entry.text, type: entry.type ?? '' });
        }
      }
    }
    return entries;
  }

  /**
   * Raw GET of a trade2 data endpoint (`stats` / `items` / `static` / `filters`)
   * for the price-check dictionary (#37). Uses the DATA policy (cheap, cached by
   * the caller). Returns the parsed JSON as-is; the caller owns the shape.
   */
  async fetchTradeData(
    dataset: 'stats' | 'items' | 'static' | 'filters',
    correlationId: string,
  ): Promise<unknown> {
    const response = await this.request(
      POLICY_DATA,
      0,
      `${this.config.POE_BASE_URL}/api/trade2/data/${dataset}`,
      {},
      correlationId,
    );
    if (!response.ok) {
      throw new TradeApiError(response.status, `data/${dataset}: HTTP ${response.status}`);
    }
    return response.json();
  }

  /**
   * Run an ad-hoc trade2 search for a price check (#37): POST the query, then
   * fetch the top results as raw listing JSON (price/account/indexed only —
   * NOT normalized like detection). Realm/league come from the ref. Returns
   * `{ rateLimited }` when GGG 429s so the caller degrades instead of throwing.
   */
  async priceSearch(
    realm: string,
    league: string,
    query: unknown,
    limit: number,
    correlationId: string,
  ): Promise<{ listings: RawTradeListing[]; total: number; rateLimited: boolean }> {
    const { entries, total, rateLimited } = await this.searchAndFetch(
      'price',
      { realm, league, query, limit },
      correlationId,
    );
    const listings = (entries as (RawTradeResult | null)[]).map((entry) => ({
      price: entry?.listing?.price
        ? {
            amount: entry.listing.price.amount ?? 0,
            currency: entry.listing.price.currency ?? '',
          }
        : null,
      seller: entry?.listing?.account?.name ?? null,
      indexedAt: entry?.listing?.indexed ?? null,
      whisper: entry?.listing?.whisper ?? null,
    }));
    return { listings, total, rateLimited };
  }

  /**
   * One search and the fetch of its first `limit` results, as GGG sent them.
   * A 429 degrades to `rateLimited` with nothing, and the caller retries whole.
   * `deferrable` work waits for room under the runaway guard, so that a long
   * read slows down instead of tripping it.
   */
  async searchAndFetch(
    label: string,
    {
      realm,
      league,
      query,
      limit,
      deferrable = false,
      known = [],
    }: {
      realm: string;
      league: string;
      query: unknown;
      limit: number;
      deferrable?: boolean;
      /** Result ids the caller already holds; they are not fetched again. */
      known?: readonly string[];
    },
    correlationId: string,
  ): Promise<{ entries: unknown[]; total: number; rateLimited: boolean }> {
    const limited = { entries: [], total: 0, rateLimited: true };
    if (deferrable) await this.waitBehindLive('search');
    const searchUrl = `${this.config.POE_BASE_URL}/api/trade2/search/${realm}/${encodeURIComponent(league)}`;
    const searchResponse = await this.request(
      POLICY_SEARCH,
      0,
      searchUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(query),
      },
      correlationId,
    );
    if (searchResponse.status === 429) return limited;
    if (!searchResponse.ok) {
      throw new TradeApiError(
        searchResponse.status,
        `${label} search: HTTP ${searchResponse.status}`,
      );
    }
    const searchPayload = (await searchResponse.json()) as {
      id?: string;
      result?: string[];
      total?: number;
    };
    const skipped = new Set(known);
    const ids = (searchPayload.result ?? []).slice(0, limit).filter((id) => !skipped.has(id));
    if (ids.length === 0 || !searchPayload.id) {
      return { entries: [], total: searchPayload.total ?? 0, rateLimited: false };
    }
    // /fetch accepts at most 10 ids per call (api-notes, verified 2026-06-11) —
    // deeper samples chunk into spaced calls like the detection path's fetchListings.
    const entries: unknown[] = [];
    for (let offset = 0; offset < ids.length; offset += FETCH_IDS_PER_CALL) {
      if (deferrable) await this.waitBehindLive('fetch');
      const chunk = ids.slice(offset, offset + FETCH_IDS_PER_CALL);
      const fetchUrl = `${this.config.POE_BASE_URL}/api/trade2/fetch/${chunk.join(',')}?query=${searchPayload.id}&realm=${realm}`;
      const fetchResponse = await this.request(
        POLICY_FETCH,
        this.config.FETCH_SPACING_MS,
        fetchUrl,
        {},
        correlationId,
      );
      if (fetchResponse.status === 429) return limited;
      if (!fetchResponse.ok) {
        throw new TradeApiError(
          fetchResponse.status,
          `${label} fetch: HTTP ${fetchResponse.status}`,
        );
      }
      const fetchPayload = (await fetchResponse.json()) as { result?: unknown[] };
      entries.push(...(fetchPayload.result ?? []));
    }
    return { entries, total: searchPayload.total ?? entries.length, rateLimited: false };
  }

  /**
   * The turn of background work (listing read, calm poll) before one search or
   * fetch. It waits OUTSIDE the governor's queue, so that a live fetch never
   * stands behind it: its own gap, room under the guard, and nobody queued or
   * held on that budget. Send right after it resolves. Throws when the guard is
   * tripped, or when no turn comes within a guard window.
   */
  async waitBehindLive(policy: 'search' | 'fetch'): Promise<void> {
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const isFetch = policy === 'fetch';
    const gapMs = isFetch ? DEFERRABLE_FETCH_SPACING_MS : 0;
    const gapLeft = this.lastDeferrableFetchMs + gapMs - Date.now();
    if (gapLeft > 0) await pause(gapLeft);
    const policyKey = isFetch ? POLICY_FETCH : POLICY_SEARCH;
    const spacingMs = isFetch ? this.config.FETCH_SPACING_MS : 0;
    const deadline = Date.now() + GUARD_WINDOW_MS;
    while (!this.guard.hasBackgroundRoom() || !this.governor.isIdle(policyKey, spacingMs)) {
      if (this.guard.tripped) throw new GuardTrippedError();
      if (Date.now() >= deadline) throw new BusyError();
      await pause(this.config.LIVE_FETCH_HOLD_MS);
    }
    if (isFetch) this.lastDeferrableFetchMs = Date.now();
  }

  /**
   * Create (or re-address) a trade-site search from a self-built query — the
   * deal-watch derive step (#41). The POST response carries a content-addressed
   * search id: the identical query always maps to the same id, a changed query
   * mints a new one (api-notes 2026-07-05). 429 → `rateLimited: true` so the
   * caller re-queues instead of throwing (the governor has already paused).
   */
  async createSearch(
    realm: string,
    league: string,
    body: { query: unknown; sort: Record<string, 'asc' | 'desc'> },
    correlationId: string,
  ): Promise<{ id: string | null; total: number; rateLimited: boolean }> {
    const url = `${this.config.POE_BASE_URL}/api/trade2/search/${realm}/${encodeURIComponent(league)}`;
    const response = await this.request(
      POLICY_SEARCH,
      0,
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      correlationId,
    );
    if (response.status === 429) return { id: null, total: 0, rateLimited: true };
    if (!response.ok) {
      throw new TradeApiError(response.status, `create search: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { id?: string; result?: string[]; total?: number };
    return { id: payload.id ?? null, total: payload.total ?? 0, rateLimited: false };
  }

  /**
   * POST to the bulk Currency Exchange API — the rates source that replaces
   * poe2scout for deal-watch (D-dw-21). Returns the raw payload + the safe
   * rate-limit headers so callers (and the discovery probe) can classify without
   * this client guessing the undocumented shape. `withBrowserHeaders` adds the
   * X-Requested-With + exchange-page Referer pair (the whisper endpoint's
   * requirement — probed for exchange too). TODO(verify): response shape —
   * evidence in api-notes.md § "Currency Exchange".
   */
  async exchangePost(
    realm: string,
    league: string,
    body: unknown,
    correlationId: string,
    withBrowserHeaders = false,
  ): Promise<{ status: number; payload: unknown; rateHeaders: Record<string, string> | null }> {
    const url = `${this.config.POE_BASE_URL}/api/trade2/exchange/${realm}/${encodeURIComponent(league)}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (withBrowserHeaders) {
      headers['X-Requested-With'] = 'XMLHttpRequest';
      headers['Referer'] =
        `${this.config.POE_BASE_URL}/trade2/exchange/${realm}/${encodeURIComponent(league)}`;
    }
    const response = await this.request(
      POLICY_EXCHANGE,
      0,
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      correlationId,
    );
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      // Non-JSON body (HTML error page) — callers see status + null payload.
    }
    return {
      status: response.status,
      payload,
      rateHeaders: extractRateLimitHeaders(response.headers),
    };
  }

  /** Login probe: /my-account answers 200 only for a real logged-in session. */
  async probeMyAccount(correlationId: string, candidate?: SessionState): Promise<boolean> {
    const response = await this.request(
      POLICY_ACCOUNT,
      0,
      `${this.config.POE_BASE_URL}/my-account`,
      { redirect: 'manual' },
      correlationId,
      { candidate },
    );
    const loggedIn = response.status === 200;
    // The stored session's status only ever describes the stored session.
    if (!candidate) this.sessionService.markProbeResult(loggedIn);
    return loggedIn;
  }

  private session(): SessionState {
    const state = this.sessionService.getSession();
    if (!state) throw new NoSessionError();
    return state;
  }

  private async request(
    policyKey: string,
    spacingMs: number,
    url: string,
    init: RequestInit,
    correlationId: string,
    {
      candidate,
      searchId = null,
    }: {
      /** Probe a session that is not stored (yet). */
      candidate?: SessionState;
      /** The search this request is for, when the caller works for one. */
      searchId?: string | null;
    } = {},
  ): Promise<Response> {
    const method = init.method ?? 'GET';
    const startMs = Date.now();

    let sessionState: SessionState;
    try {
      sessionState = candidate ?? this.session();
    } catch (error) {
      this.recordHttp(
        method,
        url,
        policyKey,
        correlationId,
        startMs,
        null,
        'no-session',
        null,
        null,
      );
      throw error;
    }
    if (!this.guard.allowHttp(`${method} ${url}`)) {
      this.recordHttp(
        method,
        url,
        policyKey,
        correlationId,
        startMs,
        null,
        'guard-blocked',
        null,
        null,
      );
      throw new GuardTrippedError();
    }

    const ticket = await this.governor.acquire(policyKey, spacingMs, searchId);
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        ...init,
        headers: {
          Cookie: this.sessionService.buildCookieHeader(sessionState),
          'User-Agent': sessionState.userAgent,
          Origin: this.config.POE_BASE_URL,
          ...init.headers,
        },
        signal: AbortSignal.timeout(this.config.OUTBOUND_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      this.recordHttp(
        method,
        url,
        policyKey,
        correlationId,
        startMs,
        null,
        timedOut ? 'timeout' : 'network-error',
        errorMessage(error),
        null,
      );
      throw error;
    }

    this.governor.noteResponse(policyKey, response.status, response.headers, ticket);
    this.recordHttp(
      method,
      url,
      policyKey,
      correlationId,
      startMs,
      response.status,
      httpOutcome(response.status),
      null,
      extractRateLimitHeaders(response.headers),
    );
    this.logger.debug(`[${correlationId}] ${method} ${url} → ${response.status}`);
    return response;
  }

  /** Build a REDACTED network entry (no cookies/UA/token) and hand it to the log. */
  private recordHttp(
    method: string,
    url: string,
    policy: string,
    correlationId: string,
    startMs: number,
    status: number | null,
    outcome: NetworkOutcome,
    detail: string | null,
    rateLimit: Record<string, string> | null,
  ): void {
    this.networkLog.record({
      at: new Date(startMs).toISOString(),
      channel: 'http',
      method,
      url,
      policy,
      correlationId,
      status,
      durationMs: Date.now() - startMs,
      outcome,
      detail,
      rateLimit,
    });
  }
}

function httpOutcome(status: number): NetworkOutcome {
  if (status === 429) return 'rate-limited';
  if (status < 300) return 'ok';
  if (status < 500) return 'client-error';
  return 'server-error';
}

/** Only the safe `x-rate-limit-*` headers — never auth/session headers. */
function extractRateLimitHeaders(headers: Headers): Record<string, string> | null {
  const collected: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.toLowerCase().startsWith('x-rate-limit')) collected[name] = value;
  });
  return Object.keys(collected).length > 0 ? collected : null;
}
