import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DATABASE } from '../db/db.module.js';
import type { SniperDatabase } from '../db/migrate.js';
import { appState } from '../db/schema.js';

const LOCKOUTS_KEY = 'rate-lockouts';

/** Policy key → epoch ms at which its 429 lockout ends. */
export type Lockouts = Record<string, number>;

/**
 * Keeps 429 lockouts across a restart: GGG still enforces them, and a request
 * sent into one earns another. Best effort — a failed read or write is logged
 * and never stops traffic handling.
 */
@Injectable()
export class LockoutStore {
  private readonly logger = new Logger(LockoutStore.name);

  constructor(@Inject(DATABASE) private readonly database: SniperDatabase) {}

  load(): Lockouts {
    try {
      const row = this.database.select().from(appState).where(eq(appState.key, LOCKOUTS_KEY)).get();
      return (row?.value ?? {}) as Lockouts;
    } catch (error) {
      this.logger.warn(`could not read rate lockouts: ${String(error)}`);
      return {};
    }
  }

  save(lockouts: Lockouts): void {
    const updatedAt = new Date().toISOString();
    try {
      this.database
        .insert(appState)
        .values({ key: LOCKOUTS_KEY, value: lockouts, updatedAt })
        .onConflictDoUpdate({ target: appState.key, set: { value: lockouts, updatedAt } })
        .run();
    } catch (error) {
      this.logger.warn(`could not save rate lockouts: ${String(error)}`);
    }
  }
}
