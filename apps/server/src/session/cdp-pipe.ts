import type { Readable, Writable } from 'node:stream';

interface CdpReply {
  id?: number;
  result?: unknown;
  error?: { message?: string };
}

/**
 * DevTools protocol over the two pipes Chrome opens with `--remote-debugging-pipe`
 * (NUL-separated JSON on fd 3 in, fd 4 out). Only the parent process holds them.
 */
export class CdpPipe {
  private nextId = 1;
  private buffer = '';
  private readonly waiting = new Map<number, (reply: CdpReply) => void>();

  constructor(
    private readonly toBrowser: Writable,
    fromBrowser: Readable,
  ) {
    toBrowser.on('error', () => {});
    fromBrowser.on('error', () => {});
    fromBrowser.setEncoding('utf8');
    fromBrowser.on('data', (chunk: string) => this.receive(chunk));
  }

  send<Result>(method: string, timeoutMs: number): Promise<Result> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.waiting.set(id, (reply) => {
        clearTimeout(deadline);
        if (reply.error) reject(new Error(`CDP ${method}: ${reply.error.message ?? 'failed'}`));
        else resolve(reply.result as Result);
      });
      this.toBrowser.write(`${JSON.stringify({ id, method })}\0`);
    });
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    const messages = this.buffer.split('\0');
    this.buffer = messages.pop() ?? '';
    for (const message of messages) {
      let reply: CdpReply;
      try {
        reply = JSON.parse(message) as CdpReply;
      } catch {
        continue; // a garbled frame must not crash the server
      }
      if (reply.id === undefined) continue;
      this.waiting.get(reply.id)?.(reply);
      this.waiting.delete(reply.id);
    }
  }
}
