import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_LOG_FILE, FileLogger } from './file-logger.js';

describe('FileLogger', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'file-logger-'));
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  it('keeps warnings on disk without tokens, and leaves debug off disk', () => {
    const logger = new FileLogger(directory, 10_000, 2);
    logger.debug('GET /fetch/quiet');
    logger.warn('fetch eyJabc.eyJdef.sig failed', 'TradeApiClient');
    const text = readFileSync(join(directory, APP_LOG_FILE), 'utf8');
    expect(text).toContain('WARN fetch <token> failed TradeApiClient');
    expect(text).not.toContain('quiet');
  });

  it('rotates and keeps only the asked number of old files', () => {
    const logger = new FileLogger(directory, 50, 2);
    for (let index = 0; index < 10; index += 1) logger.log('x'.repeat(60));
    expect(readdirSync(directory).sort()).toEqual(['app.log', 'app.log.1', 'app.log.2']);
  });
});
