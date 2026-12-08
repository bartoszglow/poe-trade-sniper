/**
 * Parsing for GGG's dynamic rate-limit headers. Format (observed 2026-06-11,
 * see docs/integration/api-notes.md):
 *
 *   X-Rate-Limit-Policy: trade-search-request-limit
 *   X-Rate-Limit-Rules:  Ip
 *   X-Rate-Limit-Ip:        8:10:60,15:60:120,60:300:1800   (max:period:restriction)
 *   X-Rate-Limit-Ip-State:  1:10:0,3:60:0,10:300:0          (hits:period:restricted)
 *
 * Values change server-side — never hardcode them.
 */

export interface RateLimitRule {
  maxHits: number;
  periodSeconds: number;
  restrictionSeconds: number;
}

export interface RateLimitSnapshot {
  policyName: string | null;
  rules: RateLimitRule[];
  /** Current usage in the same triplet shape (hits:period:restrictedSeconds). */
  states: RateLimitRule[];
}

export function parseRuleTriplets(headerValue: string): RateLimitRule[] {
  return headerValue
    .split(',')
    .map((triplet) => triplet.trim())
    .filter(Boolean)
    .map((triplet) => {
      const [maxHits, periodSeconds, restrictionSeconds] = triplet.split(':').map(Number);
      return {
        maxHits: maxHits ?? 0,
        periodSeconds: periodSeconds ?? 0,
        restrictionSeconds: restrictionSeconds ?? 0,
      };
    })
    .filter((rule) => Number.isFinite(rule.maxHits) && rule.periodSeconds > 0);
}

/** Reads a fetch Response's headers into a snapshot (null-safe on absence). */
export function parseRateLimitHeaders(headers: Headers): RateLimitSnapshot | null {
  const ruleNamesHeader = headers.get('x-rate-limit-rules');
  if (!ruleNamesHeader) return null;

  const rules: RateLimitRule[] = [];
  const states: RateLimitRule[] = [];
  for (const ruleName of ruleNamesHeader.split(',').map((name) => name.trim())) {
    const ruleHeader = headers.get(`x-rate-limit-${ruleName.toLowerCase()}`);
    const stateHeader = headers.get(`x-rate-limit-${ruleName.toLowerCase()}-state`);
    if (ruleHeader) rules.push(...parseRuleTriplets(ruleHeader));
    if (stateHeader) states.push(...parseRuleTriplets(stateHeader));
  }

  return {
    policyName: headers.get('x-rate-limit-policy'),
    rules,
    states,
  };
}

/**
 * The number of hits we allow ourselves in a bucket = GGG's advertised cap
 * scaled by the aggressiveness setting (D-dw-19), integer for the discrete
 * hold decision. At 100 = the full cap; below leaves margin; above (risk zone)
 * exceeds the cap so the hold never fires and GGG's 429 is the only brake.
 * FLOOR (not round) so a sub-100 setting always leaves ≥1 hit of margin even on
 * a tight bucket — round(3×0.85)=3 would give the Account 3-cap zero margin at
 * the default, less conservative than the retired cap−1 rule (review S3).
 * Floored at 1 so a tiny cap is never zeroed.
 */
export function effectiveCap(ruleMaxHits: number, aggressivenessPercent: number): number {
  return Math.max(1, Math.floor((ruleMaxHits * aggressivenessPercent) / 100));
}

export interface RateLimitPace {
  /** Gap to leave before the next request under this policy. */
  waitMs: number;
  /** The part of it that applies between every two requests (not a one-off lockout). */
  spreadMs: number;
  /** The bucket that asks for it. */
  rule: RateLimitRule;
}

/**
 * The slowest pace any bucket asks for, or null while all of them have room.
 * A bucket at our effective ceiling spreads what is left under GGG's own cap
 * over one period, so the cap cannot be passed however GGG counts the window.
 * A restriction GGG reports as running is waited out. Every bucket is checked:
 * a short one clearing says nothing about a long one.
 */
export function paceFor(
  snapshot: RateLimitSnapshot,
  aggressivenessPercent: number,
): RateLimitPace | null {
  let waitMs = 0;
  let spreadMs = 0;
  let slowestRule: RateLimitRule | null = null;
  for (let index = 0; index < snapshot.states.length; index += 1) {
    const state = snapshot.states[index];
    const rule = snapshot.rules[index];
    if (!state || !rule) continue;
    let spread = 0;
    if (state.maxHits >= effectiveCap(rule.maxHits, aggressivenessPercent)) {
      const remaining = Math.max(1, rule.maxHits - state.maxHits);
      spread = Math.ceil((rule.periodSeconds * 1000) / remaining);
    }
    const wait = Math.max(spread, state.restrictionSeconds * 1000);
    spreadMs = Math.max(spreadMs, spread);
    if (wait > waitMs) {
      waitMs = wait;
      slowestRule = rule;
    }
  }
  const slowest = slowestRule === null ? null : { waitMs, spreadMs, rule: slowestRule };
  return slowest;
}
