import type { Listing } from '@poe-sniper/shared';
import type { AppConfig } from '../config/env.js';
import type { TradeApiClient } from '../trade-api/trade-api.client.js';
import type { DetectionEngine, EngineCallbacks, EngineContext } from './detection-engine.js';
import { liveCoverProfile, type PollProfile } from './poll-profile.js';

/** The slice of TradeApiClient a poll engine needs (kept narrow for tests). */
export type PollTradeApi = Pick<TradeApiClient, 'executeSearch' | 'fetchListings'>;

type PollConfig = Pick<
  AppConfig,
  'MAX_FRESH_IDS_PER_TICK' | 'SEEN_IDS_CAP' | 'POLL_LISTING_AGE_SLACK_MS'
>;

/**
 * Detection by re-running the search and diffing ids against a bounded seen-set:
 * cover while the live socket is down, or the whole of a calm search (see
 * PollProfile). Ticks are driven externally by the SearchManager — the engine
 * never owns a timer.
 */
export class PollEngine implements DetectionEngine {
  readonly kind = 'poll';

  private seenListingIds = new Set<string>();
  private baseline = true;
  private baselineAtMs = 0;
  /** Ids put off by the per-tick cap, to notice the ones that leave the page first. */
  private deferredIds: string[] = [];
  /** When the last full round ran; null until one has. */
  private roundAtMs: number | null = null;
  private context: EngineContext | null = null;
  private callbacks: EngineCallbacks | null = null;
  private running = false;
  /** True after a rate-limited tick — the next good tick emits a recovery
   *  status so the row doesn't linger on 'degraded' forever (plan 43;
   *  steady good ticks are otherwise status-silent). */
  private lastTickRateLimited = false;

  constructor(
    private readonly config: PollConfig,
    private readonly tradeApi: PollTradeApi,
    private readonly profile: PollProfile = liveCoverProfile(config),
  ) {}

  start(context: EngineContext, callbacks: EngineCallbacks): void {
    this.context = context;
    this.callbacks = callbacks;
    this.running = true;
    // Covering for a lost socket: no baseline round, or whatever was listed during
    // the gap would be marked seen without ever being reported.
    this.baseline = this.profile.newListingsOnly && context.coverSinceMs === undefined;
    this.baselineAtMs = context.coverSinceMs ?? 0;
    this.deferredIds = [];
    this.roundAtMs = null;
    this.seenListingIds = context.seenIds ?? new Set();
    callbacks.onStatus(
      'active',
      this.profile.newListingsOnly ? 'polling (live ws unavailable or not yet probed)' : null,
    );
  }

  /** True once a round has run and left nothing waiting for the next one. */
  get isCaughtUp(): boolean {
    return this.roundAtMs !== null && this.deferredIds.length === 0;
  }

  get lastRoundAtMs(): number | null {
    return this.roundAtMs;
  }

  stop(): void {
    this.running = false;
    this.callbacks?.onStatus('stopped', null);
  }

  /** One scheduler tick: a single search POST, then fetch only what's new. */
  async tick(): Promise<void> {
    if (!this.running || !this.context || !this.callbacks) return;
    const { search, query, correlationId } = this.context;

    if (this.profile.waitTurn) {
      await this.profile.waitTurn('search');
      if (!this.running) return;
    }
    const execution = await this.tradeApi.executeSearch(
      search,
      query,
      correlationId,
      ...(this.profile.sort ? [this.profile.sort] : []),
    );
    // The engine may have been stopped (archive / disable / pause) while the
    // search POST was in flight — a late status callback must not relabel a
    // watcher that already published its terminal state.
    if (!this.running) return;
    if (execution.rateLimited) {
      this.lastTickRateLimited = true;
      this.callbacks.onStatus('degraded', 'rate-limited');
      return;
    }
    if (this.lastTickRateLimited) {
      this.lastTickRateLimited = false;
      this.callbacks.onStatus('active', 'polling (recovered)');
    }

    const watched = execution.ids.slice(0, this.profile.topResults);
    const freshIds = watched.filter((listingId) => !this.seenListingIds.has(listingId));

    if (this.baseline) {
      this.markSeen(freshIds);
      // First round only marks the current page as seen — alerting on it
      // would replay listings that existed before the search was added.
      this.baseline = false;
      // GGG's clock when it says so: a fast local clock would hide new listings.
      this.baselineAtMs = execution.serverTimeMs ?? Date.now();
      this.callbacks.onStatus('active', `baseline: ${execution.ids.length} listings marked seen`);
      return;
    }
    this.reportFallenOff(execution.ids);
    if (freshIds.length === 0) {
      this.roundAtMs = Date.now();
      return;
    }

    const idsToFetch = freshIds.slice(0, this.profile.maxFreshIds);
    if (this.profile.waitTurn) {
      await this.profile.waitTurn('fetch');
      if (!this.running) return;
    }
    const { listings, unfetched, rejected } = await this.tradeApi.fetchListings(
      search,
      idsToFetch,
      correlationId,
    );
    // Only what is settled counts as seen: ids over the cap or left unanswered
    // are picked up by a later tick.
    const pending = new Set(unfetched);
    this.markSeen(idsToFetch.filter((listingId) => !pending.has(listingId)));
    // Only a new-listings watch owes the ids over the cap: a calm one just takes
    // the next cheapest later, and one that leaves the page is no loss.
    if (this.profile.newListingsOnly) {
      const overCap = freshIds.slice(idsToFetch.length);
      // Newest first: once a listing predates the cut-off, so does everything after it.
      if (listings.some((listing) => !this.isListedSinceBaseline(listing))) {
        this.markSeen(overCap);
      } else {
        this.deferredIds = overCap;
      }
    }
    this.roundAtMs = Date.now();
    if (this.running && rejected.length > 0) this.callbacks.onDropped(rejected.length);
    const newListings = listings.filter((listing) => this.isListedSinceBaseline(listing));
    if (this.running && newListings.length > 0) {
      this.callbacks.onListings(newListings);
    }
  }

  /**
   * An unseen id is not proof of a new listing: the result is one page of 100, so
   * older listings slide into it when newer ones go, or when many share one index
   * time and the page's contents shift between rounds (api-notes 2026-12-08).
   * A listing without an index time is kept rather than lost.
   */
  private isListedSinceBaseline(listing: Listing): boolean {
    if (!this.profile.newListingsOnly) return true;
    const listedAtMs = Date.parse(listing.listedAt ?? '');
    if (Number.isNaN(listedAtMs)) return true;
    return listedAtMs >= this.baselineAtMs - this.config.POLL_LISTING_AGE_SLACK_MS;
  }

  private reportFallenOff(pageIds: string[]): void {
    const onPage = new Set(pageIds);
    const gone = this.deferredIds.filter((listingId) => !onPage.has(listingId));
    this.deferredIds = [];
    if (gone.length > 0) this.callbacks?.onDropped(gone.length);
  }

  private markSeen(listingIds: string[]): void {
    for (const listingId of listingIds) {
      this.seenListingIds.add(listingId);
    }
    this.evictOverCap();
  }

  /** Insertion-order eviction keeps memory bounded on long-running searches. */
  private evictOverCap(): void {
    while (this.seenListingIds.size > this.config.SEEN_IDS_CAP) {
      const oldest = this.seenListingIds.values().next().value;
      if (oldest === undefined) break;
      this.seenListingIds.delete(oldest);
    }
  }
}
