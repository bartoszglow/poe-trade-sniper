import { Inject, Injectable, Logger } from '@nestjs/common';
import { clampAggressiveness } from '@poe-sniper/shared';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { RealtimeBus } from '../events/realtime-bus.js';
import { AppSettingsService } from '../settings/app-settings.service.js';

export interface GuardStatus {
  tripped: boolean;
  reason: string | null;
  httpInLastMinute: number;
  wsConnectsInLastMinute: number;
}

/** The guard's rolling rate window — exported so pacing code (the detection
 *  stagger drip) can derive a start rate that stays under the ceiling. */
export const GUARD_WINDOW_MS = 60_000;
const WINDOW_MS = GUARD_WINDOW_MS;

/**
 * The runaway watchdog — the last line of defense against banning ourselves.
 *
 * Every outbound GGG action (HTTP request, ws connection attempt) must pass
 * through here. Rolling per-minute counters are checked against hard
 * ceilings; a breach TRIPS the guard: all outbound is refused, engines wind
 * down, a `guard` event reaches the UI. The guard stays tripped until the
 * operator explicitly resets it — a loop that tripped once would trip again.
 */
@Injectable()
export class OutboundGuard {
  private readonly logger = new Logger(OutboundGuard.name);
  private readonly httpTimestamps: number[] = [];
  private readonly wsConnectTimestamps: number[] = [];
  private trippedReason: string | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RealtimeBus) private readonly realtimeBus: RealtimeBus,
    @Inject(AppSettingsService) private readonly settings: AppSettingsService,
  ) {}

  get tripped(): boolean {
    return this.trippedReason !== null;
  }

  /**
   * The runaway HTTP tripwire, scaled UP in the aggressiveness risk zone
   * (D-dw-19). At 50–100% it stays the trusted base ceiling — a lower value must
   * NOT tighten the tripwire below the volume it was sized for (that would trip
   * spuriously); only >100%, where we intentionally do MORE requests, raises it
   * so normal operation never trips. The ws-connect ceiling is NOT scaled — the
   * concurrent-socket limit is a different, unprobed GGG constraint (D-dw-8).
   */
  private effectiveHttpCeiling(): number {
    // Fail-closed clamp first (S2): a corrupt persisted value must never NaN out
    // the tripwire (Math.max(100, NaN) = NaN → length > NaN always false).
    const aggressiveness = Math.max(
      100,
      clampAggressiveness(this.settings.get().rateLimitAggressiveness),
    );
    return Math.round((this.config.GUARD_MAX_HTTP_PER_MINUTE * aggressiveness) / 100);
  }

  /** Gate for every GGG HTTP request. False = refused (guard tripped). */
  allowHttp(detail: string): boolean {
    return this.allow(this.httpTimestamps, this.effectiveHttpCeiling(), 'HTTP', detail);
  }

  /**
   * Room left for work that can wait. A burst of queued live tokens asks this
   * first, so that it slows down instead of tripping the watchdog.
   */
  hasHttpHeadroom(): boolean {
    return this.isUnderShare(this.config.GUARD_DEFERRABLE_HTTP_SHARE);
  }

  /** Lower than the live burst's share, so background reads always yield to it. */
  hasBackgroundRoom(): boolean {
    return !this.tripped && this.isUnderShare(this.config.GUARD_BACKGROUND_HTTP_SHARE);
  }

  private isUnderShare(share: number): boolean {
    return this.status().httpInLastMinute < this.effectiveHttpCeiling() * share;
  }

  /**
   * How long a socket should wait before connecting; 0 = go now. A reconnect can
   * always wait, so a mass drop is drained at a safe rate instead of tripping the
   * watchdog, which then only fires on code that skips this question.
   */
  wsConnectDelayMs(): number {
    // Let allowWsConnect give the refusal while tripped.
    if (this.tripped) return 0;
    const now = Date.now();
    const recent = this.wsConnectTimestamps.filter((at) => at > now - WINDOW_MS);
    const budget = Math.max(
      1,
      Math.floor(
        this.config.GUARD_MAX_WS_CONNECTS_PER_MINUTE * this.config.GUARD_DEFERRABLE_WS_SHARE,
      ),
    );
    const last = recent.at(-1);
    const spacingWait = last === undefined ? 0 : last + this.config.WS_CONNECT_MIN_SPACING_MS - now;
    const oldestInBudget = recent.at(-budget);
    const budgetWait =
      recent.length < budget || oldestInBudget === undefined
        ? 0
        : oldestInBudget + WINDOW_MS + 1 - now;
    return Math.max(0, spacingWait, budgetWait);
  }

  /** Gate for every ws connection attempt (probes included). */
  allowWsConnect(detail: string): boolean {
    return this.allow(
      this.wsConnectTimestamps,
      this.config.GUARD_MAX_WS_CONNECTS_PER_MINUTE,
      'ws-connect',
      detail,
    );
  }

  reset(): GuardStatus {
    if (this.trippedReason !== null) {
      this.trippedReason = null;
      // Fresh windows — otherwise the backlog would re-trip on the next call.
      this.httpTimestamps.length = 0;
      this.wsConnectTimestamps.length = 0;
      this.logger.warn('guard reset by operator — outbound re-armed');
      this.realtimeBus.publish({
        type: 'guard',
        state: 'reset',
        reason: null,
        at: new Date().toISOString(),
      });
    }
    return this.status();
  }

  status(): GuardStatus {
    const cutoff = Date.now() - WINDOW_MS;
    return {
      tripped: this.tripped,
      reason: this.trippedReason,
      httpInLastMinute: this.httpTimestamps.filter((at) => at > cutoff).length,
      wsConnectsInLastMinute: this.wsConnectTimestamps.filter((at) => at > cutoff).length,
    };
  }

  private allow(timestamps: number[], ceiling: number, kind: string, detail: string): boolean {
    if (this.tripped) return false;
    const now = Date.now();
    while (timestamps.length > 0 && timestamps[0]! < now - WINDOW_MS) {
      timestamps.shift();
    }
    timestamps.push(now);
    if (timestamps.length > ceiling) {
      this.trip(
        `${kind} rate ${timestamps.length}/min exceeded the ${ceiling}/min ceiling (last: ${detail})`,
      );
      return false;
    }
    return true;
  }

  private trip(reason: string): void {
    this.trippedReason = reason;
    this.logger.error(`GUARD TRIPPED — all outbound halted: ${reason}`);
    this.realtimeBus.publish({
      type: 'guard',
      state: 'tripped',
      reason,
      at: new Date().toISOString(),
    });
  }
}
