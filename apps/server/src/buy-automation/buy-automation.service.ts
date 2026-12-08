import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { BuyAutomationEvent, DomainEvent } from '@poe-sniper/shared';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { errorMessage } from '../util/error-message.js';
import { BuySessionLock } from '../events/buy-session-lock.service.js';
import { RealtimeBus } from '../events/realtime-bus.js';
import {
  CAPTURE_SOURCE,
  INPUT_CONTROLLER,
  TRADE_VISION,
  USER_INPUT_WATCHER,
} from '../platform/platform.tokens.js';
import type {
  CaptureSource,
  InputController,
  RawFrame,
  TradeVision,
  UserInputWatcher,
} from '../platform/ports.js';
import { PermissionDeniedError } from '../permissions/permission-denied.error.js';
import { PermissionGateService } from '../permissions/permission-gate.service.js';
import { SearchManager } from '../search/search-manager.js';
import { AppSettingsService } from '../settings/app-settings.service.js';

type BuyPhase = BuyAutomationEvent['phase'];

/** Bound on pending one-shot manual-buy intents (each is consumed on the
 *  matching travel success; this only caps listings that never travel). */
const MANUAL_BUY_INTENT_CAP = 50;

/** Focus confirm: poll the frontmost-pid focus check up to this many times
 *  (BUY_FOCUS_VERIFY_MS apart) — covers Wine/fullscreen Space-switch lag. */
const FOCUS_CONFIRM_ATTEMPTS = 8;

/** Abortable delay — rejects if the signal fires first (so awaits unwind promptly). */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

/**
 * Races a port-call promise against the abort signal so a HUNG desktop call
 * (osascript / getSources cannot be cancelled natively) still rejects when the
 * run-level deadline or user-input fires — guaranteeing the pipeline unwinds to
 * `finally` and the single-flight lock resets (the original promise may dangle).
 */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Buy automation orchestrator (Phase 2, Electron-only). Subscribes to the
 * RealtimeBus and, on a SUCCESSFUL travel (auto OR manual — independent of the
 * auto-travel toggle, D-19) for an auto-buy search, runs the pipeline:
 * focus + verify → capture loop until the trade window is detected →
 * locate the item → verify-then-act → human-like cursor MOVE (NO click,
 * decision #8). It touches only the game window (never the trade API) and never
 * blocks the sequential travel queue (it fires async, off the bus).
 *
 * Safety: the macOS `control` gate is re-checked live before acting; any real
 * user input aborts the in-flight move; a hard wall-clock deadline guarantees
 * the run can never wedge the single-flight lock; and the desktop adapters
 * re-check the gate at the resource boundary (decision #3).
 */
@Injectable()
export class BuyAutomationService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(BuyAutomationService.name);
  private unsubscribe: (() => void) | null = null;
  /** One buy at a time — a second trigger while a buy runs is ignored. */
  private running = false;
  /** Listing ids the operator clicked "Buy" on — buy on their next travel
   *  success even if the search's autoBuy is off. One-shot (consumed on use). */
  private readonly forceBuyListingIds = new Set<string>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RealtimeBus) private readonly realtimeBus: RealtimeBus,
    @Inject(SearchManager) private readonly searchManager: SearchManager,
    @Inject(PermissionGateService) private readonly gate: PermissionGateService,
    @Inject(CAPTURE_SOURCE) private readonly capture: CaptureSource,
    @Inject(TRADE_VISION) private readonly vision: TradeVision,
    @Inject(INPUT_CONTROLLER) private readonly input: InputController,
    @Inject(USER_INPUT_WATCHER) private readonly userInput: UserInputWatcher,
    @Inject(BuySessionLock) private readonly buyLock: BuySessionLock,
    @Inject(AppSettingsService) private readonly settings: AppSettingsService,
  ) {}

  onApplicationBootstrap(): void {
    this.unsubscribe = this.realtimeBus.subscribe((event) => this.maybeBuy(event));
  }

  onApplicationShutdown(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Records a one-shot manual-buy intent (the live-hits Buy button): the buy
   * pipeline will run on this listing's next travel success even when the
   * search's autoBuy toggle is off. The endpoint enqueues the travel separately.
   */
  requestManualBuy(listingId: string): void {
    this.forceBuyListingIds.add(listingId);
    while (this.forceBuyListingIds.size > MANUAL_BUY_INTENT_CAP) {
      const oldest = this.forceBuyListingIds.values().next().value;
      if (oldest === undefined) break;
      this.forceBuyListingIds.delete(oldest);
    }
  }

  /**
   * Cancels a pending manual-buy intent (review CORR-1). The buy/retry endpoint
   * marks the intent BEFORE re-resolving; when the re-resolve reports the offer
   * gone (or is refused) no travel ever fires, so the intent would linger and a
   * later Travel-ONLY re-resolve on the same listing could inherit it and buy.
   * Evicting on that branch keeps the buy intent from crossing the Travel/Buy line.
   */
  clearManualBuy(listingId: string): void {
    this.forceBuyListingIds.delete(listingId);
  }

  private maybeBuy(event: DomainEvent): void {
    if (event.type !== 'travel') return;
    // Fires on ANY travel success — auto OR manual (D-19): Buy is independent of
    // the auto-travel toggle, but still acts only once the character has arrived
    // at the seller (a travel success), so there is no capture/teleport race.
    // A Buy click covers ONE travel: if that travel fails, a later plain Travel
    // to the same listing must not inherit it.
    if (event.phase === 'failed' && event.listingId !== null) {
      this.forceBuyListingIds.delete(event.listingId);
    }
    if (event.phase !== 'success') return;
    if (event.searchId === null) return;
    // Buy if the search opted into autoBuy, OR the operator clicked Buy on this
    // listing (a one-shot manual intent — consume it). Manual buy fires even with
    // autoBuy off; both still require the live control gate below.
    const forced = event.listingId !== null && this.forceBuyListingIds.delete(event.listingId);
    if (!forced && !this.searchManager.isAutoBuyEnabled(event.searchId)) return;
    // Optimization: skip when the gate is closed. The adapters re-check at the
    // resource boundary, so this is not the sole guard (decision #3).
    if (!this.gate.canControl()) return;
    // Fire async, OFF the bus — must never block the sequential travel queue.
    void this.run(event.searchId, event.listingId, event.itemName);
  }

  private async run(
    searchId: string,
    listingId: string | null,
    itemName: string | null,
  ): Promise<void> {
    if (this.running) {
      this.logger.debug('buy skipped — another buy is already running');
      return;
    }
    this.running = true;
    // Hold the buy session for the WHOLE run (incl. return-to-hideout) so no other
    // search travels/buys until we're done — released in `finally`.
    this.buyLock.begin();
    const controller = new AbortController();
    // Hard wall-clock deadline over the WHOLE pipeline. With `untilAbort` on
    // every port await, a hung osascript/getSources can never strand the run —
    // the lock always resets (REL-2/3). `timedOut` distinguishes it from a
    // user-input abort for the emitted phase.
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.BUY_RUN_TIMEOUT_MS);
    let stopWatching: (() => void) | null = null;
    try {
      // Live re-check: a revocation since toggle-on aborts before any action.
      try {
        this.gate.assert('control');
      } catch (error) {
        if (error instanceof PermissionDeniedError) {
          this.emit('failed', searchId, listingId, itemName, 'permission revoked');
          return;
        }
        throw error;
      }

      stopWatching = this.userInput.onRealInput(() => controller.abort());
      this.emit('started', searchId, listingId, itemName, null);

      // Focus, then CONFIRM it actually took — Wine `activate` can silently
      // no-op, and bringing a (fullscreen) window forward can lag a Space switch,
      // so poll the frontmost-pid check briefly rather than checking once.
      await untilAbort(this.capture.focusGameWindow(), controller.signal);
      if (!(await this.confirmFocus(controller.signal))) {
        this.emit('failed', searchId, listingId, itemName, 'focus-failed');
        return;
      }

      // Capture↔analyse pipeline: wait for the shop to OPEN (gated on the merchant
      // UI — the teleport loading screen varies by the seller's hideout, so we must
      // not gate on the loading art), then for the item, then place the cursor.
      // Emits window-found / item-located internally.
      const outcome = await this.acquireAndPlace(searchId, listingId, itemName, controller.signal);
      if (outcome === 'aborted') {
        this.emitAbortOutcome(timedOut, searchId, listingId, itemName);
        return; // operator intervened — don't auto-return
      }
      if (outcome === 'moved') {
        this.emit('moved', searchId, listingId, itemName, null);
      } else if (outcome === 'item-sold') {
        this.emit('failed', searchId, listingId, itemName, 'item-sold');
      } else {
        this.emit('failed', searchId, listingId, itemName, 'trade-window-not-found');
      }
      // The cursor is placed (or the item was gone). The return is keyboard-only (Esc +
      // `/hideout`) plus a teleport, and the operator is EXPECTED to be active now —
      // grabbing the item, then moving around once home. Stop watching for "user input"
      // so their activity can no longer abort the return; only the run deadline bounds it.
      stopWatching?.();
      stopWatching = null;
      // We traveled to the seller's hideout — close the shop and return to OURS.
      await this.returnToHideout(searchId, listingId, itemName, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        this.emitAbortOutcome(timedOut, searchId, listingId, itemName);
      } else {
        this.emit('failed', searchId, listingId, itemName, errorMessage(error));
      }
    } finally {
      clearTimeout(deadline);
      stopWatching?.();
      controller.abort();
      this.running = false;
      this.buyLock.end(); // release the session — other searches may travel/buy again
    }
  }

  /**
   * After the buy (or item-sold / no-shop), bring the character home: wait
   * BUY_RETURN_DELAY_MS → Esc (close shop) → type the `/hideout` chat command → wait
   * BUY_HIDEOUT_WAIT_MS for the teleport, then emit `returned`. The caller stops the
   * user-input watcher before calling this, so the operator's own activity (grabbing the
   * item, moving around once home) can NOT abort it — only the run deadline (`signal`)
   * still bounds it. Emits returning / returned / return-failed for the activity timeline.
   */
  private async returnToHideout(
    searchId: string | null,
    listingId: string | null,
    itemName: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    this.emit('returning', searchId, listingId, itemName, null);
    try {
      await delay(this.config.BUY_RETURN_DELAY_MS, signal);
      // Close the shop, then type the `/hideout` chat command to travel home. No
      // button detection / click — so it's robust to window size, letterboxing and
      // fullscreen, and needs no screen coordinates at all.
      this.logger.log('return: Esc (close shop)');
      await this.input.pressKey('escape');
      await delay(this.config.BUY_LEAVE_SETTLE_MS, signal); // let the shop close
      this.logger.log('return: Enter (open chat)');
      await this.input.pressKey('enter'); // open chat
      await delay(this.config.BUY_CHAT_OPEN_MS, signal); // wait for the chat input
      this.logger.log('return: type "/hideout"');
      await this.input.typeText('/hideout');
      await delay(this.config.BUY_CHAT_SEND_MS, signal); // settle before sending
      this.logger.log('return: Enter (send)');
      await this.input.pressKey('enter'); // send
      await delay(this.config.BUY_HIDEOUT_WAIT_MS, signal); // be sure we're home
      this.logger.log('return: done (home)');
      this.emit('returned', searchId, listingId, itemName, null);
    } catch (error) {
      const reason = signal.aborted ? 'aborted (user input / deadline)' : errorMessage(error);
      this.logger.warn(`return: stopped — ${reason}`);
      this.emit('return-failed', searchId, listingId, itemName, reason);
    }
  }

  /** Poll the focus check until it confirms or the attempts run out (aborts on signal). */
  private async confirmFocus(signal: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < FOCUS_CONFIRM_ATTEMPTS; attempt += 1) {
      if (await untilAbort(this.capture.isGameWindowFocused(), signal)) return true;
      try {
        await delay(this.config.BUY_FOCUS_VERIFY_MS, signal);
      } catch {
        return false; // run-level abort (user / deadline)
      }
    }
    return false;
  }

  /**
   * The capture↔analyse PIPELINE. Kicks off the NEXT screenshot immediately, then
   * analyses the current frame while that capture is in flight — so throughput is
   * max(captureTime, analyseTime), not the sum, and it self-paces to the machine
   * (no fixed delay). State machine:
   *  - wait for the shop to open (merchant-UI signal) → emit window-found;
   *  - once open, place the cursor as soon as the item appears → emit item-located;
   *  - if the shop is open but no item for BUY_ITEM_GRACE_MS (it can take ~1s to
   *    render) → 'item-sold'; if the shop never opens within BUY_SHOP_TIMEOUT_MS →
   *    'no-shop'. A run-level abort/deadline → 'aborted'.
   */
  private async acquireAndPlace(
    searchId: string,
    listingId: string | null,
    itemName: string | null,
    signal: AbortSignal,
  ): Promise<'moved' | 'no-shop' | 'item-sold' | 'aborted'> {
    const startedAt = Date.now();
    let shopOpenAt: number | null = null;
    let inFlight = this.safeCapture(signal); // start the first capture
    while (!signal.aborted) {
      const frame = await inFlight;
      inFlight = this.safeCapture(signal); // START the next capture, THEN analyse this one
      if (!frame) return 'aborted';
      if (frame.width > 0) {
        const { shopOpen, item } = this.vision.analyze(frame);
        if (shopOpen && shopOpenAt === null) {
          shopOpenAt = Date.now();
          this.emit('window-found', searchId, listingId, itemName, null);
        }
        if (shopOpen && item) {
          if (signal.aborted) return 'aborted';
          this.emit('item-located', searchId, listingId, itemName, null);
          const target = this.capture.frameToScreen(item);
          // Cursor mode is user-selectable: 'smooth' glides human-like, 'instant'
          // (default) jumps straight there.
          if (this.settings.get().cursorMode === 'smooth') {
            await this.input.moveHumanLike(target, signal);
          } else {
            await this.input.placeCursor(target);
          }
          return 'moved';
        }
      }
      if (shopOpenAt !== null) {
        if (Date.now() - shopOpenAt > this.config.BUY_ITEM_GRACE_MS) return 'item-sold';
      } else if (Date.now() - startedAt > this.config.BUY_SHOP_TIMEOUT_MS) {
        return 'no-shop';
      }
    }
    return 'aborted';
  }

  /** A capture that resolves to null on abort/error (never rejects), so the
   *  pipeline's in-flight capture can't leak an unhandled rejection on return. */
  private async safeCapture(signal: AbortSignal): Promise<RawFrame | null> {
    try {
      return await untilAbort(this.capture.capture(), signal);
    } catch {
      return null;
    }
  }

  private emitAbortOutcome(
    timedOut: boolean,
    searchId: string | null,
    listingId: string | null,
    itemName: string | null,
  ): void {
    if (timedOut) this.emit('failed', searchId, listingId, itemName, 'timeout');
    else this.emit('aborted', searchId, listingId, itemName, 'user input');
  }

  private emit(
    phase: BuyPhase,
    searchId: string | null,
    listingId: string | null,
    itemName: string | null,
    detail: string | null,
  ): void {
    if (phase === 'failed') {
      this.logger.warn(`buy ${listingId ?? '?'} failed: ${detail ?? 'unknown'}`);
    }
    this.realtimeBus.publish({
      type: 'buy',
      phase,
      searchId,
      listingId,
      itemName,
      detail,
      at: new Date().toISOString(),
    });
  }
}
