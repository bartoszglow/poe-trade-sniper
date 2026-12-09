import type { RequestCounts, RequestUsage, SearchRequestUsage } from '@poe-sniper/shared';

const RECENT_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;
/** Above an hour of traffic at the guard's default ceiling (90 a minute). */
export const MAX_ATTRIBUTED_SENDS = 10_000;

interface AttributedSend {
  atMs: number;
  kind: keyof RequestCounts;
  searchId: string | null;
}

const isCounted = (policyKey: string): policyKey is keyof RequestCounts =>
  policyKey === 'search' || policyKey === 'fetch';

const emptyUsage = (): RequestUsage => ({
  last5Minutes: { search: 0, fetch: 0 },
  lastHour: { search: 0, fetch: 0 },
});

/** Which search caused the search and fetch requests of the last hour. */
export class RequestAttribution {
  private readonly sends: AttributedSend[] = [];

  note(policyKey: string, searchId: string | null): void {
    if (!isCounted(policyKey)) return;
    this.sends.push({ atMs: Date.now(), kind: policyKey, searchId });
    this.prune();
    if (this.sends.length > MAX_ATTRIBUTED_SENDS) this.sends.shift();
  }

  /** Ids outside `watchedSearchIds` count as "other", like requests with no id. */
  report(watchedSearchIds: ReadonlySet<string>): {
    searches: SearchRequestUsage[];
    other: RequestUsage;
  } {
    this.prune();
    const recentSince = Date.now() - RECENT_MS;
    const bySearch = new Map<string, SearchRequestUsage>();
    const other = emptyUsage();
    for (const send of this.sends) {
      let usage: RequestUsage = other;
      if (send.searchId !== null && watchedSearchIds.has(send.searchId)) {
        let entry = bySearch.get(send.searchId);
        if (!entry) {
          entry = { searchId: send.searchId, ...emptyUsage() };
          bySearch.set(send.searchId, entry);
        }
        usage = entry;
      }
      usage.lastHour[send.kind] += 1;
      if (send.atMs > recentSince) usage.last5Minutes[send.kind] += 1;
    }
    return { searches: [...bySearch.values()], other };
  }

  private prune(): void {
    const oldest = Date.now() - HOUR_MS;
    while (this.sends.length > 0 && (this.sends[0]?.atMs ?? 0) <= oldest) this.sends.shift();
  }
}
