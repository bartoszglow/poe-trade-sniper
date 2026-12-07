import { gunzipSync } from 'node:zlib';

/** base64url of the gzipped query — `H4sI` is the gzip magic (api-notes.md). */
const SELF_CONTAINED_ID = /^H4sI[A-Za-z0-9_-]+$/;
/** Ids can be pasted by hand: cap the inflated size. */
const MAX_QUERY_BYTES = 256 * 1024;

export function isSelfContainedSearchId(searchId: string): boolean {
  return SELF_CONTAINED_ID.test(searchId);
}

/** The query carried by the id, or null when the payload is not a query object. */
export function decodeSelfContainedSearchId(searchId: string): Record<string, unknown> | null {
  try {
    const compressed = Buffer.from(searchId, 'base64url');
    const text = gunzipSync(compressed, { maxOutputLength: MAX_QUERY_BYTES }).toString('utf8');
    const query: unknown = JSON.parse(text);
    return typeof query === 'object' && query !== null && !Array.isArray(query)
      ? (query as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
