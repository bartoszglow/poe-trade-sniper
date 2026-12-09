import type { AppConfig } from '../config/env.js';
import type { SearchSort, TradeApiClient } from '../trade-api/trade-api.client.js';

/** The one thing the two kinds of polling differ in. */
export interface PollProfile {
  /** Undefined = the client's newest-first. */
  sort?: SearchSort;
  maxFreshIds: number;
  /** Report only what was listed after the watch began (baseline + listing age). */
  newListingsOnly: boolean;
  /** Awaited before each request, for polling that yields to live traffic. */
  waitTurn?(policy: 'search' | 'fetch'): Promise<void>;
}

export function liveCoverProfile(config: Pick<AppConfig, 'MAX_FRESH_IDS_PER_TICK'>): PollProfile {
  return { maxFreshIds: config.MAX_FRESH_IDS_PER_TICK, newListingsOnly: true };
}

/** Ids one calm round may fetch; with FETCH_BATCH_SIZE it is always a single call. */
const CALM_MAX_FRESH_IDS = 10;

/** Cheapest first, and what is already listed counts: it is what is on sale. */
export function calmProfile(
  config: Pick<AppConfig, 'FETCH_BATCH_SIZE'>,
  tradeApi: Pick<TradeApiClient, 'waitForCalmTurn'>,
): PollProfile {
  return {
    sort: { price: 'asc' },
    maxFreshIds: Math.min(CALM_MAX_FRESH_IDS, config.FETCH_BATCH_SIZE),
    newListingsOnly: false,
    waitTurn: (policy) => tradeApi.waitForCalmTurn(policy),
  };
}
