import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { clampAggressiveness, type RateBudget } from '@poe-sniper/shared';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { AppSettingsService } from '../settings/app-settings.service.js';
import { BudgetLedger } from './budget-ledger.js';
import { LockoutStore, type Lockouts } from './lockout-store.js';
import { paceFor, parseRateLimitHeaders, type RateLimitSnapshot } from './rate-limit-headers.js';
import { RequestAttribution } from './request-attribution.js';

export interface GovernorStatus {
  pausedUntil: string | null;
  /** Policies that must wait before their next request, with the time it ends. */
  held: Record<string, string>;
  policies: Record<string, RateLimitSnapshot>;
}

/** A waiting caller looks again this often: pace and holds change under it. */
const RECHECK_MS = 1_000;

/** In the budget report even before GGG has said anything about them. */
const REPORTED_POLICIES = ['search', 'fetch', 'exchange'];

interface PolicyBudget {
  /** Callers take their turn behind this, one at a time. */
  queue: Promise<void>;
  /** When the last caller was let through. */
  lastSentMs: number;
  /** Nothing may be sent before this. */
  notBeforeMs: number;
  /** Gap the buckets currently ask for between two requests. */
  paceMs: number;
  /** End of a 429 lockout. */
  lockedUntilMs: number;
  /** Callers queued or waiting for their turn. */
  waiting: number;
}

/**
 * The single per-IP budget gate. Every outbound GGG call must pass through
 * `acquire()` with its policy key (search / fetch / whisper have separate
 * budgets) and report its response via `noteResponse()`.
 *
 * - spacing: per-policy minimum gap between requests (caller supplies it).
 * - 429: locks that policy for Retry-After and every other one for a short
 *   cool-down. TODO(verify): that GGG keeps lockouts per policy (api-notes).
 * - near-limit: see `paceFor`. GGG's caps are learned live from headers; the
 *   `rateLimitAggressiveness` setting only scales how close we run (D-dw-19).
 */
@Injectable()
export class RateLimitGovernor {
  private readonly logger = new Logger(RateLimitGovernor.name);
  private globalPauseUntilMs = 0;
  private readonly budgets = new Map<string, PolicyBudget>();
  private readonly policySnapshots = new Map<string, RateLimitSnapshot>();
  private readonly ledger = new BudgetLedger();
  private readonly attribution = new RequestAttribution();

  // Explicit @Inject: tsx/esbuild emits no decorator metadata. AppSettingsService
  // is @Global, so this is a one-way dependency (governor → settings), no cycle.
  constructor(
    @Inject(AppSettingsService) private readonly settings: AppSettingsService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'RATE_LIMIT_COOLDOWN_MS'>,
    @Optional()
    @Inject(LockoutStore)
    private readonly store: Pick<LockoutStore, 'load' | 'save'> | null = null,
  ) {
    this.restoreLockouts();
  }

  /** A lockout outlives the process on GGG's side, so it must here too. */
  private restoreLockouts(): void {
    for (const [policyKey, until] of Object.entries(this.store?.load() ?? {})) {
      if (!Number.isFinite(until) || until <= Date.now()) continue;
      this.hold(policyKey, until);
      this.budget(policyKey).lockedUntilMs = until;
      const seconds = Math.ceil((until - Date.now()) / 1000);
      this.logger.warn(`${policyKey}: still rate-limited for ${seconds}s`);
    }
  }

  private saveLockouts(): void {
    const running: Lockouts = {};
    for (const [policyKey, budget] of this.budgets) {
      if (budget.lockedUntilMs > Date.now()) running[policyKey] = budget.lockedUntilMs;
    }
    this.store?.save(running);
  }

  /** Live aggressiveness (% of GGG's advertised limits) — read per evaluation
   *  so a Settings change applies immediately, no restart (D-dw-19). Fail-closed
   *  clamped: a corrupt persisted value must never disarm the governor (S2). */
  private aggressiveness(): number {
    return clampAggressiveness(this.settings.get().rateLimitAggressiveness);
  }

  private budget(policyKey: string): PolicyBudget {
    let budget = this.budgets.get(policyKey);
    if (!budget) {
      budget = {
        queue: Promise.resolve(),
        lastSentMs: Number.NEGATIVE_INFINITY,
        notBeforeMs: 0,
        paceMs: 0,
        lockedUntilMs: 0,
        waiting: 0,
      };
      this.budgets.set(policyKey, budget);
    }
    return budget;
  }

  /**
   * Resolves when it is safe to fire a request under the given policy. Callers are
   * served in order and nobody books a time ahead, so a new hold applies to all of
   * them and a cleared one releases them.
   */
  acquire(
    policyKey: string,
    minSpacingMs: number,
    searchId: string | null = null,
  ): Promise<number> {
    const budget = this.budget(policyKey);
    budget.waiting += 1;
    const turn = budget.queue
      .then(async () => {
        await this.waitForTurn(policyKey, budget, minSpacingMs);
        this.attribution.note(policyKey, searchId);
        return this.ledger.noteSend(policyKey);
      })
      .finally(() => {
        budget.waiting -= 1;
      });
    budget.queue = turn.then(() => undefined);
    return turn;
  }

  /**
   * True when a request would go out at once: nobody queued, no hold or pace
   * running. Work that must never stand ahead of live traffic asks this first.
   */
  isIdle(policyKey: string, minSpacingMs: number): boolean {
    const budget = this.budget(policyKey);
    return budget.waiting === 0 && this.readyAt(budget, minSpacingMs) <= Date.now();
  }

  private readyAt(budget: PolicyBudget, minSpacingMs: number): number {
    return Math.max(
      this.globalPauseUntilMs,
      budget.notBeforeMs,
      budget.lastSentMs + Math.max(minSpacingMs, budget.paceMs),
    );
  }

  private async waitForTurn(
    policyKey: string,
    budget: PolicyBudget,
    minSpacingMs: number,
  ): Promise<void> {
    let logged = false;
    for (;;) {
      const now = Date.now();
      const readyAt = this.readyAt(budget, minSpacingMs);
      if (readyAt <= now) {
        budget.lastSentMs = now;
        return;
      }
      // Reaction-time instrumentation: a non-zero wait is spacing/pause latency on a
      // (possibly hot-path) call — surfacing it quantifies burst serialization.
      if (!logged) this.logger.debug(`${policyKey}: waiting ${readyAt - now}ms for slot`);
      logged = true;
      await sleep(Math.min(readyAt - now, RECHECK_MS));
    }
  }

  /** Feed every GGG response back so live header data steers the budget. */
  noteResponse(policyKey: string, status: number, headers: Headers, ticket?: number): void {
    const snapshot = parseRateLimitHeaders(headers);
    if (snapshot) {
      this.ledger.noteObservation(policyKey, snapshot, ticket);
      this.policySnapshots.set(policyKey, snapshot);
      const pace = paceFor(snapshot, this.aggressiveness());
      // A running restriction is waited out once (the hold); only the near-cap
      // spread is a gap to keep between later requests.
      this.budget(policyKey).paceMs = pace?.spreadMs ?? 0;
      if (pace) {
        this.hold(policyKey, Date.now() + pace.waitMs);
        this.logger.warn(
          `${policyKey}: bucket near cap (${pace.rule.maxHits}/${pace.rule.periodSeconds}s) — waiting ${Math.ceil(pace.waitMs / 1000)}s`,
        );
      }
    }
    if (status === 429) {
      // Retry-After may be absent, an HTTP-date (Cloudflare fronts pathofexile.com),
      // or otherwise malformed. Any non-finite/non-positive value would NaN-disarm
      // the pause, so fail CLOSED to a 60s lockout.
      const headerValue = headers.get('retry-after');
      const parsed = headerValue === null ? Number.NaN : Number(headerValue);
      this.lock(policyKey, Number.isFinite(parsed) && parsed > 0 ? parsed : 60);
    }
  }

  private hold(policyKey: string, untilMs: number): void {
    const budget = this.budget(policyKey);
    budget.notBeforeMs = Math.max(budget.notBeforeMs, untilMs);
  }

  /** 429: this policy waits it out; the others step back briefly. */
  private lock(policyKey: string, retryAfterSeconds: number): void {
    const now = Date.now();
    const until = now + retryAfterSeconds * 1000;
    this.hold(policyKey, until);
    this.budget(policyKey).lockedUntilMs = until;
    this.globalPauseUntilMs = Math.max(
      this.globalPauseUntilMs,
      now + Math.min(this.config.RATE_LIMIT_COOLDOWN_MS, retryAfterSeconds * 1000),
    );
    this.logger.warn(`rate-limited — ${policyKey} locked for ${retryAfterSeconds}s`);
    this.saveLockouts();
  }

  get status(): GovernorStatus {
    const now = Date.now();
    const held = [...this.budgets]
      .filter(([, budget]) => budget.notBeforeMs > now)
      .map(([policyKey, budget]) => [policyKey, new Date(budget.notBeforeMs).toISOString()]);
    // The UI's one pause indicator: the global cool-down or the longest lockout.
    const pausedUntilMs = Math.max(
      this.globalPauseUntilMs,
      ...[...this.budgets.values()].map((budget) => budget.lockedUntilMs),
    );
    return {
      pausedUntil: pausedUntilMs > now ? new Date(pausedUntilMs).toISOString() : null,
      held: Object.fromEntries(held) as Record<string, string>,
      policies: Object.fromEntries(this.policySnapshots),
    };
  }

  budgetReport(watchedSearchIds: ReadonlySet<string>): RateBudget {
    const aggressiveness = this.aggressiveness();
    const policyKeys = new Set([...REPORTED_POLICIES, ...this.ledger.observedPolicies()]);
    return {
      policies: [...policyKeys].map((policyKey) =>
        this.ledger.usage(
          policyKey,
          aggressiveness,
          this.budgets.get(policyKey)?.lockedUntilMs ?? 0,
        ),
      ),
      ...this.attribution.report(watchedSearchIds),
    };
  }

  /**
   * Fraction of a policy's TIGHTEST bucket still free (0..1) — read-only, for
   * budget-aware callers like the price checker (#37) and deal-watch (plan 41)
   * that must yield to detection. Computed against our EFFECTIVE ceiling (GGG's
   * cap scaled by the aggressiveness setting, D-dw-19), NOT GGG's raw cap, so
   * the reserves (D-dw-18) mean "keep X% of what we're willing to use free".
   * 1 with no observed headers yet (nothing spent), 0 while paused or locked.
   * Never changes throttle behaviour — status only.
   */
  headroom(policyKey: string): number {
    const lockedUntilMs = this.budgets.get(policyKey)?.lockedUntilMs ?? 0;
    if (Math.max(this.globalPauseUntilMs, lockedUntilMs) > Date.now()) return 0;
    const snapshot = this.policySnapshots.get(policyKey);
    if (!snapshot) return 1;
    const aggressiveness = this.aggressiveness();
    let tightest = 1;
    for (let index = 0; index < snapshot.rules.length; index += 1) {
      const rule = snapshot.rules[index];
      const state = snapshot.states[index];
      if (!rule || !state || rule.maxHits <= 0) continue;
      // Continuous (unrounded) effective ceiling for a smooth fraction; the
      // discrete hold decision uses the integer effectiveCap() separately.
      const effectiveCeiling = (rule.maxHits * aggressiveness) / 100;
      const free = Math.max(0, Math.min(1, (effectiveCeiling - state.maxHits) / effectiveCeiling));
      tightest = Math.min(tightest, free);
    }
    return tightest;
  }

  /**
   * The tightest headroom across several policies — the shared budget-gate
   * primitive (D-pc-2, reused by deal-watch per plan 41): a feature that
   * spends one slot from EACH listed policy (a price check or a baseline
   * refresh does search + fetch) must reserve against the most constrained
   * of them. 1 for an empty key list / all-unobserved policies; 0 while
   * globally paused (inherited from headroom()). Status only — never throttles.
   */
  minHeadroom(policyKeys: readonly string[]): number {
    let tightest = 1;
    for (const policyKey of policyKeys) {
      tightest = Math.min(tightest, this.headroom(policyKey));
    }
    return tightest;
  }
}

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, durationMs));
}
