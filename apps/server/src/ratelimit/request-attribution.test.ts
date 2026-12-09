import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTRIBUTED_SENDS, RequestAttribution } from './request-attribution.js';

const watched = new Set(['alpha', 'beta']);

describe('RequestAttribution', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-09T12:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts per search and keeps the rest as other', () => {
    const attribution = new RequestAttribution();
    attribution.note('search', 'alpha');
    attribution.note('fetch', 'alpha');
    attribution.note('fetch', 'beta');
    attribution.note('search', null);
    attribution.note('fetch', 'not-watched');
    attribution.note('whisper', 'alpha');

    const { searches, other } = attribution.report(watched);
    expect(searches.map((entry) => [entry.searchId, entry.lastHour])).toEqual([
      ['alpha', { search: 1, fetch: 1 }],
      ['beta', { search: 0, fetch: 1 }],
    ]);
    expect(other.lastHour).toEqual({ search: 1, fetch: 1 });
  });

  it('moves a request out of the 5 minutes, then out of the hour', () => {
    const attribution = new RequestAttribution();
    attribution.note('fetch', 'alpha');
    vi.advanceTimersByTime(5 * 60_000);
    expect(attribution.report(watched).searches[0]).toMatchObject({
      last5Minutes: { search: 0, fetch: 0 },
      lastHour: { search: 0, fetch: 1 },
    });
    vi.advanceTimersByTime(55 * 60_000);
    expect(attribution.report(watched).searches).toEqual([]);
  });

  it('holds a bounded number of requests', () => {
    const attribution = new RequestAttribution();
    for (let index = 0; index < MAX_ATTRIBUTED_SENDS + 50; index += 1) {
      attribution.note('fetch', 'alpha');
    }
    expect(attribution.report(watched).searches[0]?.lastHour.fetch).toBe(MAX_ATTRIBUTED_SENDS);
  });
});
