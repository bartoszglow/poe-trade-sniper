import { describe, expect, it, vi } from 'vitest';
import { type AppSettings, DEFAULT_APP_SETTINGS } from '@poe-sniper/shared';
import { openDatabase } from '../db/migrate.js';
import type { AppSettingsService } from '../settings/app-settings.service.js';
import { LockoutStore } from './lockout-store.js';
import { RateLimitGovernor } from './rate-limit-governor.js';

function createGovernor(saved: Record<string, number>) {
  const store = { load: () => saved, save: vi.fn() };
  const settings = {
    get: (): AppSettings => ({ ...DEFAULT_APP_SETTINGS }),
  } as unknown as AppSettingsService;
  const governor = new RateLimitGovernor(settings, { RATE_LIMIT_COOLDOWN_MS: 10_000 }, store);
  return { governor, store };
}

describe('LockoutStore', () => {
  it('reads back what was saved, and nothing before that', () => {
    const database = openDatabase(':memory:');
    try {
      const store = new LockoutStore(database);
      expect(store.load()).toEqual({});
      store.save({ fetch: 123 });
      store.save({ fetch: 456 });
      expect(store.load()).toEqual({ fetch: 456 });
    } finally {
      database.$client.close();
    }
  });
});

describe('RateLimitGovernor lockouts across a restart', () => {
  it('keeps holding a policy locked before the restart and forgets expired ones', () => {
    const { governor } = createGovernor({ fetch: Date.now() + 60_000, search: Date.now() - 1 });
    expect(Object.keys(governor.status.held)).toEqual(['fetch']);
    expect(governor.headroom('fetch')).toBe(0);
    expect(governor.headroom('search')).toBe(1);
  });

  it('saves a lockout when a 429 arrives', () => {
    const { governor, store } = createGovernor({});
    governor.noteResponse('fetch', 429, new Headers({ 'retry-after': '300' }));
    const [saved] = store.save.mock.calls.at(-1) as [Record<string, number>];
    expect(saved['fetch']).toBeGreaterThan(Date.now() + 290_000);
  });
});
