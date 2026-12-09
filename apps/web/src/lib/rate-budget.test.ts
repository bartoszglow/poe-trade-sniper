import { describe, expect, it } from 'vitest';
import type { RateWindowUsage } from '@poe-sniper/shared';
import {
  formatCountdown,
  formatPeriod,
  headlineWindows,
  sortByConsumption,
  usageTone,
} from './rate-budget';

const rule = (periodSeconds: number, used = 0): RateWindowUsage => ({
  periodSeconds,
  limit: 120,
  ceiling: 100,
  used,
});

describe('usageTone', () => {
  it('steps at 50% and 80% of the app ceiling', () => {
    expect([49, 50, 79, 80].map((used) => usageTone(rule(300, used)))).toEqual([
      'ok',
      'warn',
      'warn',
      'danger',
    ]);
  });
});

describe('headlineWindows', () => {
  it('picks the window near 5 minutes and the longest', () => {
    const windows = [rule(12), rule(10_800), rule(300)];
    expect(headlineWindows(windows).map((window) => window.periodSeconds)).toEqual([300, 10_800]);
  });

  it('keeps the fuller of two rules on one period', () => {
    expect(headlineWindows([rule(300, 3), rule(300, 40)])).toEqual([rule(300, 40)]);
  });

  it('has nothing to show before a measurement', () => {
    expect(headlineWindows([])).toEqual([]);
  });
});

describe('formatting', () => {
  it('names periods and counts a lockout down', () => {
    expect([10, 300, 10_800].map(formatPeriod)).toEqual(['10 s', '5 min', '3 h']);
    const now = Date.parse('2026-12-09T12:00:00Z');
    expect(formatCountdown('2026-12-09T12:04:05Z', now)).toBe('4:05');
    expect(formatCountdown('2026-12-09T13:02:03Z', now)).toBe('1:02:03');
    expect(formatCountdown('2026-12-09T11:59:00Z', now)).toBeNull();
    expect(formatCountdown(null, now)).toBeNull();
  });
});

describe('sortByConsumption', () => {
  it('ranks by the last 5 minutes, then the hour', () => {
    const entry = (searchId: string, recent: number, hour: number) => ({
      searchId,
      last5Minutes: { search: 0, fetch: recent },
      lastHour: { search: 0, fetch: hour },
    });
    const sorted = sortByConsumption([
      entry('quiet', 0, 5),
      entry('busy', 9, 9),
      entry('earlier', 0, 50),
    ]);
    expect(sorted.map((usage) => usage.searchId)).toEqual(['busy', 'earlier', 'quiet']);
  });
});
