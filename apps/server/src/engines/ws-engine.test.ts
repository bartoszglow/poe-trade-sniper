import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/env.js';
import type { TradeSearchRef } from '../trade-api/trade-api.client.js';
import type { EngineCallbacks, EngineContext } from './detection-engine.js';
import { WsEngine } from './ws-engine.js';

const SEARCH: TradeSearchRef = { realm: 'poe2', league: 'Standard', searchId: 's1' };
const NOTHING = { listings: [], unfetched: [], rejected: [] };
const frame = (jwt: string): string => JSON.stringify({ result: jwt });

/** Reach the private frame handler without opening a real socket — start() would connect
 *  to live GGG (hard rule #8). This tests the burst-coalescing logic in isolation. */
interface WsEngineInternals {
  context: EngineContext;
  callbacks: EngineCallbacks;
  handleMessage(text: string): void;
}

describe('WsEngine bursts', () => {
  it('fires the first token at once, then queued tokens one per call, newest first', async () => {
    const config = loadConfig({});
    const fetchCalls: string[][] = [];
    let releaseFirst: () => void = () => {};
    const firstFetchGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fetchListings = vi.fn(async (_search: TradeSearchRef, ids: string[]) => {
      fetchCalls.push([...ids]);
      // Hold the FIRST fetch open so the next frames arrive mid-flight and must queue.
      if (fetchCalls.length === 1) await firstFetchGate;
      return NOTHING;
    });

    const engine = new WsEngine(
      config,
      { fetchListings },
      () => null,
      { allowWsConnect: () => true, wsConnectDelayMs: () => 0, hasHttpHeadroom: () => true },
      { record: vi.fn() },
    );
    const internal = engine as unknown as WsEngineInternals;
    internal.context = { search: SEARCH, query: {}, correlationId: 'cid' };
    internal.callbacks = { onListings: vi.fn(), onStatus: vi.fn(), onDropped: vi.fn() };

    internal.handleMessage(frame('h.a.s')); // first → fetch fires immediately and blocks
    internal.handleMessage(frame('h.b.s')); // arrive while the first fetch is in-flight
    internal.handleMessage(frame('h.c.s'));
    expect(fetchCalls).toEqual([['h.a.s']]);

    releaseFirst();
    // Two tokens in one URL is HTTP 400 and loses both, so they never share a call.
    await vi.waitFor(() => expect(fetchCalls).toEqual([['h.a.s'], ['h.c.s'], ['h.b.s']]));
  });

  it('holds the queue without headroom and retries a failed call behind the rest', async () => {
    const fetchCalls: string[][] = [];
    let headroom = false;
    const fetchListings = vi.fn((_search: TradeSearchRef, ids: string[]) => {
      fetchCalls.push([...ids]);
      return fetchCalls.length === 1
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve(NOTHING);
    });
    const engine = new WsEngine(
      loadConfig({ LIVE_FETCH_HOLD_MS: '10' }),
      { fetchListings },
      () => null,
      { allowWsConnect: () => true, wsConnectDelayMs: () => 0, hasHttpHeadroom: () => headroom },
      { record: vi.fn() },
    );
    const internal = engine as unknown as WsEngineInternals;
    internal.context = { search: SEARCH, query: {}, correlationId: 'cid' };
    internal.callbacks = { onListings: vi.fn(), onStatus: vi.fn(), onDropped: vi.fn() };

    internal.handleMessage(frame('h.a.s'));
    internal.handleMessage(frame('h.b.s'));
    expect(fetchCalls).toEqual([]);

    headroom = true;
    await vi.waitFor(() => expect(fetchCalls).toEqual([['h.b.s'], ['h.a.s'], ['h.b.s']]));
  });

  it('gives up after the last try and reports the loss', async () => {
    const fetchListings = vi.fn((_search: TradeSearchRef, ids: string[]) =>
      Promise.resolve({ listings: [], unfetched: ids, rejected: [] }),
    );
    const engine = new WsEngine(
      loadConfig({ LIVE_FETCH_HOLD_MS: '10', LIVE_FETCH_MAX_ATTEMPTS: '2' }),
      { fetchListings },
      () => null,
      { allowWsConnect: () => true, wsConnectDelayMs: () => 0, hasHttpHeadroom: () => true },
      { record: vi.fn() },
    );
    const internal = engine as unknown as WsEngineInternals;
    const onDropped = vi.fn();
    internal.context = { search: SEARCH, query: {}, correlationId: 'cid' };
    internal.callbacks = { onListings: vi.fn(), onStatus: vi.fn(), onDropped };

    internal.handleMessage(frame('h.a.s'));

    await vi.waitFor(() => expect(onDropped).toHaveBeenCalledExactlyOnceWith(1));
    expect(fetchListings).toHaveBeenCalledTimes(2);
  });
});

describe('WsEngine listing count', () => {
  it('records the frame count and logs it against what the fetch returned', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const record = vi.fn();
    const engine = new WsEngine(
      loadConfig({}),
      { fetchListings: vi.fn(() => Promise.resolve(NOTHING)) },
      () => null,
      { allowWsConnect: () => true, wsConnectDelayMs: () => 0, hasHttpHeadroom: () => true },
      { record },
    );
    const internal = engine as unknown as WsEngineInternals;
    internal.context = { search: SEARCH, query: {}, correlationId: 'cid' };
    internal.callbacks = { onListings: vi.fn(), onStatus: vi.fn(), onDropped: vi.fn() };

    internal.handleMessage(JSON.stringify({ count: 4, result: 'h.a.s' }));

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'ws-frame',
        detail: 'count=4 {"count":4,"result":"h.a.s"}',
      }),
    );
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith('[cid] live fetch: 1 key(s), announced 4, received 0'),
    );
    log.mockRestore();
  });
});

describe('WsEngine connect pacing', () => {
  it('waits when the guard asks it to, without spending a connect or reporting a drop', () => {
    vi.useFakeTimers();
    const allowWsConnect = vi.fn(() => true);
    const wsConnectDelayMs = vi.fn(() => 5_000);
    const engine = new WsEngine(
      loadConfig({}),
      { fetchListings: vi.fn() },
      () => ({ cookies: {}, userAgent: 'ua', capturedAt: '' }),
      { allowWsConnect, wsConnectDelayMs, hasHttpHeadroom: () => true },
      { record: vi.fn() },
    );
    const onStatus = vi.fn();
    engine.start(
      { search: SEARCH, query: {}, correlationId: 'cid' },
      { onListings: vi.fn(), onStatus, onDropped: vi.fn() },
    );

    expect(onStatus).toHaveBeenLastCalledWith('connecting', null);
    vi.advanceTimersByTime(7_000);
    expect(wsConnectDelayMs).toHaveBeenCalledTimes(2);
    expect(allowWsConnect).not.toHaveBeenCalled();
    engine.stop();
    vi.useRealTimers();
  });
});
