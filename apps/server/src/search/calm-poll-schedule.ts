export type CalmPollResult = 'polled' | 'skipped';

/**
 * When calm searches poll: one at a time, a minimum gap between any two, the
 * most overdue first. With many of them each one's interval stretches.
 */
export class CalmPollSchedule<Target extends object> {
  private readonly lastPolledAtMs = new WeakMap<Target, number>();
  private lastStartMs = Number.NEGATIVE_INFINITY;
  private inFlight = false;

  constructor(private readonly minSpacingMs: number) {}

  /** `skipped` = nothing was spent on the target, so it stays due. */
  async runDue(
    targets: readonly Target[],
    intervalMsOf: (target: Target) => number,
    poll: (target: Target) => Promise<CalmPollResult>,
  ): Promise<void> {
    const now = Date.now();
    if (this.inFlight || now - this.lastStartMs < this.minSpacingMs) return;
    let next: Target | null = null;
    let mostOverdueMs = 0;
    for (const target of targets) {
      const last = this.lastPolledAtMs.get(target);
      const overdueMs =
        last === undefined ? Number.POSITIVE_INFINITY : now - last - intervalMsOf(target);
      if (overdueMs >= 0 && (next === null || overdueMs > mostOverdueMs)) {
        next = target;
        mostOverdueMs = overdueMs;
      }
    }
    if (next === null) return;
    const previous = this.lastPolledAtMs.get(next);
    this.inFlight = true;
    this.lastStartMs = now;
    this.lastPolledAtMs.set(next, now);
    try {
      if ((await poll(next)) === 'polled') return;
      if (previous === undefined) this.lastPolledAtMs.delete(next);
      else this.lastPolledAtMs.set(next, previous);
    } finally {
      this.inFlight = false;
    }
  }
}
