import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RateBudget } from '@poe-sniper/shared';
import { I18nContext, interpolate, type I18nValue } from '../i18n/i18n';
import { EN } from '../i18n/messages';
import { RateBudgetMeter } from './RateBudgetMeter';

const i18n: I18nValue = {
  language: 'en',
  setLanguage: () => {},
  t: (key, vars) => interpolate(EN[key], vars),
  tn: (key) => key,
};

const noUsage = { last5Minutes: { search: 0, fetch: 0 }, lastHour: { search: 0, fetch: 0 } };

function render(budget: RateBudget): string {
  const meter = createElement(RateBudgetMeter, { budget, searches: [], onUpdate: async () => {} });
  return renderToStaticMarkup(createElement(I18nContext.Provider, { value: i18n }, meter));
}

describe('RateBudgetMeter, collapsed', () => {
  it('shows search and fetch only, and tells "not measured" from zero', () => {
    const markup = render({
      policies: [
        { policy: 'search', observedAt: null, lockedUntil: null, windows: [] },
        {
          policy: 'fetch',
          observedAt: new Date(Date.now() - 120_000).toISOString(),
          lockedUntil: new Date(Date.now() + 90_000).toISOString(),
          windows: [{ periodSeconds: 300, limit: 100, ceiling: 85, used: 0 }],
        },
        { policy: 'exchange', observedAt: null, lockedUntil: null, windows: [] },
      ],
      searches: [],
      other: noUsage,
    });

    expect(markup).toContain('not measured yet');
    expect(markup).toContain('0/100');
    expect(markup).toContain('last reported 2m ago');
    expect(markup).toContain('locked 1:30');
    expect(markup).not.toContain('Exchange');
  });
});
