/** One rolling window of a GGG rate-limit rule. */
export interface RateWindowUsage {
  periodSeconds: number;
  /** GGG's cap, as learned from its headers. */
  limit: number;
  /** What the app allows itself under the current aggressiveness. */
  ceiling: number;
  /** Estimate: GGG's last count plus sends it has not covered yet. */
  used: number;
}

export interface RatePolicyUsage {
  policy: string;
  /** When GGG last stated this policy's counts; null = not measured yet. */
  observedAt: string | null;
  lockedUntil: string | null;
  /** Empty until measured. */
  windows: RateWindowUsage[];
}

export interface RequestCounts {
  search: number;
  fetch: number;
}

export interface RequestUsage {
  last5Minutes: RequestCounts;
  lastHour: RequestCounts;
}

export interface SearchRequestUsage extends RequestUsage {
  searchId: string;
}

export interface RateBudget {
  policies: RatePolicyUsage[];
  /** Watched searches that caused any request in the last hour. */
  searches: SearchRequestUsage[];
  /** Requests no watched search accounts for. */
  other: RequestUsage;
}
