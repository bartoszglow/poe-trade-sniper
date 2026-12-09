import { loadConfig } from '../config/env.js';
import { describe, expect, it, vi } from 'vitest';
import type { Listing } from '@poe-sniper/shared';
import type { EngineCallbacks, EngineContext } from './detection-engine.js';
import {
  parseLiveMessage,
  reconnectDelayForClose,
  reconnectDelayFromLadder,
} from './live-message.js';
import { PollEngine, type PollTradeApi } from './poll-engine.js';
import { calmProfile } from './poll-profile.js';

const CONTEXT: EngineContext = {
  search: { realm: 'poe2', league: 'Standard', searchId: 's1' },
  query: { q: 1 },
  correlationId: 'cid',
};

const CONFIG = {
  MAX_FRESH_IDS_PER_TICK: 3,
  SEEN_IDS_CAP: 5,
  POLL_LISTING_AGE_SLACK_MS: 60_000,
};

function listingFor(listingId: string): Listing {
  return {
    listingId,
    searchId: 's1',
    itemName: 'Item',
    price: null,
    seller: null,
    hideoutToken: null,
    item: null,
    detectedAt: '2026-06-12T10:00:00.000Z',
  };
}

function fetched(listings: Listing[], unfetched: string[] = [], rejected: string[] = []) {
  return { listings, unfetched, rejected };
}

function createEngine(idsPerTick: string[][]) {
  let tickIndex = -1;
  const tradeApi: PollTradeApi = {
    executeSearch: vi.fn(() => {
      tickIndex += 1;
      return Promise.resolve({
        ids: idsPerTick[Math.min(tickIndex, idsPerTick.length - 1)] ?? [],
        total: 0,
        rateLimited: false,
      });
    }),
    fetchListings: vi.fn((_search, ids: string[]) =>
      Promise.resolve(fetched(ids.map((listingId) => listingFor(listingId)))),
    ),
  };
  const onListings = vi.fn();
  const onStatus = vi.fn();
  const onDropped = vi.fn();
  const callbacks: EngineCallbacks = { onListings, onStatus, onDropped };
  const engine = new PollEngine(CONFIG, tradeApi);
  engine.start(CONTEXT, callbacks);
  return { engine, tradeApi, onListings, onStatus, onDropped };
}

describe('PollEngine', () => {
  it('ignores an unseen id whose listing predates the baseline', async () => {
    const { engine, tradeApi, onListings } = createEngine([['a'], ['old', 'new', 'a']]);
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    vi.mocked(tradeApi.fetchListings).mockResolvedValue(
      fetched([
        { ...listingFor('old'), listedAt: hourAgo },
        { ...listingFor('new'), listedAt: new Date().toISOString() },
      ]),
    );
    await engine.tick();
    await engine.tick();
    const emitted = onListings.mock.calls[0]?.[0] as Listing[];
    expect(emitted.map((listing) => listing.listingId)).toEqual(['new']);
  });

  it('marks the first round as baseline without fetching', async () => {
    const { engine, tradeApi, onListings } = createEngine([['a', 'b']]);
    await engine.tick();
    expect(onListings).not.toHaveBeenCalled();
    expect(tradeApi.fetchListings).not.toHaveBeenCalled();
  });

  it('emits only ids unseen since the previous rounds', async () => {
    const { engine, onListings } = createEngine([
      ['a', 'b'],
      ['c', 'a', 'b'],
    ]);
    await engine.tick();
    await engine.tick();
    expect(onListings).toHaveBeenCalledTimes(1);
    const emitted = onListings.mock.calls[0]?.[0] as Listing[];
    expect(emitted.map((listing) => listing.listingId)).toEqual(['c']);
  });

  it('caps a broad-search burst at MAX_FRESH_IDS_PER_TICK', async () => {
    const { engine, onListings } = createEngine([[], ['n1', 'n2', 'n3', 'n4', 'n5']]);
    await engine.tick();
    await engine.tick();
    const emitted = onListings.mock.calls[0]?.[0] as Listing[];
    expect(emitted).toHaveLength(3);
  });

  it('picks up the ids over the cap on the next tick', async () => {
    const burst = ['n1', 'n2', 'n3', 'n4', 'n5'];
    const { engine, tradeApi } = createEngine([[], burst, burst]);
    await engine.tick();
    await engine.tick();
    await engine.tick();
    expect(vi.mocked(tradeApi.fetchListings).mock.calls[1]?.[1]).toEqual(['n4', 'n5']);
  });

  it('retries unfetched ids and reports rejected ones as dropped', async () => {
    const { engine, tradeApi, onDropped } = createEngine([[], ['a', 'b'], ['a', 'b']]);
    vi.mocked(tradeApi.fetchListings).mockResolvedValueOnce(fetched([], ['a'], ['b']));
    await engine.tick();
    await engine.tick();
    await engine.tick();
    expect(vi.mocked(tradeApi.fetchListings).mock.calls[1]?.[1]).toEqual(['a']);
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('keeps ids unseen when the fetch throws', async () => {
    const { engine, tradeApi, onListings } = createEngine([[], ['a'], ['a']]);
    vi.mocked(tradeApi.fetchListings).mockRejectedValueOnce(new Error('boom'));
    await engine.tick();
    await expect(engine.tick()).rejects.toThrow('boom');
    await engine.tick();
    expect(onListings).toHaveBeenCalledTimes(1);
  });

  it('covering a lost socket, reports what was listed since it went (#11)', async () => {
    const { engine, tradeApi, onListings } = createEngine([['gap', 'old']]);
    engine.start(
      { ...CONTEXT, coverSinceMs: Date.now() },
      {
        onListings,
        onStatus: vi.fn(),
        onDropped: vi.fn(),
      },
    );
    vi.mocked(tradeApi.fetchListings).mockResolvedValue(
      fetched([
        { ...listingFor('gap'), listedAt: new Date().toISOString() },
        { ...listingFor('old'), listedAt: new Date(Date.now() - 3_600_000).toISOString() },
      ]),
    );
    await engine.tick();
    const emitted = onListings.mock.calls[0]?.[0] as Listing[];
    expect(emitted.map((listing) => listing.listingId)).toEqual(['gap']);
  });

  it('counts put-off ids that leave the page before their turn (#11)', async () => {
    const { engine, onDropped } = createEngine([[], ['a', 'b', 'c', 'd', 'e'], ['x', 'a']]);
    await engine.tick();
    await engine.tick();
    await engine.tick();
    expect(onDropped).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('reports degraded and skips the round on a 429', async () => {
    const tradeApi: PollTradeApi = {
      executeSearch: vi.fn(() => Promise.resolve({ ids: [], total: 0, rateLimited: true })),
      fetchListings: vi.fn(),
    };
    const onStatus = vi.fn();
    const engine = new PollEngine(CONFIG, tradeApi);
    engine.start(CONTEXT, { onListings: vi.fn(), onStatus, onDropped: vi.fn() });
    await engine.tick();
    expect(onStatus).toHaveBeenCalledWith('degraded', expect.stringContaining('rate-limited'));
    expect(tradeApi.fetchListings).not.toHaveBeenCalled();
  });

  it('does nothing after stop()', async () => {
    const { engine, tradeApi } = createEngine([['a']]);
    engine.stop();
    await engine.tick();
    expect(tradeApi.executeSearch).not.toHaveBeenCalled();
  });
});

describe('PollEngine with the calm profile', () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `id${index}`);

  function calmSetup(seenIds: Set<string>, results: string[]) {
    const waitForCalmTurn = vi.fn(() => Promise.resolve());
    const executeSearch = vi.fn(() =>
      Promise.resolve({ ids: results, total: results.length, rateLimited: false }),
    );
    const fetchListings = vi.fn((_search: unknown, wanted: string[]) =>
      Promise.resolve({
        listings: wanted.map((listingId) => ({
          listingId,
          listedAt: '2020-01-01T00:00:00Z',
        })) as unknown as Listing[],
        unfetched: [],
        rejected: [],
      }),
    );
    const config = loadConfig({});
    const engine = new PollEngine(
      config,
      { executeSearch, fetchListings },
      calmProfile(config, { waitForCalmTurn }),
    );
    const onListings = vi.fn();
    const context = {
      search: { realm: 'poe2', league: 'Standard', searchId: 's1' },
      query: { stats: [] },
      correlationId: 'cid',
      seenIds,
    };
    engine.start(context, { onListings, onStatus: vi.fn(), onDropped: vi.fn() });
    return { engine, executeSearch, fetchListings, onListings, waitForCalmTurn, context };
  }

  it('asks cheapest first and watches only the ten cheapest, from the first round on', async () => {
    const { engine, executeSearch, fetchListings, onListings, waitForCalmTurn } = calmSetup(
      new Set(['id0']),
      ids(25),
    );

    await engine.tick();

    expect(executeSearch).toHaveBeenCalledWith(expect.anything(), { stats: [] }, 'cid', {
      price: 'asc',
    });
    expect(fetchListings.mock.calls.map((call) => call[1])).toEqual([ids(25).slice(1, 10)]);
    expect(onListings.mock.calls[0]![0]).toHaveLength(9);
    expect(waitForCalmTurn.mock.calls).toEqual([['search'], ['fetch']]);

    // Nothing new among the cheapest: the dearer ones are never fetched.
    await engine.tick();
    expect(fetchListings).toHaveBeenCalledTimes(1);
  });

  it('never fetches a seen id again, also after a restart with the same set', async () => {
    const seen = new Set<string>();
    const { engine, fetchListings, context } = calmSetup(seen, ids(3));

    await engine.tick();
    await engine.tick();
    engine.stop();
    engine.start(context, { onListings: vi.fn(), onStatus: vi.fn(), onDropped: vi.fn() });
    await engine.tick();

    expect(fetchListings).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when stopped while waiting for its turn', async () => {
    const { engine, executeSearch, waitForCalmTurn } = calmSetup(new Set(), ids(3));
    waitForCalmTurn.mockImplementationOnce(() => {
      engine.stop();
      return Promise.resolve();
    });

    await engine.tick();

    expect(executeSearch).not.toHaveBeenCalled();
  });
});

describe('parseLiveMessage', () => {
  it('extracts ids from the {new: [...]} frame', () => {
    expect(parseLiveMessage('{"new":["a","b"]}')).toEqual({ keys: ['a', 'b'], count: 2 });
  });

  it('returns the PoE2 {result: "<token>"} fetch token verbatim', () => {
    expect(parseLiveMessage('{"result":"eyJ0eXA.eyJpc3M.sig"}')).toEqual({
      keys: ['eyJ0eXA.eyJpc3M.sig'],
      count: null,
    });
    expect(parseLiveMessage('{"count":3,"result":"eyJ0eXA.eyJpc3M.sig"}')).toEqual({
      keys: ['eyJ0eXA.eyJpc3M.sig'],
      count: 3,
    });
  });

  it('ignores keepalives, junk, the auth ack and empty frames', () => {
    expect(parseLiveMessage('ping')).toBeNull();
    expect(parseLiveMessage('{"auth":true}')).toBeNull();
    expect(parseLiveMessage('{"new":[]}')).toBeNull();
    expect(parseLiveMessage('{"result":""}')).toBeNull();
  });
});

describe('reconnectDelayForClose', () => {
  const ladder = [1_000, 5_000, 20_000, 60_000];
  const RATE_LIMIT_BACKOFF = 300_000;

  it('1013 (Try Again Later) waits the dedicated rate-limit backoff, not the ladder', () => {
    expect(reconnectDelayForClose(1013, ladder, 0, RATE_LIMIT_BACKOFF)).toBe(300_000);
    // Independent of the attempt index — it's a fixed cool-off, not a ladder climb.
    expect(reconnectDelayForClose(1013, ladder, 3, RATE_LIMIT_BACKOFF)).toBe(300_000);
  });

  it('other codes follow the ladder (rate-limit backoff ignored)', () => {
    expect(reconnectDelayForClose(1006, ladder, 0, RATE_LIMIT_BACKOFF)).toBe(1_000);
    expect(reconnectDelayForClose(1006, ladder, 2, RATE_LIMIT_BACKOFF)).toBe(20_000);
  });
});

describe('reconnectDelayFromLadder', () => {
  const ladder = [1_000, 5_000, 20_000, 60_000];

  it('climbs the ladder per consecutive failure', () => {
    expect(reconnectDelayFromLadder(ladder, 0)).toBe(1_000);
    expect(reconnectDelayFromLadder(ladder, 1)).toBe(5_000);
    expect(reconnectDelayFromLadder(ladder, 3)).toBe(60_000);
  });

  it('stays on the last rung past the ladder end', () => {
    expect(reconnectDelayFromLadder(ladder, 99)).toBe(60_000);
  });
});
