import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  decodeSelfContainedSearchId,
  isSelfContainedSearchId,
} from './self-contained-search-id.js';

const encode = (text: string) => gzipSync(text).toString('base64url');

describe('self-contained search id', () => {
  it('round-trips the query it carries', () => {
    const query = { type: 'Sapphire Ring', status: { option: 'securable' } };
    const searchId = encode(JSON.stringify(query));

    expect(isSelfContainedSearchId(searchId)).toBe(true);
    expect(decodeSelfContainedSearchId(searchId)).toEqual(query);
  });

  it('does not claim a short slug', () => {
    expect(isSelfContainedSearchId('3ZPmDyGs5')).toBe(false);
  });

  it.each([
    ['a truncated payload', 'H4sIAAAA'],
    ['a non-object payload', encode('[1]')],
    ['an oversized payload', encode(JSON.stringify({ type: 'a'.repeat(300 * 1024) }))],
  ])('returns null for %s', (_name, searchId) => {
    expect(decodeSelfContainedSearchId(searchId)).toBeNull();
  });
});
