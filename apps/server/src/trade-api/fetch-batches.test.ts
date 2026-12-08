import { describe, expect, it } from 'vitest';
import { splitIntoFetchBatches } from './fetch-batches.js';

describe('splitIntoFetchBatches', () => {
  it('puts every live token in its own call', () => {
    expect(splitIntoFetchBatches(['h.p.s', 'h.q.s'], 10)).toEqual([['h.p.s'], ['h.q.s']]);
  });

  it('joins plain ids up to the limit', () => {
    expect(splitIntoFetchBatches(['a', 'b', 'c'], 2)).toEqual([['a', 'b'], ['c']]);
  });

  it('keeps the order when ids and tokens are mixed', () => {
    expect(splitIntoFetchBatches(['a', 'h.p.s', 'b'], 10)).toEqual([['a'], ['h.p.s'], ['b']]);
  });

  it('returns nothing for no keys', () => {
    expect(splitIntoFetchBatches([], 10)).toEqual([]);
  });
});
