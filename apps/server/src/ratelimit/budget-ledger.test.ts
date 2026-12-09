import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetLedger } from './budget-ledger.js';
import type { RateLimitSnapshot } from './rate-limit-headers.js';

const snapshot = (short: number, long: number, restricted = 0): RateLimitSnapshot => ({
  policyName: 'trade-fetch-request-limit',
  rules: [
    { maxHits: 100, periodSeconds: 300, restrictionSeconds: 600 },
    { maxHits: 1000, periodSeconds: 10_800, restrictionSeconds: 3600 },
  ],
  states: [
    { maxHits: short, periodSeconds: 300, restrictionSeconds: restricted },
    { maxHits: long, periodSeconds: 10_800, restrictionSeconds: 0 },
  ],
});

const used = (ledger: BudgetLedger): number[] =>
  ledger.usage('fetch', 100, 0).windows.map((window) => window.used);

describe('BudgetLedger', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-09T12:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is not measured, rather than zero, until GGG has stated a count', () => {
    const ledger = new BudgetLedger();
    ledger.noteSend('fetch');
    expect(ledger.usage('fetch', 100, 0)).toEqual({
      policy: 'fetch',
      observedAt: null,
      lockedUntil: null,
      windows: [],
    });
  });

  it('gives the limit and the ceiling under the aggressiveness', () => {
    const ledger = new BudgetLedger();
    ledger.noteObservation('fetch', snapshot(5, 50), ledger.noteSend('fetch'));
    expect(ledger.usage('fetch', 70, 0).windows[0]).toEqual({
      periodSeconds: 300,
      limit: 100,
      ceiling: 70,
      used: 5,
    });
  });

  it('adds the sends no response covers yet', () => {
    const ledger = new BudgetLedger();
    const answered = ledger.noteSend('fetch');
    ledger.noteSend('fetch');
    ledger.noteObservation('fetch', snapshot(5, 50), answered);
    ledger.noteSend('fetch');
    expect(used(ledger)).toEqual([7, 52]);
  });

  it('drops each figure once it is older than its own window', () => {
    const ledger = new BudgetLedger();
    ledger.noteObservation('fetch', snapshot(5, 50), ledger.noteSend('fetch'));
    ledger.noteSend('fetch');
    vi.advanceTimersByTime(299_000);
    expect(used(ledger)).toEqual([6, 51]);
    vi.advanceTimersByTime(1_000);
    expect(used(ledger)).toEqual([0, 51]);
    vi.advanceTimersByTime(10_800_000);
    expect(used(ledger)).toEqual([0, 0]);
  });

  it('keeps the newer count when an earlier send is answered late', () => {
    const ledger = new BudgetLedger();
    const first = ledger.noteSend('fetch');
    const second = ledger.noteSend('fetch');
    ledger.noteObservation('fetch', snapshot(9, 90), second);
    ledger.noteObservation('fetch', snapshot(8, 89), first);
    expect(used(ledger)).toEqual([9, 90]);
  });

  it('shows a lockout from the governor or from a running restriction', () => {
    const ledger = new BudgetLedger();
    ledger.noteObservation('fetch', snapshot(100, 100, 600), ledger.noteSend('fetch'));
    expect(ledger.usage('fetch', 100, 0).lockedUntil).toBe('2026-12-09T12:10:00.000Z');
    expect(ledger.usage('fetch', 100, Date.now() + 900_000).lockedUntil).toBe(
      '2026-12-09T12:15:00.000Z',
    );
    vi.advanceTimersByTime(600_000);
    expect(ledger.usage('fetch', 100, 0).lockedUntil).toBeNull();
  });
});
