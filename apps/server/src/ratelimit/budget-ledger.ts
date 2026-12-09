import type { RatePolicyUsage, RateWindowUsage } from '@poe-sniper/shared';
import { effectiveCap, type RateLimitSnapshot } from './rate-limit-headers.js';

/** Bound for a policy GGG stops sending headers for. */
const MAX_UNCOVERED_SENDS = 2_000;

interface Send {
  ticket: number;
  atMs: number;
}

interface PolicyLedger {
  observation: { snapshot: RateLimitSnapshot; atMs: number; ticket: number } | null;
  /** Sends no GGG count covers yet: in flight, timed out, or answered without headers. */
  uncovered: Send[];
}

/**
 * How much of each window is used, between GGG's statements as well as at them.
 * GGG's count holds until it is older than its window; the app's own sends that
 * came after it are added on top. Traffic from elsewhere on the same IP (a
 * browser tab) shows up only with the next response.
 */
export class BudgetLedger {
  private lastTicket = 0;
  private readonly policies = new Map<string, PolicyLedger>();

  noteSend(policyKey: string): number {
    const { uncovered } = this.ledger(policyKey);
    const ticket = (this.lastTicket += 1);
    uncovered.push({ ticket, atMs: Date.now() });
    if (uncovered.length > MAX_UNCOVERED_SENDS) uncovered.shift();
    return ticket;
  }

  /** `ticket` names the send this response answers; it and all before it are covered. */
  noteObservation(policyKey: string, snapshot: RateLimitSnapshot, ticket = this.lastTicket): void {
    const ledger = this.ledger(policyKey);
    // A slow response to an earlier send must not replace a newer count.
    if (ledger.observation && ticket < ledger.observation.ticket) return;
    ledger.observation = { snapshot, atMs: Date.now(), ticket };
    ledger.uncovered = ledger.uncovered.filter((send) => send.ticket > ticket);
  }

  observedPolicies(): string[] {
    return [...this.policies].filter(([, ledger]) => ledger.observation).map(([key]) => key);
  }

  usage(policyKey: string, aggressiveness: number, lockedUntilMs: number): RatePolicyUsage {
    const now = Date.now();
    const { observation, uncovered } = this.policies.get(policyKey) ?? emptyLedger();
    const windows: RateWindowUsage[] = [];
    let restrictedUntilMs = lockedUntilMs;
    if (observation) {
      for (const [index, rule] of observation.snapshot.rules.entries()) {
        const state = observation.snapshot.states[index];
        if (!state) continue;
        const periodMs = rule.periodSeconds * 1000;
        const stated = now - observation.atMs < periodMs ? state.maxHits : 0;
        const since = uncovered.filter((send) => send.atMs > now - periodMs).length;
        windows.push({
          periodSeconds: rule.periodSeconds,
          limit: rule.maxHits,
          ceiling: effectiveCap(rule.maxHits, aggressiveness),
          used: stated + since,
        });
        restrictedUntilMs = Math.max(
          restrictedUntilMs,
          observation.atMs + state.restrictionSeconds * 1000,
        );
      }
    }
    return {
      policy: policyKey,
      observedAt: observation ? new Date(observation.atMs).toISOString() : null,
      lockedUntil: restrictedUntilMs > now ? new Date(restrictedUntilMs).toISOString() : null,
      windows,
    };
  }

  private ledger(policyKey: string): PolicyLedger {
    let ledger = this.policies.get(policyKey);
    if (!ledger) {
      ledger = emptyLedger();
      this.policies.set(policyKey, ledger);
    }
    return ledger;
  }
}

function emptyLedger(): PolicyLedger {
  return { observation: null, uncovered: [] };
}
