import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs';

/**
 * Append a line, shifting `file` → `file.1` → … once it passes `maxBytes` and
 * keeping `generations` old files. Throws on I/O failure; callers decide.
 */
export function appendRotating(
  filePath: string,
  line: string,
  maxBytes: number,
  generations: number,
): void {
  if (existsSync(filePath) && statSync(filePath).size >= maxBytes) {
    for (let index = generations - 1; index >= 1; index -= 1) {
      if (existsSync(`${filePath}.${index}`)) {
        renameSync(`${filePath}.${index}`, `${filePath}.${index + 1}`);
      }
    }
    renameSync(filePath, `${filePath}.1`);
  }
  appendFileSync(filePath, `${line}\n`);
}
