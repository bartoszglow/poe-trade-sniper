import { describe, expect, it, vi } from 'vitest';
import { GuardTrippedError, type TradeApiClient } from '../trade-api/trade-api.client.js';
import { ListingsController } from './listings.controller.js';

const ENTRY = {
  id: 'a',
  item: { name: '', typeLine: 'Vaal Orb', stackSize: 100 },
  listing: { stash: { name: '$$$', x: 1, y: 2 }, indexed: '2026-12-08T00:00:00Z' },
};

function createController(result: { entries: unknown[]; total: number; rateLimited: boolean }) {
  const searchAndFetch = vi.fn().mockResolvedValue(result);
  const controller = new ListingsController({ searchAndFetch } as unknown as TradeApiClient);
  return { controller, searchAndFetch };
}

describe('ListingsController', () => {
  it('returns stack size and tab of each listing, read once and deferrably', async () => {
    const { controller, searchAndFetch } = createController({
      entries: [ENTRY],
      total: 1,
      rateLimited: false,
    });
    const answer = await controller.read({ query: { x: 1 }, league: 'Standard', order: 'oldest' });

    expect(answer.listings).toEqual([
      {
        id: 'a',
        name: '',
        typeLine: 'Vaal Orb',
        stackSize: 100,
        tab: '$$$',
        x: 1,
        y: 2,
        price: null,
        indexedAt: '2026-12-08T00:00:00Z',
        item: answer.listings[0]?.item,
      },
    ]);
    expect(answer.listings[0]?.item).not.toBeNull();
    expect(searchAndFetch.mock.calls[0]?.[1]).toMatchObject({
      query: { query: { x: 1 }, sort: { indexed: 'asc' } },
      deferrable: true,
      known: [],
    });
  });

  it('drops listings sold meanwhile and rejects a read that brought nothing else', async () => {
    const some = createController({ entries: [null, ENTRY], total: 2, rateLimited: false });
    const answer = await some.controller.read({ query: {}, league: 'Standard' });
    expect(answer.listings.map((row) => row.id)).toEqual(['a']);

    const none = createController({ entries: [null], total: 1, rateLimited: false });
    const rejected = none.controller.read({ query: {}, league: 'Standard' });
    await expect(rejected).rejects.toThrow('no listing');
  });

  it('tells a tripped guard apart from a rate limit', async () => {
    const searchAndFetch = vi.fn().mockRejectedValue(new GuardTrippedError());
    const controller = new ListingsController({ searchAndFetch } as unknown as TradeApiClient);
    const rejected = controller.read({ query: {}, league: 'Standard' });
    await expect(rejected).rejects.toMatchObject({ status: 503 });
  });

  it('says when the trade site limits', async () => {
    const { controller } = createController({ entries: [], total: 0, rateLimited: true });
    await expect(controller.read({ query: {}, league: 'Standard' })).rejects.toThrow('rate limit');
  });
});
