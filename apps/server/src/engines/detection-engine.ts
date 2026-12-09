import type { EngineKind, EngineStatus, Listing } from '@poe-sniper/shared';
import type { TradeSearchRef } from '../trade-api/trade-api.client.js';

export interface EngineContext {
  search: TradeSearchRef;
  /** Resolved (and purchase-mode-adjusted) trade query JSON. */
  query: unknown;
  /** Threads this search's detection through the logs. */
  correlationId: string;
  /** Set when covering for a lost live socket: when it was lost. */
  coverSinceMs?: number;
  /** Ids already fetched, when the caller keeps them across engine restarts. */
  seenIds?: Set<string>;
}

export interface EngineCallbacks {
  onListings(listings: Listing[]): void;
  onStatus(status: EngineStatus, detail: string | null): void;
  /** Detected listings given up on — the operator must be able to see the loss. */
  onDropped(count: number): void;
}

/**
 * The open/closed core: a detection strategy. Adding one = a new class in the
 * engine registry; the SearchManager never changes.
 */
export interface DetectionEngine {
  readonly kind: EngineKind;
  start(context: EngineContext, callbacks: EngineCallbacks): void;
  /** Idempotent; must tear down every socket and timer it owns. */
  stop(): void;
}
