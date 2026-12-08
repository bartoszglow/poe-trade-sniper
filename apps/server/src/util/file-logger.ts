import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConsoleLogger } from '@nestjs/common';
import { redactTokens } from './redact.js';
import { appendRotating } from './rotating-file.js';

export const APP_LOG_FILE = 'app.log';

/**
 * Console logging that also keeps log, warn and error lines on disk: the packaged
 * desktop app has no visible console, so guard trips and halts left no trace.
 * Debug lines stay off disk (volume, and they carry request URLs).
 */
export class FileLogger extends ConsoleLogger {
  private readonly filePath: string;
  private broken = false;

  constructor(
    directory: string,
    private readonly maxBytes: number,
    private readonly generations: number,
  ) {
    super();
    this.filePath = join(directory, APP_LOG_FILE);
    try {
      mkdirSync(directory, { recursive: true });
    } catch {
      this.broken = true;
    }
  }

  override log(message: unknown, ...rest: unknown[]): void {
    super.log(message, ...rest);
    this.write('LOG', message, rest);
  }

  override warn(message: unknown, ...rest: unknown[]): void {
    super.warn(message, ...rest);
    this.write('WARN', message, rest);
  }

  override error(message: unknown, ...rest: unknown[]): void {
    super.error(message, ...rest);
    this.write('ERROR', message, rest);
  }

  private write(level: string, message: unknown, rest: unknown[]): void {
    if (this.broken) return;
    try {
      const parts = [message, ...rest].map((part) =>
        typeof part === 'string' ? part : JSON.stringify(part),
      );
      const line = `${new Date().toISOString()} ${level} ${redactTokens(parts.join(' '))}`;
      appendRotating(this.filePath, line, this.maxBytes, this.generations);
    } catch (error) {
      // Logging must never take the app down; the next line tries again.
      super.warn(`log file write failed: ${String(error)}`);
    }
  }
}
