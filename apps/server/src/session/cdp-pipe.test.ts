import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CdpPipe } from './cdp-pipe.js';

describe('CdpPipe', () => {
  it('pairs a reply split across chunks with its request, skipping events', async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const pipe = new CdpPipe(toBrowser, fromBrowser);

    const reply = pipe.send<{ ok: boolean }>('Browser.getVersion', 1_000);
    expect(String(toBrowser.read())).toBe('{"id":1,"method":"Browser.getVersion"}\0');
    fromBrowser.write('{"method":"event"}\0{"id":1,"res');
    fromBrowser.write('ult":{"ok":true}}\0');

    await expect(reply).resolves.toEqual({ ok: true });
  });

  it('rejects on timeout', async () => {
    const pipe = new CdpPipe(new PassThrough(), new PassThrough());
    await expect(pipe.send('Browser.getVersion', 10)).rejects.toThrow('timed out');
  });
});
