import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { and, asc, desc, eq, gte, like, lte, or, sql } from 'drizzle-orm';
import { CALM_INTERVAL_DEFAULT_MINUTES, offerKey, type DetectionMode } from '@poe-sniper/shared';
import type {
  DealWatchState,
  MarketPriceSnapshot,
  EngineKind,
  EngineStatus,
  ExportedRoom,
  ExportedSearchEntry,
  Hit,
  ImportConflictMode,
  ImportResult,
  Listing,
  ManagedSearch,
  PurchaseMode,
  Realm,
  RoomDeleteMode,
  RoomInfo,
  SearchLayoutEntry,
  SearchPreview,
  SearchRuntimeInfo,
  SearchesView,
} from '@poe-sniper/shared';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { errorMessage } from '../util/error-message.js';
import { GUARD_WINDOW_MS, OutboundGuard } from '../guard/outbound-guard.js';
import { PermissionGateService } from '../permissions/permission-gate.service.js';
import { DATABASE } from '../db/db.module.js';
import type { SniperDatabase } from '../db/migrate.js';
import { hits, rooms, searches } from '../db/schema.js';
import type { DetectionEngine, EngineContext } from '../engines/detection-engine.js';
import { PollEngine } from '../engines/poll-engine.js';
import { WS_RATE_LIMITED_DETAIL } from '../engines/ws-engine.js';
import { RealtimeBus } from '../events/realtime-bus.js';
import { applyPurchaseMode } from '../trade-api/purchase-mode.js';
import {
  BusyError,
  NoSessionError,
  TradeApiClient,
  type TradeSearchRef,
} from '../trade-api/trade-api.client.js';
import { CalmPollSchedule, type CalmPollResult } from './calm-poll-schedule.js';
import { parseDealWatchState } from './deal-watch-state.schema.js';
import { parseMarketPriceSnapshot } from './market-price-snapshot.schema.js';
import { ENGINE_REGISTRY, type EngineFactory } from './engine-registry.js';
import { HitDecoratorRegistry } from './hit-decorator.js';
import { LiveOfferRegistry } from './live-offer-registry.js';
import { parseSearchInput, queryStatusOption } from './search-input.js';
import { buildLayout, normalizeLayout, type LayoutSearchState } from './search-layout.js';

export interface AddSearchOptions {
  label?: string;
  league?: string;
  autoTravel?: boolean;
  autoBuy?: boolean;
  purchaseMode?: PurchaseMode | null;
  detectionMode?: DetectionMode;
  calmIntervalMinutes?: number;
}

export interface UpdateSearchOptions {
  detectionMode?: DetectionMode;
  calmIntervalMinutes?: number;
  label?: string;
  autoTravel?: boolean;
  autoBuy?: boolean;
  purchaseMode?: PurchaseMode | null;
  enabled?: boolean;
  /** Archive / restore (#35): archiving stops detection and removes the search
   *  from the layout; every flag survives, so restore re-arms as it was. */
  archived?: boolean;
}

export type HitSort = 'newest' | 'oldest' | 'name';

/** Filter + page descriptor for the Hits browse view. */
export interface HitQuery {
  searchId: string | null;
  /** Free-text match on item name or seller. */
  search: string | null;
  /** ISO-8601 lower / upper bounds on detection time (inclusive). */
  from: string | null;
  to: string | null;
  sort: HitSort;
  limit: number;
  offset: number;
}

/** Prune cadence — checking on every single hit would be wasted writes. */
const PRUNE_EVERY_HITS = 100;

/** Stagger-drip pacing vs the guard budget: 1.2 → drip uses ~5/6 of the
 *  ws-connect ceiling, leaving the rest for organic reconnect churn. */
const GUARD_STAGGER_HEADROOM_FACTOR = 1.2;

const isCalm = (watcher: Watcher): boolean => watcher.row.detectionMode === 'calm';

/** Calm listings are minutes old: nothing may move the character on them. */
function assertCalmAllows(autoTravel: boolean | undefined, autoBuy: boolean | undefined): void {
  if (autoTravel === true || autoBuy === true) {
    throw new BadRequestException('a calm search cannot auto-travel or auto-buy');
  }
}

const MS_PER_MINUTE = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sticky-degraded health record (plan 43). Runtime-only, one per watcher: the
 * flap window, the sticky flag itself, and the recovery-restart bookkeeping.
 * Carried across a deal id-swap like the displayed status (D-dw-20).
 */
interface WatcherHealth {
  /** The operator-visible flag — set by the degrade families (D-deg-1), cleared
   *  ONLY by the stability window (D-deg-3) or a manual restart (D-deg-4). */
  stickyDegraded: boolean;
  /** ISO time the current sticky episode began — drives "degraded for 23m". */
  degradedSince: string | null;
  /** The detail code the episode is displayed under. */
  lastDetail: string | null;
  /** Recovery-restart bookkeeping: ladder index + last attempt time (D-deg-2). */
  recoveryAttempts: number;
  lastRecoveryAt: number | null;
  /** Recent ws-close timestamps — the flap detector's sliding window. */
  wsDrops: number[];
  /** When the live socket last came (and stayed) up while sticky — the stability
   *  countdown anchor; any close resets it. */
  stableSince: number | null;
  /**
   * DURABLE `halted` marker (plan 44, review F1). `status === 'halted'` alone is
   * not enough: a gate close clobbers the display to `paused`, so on reopen the
   * search would be revived. This flag survives gate round-trips — publishEngine
   * Status re-derives a running-ish status back to `halted` while it's set, and
   * only `freshHealth()` (Restart / own-toggle re-enable) clears it.
   */
  halted: boolean;
}

function freshHealth(): WatcherHealth {
  return {
    stickyDegraded: false,
    degradedSince: null,
    lastDetail: null,
    recoveryAttempts: 0,
    lastRecoveryAt: null,
    wsDrops: [],
    stableSince: null,
    halted: false,
  };
}

interface Watcher {
  row: ManagedSearch;
  /**
   * Persistent live-ws engine — one socket per search, like a single browser
   * trade tab. Reconnects forever on its own; null only when torn down
   * (pause / guard / shutdown).
   */
  wsEngine: DetectionEngine | null;
  /**
   * Poll engine that COVERS THE GAP while ws is not connected (and the cold
   * fallback when ws can't reach the backend). Freshly created each gap so it
   * re-baselines and never re-reports listings ws already saw; torn down the
   * moment ws connects.
   */
  pollEngine: DetectionEngine | null;
  /** True while the ws socket is open — gates poll coverage and the display kind. */
  wsConnected: boolean;
  /** When an open socket was lost; null while connected or never connected. */
  wsLostAtMs: number | null;
  /** The socket is back but the poll still owes a round over the gap. */
  catchUpOwed: boolean;
  /** True while ws is in the 1013 rate-limit backoff — surfaced to the operator
   *  even under poll coverage (poll normally owns the display). */
  wsRateLimited: boolean;
  status: EngineStatus;
  statusDetail: string | null;
  /** Sticky-degraded + recovery bookkeeping (plan 43). */
  health: WatcherHealth;
  correlationId: string;
  hitCount: number;
  lastHitAt: string | null;
  /** Listings detected but never delivered, since this process started. */
  missedCount: number;
  /** Hourly market-price snapshot (D-dw-14) — NON-deal rows only; runtime-only
   *  state (never on ManagedSearch, so exports and events never carry it). */
  marketPrice: MarketPriceSnapshot | null;
}

/** In-memory room state (#33). Map insertion order = top-level room order. */
interface RoomState {
  id: string;
  name: string;
  collapsed: boolean;
  /** Room master switch (D-room-1 v2) — a gate on top of member.enabled, never
   *  overwrites it. See the `rooms.enabled` schema comment. */
  enabled: boolean;
  addedAt: string;
  /** Last persisted top-level index — anchors the room when it has no members. */
  position: number;
}

/**
 * Owns the watched-search lifecycle: persistence, engine selection via the
 * registry, the shared round-robin poll scheduler (one search POST per tick
 * across ALL polled searches — the budget is per-IP), hit persistence and
 * domain events.
 */
@Injectable()
export class SearchManager implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SearchManager.name);
  private readonly watchers = new Map<string, Watcher>();
  /** Named search groups (#33); iteration order = top-level room order. */
  private readonly rooms = new Map<string, RoomState>();
  private schedulerTimer: NodeJS.Timeout | null = null;
  private roundRobinIndex = 0;
  private tickInFlight = false;
  private readonly calmSchedule: CalmPollSchedule<Watcher>;
  /** True while a staggered start-drip is in flight — keeps overlapping ticks/resumes from double-starting. */
  private startingWatchers = false;
  private hitsSincePrune = 0;
  /** Durable "the operator has ever received a hit" — seeded lazily from the hits
   *  table (orphaned rows survive a search delete) and latched on the first fresh
   *  hit. Backs the onboarding checklist so deleting a search can't regress it (#20). */
  private everReceivedHit = false;
  /** Global pause: every enabled search halts as PAUSED until resumed. */
  private detectionPaused = false;
  /** Deal-row deletion callback (see setDealRowCleanup). */
  private dealRowCleanup: ((watchId: string) => void) | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: SniperDatabase,
    @Inject(ENGINE_REGISTRY) private readonly engineRegistry: EngineFactory[],
    @Inject(TradeApiClient) private readonly tradeApi: TradeApiClient,
    @Inject(RealtimeBus) private readonly realtimeBus: RealtimeBus,
    @Inject(OutboundGuard) private readonly guard: OutboundGuard,
    @Inject(PermissionGateService) private readonly gate: PermissionGateService,
    @Inject(LiveOfferRegistry) private readonly offerRegistry: LiveOfferRegistry,
    @Inject(HitDecoratorRegistry) private readonly hitDecorators: HitDecoratorRegistry,
  ) {
    this.calmSchedule = new CalmPollSchedule(config.CALM_POLL_MIN_SPACING_MS);
  }

  onApplicationBootstrap(): void {
    // Rehydrate rooms first (memberships are validated against them), then the
    // searches in the user's drag order. `position` carries TWO scopes (#33): the
    // top-level index (rooms + ungrouped searches share one sequence) and the
    // within-room index; nulls sort last by addedAt in their scope. The flattened
    // depth-first result IS the Map insertion order = list order = poll rotation.
    const roomRows = this.database
      .select()
      .from(rooms)
      .orderBy(
        asc(sql`coalesce(${rooms.position}, ${Number.MAX_SAFE_INTEGER})`),
        asc(rooms.addedAt),
      )
      .all();
    for (const roomRow of roomRows) {
      this.rooms.set(roomRow.id, {
        id: roomRow.id,
        name: roomRow.name,
        collapsed: roomRow.collapsed,
        enabled: roomRow.enabled,
        addedAt: roomRow.addedAt,
        position: roomRow.position ?? Number.MAX_SAFE_INTEGER,
      });
    }
    for (const row of this.rowsInFlattenedOrder()) {
      this.watchers.set(
        row.id,
        this.createWatcher(this.rowToManagedSearch(row), parseMarketPriceSnapshot(row.marketPrice)),
      );
    }
    // Restore hit count + last-hit from the hits table in ONE grouped query (not
    // N per-search scans, PERF-6) — without it the UI shows "0 hits" after restart.
    this.hydrateAllHitStats();
    this.pruneHits();
    // Boot phase reconcile (plan 44): createWatcher seeds 'pending' for EVERY
    // enabled row, ignoring the gates. A member in a disabled room (or under a
    // global pause) must show its HELD phase, not 'starting' — the drip below
    // skips it (roomEnabled filter) and nothing else would relabel it, so a
    // room-off member would sit at a lying 'pending'/gold toggle after restart.
    for (const watcher of this.watchers.values()) {
      if (!watcher.row.enabled || watcher.row.archivedAt !== null) continue;
      if (this.detectionPaused) {
        this.publishEngineStatus(watcher, 'paused', 'globally paused');
      } else if (!this.roomEnabled(watcher)) {
        this.publishEngineStatus(watcher, 'paused', 'room paused');
      }
    }
    this.startPendingWatchers();
    this.schedulerTimer = setInterval(() => {
      // Never let a tick's rejection escape to the process (review F2): the sweep
      // body is already per-watcher guarded, but a defensive .catch keeps the sole
      // detection loop alive even if a future tick path throws.
      this.runSchedulerTick().catch((error: unknown) => {
        this.logger.error(`scheduler tick failed: ${errorMessage(error)}`);
      });
      // Not part of the tick: a calm poll waits for room, live coverage must not.
      this.runCalmTick().catch((error: unknown) => {
        this.logger.error(`calm tick failed: ${errorMessage(error)}`);
      });
    }, this.config.POLL_INTERVAL_MS);
    this.logger.log(
      `watching ${this.watchers.size} search(es); scheduler tick ${this.config.POLL_INTERVAL_MS}ms`,
    );
  }

  onApplicationShutdown(): void {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.schedulerTimer = null;
    for (const watcher of this.watchers.values()) {
      this.stopEngines(watcher);
    }
  }

  list(): SearchRuntimeInfo[] {
    return [...this.watchers.values()].map((watcher) => this.toRuntimeInfo(watcher));
  }

  /** Resolve an input to its query WITHOUT persisting — the add-form preview. */
  async preview(input: string, league: string | undefined): Promise<SearchPreview> {
    const ref = this.parseRef(input, league);
    try {
      const query = await this.tradeApi.resolveQuery(ref, randomUUID());
      return { id: ref.searchId, realm: ref.realm as Realm, league: ref.league, query };
    } catch (error) {
      if (error instanceof NoSessionError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  async add(input: string, options: AddSearchOptions): Promise<SearchRuntimeInfo> {
    const ref = this.parseRef(input, options.league);
    if (this.watchers.has(ref.searchId)) {
      throw new ConflictException(`search ${ref.searchId} is already watched`);
    }

    const detectionMode = options.detectionMode ?? 'live';
    if (detectionMode === 'calm') assertCalmAllows(options.autoTravel, options.autoBuy);

    const correlationId = randomUUID();
    let resolvedQuery: unknown;
    try {
      resolvedQuery = await this.tradeApi.resolveQuery(ref, correlationId);
    } catch (error) {
      if (error instanceof NoSessionError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    const purchaseMode = options.purchaseMode ?? null;
    const autoTravel = options.autoTravel ?? false;
    this.assertAutoTravelAllowed(autoTravel, resolvedQuery, purchaseMode);
    const autoBuy = options.autoBuy ?? false;
    this.assertAutoBuyAllowed(autoBuy);

    const row: ManagedSearch = {
      id: ref.searchId,
      realm: ref.realm as Realm,
      league: ref.league,
      label: options.label ?? ref.searchId,
      autoTravel,
      autoBuy,
      enabled: true,
      purchaseMode,
      filters: resolvedQuery,
      addedAt: new Date().toISOString(),
      detectionMode,
      calmIntervalMinutes: options.calmIntervalMinutes ?? CALM_INTERVAL_DEFAULT_MINUTES,
      roomId: null,
      archivedAt: null,
      dealWatch: null,
    };
    this.database
      .insert(searches)
      .values({ ...row, filters: resolvedQuery })
      .run();

    const watcher = this.createWatcher(row);
    watcher.correlationId = correlationId;
    this.watchers.set(row.id, watcher);
    this.startEnabledWatcher(watcher);
    this.publishSearchesChanged();
    return this.toRuntimeInfo(watcher);
  }

  update(searchId: string, options: UpdateSearchOptions): SearchRuntimeInfo {
    const watcher = this.requireWatcher(searchId);
    const purchaseMode =
      options.purchaseMode !== undefined ? options.purchaseMode : watcher.row.purchaseMode;
    const detectionMode = options.detectionMode ?? watcher.row.detectionMode;
    const modeChanged = detectionMode !== watcher.row.detectionMode;
    const calm = detectionMode === 'calm';
    if (calm) {
      assertCalmAllows(options.autoTravel, options.autoBuy);
      if (watcher.row.dealWatch !== null) {
        throw new ConflictException(`search ${searchId} is in deal mode — it cannot be calm`);
      }
    }
    // Switching to calm disarms what was armed; switching back does not re-arm.
    const autoTravel = !calm && (options.autoTravel ?? watcher.row.autoTravel);
    this.assertAutoTravelAllowed(autoTravel, watcher.row.filters, purchaseMode);
    const autoBuy = !calm && (options.autoBuy ?? watcher.row.autoBuy);
    // Only gate when Buy is being turned ON in THIS request — an unrelated patch
    // (rename, pause, purchase-mode) on a search with a persisted autoBuy must NOT
    // be blocked by a later permission revocation (decision #2=B: the intent is
    // preserved and restored on re-grant; the runtime gate is the real enforcement).
    if (options.autoBuy === true) this.assertAutoBuyAllowed(true);
    const wasEnabled = watcher.row.enabled;
    const enabled = options.enabled ?? wasEnabled;
    const wasArchived = watcher.row.archivedAt !== null;
    const archived = options.archived ?? wasArchived;
    // The original archive time survives a redundant "archive again".
    const archivedAt = archived ? (watcher.row.archivedAt ?? new Date().toISOString()) : null;

    watcher.row = {
      ...watcher.row,
      label: options.label ?? watcher.row.label,
      autoTravel,
      autoBuy,
      purchaseMode,
      enabled,
      archivedAt,
      detectionMode,
      calmIntervalMinutes: options.calmIntervalMinutes ?? watcher.row.calmIntervalMinutes,
    };
    // An explicit per-search act, and a halted or sticky live record means
    // nothing to the other kind of detection.
    if (modeChanged) watcher.health = freshHealth();
    this.database
      .update(searches)
      .set({
        label: watcher.row.label,
        autoTravel: watcher.row.autoTravel,
        autoBuy: watcher.row.autoBuy,
        purchaseMode: watcher.row.purchaseMode,
        enabled: watcher.row.enabled,
        archivedAt: watcher.row.archivedAt,
        detectionMode: watcher.row.detectionMode,
        calmIntervalMinutes: watcher.row.calmIntervalMinutes,
      })
      .where(eq(searches.id, searchId))
      .run();

    if (archived && !wasArchived) {
      // Archiving (#35): detection stops; flags/history/membership survive.
      this.stopEngines(watcher);
      this.publishEngineStatus(watcher, 'stopped', 'archived');
    } else if (!archived && wasArchived) {
      // Restoring: come back exactly as configured before the archive. The
      // enabled check comes FIRST — a disabled restore is 'stopped' even under
      // a global pause (it would otherwise wear 'paused' forever after resume,
      // since the resume drip skips disabled watchers).
      if (!watcher.row.enabled) {
        this.publishEngineStatus(watcher, 'stopped', 'paused');
      } else {
        this.startEnabledWatcher(watcher);
      }
      // The row's persisted position went stale while archived (persistLayout
      // never writes archived rows) — re-persist the canonical layout so the
      // restored slot survives a restart instead of reshuffling the room.
      const restoredLayout = this.currentLayout();
      this.database.transaction((tx) => this.persistLayout(tx, restoredLayout));
      this.syncRoomPositions(restoredLayout);
    } else if (!archived) {
      if (!enabled && wasEnabled) {
        // Per-search disable: stop detection but keep the search and its config.
        this.stopEngines(watcher);
        this.publishEngineStatus(watcher, 'stopped', 'paused');
      } else if (enabled && !wasEnabled) {
        // Re-enabled — an EXPLICIT per-search act: it revives a halted/sticky
        // search with a clean health slate (plan 44 revival rule), then starts
        // unless a gate holds it (global pause / disabled room).
        watcher.health = freshHealth();
        this.startEnabledWatcher(watcher);
      } else if (
        (options.purchaseMode !== undefined || modeChanged) &&
        enabled &&
        !this.detectionPaused &&
        this.roomEnabled(watcher)
      ) {
        // A purchase-mode change alters the executed query, a mode change the
        // engines — restart detection (only if it's actually running; a gated
        // search picks both up when it next starts).
        this.stopEngines(watcher);
        this.startEnabledWatcher(watcher);
      }
    }
    this.publishSearchesChanged();
    return this.toRuntimeInfo(watcher);
  }

  /**
   * Re-point an existing search at a DIFFERENT trade search (the Edit dialog),
   * keeping the row's settings AND its hit history. A label-only edit (the search
   * id is unchanged) is a plain update — no re-resolve, no restart. Changing the
   * search id re-resolves the new query, validates the carried settings against
   * it, then atomically inserts the new row, re-points hits onto it, and drops
   * the old row (FK is ON DELETE CASCADE → re-point BEFORE delete), and swaps the
   * detection watcher onto the new query carrying the live hit counters.
   */
  async editSearch(
    searchId: string,
    input: string,
    options: { label?: string },
  ): Promise<SearchRuntimeInfo> {
    const watcher = this.requireWatcher(searchId);
    const ref = this.parseRef(input, watcher.row.league);
    if (ref.searchId === searchId) {
      // Same trade search — only the label can change here; no GGG call/restart.
      return this.update(searchId, { label: options.label });
    }
    if ((watcher.row.dealWatch ?? null) !== null) {
      // The id/query of a deal-mode search is system-managed (plan 41, D-dw-7):
      // a manual re-point would fight the auto re-derive and lose silently.
      throw new ConflictException(
        `search ${searchId} is managed by deal-watch — disable deal mode to edit its id`,
      );
    }
    if (this.watchers.has(ref.searchId)) {
      throw new ConflictException(`search ${ref.searchId} is already watched`);
    }
    const correlationId = randomUUID();
    let resolvedQuery: unknown;
    try {
      resolvedQuery = await this.tradeApi.resolveQuery(ref, correlationId);
    } catch (error) {
      if (error instanceof NoSessionError) throw new BadRequestException(error.message);
      throw error;
    }
    // Validate the carried settings against the NEW query BEFORE mutating anything.
    this.assertAutoTravelAllowed(watcher.row.autoTravel, resolvedQuery, watcher.row.purchaseMode);

    const newRow: ManagedSearch = {
      ...watcher.row,
      id: ref.searchId,
      realm: ref.realm as Realm,
      league: ref.league,
      label: options.label ?? watcher.row.label,
      filters: resolvedQuery,
    };
    const newWatcher = this.swapWatcherRow(searchId, newRow);
    newWatcher.correlationId = correlationId;
    if (newRow.archivedAt !== null) {
      // Re-pointed while archived: stays archived (createWatcher marked it).
    } else if (this.detectionPaused) {
      this.publishEngineStatus(newWatcher, 'paused', 'globally paused');
    } else if (newRow.enabled) {
      this.startWatcher(newWatcher);
    } else {
      this.publishEngineStatus(newWatcher, 'stopped', 'paused');
    }
    this.publishSearchesChanged();
    return this.toRuntimeInfo(newWatcher);
  }

  remove(searchId: string): void {
    const watcher = this.requireWatcher(searchId);
    this.stopEngines(watcher);
    this.watchers.delete(searchId);
    this.database.delete(searches).where(eq(searches.id, searchId)).run();
    const removedWatchId = watcher.row.dealWatch?.watchId;
    if (removedWatchId !== undefined) this.dealRowCleanup?.(removedWatchId);
    this.publishSearchesChanged();
  }

  /**
   * The id-swap transaction shared by editSearch and the deal seam (D-dw-7):
   * insert the new row, re-point hits, delete the old row (declared FK cascade
   * never fires — the pragma is OFF), then swap the watcher IN PLACE. The
   * watchers Map's insertion order IS the displayed list order and the poll
   * rotation, so a naive delete + set would drop the search to the bottom of
   * its scope — the Map is rebuilt substituting the new id at the old slot.
   * Live hit counters carry over. Engines are STOPPED here; the caller owns
   * validation and restart semantics.
   */
  private swapWatcherRow(oldId: string, newRow: ManagedSearch): Watcher {
    const watcher = this.requireWatcher(oldId);
    // Snapshot the displayed status BEFORE stopEngines mutates it to 'stopped' —
    // otherwise the D-dw-20 "carry" below copies 'stopped', which strands an
    // enabled watcher (the drip skips 'stopped'). restartViaDrip normalizes a
    // non-running carried status back to 'pending'; here we preserve the REAL one.
    const priorStatus = watcher.status;
    const priorStatusDetail = watcher.statusDetail;
    this.database.transaction((tx) => {
      tx.insert(searches)
        .values({ ...newRow, filters: newRow.filters })
        .run();
      tx.update(hits).set({ searchId: newRow.id }).where(eq(hits.searchId, oldId)).run();
      tx.delete(searches).where(eq(searches.id, oldId)).run();
    });
    this.stopEngines(watcher);
    const newWatcher = this.createWatcher(newRow);
    newWatcher.hitCount = watcher.hitCount;
    newWatcher.missedCount = watcher.missedCount;
    newWatcher.lastHitAt = watcher.lastHitAt;
    // Carry the displayed status across the swap (D-dw-20): a deal re-derive is a
    // routine cap update on a near-identical query — the caller can keep showing
    // the prior status (typically active/ws) through the brief reconnect instead
    // of flashing pending/degraded. onWsStatus takes over when the new socket
    // resolves; a genuine failure still degrades it.
    newWatcher.status = priorStatus;
    newWatcher.statusDetail = priorStatusDetail;
    // Health (sticky degraded, flap window, recovery ladder — plan 43) survives
    // the swap too: a re-derive must not amnesty a sick search.
    newWatcher.health = watcher.health;
    const reordered = [...this.watchers.entries()].map((entry) =>
      entry[0] === oldId ? ([newRow.id, newWatcher] as [string, Watcher]) : entry,
    );
    this.watchers.clear();
    for (const [key, value] of reordered) this.watchers.set(key, value);
    return newWatcher;
  }

  // ---------------------------------------------------------------------------
  // Deal-watch seam (plan 41, D-dw-7) — consumed ONLY by the DealWatchService.
  // Deal mode transforms the operator's own search in place: the service owns
  // baselines/caps/queries, this seam owns row/watcher/DB consistency.
  // ---------------------------------------------------------------------------

  /** Narrow read for the deal decorator/service — null when unknown. */
  getRow(searchId: string): ManagedSearch | null {
    return this.watchers.get(searchId)?.row ?? null;
  }

  /** Rows currently in deal mode (any status), in list order. */
  dealModeRows(): ManagedSearch[] {
    return [...this.watchers.values()]
      .map((watcher) => watcher.row)
      .filter((row) => (row.dealWatch ?? null) !== null);
  }

  /** Whether a watcher's live ws is currently connected (deal expiry heuristic). */
  isWsConnected(searchId: string): boolean {
    return this.watchers.get(searchId)?.wsConnected ?? false;
  }

  isDetectionGloballyPaused(): boolean {
    return this.detectionPaused;
  }

  /**
   * Narrow cleanup seam (plan 41, review F2): the deal-watch module registers a
   * callback invoked with the watchId whenever a deal-mode row is deleted here
   * (operator DELETE, import replace-mode) so its runtime maps + baseline
   * history never orphan until the boot sweep. A callback slot, not an event —
   * exactly one consumer owns deal cleanup.
   */
  setDealRowCleanup(cleanup: (watchId: string) => void): void {
    this.dealRowCleanup = cleanup;
  }

  /**
   * Persist a deal-state change that does NOT alter the watched query/id
   * (baseline refresh, status transition, threshold edit before its re-derive).
   */
  updateDealState(searchId: string, dealWatch: DealWatchState | null): SearchRuntimeInfo {
    const watcher = this.requireWatcher(searchId);
    watcher.row = { ...watcher.row, dealWatch };
    this.database.update(searches).set({ dealWatch }).where(eq(searches.id, searchId)).run();
    this.publishSearchesChanged();
    return this.toRuntimeInfo(watcher);
  }

  /**
   * Persist a market-price snapshot for an ORDINARY row (D-dw-14) — or clear it
   * (deal enable takes over, id re-point invalidates). Row already gone (check
   * finished after a delete) → silent no-op; this is best-effort display data.
   */
  updateMarketSnapshot(searchId: string, snapshot: MarketPriceSnapshot | null): void {
    const watcher = this.watchers.get(searchId);
    if (!watcher) return;
    watcher.marketPrice = snapshot;
    this.database
      .update(searches)
      .set({ marketPrice: snapshot })
      .where(eq(searches.id, searchId))
      .run();
    this.publishSearchesChanged();
  }

  /** The row's current market snapshot (deal-enable reuse; D-dw-14). */
  getMarketSnapshot(searchId: string): MarketPriceSnapshot | null {
    return this.watchers.get(searchId)?.marketPrice ?? null;
  }

  /**
   * Rows the market-price loop may check (D-dw-14): enabled, non-archived and
   * NOT deal-mode (deal rows are covered by their own refresh loop).
   */
  marketCheckCandidates(): Array<{ row: ManagedSearch; snapshot: MarketPriceSnapshot | null }> {
    return [...this.watchers.values()]
      .filter(
        (watcher) =>
          watcher.row.enabled &&
          watcher.row.archivedAt === null &&
          (watcher.row.dealWatch ?? null) === null,
      )
      .map((watcher) => ({ row: watcher.row, snapshot: watcher.marketPrice }));
  }

  /**
   * Swap a deal-mode search onto a new GGG id + watched query (derive /
   * re-derive / disable-restore):
   * - `next.id` === current id → filters/state update only (ids are
   *   content-addressed — an unchanged query is a no-op re-derive,
   *   api-notes 2026-07-05); engines restart only if the query changed;
   * - `next.id` collides with ANOTHER watched row → ConflictException (the
   *   caller maps it to the `derive-conflict` status);
   * - otherwise the shared swap transaction runs and engines restart via the
   *   pending/stagger drip — NEVER an immediate start (D-dw-8: deal churn must
   *   ride the guard-safe drip; a burst of immediate ws connects can trip the
   *   latched OutboundGuard).
   */
  swapDealSearch(
    currentId: string,
    next: { id: string; filters: unknown; dealWatch: DealWatchState | null },
  ): SearchRuntimeInfo {
    const watcher = this.requireWatcher(currentId);
    if (next.id === currentId) {
      const queryChanged = JSON.stringify(watcher.row.filters) !== JSON.stringify(next.filters);
      watcher.row = { ...watcher.row, filters: next.filters, dealWatch: next.dealWatch };
      this.database
        .update(searches)
        .set({ filters: next.filters, dealWatch: next.dealWatch })
        .where(eq(searches.id, currentId))
        .run();
      // preserveStatus: a deal re-derive keeps the prior status through the
      // reconnect (D-dw-20) — no pending/degraded flash for a routine cap update.
      if (queryChanged) this.restartViaDrip(watcher, true);
      this.publishSearchesChanged();
      return this.toRuntimeInfo(watcher);
    }
    if (this.watchers.has(next.id)) {
      throw new ConflictException(`search ${next.id} is already watched`);
    }
    const newRow: ManagedSearch = {
      ...watcher.row,
      id: next.id,
      filters: next.filters,
      dealWatch: next.dealWatch,
    };
    const newWatcher = this.swapWatcherRow(currentId, newRow);
    this.restartViaDrip(newWatcher, true);
    this.publishSearchesChanged();
    return this.toRuntimeInfo(newWatcher);
  }

  /**
   * Stop engines and hand the watcher to the stagger drip (guard-safe restart).
   * `preserveStatus` (deal re-derive, D-dw-20) keeps the currently-displayed
   * status instead of publishing `pending` — the near-identical capped query
   * reconnects within seconds and onWsStatus/onPollStatus take over; a real
   * failure still degrades. The engines DO still stop + drip (guard accounting
   * unchanged) — only the displayed status is held.
   */
  private restartViaDrip(watcher: Watcher, preserveStatus = false): void {
    const coveredTo =
      (watcher.pollEngine as PollEngine | null)?.lastRoundAtMs ?? watcher.wsLostAtMs;
    this.stopEngines(watcher);
    if (preserveStatus) watcher.wsLostAtMs = coveredTo;
    if (watcher.row.archivedAt !== null || !watcher.row.enabled) return;
    if (this.detectionPaused) {
      this.publishEngineStatus(watcher, 'paused', 'globally paused');
      return;
    }
    if (!this.roomEnabled(watcher)) {
      this.publishEngineStatus(watcher, 'paused', 'room paused');
      return;
    }
    // Preserve only a RUNNING-ish status (avoids a 'degraded'→'pending' flash on a
    // deal re-derive of a live search). A carried 'stopped'/'paused' is stale here
    // — and the drip's `status !== 'stopped'` filter would EXCLUDE a 'stopped'
    // watcher forever (enabled=true, engines null: the deal-add strand) — so
    // normalize it to 'pending' before dripping.
    if (
      !preserveStatus ||
      watcher.status === 'stopped' ||
      watcher.status === 'paused' ||
      watcher.status === 'halted'
    ) {
      this.publishEngineStatus(watcher, 'pending', null);
    }
    this.startPendingWatchers();
  }

  /**
   * Apply a user-defined layout (drag-and-drop, #33): top-level order of rooms +
   * ungrouped searches, membership, and within-room order — all in one call, so a
   * drag into/out of a room commits atomically with the ordering it implies. The
   * flattened result rebuilds the watchers Map, which is BOTH the displayed list
   * order AND the round-robin poll rotation (top searches poll a tick earlier).
   * Race-tolerant (see normalizeLayout): unknown ids are skipped and unmentioned
   * searches/rooms are appended so nothing is dropped. Never touches the buy
   * lock / travel queue.
   */
  reorder(requestedLayout: SearchLayoutEntry[]): SearchesView {
    const normalized = normalizeLayout(requestedLayout, this.layoutSearchStates(), [
      ...this.rooms.keys(),
    ]);
    this.database.transaction((tx) => this.persistLayout(tx, normalized.layout));
    this.applyLayoutToMemory(normalized.layout, normalized.flattened);
    this.publishSearchesChanged();
    return this.view();
  }

  /** The full Searches view: flattened searches + rooms + the top-level layout tree. */
  view(): SearchesView {
    return { searches: this.list(), rooms: this.listRooms(), layout: this.currentLayout() };
  }

  listRooms(): RoomInfo[] {
    return [...this.rooms.values()].map((room) => ({
      id: room.id,
      name: room.name,
      collapsed: room.collapsed,
      enabled: room.enabled,
      addedAt: room.addedAt,
    }));
  }

  createRoom(name: string): SearchesView {
    const room: RoomState = {
      id: randomUUID(),
      name: name.trim(),
      collapsed: false,
      enabled: true,
      addedAt: new Date().toISOString(),
      // Appended at the end of the top level.
      position: this.currentLayout().length,
    };
    this.database.insert(rooms).values(room).run();
    this.rooms.set(room.id, room);
    this.publishSearchesChanged();
    return this.view();
  }

  updateRoom(roomId: string, options: { name?: string; collapsed?: boolean }): SearchesView {
    const room = this.requireRoom(roomId);
    room.name = options.name?.trim() ?? room.name;
    room.collapsed = options.collapsed ?? room.collapsed;
    this.database
      .update(rooms)
      .set({ name: room.name, collapsed: room.collapsed })
      .where(eq(rooms.id, roomId))
      .run();
    this.publishSearchesChanged();
    return this.view();
  }

  /**
   * Master enable/disable for a whole room (D-room-1 v2): flips the room's OWN
   * `enabled` gate — it does NOT rewrite any member's individual `enabled`. So an
   * individually-paused member stays paused through a room OFF→ON round-trip (the
   * old "overwrite by design" resurrected them, diverging the toggle from the
   * status — the bug this fixes). Disabling stops each enabled member's engines
   * at once (burst-safe). Enabling does NOT start N watchers directly — N
   * simultaneous ws-connects would trip GGG's per-minute connect latch — it marks
   * them PENDING and lets the staggered drip (startPendingWatchers) bring them up.
   */
  setRoomEnabled(roomId: string, enabled: boolean): SearchesView {
    const room = this.requireRoom(roomId);
    if (room.enabled === enabled) return this.view();
    room.enabled = enabled;
    this.database.update(rooms).set({ enabled }).where(eq(rooms.id, roomId)).run();
    // Archived members are invisible in the room — the master switch skips them.
    const members = [...this.watchers.values()].filter(
      (watcher) => watcher.row.roomId === roomId && watcher.row.archivedAt === null,
    );
    for (const watcher of members) {
      // Individually-disabled members own their 'stopped' state — the room gate
      // never touches them, so their toggle stays OFF regardless of this switch.
      if (!watcher.row.enabled) continue;
      if (!enabled) {
        this.stopEngines(watcher);
        // A halted member keeps its durable marker; the held 'paused' shows while
        // the room is off, and reopen re-derives it back to halted (review F1).
        this.publishEngineStatus(watcher, 'paused', 'room paused');
      } else if (this.detectionPaused) {
        this.publishEngineStatus(watcher, 'paused', 'globally paused');
      } else {
        // Re-seed the recovery clock (review F3) so a held-then-reopened degraded
        // member isn't restarted for time it was held. PENDING → the stagger drip
        // below picks it up (a halted member re-derives to halted and is skipped).
        if (watcher.health.stickyDegraded && !watcher.health.halted) {
          watcher.health.lastRecoveryAt = Date.now();
          watcher.health.stableSince = null;
        }
        this.publishEngineStatus(watcher, 'pending', null);
      }
    }
    if (enabled && !this.detectionPaused) this.startPendingWatchers();
    this.publishSearchesChanged();
    return this.view();
  }

  /**
   * Delete a room with an operator-chosen fate for its members (D-room-2 — the
   * API forces the choice, there is no default). `release` keeps the members
   * exactly where they sat, now top-level; `delete-searches` tears each member
   * down like a normal search removal. Row deletes + the layout re-persist are
   * one transaction; hits of deleted searches are handled as in `remove()`.
   */
  deleteRoom(roomId: string, mode: RoomDeleteMode): SearchesView {
    this.requireRoom(roomId);
    const allMembers = [...this.watchers.values()].filter(
      (watcher) => watcher.row.roomId === roomId,
    );
    // Archived members are invisible in the room's UI — `delete-searches` must
    // never silently destroy them; they are RELEASED in both modes (#35).
    const members = allMembers.filter((watcher) => watcher.row.archivedAt === null);
    const archivedMembers = allMembers.filter((watcher) => watcher.row.archivedAt !== null);
    for (const member of members) {
      if (mode === 'delete-searches') {
        this.stopEngines(member);
        this.watchers.delete(member.row.id);
      } else {
        // Release: same flattened slot, no room — the layout keeps it in place.
        member.row = { ...member.row, roomId: null };
      }
    }
    for (const member of archivedMembers) {
      member.row = { ...member.row, roomId: null };
    }
    this.rooms.delete(roomId);
    const layout = this.currentLayout();
    this.database.transaction((tx) => {
      if (mode === 'delete-searches') {
        for (const member of members) {
          tx.delete(searches).where(eq(searches.id, member.row.id)).run();
        }
      }
      for (const member of archivedMembers) {
        tx.update(searches).set({ roomId: null }).where(eq(searches.id, member.row.id)).run();
      }
      tx.delete(rooms).where(eq(rooms.id, roomId)).run();
      this.persistLayout(tx, layout);
    });
    this.syncRoomPositions(layout);
    this.publishSearchesChanged();
    return this.view();
  }

  /**
   * Re-resolve a single listing to recover a FRESH hideout token for a retry. Tokens die
   * ~300 s and are never persisted, and GGG re-serves offers under new result-hash ids
   * (see offer.ts), so a retry can't reuse the stored token/id — it must re-resolve.
   * Tier 1: re-fetch the known id (cheap, FETCH bucket); if it still resolves to the SAME
   * offer with a token, use it. Tier 2 (fallback): re-run the search newest-first and match
   * the offer by its stable `offerKey`. Returns the fresh listing or null (sold / delisted /
   * not in the current top results). Tier 2 spends a SEARCH-bucket hit, so callers MUST keep
   * this manual + single-shot — never an auto loop (search lockouts stack for 30 min).
   */
  async refreshListing(
    searchId: string,
    listingId: string,
    targetOfferKey: string,
  ): Promise<Listing | null> {
    const watcher = this.watchers.get(searchId);
    if (!watcher) return null;
    const search = this.toRef(watcher.row);
    const correlationId = randomUUID();
    // Tier 1 — fetch the known id; if it still maps to the same offer with a token, done.
    try {
      const [byId] = (await this.tradeApi.fetchListings(search, [listingId], correlationId))
        .listings;
      if (byId?.hideoutToken && offerKey(byId) === targetOfferKey) return byId;
    } catch (error) {
      this.logger.warn(`refresh tier-1 fetch failed: ${errorMessage(error)}`);
    }
    // Tier 2 — re-search (newest-first) + match by the stable offer identity.
    const { ids } = await this.tradeApi.executeSearch(search, watcher.row.filters, correlationId);
    if (ids.length === 0) return null;
    const { listings: fresh } = await this.tradeApi.fetchListings(
      search,
      ids.slice(0, this.config.FETCH_BATCH_SIZE),
      correlationId,
    );
    return (
      fresh.find((listing) => listing.hideoutToken && offerKey(listing) === targetOfferKey) ?? null
    );
  }

  /** All configured searches as a round-trippable list (live rows; hold no credentials). */
  exportSearches(): ExportedSearchEntry[] {
    // Deal watches export CONFIG only (D-dw-10): baseline/cap/derived-id are
    // machine-local runtime state, and watchId is a machine-local identity
    // (history rows key on it) — the import mints a fresh one, so re-importing
    // a file can never collide with a live watch (review F8). The row id may be
    // a derived id; the config keeps the operator's original for restore.
    return [...this.watchers.values()].map((watcher) => {
      const dealWatch = watcher.row.dealWatch ?? null;
      return {
        ...watcher.row,
        dealWatch:
          dealWatch === null
            ? null
            : {
                mode: dealWatch.mode,
                thresholdValue: dealWatch.thresholdValue,
                unit: dealWatch.unit,
                baselineSampleSize: dealWatch.baselineSampleSize,
                refreshIntervalMs: dealWatch.refreshIntervalMs,
                definition: dealWatch.definition,
                originalSearchId: dealWatch.originalSearchId,
                originalPriceFilter: dealWatch.originalPriceFilter,
              },
      };
    });
  }

  /** Rooms as exported alongside the searches (ids correlate memberships in the file). */
  exportRooms(): ExportedRoom[] {
    return [...this.rooms.values()].map((room) => ({
      id: room.id,
      name: room.name,
      collapsed: room.collapsed,
    }));
  }

  /**
   * Restore searches from an export. Each entry is inserted with its stored `filters`
   * AS-IS — no `resolveQuery()` (we keep no raw input and want import to work offline);
   * the watcher is re-created and started. Auto-travel/buy that fail the safety gate are
   * coerced OFF rather than failing the whole entry. On id conflict: `skip` keeps the
   * existing search, `replace` removes then re-inserts it. Rooms in the file are matched
   * to existing rooms BY NAME (else created), and memberships remapped through that —
   * file room ids never leak into this database. Never accepts credentials — the entry
   * shape has none.
   */
  importSearches(
    entries: ManagedSearch[],
    exportedRooms: ExportedRoom[],
    mode: ImportConflictMode,
  ): ImportResult {
    const roomIdByExportedId = this.importRooms(exportedRooms);
    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (const entry of entries) {
      try {
        if (this.watchers.has(entry.id)) {
          if (mode === 'skip') {
            skipped += 1;
            continue;
          }
          this.remove(entry.id);
        }
        let autoTravel = entry.autoTravel;
        let autoBuy = entry.autoBuy;
        try {
          this.assertAutoTravelAllowed(autoTravel, entry.filters, entry.purchaseMode);
        } catch {
          autoTravel = false;
        }
        // Deal mode wins over calm: the two do not combine.
        const detectionMode =
          (entry.dealWatch ?? null) === null ? (entry.detectionMode ?? 'live') : 'live';
        if (detectionMode === 'calm') autoTravel = false;
        if (!autoTravel) autoBuy = false; // autoBuy requires autoTravel
        try {
          this.assertAutoBuyAllowed(autoBuy);
        } catch {
          autoBuy = false;
        }
        const row: ManagedSearch = {
          id: entry.id,
          realm: entry.realm,
          league: entry.league,
          label: entry.label,
          autoTravel,
          autoBuy,
          enabled: entry.enabled,
          purchaseMode: entry.purchaseMode,
          filters: entry.filters,
          addedAt: entry.addedAt,
          detectionMode,
          calmIntervalMinutes: entry.calmIntervalMinutes ?? CALM_INTERVAL_DEFAULT_MINUTES,
          roomId: entry.roomId !== null ? (roomIdByExportedId.get(entry.roomId) ?? null) : null,
          archivedAt: entry.archivedAt ?? null,
          // Import always lands as pending-derive (ImportService rebuilt it) —
          // the drift loop derives fresh on THIS machine (D-dw-10).
          dealWatch: entry.dealWatch ?? null,
        };
        this.database
          .insert(searches)
          .values({ ...row, filters: row.filters })
          .run();
        const watcher = this.createWatcher(row);
        this.watchers.set(row.id, watcher);
        if (row.archivedAt !== null) {
          // Archived imports stay archived — createWatcher already marked them.
        } else if (row.enabled) {
          // Gate on global pause AND the room (plan 44) — an import into a
          // disabled room must be HELD, not started against a closed gate.
          this.startEnabledWatcher(watcher);
        }
        imported += 1;
      } catch (error) {
        errors.push(`${entry.id}: ${errorMessage(error)}`);
      }
    }
    if (imported > 0) this.publishSearchesChanged();
    return { imported, skipped, errors };
  }

  /**
   * Materialize an export's rooms: an existing room with the same name is reused
   * (idempotent re-import), anything else is created fresh with a NEW id and
   * appended at the top level. Returns file-room-id → actual-room-id.
   */
  private importRooms(exportedRooms: ExportedRoom[]): Map<string, string> {
    const roomIdByExportedId = new Map<string, string>();
    for (const exportedRoom of exportedRooms) {
      const existing = [...this.rooms.values()].find((room) => room.name === exportedRoom.name);
      if (existing) {
        roomIdByExportedId.set(exportedRoom.id, existing.id);
        continue;
      }
      const room: RoomState = {
        id: randomUUID(),
        name: exportedRoom.name,
        collapsed: exportedRoom.collapsed,
        // Room master state is runtime-only (not in the export file) — a fresh
        // import comes up active, like a newly created room.
        enabled: true,
        addedAt: new Date().toISOString(),
        position: this.currentLayout().length,
      };
      this.database.insert(rooms).values(room).run();
      this.rooms.set(room.id, room);
      roomIdByExportedId.set(exportedRoom.id, room.id);
    }
    return roomIdByExportedId;
  }

  listHits(query: HitQuery): Hit[] {
    const conditions = [];
    if (query.searchId) conditions.push(eq(hits.searchId, query.searchId));
    if (query.search) {
      const needle = `%${query.search}%`;
      conditions.push(or(like(hits.itemName, needle), like(hits.seller, needle)));
    }
    // detectedAt is stored ISO-8601, so lexicographic compare is chronological.
    if (query.from) conditions.push(gte(hits.detectedAt, query.from));
    if (query.to) conditions.push(lte(hits.detectedAt, query.to));

    const order =
      query.sort === 'oldest'
        ? asc(hits.id)
        : query.sort === 'name'
          ? asc(hits.itemName)
          : desc(hits.id);

    const rows = this.database
      .select()
      .from(hits)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(order)
      .limit(query.limit)
      .offset(query.offset)
      .all();
    return rows.map((row) => ({
      id: row.id,
      listingId: row.listingId,
      searchId: row.searchId,
      itemName: row.itemName,
      price: row.price as Hit['price'],
      seller: row.seller === '' ? null : row.seller,
      hideoutToken: null, // expired by read time (~300 s TTL) — never persisted
      item: row.item as Hit['item'],
      deal: (row.deal as Hit['deal']) ?? null,
      detectedAt: row.detectedAt,
    }));
  }

  /** Auto-travel opted in AND the search is allowed to act right now. */
  isAutoTravelEnabled(searchId: string): boolean {
    const watcher = this.watchers.get(searchId);
    if (!watcher) return false;
    const { autoTravel, enabled, archivedAt } = watcher.row;
    return (
      autoTravel &&
      !isCalm(watcher) &&
      enabled &&
      archivedAt === null &&
      !this.detectionPaused &&
      this.roomEnabled(watcher)
    );
  }

  /** Narrow read used by the BuyAutomationService's travel-success subscriber. */
  isAutoBuyEnabled(searchId: string): boolean {
    const watcher = this.watchers.get(searchId);
    return watcher !== undefined && !isCalm(watcher) && watcher.row.autoBuy;
  }

  getSearchRef(searchId: string): TradeSearchRef | null {
    const watcher = this.watchers.get(searchId);
    return watcher ? this.toRef(watcher.row) : null;
  }

  /**
   * The league the operator is actually playing, inferred from watched searches
   * — the MOST COMMON league among them (archived included). Null when there
   * are no searches. Used by the price checker (#37): a price check has no
   * search context of its own, so it borrows the league the searches encode
   * rather than a hardcoded default.
   */
  getPrimaryLeague(): string | null {
    const counts = new Map<string, number>();
    for (const watcher of this.watchers.values()) {
      counts.set(watcher.row.league, (counts.get(watcher.row.league) ?? 0) + 1);
    }
    let best: string | null = null;
    let bestCount = 0;
    for (const [league, count] of counts) {
      if (count > bestCount) {
        best = league;
        bestCount = count;
      }
    }
    return best;
  }

  summary(): { total: number; byStatus: Record<string, number> } {
    const byStatus: Record<string, number> = {};
    for (const watcher of this.watchers.values()) {
      byStatus[watcher.status] = (byStatus[watcher.status] ?? 0) + 1;
    }
    return { total: this.watchers.size, byStatus };
  }

  /**
   * Whether ANY hit was ever recorded (onboarding checklist, #20). Reads a durable
   * signal — a single row in the hits table, which survives deleting the search
   * that produced it — so the "first hit" step never regresses when the operator
   * prunes searches. Monotonic + cached: once true it stays true for the session.
   */
  hasEverReceivedHit(): boolean {
    if (this.everReceivedHit) return true;
    this.everReceivedHit =
      this.database.select({ id: hits.id }).from(hits).limit(1).all().length > 0;
    return this.everReceivedHit;
  }

  isDetectionPaused(): boolean {
    return this.detectionPaused;
  }

  /** Whether this watcher's room permits running. Top-level searches (no room)
   *  have no room gate; a member defers to its room's master switch. */
  private roomEnabled(watcher: Watcher): boolean {
    const roomId = watcher.row.roomId;
    return roomId === null || (this.rooms.get(roomId)?.enabled ?? true);
  }

  /**
   * The single decision for an ENABLED, non-archived watcher: start it, or label
   * WHY it's held. Gate order = the reasons it can be blocked — global pause,
   * then its room's master switch. The individually-disabled and archived cases
   * are handled by callers (they own distinct 'stopped' labels); this method is
   * the one place the "enabled but not running" status is derived, so the toggle
   * (member.enabled) and the status can never disagree.
   */
  private startEnabledWatcher(watcher: Watcher): void {
    if (this.detectionPaused) {
      this.publishEngineStatus(watcher, 'paused', 'globally paused');
    } else if (!this.roomEnabled(watcher)) {
      this.publishEngineStatus(watcher, 'paused', 'room paused');
    } else {
      // startWatcher doesn't publish until the socket reports — so if the row was
      // sitting at a stale 'stopped'/'paused' (e.g. a re-enable), show 'pending'
      // at once, or the toggle (ON) and the status would disagree until connect.
      if (
        watcher.status === 'stopped' ||
        watcher.status === 'paused' ||
        watcher.status === 'halted'
      ) {
        this.publishEngineStatus(watcher, 'pending', null);
      }
      this.startWatcher(watcher);
    }
  }

  /**
   * Global pause/resume. Pausing halts every ENABLED search as PAUSED (distinct
   * from a per-search STOPPED) without clearing its enabled flag; resuming
   * brings them all back. Already-disabled searches are left untouched.
   */
  setDetectionPaused(paused: boolean): boolean {
    if (paused === this.detectionPaused) return this.detectionPaused;
    this.detectionPaused = paused;
    if (paused) {
      for (const watcher of this.watchers.values()) {
        // Skip searches already held by another gate: archived, individually
        // disabled, or in a disabled room — a global pause must not relabel them
        // (their own status is authoritative and resume's drip re-gates on it).
        if (!this.isEligibleToRun(watcher)) continue;
        this.stopEngines(watcher);
        // A halted member keeps its durable marker; publishEngineStatus lets the
        // held 'paused' display through, and resume re-derives it back to halted.
        this.publishEngineStatus(watcher, 'paused', 'globally paused');
      }
    } else {
      for (const watcher of this.watchers.values()) {
        if (!this.isEligibleToRun(watcher)) continue;
        if (watcher.health.halted) {
          // Stays halted through the pause — re-assert the display, since the drip
          // below won't start (and so won't relabel) it (review F1).
          this.publishEngineStatus(watcher, 'halted', watcher.health.lastDetail);
        } else if (watcher.health.stickyDegraded) {
          // Re-seed the recovery clock (review F3) — lastRecoveryAt froze while
          // paused, so the first post-resume sweep would otherwise fire a spurious
          // restart and step toward halted for time the search was HELD.
          watcher.health.lastRecoveryAt = Date.now();
          watcher.health.stableSince = null;
        }
      }
      // Drip the starts out one-by-one (see startPendingWatchers) so resuming with
      // many searches doesn't burst the ws-connect latch.
      this.startPendingWatchers();
    }
    this.publishSearchesChanged();
    return this.detectionPaused;
  }

  /** One scheduler tick — exposed for tests; production runs it on a timer. */
  async runSchedulerTick(): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      // Guard tripped → wind everything down and stay idle until reset.
      if (this.guard.tripped) {
        this.windDownForGuard();
        return;
      }
      if (this.detectionPaused) return;
      this.startPendingWatchers();
      this.sweepStickyDegraded();
      this.coverHalted();

      // Poll only the watchers whose ws is NOT currently connected — i.e. cover
      // the reconnect gap. When ws is up, the search is served by push and is
      // skipped here (no double traffic; matches a browser tab).
      const pollWatchers = [...this.watchers.values()].filter(
        (watcher) =>
          watcher.row.enabled &&
          watcher.row.archivedAt === null &&
          !isCalm(watcher) &&
          watcher.pollEngine !== null &&
          (!watcher.wsConnected || watcher.catchUpOwed),
      );
      if (pollWatchers.length === 0) return;
      // A returned socket's gap goes first; otherwise round-robin.
      let watcher = pollWatchers.find((candidate) => candidate.catchUpOwed);
      if (!watcher) {
        watcher = pollWatchers[this.roundRobinIndex % pollWatchers.length]!;
        this.roundRobinIndex = (this.roundRobinIndex + 1) % Math.max(pollWatchers.length, 1);
      }
      // Lingering-degraded fix (plan 43 throughput family): a transient tick
      // ERROR used to stick on the row forever because healthy ticks are
      // status-silent. Capture the pre-tick state — clearing must never erase a
      // degrade the tick itself just produced (a rateLimited tick re-labels the
      // detail, which the post-check sees). The rate-limited twin is emitted by
      // the poll engine itself ('polling (recovered)'). Sticky episodes are
      // owned by the stability window, not this.
      const hadTransientError =
        !watcher.health.stickyDegraded &&
        watcher.status === 'degraded' &&
        watcher.statusDetail === 'error';
      try {
        const poll = watcher.pollEngine as PollEngine;
        await poll.tick();
        if (watcher.catchUpOwed && watcher.pollEngine === poll && poll.isCaughtUp) {
          watcher.catchUpOwed = false;
          this.stopPollCoverage(watcher);
        }
        if (hadTransientError && watcher.statusDetail === 'error') {
          this.publishEngineStatus(watcher, 'active', 'polling (recovered)');
        }
      } catch (error) {
        // Raw reason to the logs only; the UI status carries a localized 'error' code.
        this.logger.warn(`poll tick failed: ${errorMessage(error)}`);
        this.publishEngineStatus(watcher, 'degraded', 'error');
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  /** At most one calm poll — exposed for tests; production runs it on the timer. */
  async runCalmTick(): Promise<void> {
    if (this.guard.tripped || this.detectionPaused) return;
    const running = [...this.watchers.values()].filter(
      (watcher) => isCalm(watcher) && watcher.pollEngine !== null && this.isEligibleToRun(watcher),
    );
    await this.calmSchedule.runDue(
      running,
      (watcher) => watcher.row.calmIntervalMinutes * MS_PER_MINUTE,
      (watcher) => this.pollCalmSearch(watcher),
    );
  }

  private async pollCalmSearch(watcher: Watcher): Promise<CalmPollResult> {
    const poll = watcher.pollEngine as PollEngine;
    const hadError = watcher.status === 'degraded' && watcher.statusDetail === 'error';
    try {
      await poll.tick();
    } catch (error) {
      // Live traffic has the budget: nothing wrong with the search.
      if (error instanceof BusyError) return 'skipped';
      if (watcher.pollEngine !== poll) return 'skipped';
      this.logger.warn(`calm poll failed: ${errorMessage(error)}`);
      this.publishEngineStatus(watcher, 'degraded', 'error');
      return 'polled';
    }
    if (watcher.pollEngine !== poll) return 'skipped';
    if (hadError && watcher.statusDetail === 'error') {
      this.publishEngineStatus(watcher, 'active', null);
    }
    return 'polled';
  }

  /**
   * The sticky-degraded sweep (plan 43), piggybacking the 12s scheduler tick:
   * clears an episode once the live socket has stayed healthy through the
   * stability window (D-deg-3), and recycles the engines of a still-broken one
   * on the recovery backoff ladder (D-deg-2) — via the guard-safe drip, never a
   * burst. Blind-family episodes sit out: guard-halted engines are null (the
   * post-reset drip owns them) and a missing session makes a recycle pointless
   * (the ws engine already retries on its own).
   */
  private sweepStickyDegraded(): void {
    const now = Date.now();
    const ladder = this.config.DEGRADED_RESTART_BACKOFF_MS;
    for (const watcher of this.watchers.values()) {
      // Per-watcher error boundary (review F2): one watcher's throw must never
      // abort the sweep (and, via the unhandled rejection, the whole tick).
      try {
        const health = watcher.health;
        if (!health.stickyDegraded) continue;
        if (!this.isEligibleToRun(watcher)) continue;
        // Stability clear: the socket came up and stayed up — episode over.
        if (
          watcher.wsConnected &&
          health.stableSince !== null &&
          now - health.stableSince >= this.config.DEGRADED_CLEAR_STABLE_MS
        ) {
          this.logger.log(
            `[${watcher.correlationId}] search ${watcher.row.id} recovered — stable for ${this.config.DEGRADED_CLEAR_STABLE_MS}ms`,
          );
          this.clearStickyDegraded(watcher, 'active', 'recovered');
          continue;
        }
        // Recovery restart: still down, engines live, backoff rung elapsed.
        if (health.halted) continue;
        if (watcher.wsConnected || watcher.wsEngine === null) continue;
        if (health.lastDetail === 'no-session' || health.lastDetail === 'guard-halted') continue;
        // A mass start-drip is in flight (review F4): restartViaDrip would null
        // this watcher's engines but startPendingWatchers early-returns behind the
        // latch, leaving it engine-null (blind) until a later tick. Defer instead.
        if (this.startingWatchers) continue;
        const waitMs = ladder[Math.min(health.recoveryAttempts, ladder.length - 1)]!;
        if (health.lastRecoveryAt !== null && now - health.lastRecoveryAt < waitMs) continue;
        // Ladder exhausted → HALTED (plan 44): stop burning ws-connect budget on a
        // search that won't heal; it waits for an explicit operator act (Restart /
        // its own toggle). The DURABLE marker (review F1) survives gate round-trips
        // so a bulk reopen can't revive it.
        // Never for 1013: that is GGG asking everyone to wait, not this search being
        // broken — halting would also end the poll that covers it (#12). It keeps
        // retrying on the last rung.
        if (
          health.recoveryAttempts >= this.config.DEGRADED_MAX_RECOVERY_ATTEMPTS &&
          health.lastDetail !== WS_RATE_LIMITED_DETAIL
        ) {
          health.halted = true;
          // Only the live socket is given up on; poll coverage stays (coverHalted).
          watcher.wsEngine?.stop();
          watcher.wsEngine = null;
          this.publishEngineStatus(watcher, 'halted', health.lastDetail);
          this.logger.warn(
            `[${watcher.correlationId}] search ${watcher.row.id} HALTED after ${health.recoveryAttempts} recovery attempts (${health.lastDetail ?? '?'})`,
          );
          continue;
        }
        health.recoveryAttempts += 1;
        health.lastRecoveryAt = now;
        this.logger.log(
          `[${watcher.correlationId}] search ${watcher.row.id} recovery restart #${health.recoveryAttempts} (${health.lastDetail ?? '?'})`,
        );
        // preserveStatus: the row keeps showing degraded until stability clears it.
        this.restartViaDrip(watcher, true);
      } catch (error) {
        this.logger.warn(
          `[${watcher.correlationId}] sticky-degraded sweep failed for ${watcher.row.id}: ${errorMessage(error)}`,
        );
      }
    }
  }

  /**
   * A halted search has no live socket but keeps detecting by poll — a long outage
   * must not leave it deaf. One place restores that cover after any pause or gate.
   */
  private coverHalted(): void {
    for (const watcher of this.watchers.values()) {
      if (!watcher.health.halted || watcher.pollEngine || !this.isEligibleToRun(watcher)) continue;
      const { query } = applyPurchaseMode(watcher.row.filters, watcher.row.purchaseMode);
      this.startPollCoverage(watcher, {
        search: this.toRef(watcher.row),
        query,
        correlationId: watcher.correlationId,
      });
    }
  }

  /**
   * The run-eligibility core (review F6): a watcher may run only when its intent
   * is ON, it isn't archived, and its room gate is open. The start/stop/sweep
   * sites compose their extra clauses (global pause, engine-null, status) on top
   * — this is the ONE place the gate set is spelled out, so a forgotten gate
   * (the class this whole delta was patching) can't recur.
   */
  private isEligibleToRun(watcher: Watcher): boolean {
    return watcher.row.enabled && watcher.row.archivedAt === null && this.roomEnabled(watcher);
  }

  /**
   * Manual operator restart (plan 43, D-deg-4): full engine recycle via the
   * guard-safe drip with a CLEAN slate — sticky flag, flap window and the
   * backoff ladder all reset, so the row honestly re-walks pending →
   * connecting → active (or re-degrades on its own merits).
   */
  restartSearch(searchId: string): SearchRuntimeInfo {
    const watcher = this.requireWatcher(searchId);
    watcher.health = freshHealth();
    this.restartViaDrip(watcher, false);
    this.publishSearchesChanged();
    return this.toRuntimeInfo(watcher);
  }

  /** Stops every engine; watchers auto-restart on the next tick post-reset. */
  private windDownForGuard(): void {
    for (const watcher of this.watchers.values()) {
      // Degrade every watcher whose INTENDED state is running — including one that
      // is transiently engine-null (a deal re-derive swap carried its prior
      // 'active' status but its drip restart hasn't fired yet, D-dw-20). Without
      // this, a guard trip landing in that window would freeze a lying 'active'
      // for the whole lockout while detection is actually dead (review S2).
      if (watcher.wsEngine || watcher.pollEngine || this.isEligibleToRun(watcher)) {
        this.stopEngines(watcher);
        // Sticky (plan 43 blind family): after the guard resets and the drip
        // restarts the engines, the row stays degraded until the stability
        // window proves the recovery — no instant 'active'. A calm search has no
        // socket to prove it with, so its flag would never clear.
        if (isCalm(watcher)) this.publishEngineStatus(watcher, 'degraded', 'guard-halted');
        else this.enterStickyDegraded(watcher, 'guard-halted');
      }
    }
  }

  /**
   * Start every enabled-but-not-yet-running watcher — ONE AT A TIME with a
   * DETECTION_STAGGER_MS gap between each. Enabling detection (or a post-guard
   * restart) with N searches otherwise fires N ws-connects in a burst and trips
   * the per-minute connect latch; dripping the starts out keeps it under the
   * ceiling. Fire-and-forget: callers (bootstrap / scheduler tick / resume)
   * return immediately while the starts drip. Re-entrancy is guarded — a tick or
   * resume that fires mid-drip is a no-op, so the same watcher is never
   * double-started; watchers that become pending during the drip are picked up
   * by the next tick.
   */
  private startPendingWatchers(): void {
    if (this.detectionPaused || this.startingWatchers) return;
    const pending = [...this.watchers.values()].filter(
      (watcher) =>
        this.isEligibleToRun(watcher) &&
        watcher.wsEngine === null &&
        watcher.pollEngine === null &&
        // 'stopped' (held) waits for an explicit re-enable; a halted watcher waits
        // for an explicit act — keyed off the DURABLE marker, since while a gate
        // holds it the status reads 'paused' not 'halted' (review F1).
        watcher.status !== 'stopped' &&
        !watcher.health.halted,
    );
    if (pending.length === 0) return;
    this.startingWatchers = true;
    void this.startWatchersStaggered(pending).finally(() => {
      this.startingWatchers = false;
    });
  }

  /**
   * Gap between staggered watcher starts: at least DETECTION_STAGGER_MS, but
   * never faster than the guard's ws-connect budget allows. Each start is a ws
   * connect that counts against GUARD_MAX_WS_CONNECTS_PER_MINUTE — dripping at
   * 500ms (120/min) against the default 12/min ceiling would let a single
   * 13+-search enable (room master switch, global resume, bootstrap) trip the
   * guard by itself. The headroom factor leaves ~1/6 of the budget for organic
   * reconnect churn sharing the same window.
   */
  private detectionStaggerGapMs(): number {
    const guardSafeGapMs = Math.ceil(
      (GUARD_WINDOW_MS / this.config.GUARD_MAX_WS_CONNECTS_PER_MINUTE) *
        GUARD_STAGGER_HEADROOM_FACTOR,
    );
    return Math.max(this.config.DETECTION_STAGGER_MS, guardSafeGapMs);
  }

  private async startWatchersStaggered(pending: Watcher[]): Promise<void> {
    for (let index = 0; index < pending.length; index += 1) {
      const watcher = pending[index]!;
      // A gap is real elapsed time — re-check under current state: the watcher may
      // have been paused, removed/re-pointed, stopped, or already started since the
      // snapshot was taken.
      if (this.detectionPaused) return;
      if (this.watchers.get(watcher.row.id) !== watcher) continue;
      // A gap is real elapsed time — re-check EVERY gate under current state
      // (isEligibleToRun covers the room gate, which can close mid-drip), plus:
      // already started, held, or a durable halt (review F1).
      if (
        !this.isEligibleToRun(watcher) ||
        watcher.wsEngine !== null ||
        watcher.pollEngine !== null ||
        watcher.status === 'stopped' ||
        watcher.health.halted
      ) {
        continue;
      }
      this.startWatcher(watcher);
      // The gap is for socket connects; a calm start opens none.
      if (index < pending.length - 1 && !isCalm(watcher)) {
        await sleep(this.detectionStaggerGapMs());
      }
    }
  }

  private engineFactory(kind: EngineFactory['kind']): EngineFactory | undefined {
    return this.engineRegistry.find((factory) => factory.kind === kind);
  }

  /** What earlier runs of a calm search already turned into hits. */
  private fetchedListingIds(searchId: string): Set<string> {
    const rows = this.database
      .select({ listingId: hits.listingId })
      .from(hits)
      .where(eq(hits.searchId, searchId))
      .orderBy(desc(hits.id))
      .limit(this.config.SEEN_IDS_CAP)
      .all();
    // Oldest first: the seen-set evicts in insertion order.
    return new Set(rows.reverse().map((row) => row.listingId));
  }

  /**
   * Start a search: bring up the persistent ws engine (one socket, like a
   * browser tab) AND poll coverage for the gap until ws connects. No engine
   * selection / probe — the ws connection attempt is its own test, and poll
   * always covers while ws isn't connected.
   */
  private startWatcher(watcher: Watcher): void {
    const { query, applied } = applyPurchaseMode(watcher.row.filters, watcher.row.purchaseMode);
    if (!applied) {
      this.publishLog(
        'warn',
        `${watcher.row.id}: purchase mode "${watcher.row.purchaseMode}" has no verified API mapping — using the query's own status`,
        watcher.correlationId,
      );
    }
    const context = {
      search: this.toRef(watcher.row),
      query,
      correlationId: watcher.correlationId,
      ...(watcher.wsLostAtMs === null ? {} : { coverSinceMs: watcher.wsLostAtMs }),
    };

    if (isCalm(watcher)) {
      this.startPollEngine(watcher, this.engineFactory('calm'), {
        ...context,
        seenIds: this.fetchedListingIds(watcher.row.id),
      });
      return;
    }

    watcher.wsConnected = false;
    watcher.wsRateLimited = false;
    const wsFactory = this.engineFactory('ws');
    if (wsFactory) {
      const ws = wsFactory.create();
      watcher.wsEngine = ws;
      ws.start(context, {
        onListings: (listings) => this.recordHits(watcher, listings),
        onStatus: (status, detail) => this.onWsStatus(watcher, status, detail),
        onDropped: (count) => this.recordMissed(watcher, count),
      });
    }
    // Cover the gap until ws connects (and forever if there is no ws factory).
    this.startPollCoverage(watcher, context);
  }

  /**
   * Enter (or refresh) the sticky-degraded state (plan 43, D-deg-1). Publishes
   * the degraded status once with the episode's detail; while sticky, the
   * ws/poll handlers suppress their own publishes so the flag can't be talked
   * over — it clears only via the stability window or a manual restart.
   */
  private enterStickyDegraded(watcher: Watcher, detail: string): void {
    const alreadySticky = watcher.health.stickyDegraded;
    watcher.health.stickyDegraded = true;
    watcher.health.degradedSince ??= new Date().toISOString();
    watcher.health.lastDetail = detail;
    watcher.health.stableSince = null;
    if (!alreadySticky) {
      // Seed the recovery clock at entry so the first restart fires one full
      // backoff rung after the episode began, not immediately.
      watcher.health.lastRecoveryAt = Date.now();
    }
    this.publishEngineStatus(watcher, 'degraded', detail);
  }

  private clearStickyDegraded(watcher: Watcher, status: EngineStatus, detail: string | null): void {
    watcher.health = freshHealth();
    this.publishEngineStatus(watcher, status, detail);
  }

  /** ws connected → drop poll; ws lost/connecting → (re)start fresh poll coverage. */
  private onWsStatus(watcher: Watcher, status: EngineStatus, detail: string | null): void {
    if (status === 'active') {
      watcher.wsConnected = true;
      watcher.wsRateLimited = false;
      // The socket does not replay what was listed while it was away: coverage
      // stays until the scheduler has given it one more round over the gap.
      if (watcher.wsLostAtMs !== null && watcher.pollEngine) watcher.catchUpOwed = true;
      else this.stopPollCoverage(watcher);
      watcher.wsLostAtMs = null;
      if (watcher.health.stickyDegraded) {
        // Sticky: a reconnect starts the stability countdown instead of an
        // instant 'active' — the flap-free window is what clears the flag
        // (D-deg-3, swept by the scheduler tick).
        watcher.health.stableSince ??= Date.now();
        return;
      }
      this.publishEngineStatus(watcher, 'active', detail);
      return;
    }
    // connecting / degraded — ws is not serving; poll must cover the gap.
    const wasRateLimited = watcher.wsRateLimited;
    if (watcher.wsConnected) watcher.wsLostAtMs = Date.now();
    watcher.wsConnected = false;
    watcher.catchUpOwed = false;
    watcher.wsRateLimited = detail === WS_RATE_LIMITED_DETAIL;
    if (!watcher.pollEngine && watcher.row.enabled) {
      const { query } = applyPurchaseMode(watcher.row.filters, watcher.row.purchaseMode);
      this.startPollCoverage(watcher, {
        search: this.toRef(watcher.row),
        query,
        correlationId: watcher.correlationId,
        ...(watcher.wsLostAtMs === null ? {} : { coverSinceMs: watcher.wsLostAtMs }),
      });
    }
    if (status === 'degraded') {
      // Flap window: every ws-level degrade is a drop candidate (D-deg-1).
      const now = Date.now();
      watcher.health.wsDrops.push(now);
      watcher.health.wsDrops = watcher.health.wsDrops.filter(
        (at) => now - at <= this.config.DEGRADED_FLAP_WINDOW_MS,
      );
      // Sticky families: 1013 + the blind gates enter immediately; ordinary
      // reconnect churn only once it becomes a PATTERN (Q2: pattern-only).
      if (
        detail === WS_RATE_LIMITED_DETAIL ||
        detail === 'no-session' ||
        detail === 'guard-halted'
      ) {
        this.enterStickyDegraded(watcher, detail);
        return;
      }
      if (watcher.health.wsDrops.length >= this.config.DEGRADED_FLAP_DROPS) {
        this.enterStickyDegraded(watcher, 'ws-unstable');
        return;
      }
    }
    if (watcher.health.stickyDegraded) {
      // A new close during the stability countdown resets it; the displayed
      // status is already the sticky degraded — nothing to publish.
      watcher.health.stableSince = null;
      return;
    }
    // Publish when: no poll (ws owns the display), OR entering the 1013 wait (surface
    // it over poll), OR just LEFT the 1013 wait — clear the stale message even though
    // poll still covers, since poll emits no status on steady ticks so nothing else
    // would refresh the display.
    if (!watcher.pollEngine || watcher.wsRateLimited || wasRateLimited) {
      this.publishEngineStatus(watcher, status, detail);
    }
  }

  private onPollStatus(watcher: Watcher, status: EngineStatus, detail: string | null): void {
    // ws push wins the display when connected; ignore poll chatter then.
    if (watcher.wsConnected) return;
    // Sticky suppression (poll's reassuring 'active' vs an open episode, incl.
    // the 1013 wait) lives in publishEngineStatus — the one phase setter. A poll
    // DEGRADATION still passes so a real coverage gap surfaces with its reason.
    this.publishEngineStatus(watcher, status, detail);
  }

  private startPollCoverage(watcher: Watcher, context: EngineContext): void {
    if (watcher.pollEngine || watcher.wsConnected) return;
    this.startPollEngine(watcher, this.engineFactory('poll'), context);
  }

  private startPollEngine(
    watcher: Watcher,
    factory: EngineFactory | undefined,
    context: EngineContext,
  ): void {
    if (!factory) return;
    const poll = factory.create();
    watcher.pollEngine = poll;
    poll.start(context, {
      onListings: (listings) => this.recordHits(watcher, listings),
      onStatus: (status, detail) => this.onPollStatus(watcher, status, detail),
      onDropped: (count) => this.recordMissed(watcher, count),
    });
  }

  private stopPollCoverage(watcher: Watcher): void {
    watcher.pollEngine?.stop();
    watcher.pollEngine = null;
  }

  private stopEngines(watcher: Watcher): void {
    watcher.wsEngine?.stop();
    watcher.wsEngine = null;
    watcher.pollEngine?.stop();
    watcher.pollEngine = null;
    watcher.wsConnected = false;
    watcher.wsLostAtMs = null;
    watcher.catchUpOwed = false;
  }

  private recordMissed(watcher: Watcher, count: number): void {
    watcher.missedCount += count;
    this.publishLog(
      'warn',
      `[${watcher.row.label}] ${count} detected listing(s) could not be fetched`,
      watcher.correlationId,
    );
    this.publishSearchesChanged();
  }

  private recordHits(watcher: Watcher, listings: Listing[]): void {
    if (listings.length === 0) return;
    // Group by OFFER identity via the single authority (LiveOfferRegistry): GGG re-serves
    // the same offer under fresh ids across poll cycles / ws↔poll handoffs (esp. right
    // after a travel re-queries). A NEW offer is a real hit (stored once + auto-travel/buy
    // act); the SAME offer re-served under a NEW id is an UPDATE (feed moves it to the top,
    // NO re-action — auto-travel/buy ignore `hit-updated`); a same-id re-serve drops.
    const fresh: Listing[] = [];
    const updated: Listing[] = [];
    for (const listing of listings) {
      const outcome = this.offerRegistry.ingest(listing);
      if (outcome === 'new') fresh.push(listing);
      else if (outcome === 'updated') updated.push(listing);
    }
    // New offers: one transaction (better-sqlite3 is synchronous) → a single commit/fsync
    // per burst, and no partial DB state if a row throws mid-loop (PERF-4).
    if (fresh.length > 0) {
      // Decorations are computed BEFORE the insert so their columns (the deal
      // JSON) land in the same transaction as the hit row (plan 41, D-dw-5).
      const decorations = new Map(
        fresh.map((listing) => [listing.listingId, this.hitDecorators.decorate(listing)]),
      );
      try {
        this.database.transaction((tx) => {
          for (const listing of fresh) {
            tx.insert(hits)
              .values({
                searchId: listing.searchId,
                listingId: listing.listingId,
                itemName: listing.itemName,
                price: listing.price,
                seller: listing.seller ?? '',
                item: listing.item,
                detectedAt: listing.detectedAt,
                deal: decorations.get(listing.listingId)?.hitColumns?.deal ?? null,
              })
              .run();
          }
        });
      } catch (error) {
        // The alert matters more than the history row: report the failure, carry on.
        this.publishLog(
          'error',
          `could not store ${fresh.length} hit(s): ${errorMessage(error)}`,
          watcher.correlationId,
        );
      }
      // Bookkeeping + domain events only after the write was attempted.
      this.everReceivedHit = true;
      for (const listing of fresh) {
        watcher.hitCount += 1;
        watcher.lastHitAt = listing.detectedAt;
        this.hitsSincePrune += 1;
        const decoration = decorations.get(listing.listingId) ?? null;
        // Suppressed = persisted but silent (deal sub-threshold, D-dw-5).
        if (decoration?.suppressAlert) continue;
        this.realtimeBus.publish(decoration ? decoration.event : { type: 'hit', listing });
        // autoTravel / autoBuy: the Travel + Buy services consume hit/deal/travel events.
      }
      if (this.hitsSincePrune >= PRUNE_EVERY_HITS) {
        this.hitsSincePrune = 0;
        this.pruneHits();
      }
    }
    // Re-served offers (new id, already-known offer): refresh the feed only — the web
    // folds it onto the existing entity and moves it to the top. No DB row, no re-action.
    for (const listing of updated) {
      watcher.lastHitAt = listing.detectedAt;
      const decoration = this.hitDecorators.decorate(listing);
      if (decoration?.suppressAlert) continue;
      this.realtimeBus.publish(
        decoration ? decoration.updatedEvent : { type: 'hit-updated', listing },
      );
    }
  }

  /** Bounded growth: keep only the newest HITS_MAX_ROWS rows. */
  private pruneHits(): void {
    this.database.run(sql`
      DELETE FROM hits WHERE id <= (
        SELECT id FROM hits ORDER BY id DESC
        LIMIT 1 OFFSET ${this.config.HITS_MAX_ROWS}
      )
    `);
  }

  /** Display engine kind: ws while connected, poll while it covers a gap. */
  private currentEngineKind(watcher: Watcher): EngineKind | null {
    if (watcher.wsConnected) return 'ws';
    if (watcher.pollEngine) return 'poll';
    return null;
  }

  /**
   * THE phase setter (plan 44, D-ph-3) — every status transition flows through
   * here, so the machine's rules live in ONE place:
   * - Sticky suppression: while a sticky-degraded episode is open, a running-ish
   *   signal (pending/connecting/active) must not talk over the flag — only the
   *   stability window / restart / an explicit per-search act clears it (they
   *   reset `health` first, which disarms this rewrite).
   * - Held statuses (stopped/paused) always pass — a closed gate outranks
   *   health (D-ph-2); the episode's history stays in `health` for the reopen.
   */
  private publishEngineStatus(watcher: Watcher, status: EngineStatus, detail: string | null): void {
    const runningIsh = status === 'active' || status === 'connecting' || status === 'pending';
    if (runningIsh && watcher.health.halted) {
      // Durable halt outranks everything (review F1): a gate reopen tries to
      // re-'pending' the watcher, but a halted search must stay halted until an
      // explicit act clears `health` via freshHealth().
      status = 'halted';
      detail = watcher.health.lastDetail;
    } else if (runningIsh && watcher.health.stickyDegraded) {
      // Sticky suppression: don't let a running-ish signal talk over an open
      // degraded episode; only the stability window / restart clears it.
      status = 'degraded';
      detail = watcher.health.lastDetail;
    }
    watcher.status = status;
    watcher.statusDetail = detail;
    this.realtimeBus.publish({
      type: 'engine-status',
      searchId: watcher.row.id,
      engine: this.currentEngineKind(watcher) ?? 'poll',
      status,
    });
  }

  private assertAutoTravelAllowed(
    autoTravel: boolean,
    resolvedQuery: unknown,
    purchaseMode: PurchaseMode | null,
  ): void {
    if (!autoTravel) return;
    const { query } = applyPurchaseMode(resolvedQuery, purchaseMode);
    if (queryStatusOption(query) !== 'securable') {
      throw new BadRequestException(
        'auto-travel needs Instant Buyout listings (status "securable") — only they carry a hideout token',
      );
    }
  }

  /**
   * Buy automation is independent of auto-travel (D-19) — only the macOS
   * `control` permission gates it (decision #2 = B). It still triggers only on a
   * travel `success` (auto OR manual), so it acts once the character is at the
   * seller. Rejected at the API boundary so a search can never persist an
   * unsatisfiable intent; the desktop adapters re-check at the resource boundary.
   */
  private assertAutoBuyAllowed(autoBuy: boolean): void {
    if (!autoBuy) return;
    if (!this.gate.canControl()) {
      throw new BadRequestException('grant Screen Recording + Accessibility to enable auto-buy');
    }
  }

  private parseRef(input: string, league: string | undefined): TradeSearchRef {
    try {
      return parseSearchInput(input, league ?? this.config.DEFAULT_LEAGUE);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'invalid input');
    }
  }

  private requireWatcher(searchId: string): Watcher {
    const watcher = this.watchers.get(searchId);
    if (!watcher) throw new NotFoundException(`search ${searchId} is not watched`);
    return watcher;
  }

  private requireRoom(roomId: string): RoomState {
    const room = this.rooms.get(roomId);
    if (!room) throw new NotFoundException(`room ${roomId} does not exist`);
    return room;
  }

  /** Current flattened order + membership, as the layout algebra consumes it.
   *  ACTIVE searches only — archived ones live outside the layout (#35). */
  private layoutSearchStates(): LayoutSearchState[] {
    return [...this.watchers.values()]
      .filter((watcher) => watcher.row.archivedAt === null)
      .map((watcher) => ({
        id: watcher.row.id,
        roomId: watcher.row.roomId,
      }));
  }

  private currentLayout(): SearchLayoutEntry[] {
    return buildLayout(
      this.layoutSearchStates(),
      [...this.rooms.values()].map((room) => ({ id: room.id, position: room.position })),
    );
  }

  /**
   * Persist a canonical layout: one shared 0..N-1 sequence over the top level
   * (rooms + ungrouped searches), 0..M within each room, membership included.
   * Callers wrap this in their transaction so structural changes land atomically.
   */
  private persistLayout(tx: Pick<SniperDatabase, 'update'>, layout: SearchLayoutEntry[]): void {
    layout.forEach((entry, topLevelIndex) => {
      if (entry.kind === 'search') {
        tx.update(searches)
          .set({ position: topLevelIndex, roomId: null })
          .where(eq(searches.id, entry.id))
          .run();
        return;
      }
      tx.update(rooms).set({ position: topLevelIndex }).where(eq(rooms.id, entry.id)).run();
      entry.searchIds.forEach((memberId, memberIndex) => {
        tx.update(searches)
          .set({ position: memberIndex, roomId: entry.id })
          .where(eq(searches.id, memberId))
          .run();
      });
    });
  }

  /** Rebuild the watchers Map (flattened order + membership) and room order from a layout. */
  private applyLayoutToMemory(layout: SearchLayoutEntry[], flattened: LayoutSearchState[]): void {
    const currentWatchers = new Map(this.watchers);
    this.watchers.clear();
    for (const state of flattened) {
      const watcher = currentWatchers.get(state.id);
      if (!watcher) continue;
      watcher.row = { ...watcher.row, roomId: state.roomId };
      this.watchers.set(state.id, watcher);
    }
    // Archived watchers live outside the layout (#35) — re-append them in their
    // previous relative order so a reorder never drops them from the Map.
    for (const [watcherId, watcher] of currentWatchers) {
      if (!this.watchers.has(watcherId)) this.watchers.set(watcherId, watcher);
    }
    const currentRooms = new Map(this.rooms);
    this.rooms.clear();
    for (const entry of layout) {
      if (entry.kind !== 'room') continue;
      const room = currentRooms.get(entry.id);
      if (room) this.rooms.set(entry.id, room);
    }
    this.syncRoomPositions(layout);
  }

  /** Refresh each room's remembered top-level index (the empty-room anchor). */
  private syncRoomPositions(layout: SearchLayoutEntry[]): void {
    layout.forEach((entry, topLevelIndex) => {
      if (entry.kind !== 'room') return;
      const room = this.rooms.get(entry.id);
      if (room) room.position = topLevelIndex;
    });
  }

  /** DB rows in flattened canonical order (bootstrap) — see onApplicationBootstrap.
   *  Archived rows live outside the layout and append at the end (#35). */
  private rowsInFlattenedOrder(): Array<typeof searches.$inferSelect> {
    const allRows = this.database.select().from(searches).all();
    const rows = allRows.filter((row) => row.archivedAt === null);
    const archivedRows = allRows
      .filter((row) => row.archivedAt !== null)
      .sort((first, second) => first.archivedAt!.localeCompare(second.archivedAt!));
    interface ScopedToken {
      position: number;
      addedAt: string;
      rows: Array<typeof searches.$inferSelect>;
    }
    const byScope = (first: ScopedToken, second: ScopedToken): number =>
      first.position - second.position || first.addedAt.localeCompare(second.addedAt);
    const memberTokensByRoom = new Map<string, ScopedToken[]>();
    const topLevelTokens: ScopedToken[] = [];
    for (const row of rows) {
      const token: ScopedToken = {
        position: row.position ?? Number.MAX_SAFE_INTEGER,
        addedAt: row.addedAt,
        rows: [row],
      };
      const roomId = row.roomId !== null && this.rooms.has(row.roomId) ? row.roomId : null;
      if (roomId === null) {
        topLevelTokens.push(token);
      } else {
        memberTokensByRoom.set(roomId, [...(memberTokensByRoom.get(roomId) ?? []), token]);
      }
    }
    for (const room of this.rooms.values()) {
      const memberTokens = (memberTokensByRoom.get(room.id) ?? []).sort(byScope);
      topLevelTokens.push({
        position: room.position,
        addedAt: room.addedAt,
        rows: memberTokens.flatMap((token) => token.rows),
      });
    }
    return [...topLevelTokens.sort(byScope).flatMap((token) => token.rows), ...archivedRows];
  }

  /** Restore hitCount + lastHitAt for ALL watchers in one grouped query (PERF-6). */
  private hydrateAllHitStats(): void {
    const rows = this.database
      .select({
        searchId: hits.searchId,
        total: sql<number>`count(*)`,
        last: sql<string | null>`max(${hits.detectedAt})`,
      })
      .from(hits)
      .groupBy(hits.searchId)
      .all();
    for (const stats of rows) {
      const watcher = this.watchers.get(stats.searchId);
      if (!watcher) continue;
      watcher.hitCount = stats.total ?? 0;
      watcher.lastHitAt = stats.last ?? null;
    }
  }

  private createWatcher(
    row: ManagedSearch,
    marketPrice: MarketPriceSnapshot | null = null,
  ): Watcher {
    const archived = row.archivedAt !== null;
    return {
      row,
      wsEngine: null,
      pollEngine: null,
      wsConnected: false,
      wsLostAtMs: null,
      catchUpOwed: false,
      wsRateLimited: false,
      status: row.enabled && !archived ? 'pending' : 'stopped',
      statusDetail: archived ? 'archived' : row.enabled ? null : 'paused',
      health: freshHealth(),
      correlationId: randomUUID(),
      hitCount: 0,
      missedCount: 0,
      lastHitAt: null,
      marketPrice,
    };
  }

  private rowToManagedSearch(row: typeof searches.$inferSelect): ManagedSearch {
    return {
      id: row.id,
      realm: row.realm as Realm,
      league: row.league,
      label: row.label,
      autoTravel: row.autoTravel,
      autoBuy: row.autoBuy,
      enabled: row.enabled,
      purchaseMode: (row.purchaseMode as PurchaseMode | null) ?? null,
      filters: row.filters,
      addedAt: row.addedAt,
      detectionMode: row.detectionMode === 'calm' ? 'calm' : 'live',
      calmIntervalMinutes: row.calmIntervalMinutes,
      // A stale membership (room row gone) self-heals to top-level.
      roomId: row.roomId !== null && this.rooms.has(row.roomId) ? row.roomId : null,
      archivedAt: row.archivedAt,
      dealWatch: this.readDealWatchColumn(row.id, row.dealWatch),
    };
  }

  /** Contract-validated deal_watch read (review F11): malformed JSON → ordinary search + warn. */
  private readDealWatchColumn(searchId: string, value: unknown): DealWatchState | null {
    if (value === null || value === undefined) return null;
    const state = parseDealWatchState(value);
    if (state === null) {
      this.logger.warn(`search ${searchId}: malformed deal_watch state ignored`);
    }
    return state;
  }

  private toRef(row: ManagedSearch): TradeSearchRef {
    return { realm: row.realm, league: row.league, searchId: row.id };
  }

  private toRuntimeInfo(watcher: Watcher): SearchRuntimeInfo {
    return {
      ...watcher.row,
      engine: this.currentEngineKind(watcher),
      status: watcher.status,
      statusDetail: watcher.statusDetail,
      degradedSince: watcher.health.stickyDegraded ? watcher.health.degradedSince : null,
      hitCount: watcher.hitCount,
      missedCount: watcher.missedCount,
      lastHitAt: watcher.lastHitAt,
      marketPrice: this.composeMarketPrice(watcher),
    };
  }

  /** Deal rows serve their live baseline; ordinary rows the hourly snapshot (D-dw-14). */
  private composeMarketPrice(watcher: Watcher): MarketPriceSnapshot | null {
    const dealWatch = watcher.row.dealWatch;
    if (dealWatch !== null) {
      if (dealWatch.baseline === null) return null;
      return {
        baseline: dealWatch.baseline,
        divinePriceExalted: dealWatch.divinePriceExalted,
        nextCheckAt: dealWatch.nextRefreshAt,
      };
    }
    return watcher.marketPrice;
  }

  private publishSearchesChanged(): void {
    this.realtimeBus.publish({
      type: 'searches-changed',
      searches: [...this.watchers.values()].map((watcher) => watcher.row),
    });
  }

  private publishLog(
    level: 'info' | 'warn' | 'error',
    message: string,
    correlationId: string,
  ): void {
    this.logger[level === 'info' ? 'log' : level](message);
    this.realtimeBus.publish({
      type: 'log',
      level,
      message,
      correlationId,
      at: new Date().toISOString(),
    });
  }
}
