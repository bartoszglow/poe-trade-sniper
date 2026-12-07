import { HttpStatus } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { NoSessionError, type TradeApiClient } from '../trade-api/trade-api.client.js';
import { QuerySearchService } from './query-search.service.js';
import type { SearchManager } from './search-manager.js';

const REQUEST = { query: { type: 'Daggerfoot Shoes' }, league: 'Standard', label: 'boots' };

function build(createSearch: ReturnType<typeof vi.fn>) {
  const add = vi.fn().mockResolvedValue({ id: 'abc' });
  const service = new QuerySearchService(
    { createSearch } as unknown as TradeApiClient,
    { add } as unknown as SearchManager,
  );
  return { service, add };
}

describe('QuerySearchService', () => {
  it('watches the minted id with auto-travel and Buy off', async () => {
    const createSearch = vi.fn().mockResolvedValue({ id: 'abc', total: 3, rateLimited: false });
    const { service, add } = build(createSearch);

    await service.createAndWatch(REQUEST);

    expect(createSearch.mock.calls[0]!.slice(0, 3)).toEqual([
      'poe2',
      'Standard',
      { query: REQUEST.query, sort: { price: 'asc' } },
    ]);
    expect(add).toHaveBeenCalledWith('abc', {
      league: 'Standard',
      label: 'boots',
      autoTravel: false,
      autoBuy: false,
      purchaseMode: null,
    });
  });

  it.each([
    ['rate limit', { id: null, total: 0, rateLimited: true }, HttpStatus.TOO_MANY_REQUESTS],
    ['missing id', { id: null, total: 0, rateLimited: false }, HttpStatus.BAD_GATEWAY],
  ])('adds nothing on a %s', async (_name, outcome, status) => {
    const { service, add } = build(vi.fn().mockResolvedValue(outcome));

    await expect(service.createAndWatch(REQUEST)).rejects.toMatchObject({ status });
    expect(add).not.toHaveBeenCalled();
  });

  it('reports a missing session as a bad request', async () => {
    const { service } = build(vi.fn().mockRejectedValue(new NoSessionError()));

    await expect(service.createAndWatch(REQUEST)).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });
  });
});
