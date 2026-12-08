/**
 * How listing keys may share one `/api/trade2/fetch/<keys>` call.
 *
 * Search results give plain listing ids, which are comma-joined (up to the
 * endpoint's limit). The live socket gives signed tokens (JWT), and GGG answers
 * HTTP 400 to two or more of them in one URL (api-notes 2026-12-08), so a token
 * always travels alone. Order is preserved.
 */
export function splitIntoFetchBatches(keys: readonly string[], maxIdsPerCall: number): string[][] {
  const batches: string[][] = [];
  let openIdBatch: string[] | null = null;
  for (const key of keys) {
    if (isLiveFetchToken(key)) {
      batches.push([key]);
      openIdBatch = null;
    } else if (openIdBatch && openIdBatch.length < maxIdsPerCall) {
      openIdBatch.push(key);
    } else {
      openIdBatch = [key];
      batches.push(openIdBatch);
    }
  }
  return batches;
}

/** A JWT has dot-separated segments; listing ids are plain hex. */
function isLiveFetchToken(key: string): boolean {
  return key.includes('.');
}
