import { z } from 'zod';
import { DEFAULT_DEAL_REFRESH_INTERVAL_MS } from '@poe-sniper/shared';

/**
 * The single source of truth for runtime configuration. Parsed once at boot;
 * the process refuses to start on invalid config (fail-fast). Tunables live
 * here — never as magic numbers at call sites.
 */
export const envSchema = z.object({
  APP_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3500),
  /**
   * SECURITY: loopback only by default — the API can read the session status,
   * add searches and fire travels; it must never be reachable from the LAN.
   */
  HOST: z.string().min(1).default('127.0.0.1'),
  DB_PATH: z.string().min(1).default('./data/dev.db'),
  /**
   * When set, the server serves this directory as the web UI (loopback,
   * one origin — the desktop shell uses it). Unset in web dev: Vite serves.
   */
  STATIC_DIR: z.string().min(1).optional(),
  /** Where the redacted GGG network log (JSONL) is written for sharing/debug. */
  LOG_DIR: z.string().min(1).default('./data/logs'),
  /** Rotate the network log file once it passes this size. */
  LOG_MAX_BYTES: z.coerce.number().int().min(1_000).default(5_000_000),
  /** Rotated log files kept beside the live one. */
  LOG_GENERATIONS: z.coerce.number().int().min(1).default(5),
  /** Network entries kept in memory for the dev view's initial load. */
  NETWORK_LOG_RING_SIZE: z.coerce.number().int().min(1).default(500),
  /**
   * `owner/repo` whose GitHub Releases drive the in-app update check. Empty =
   * disabled (no remote yet); set once the repo exists to light up the banner.
   */
  GITHUB_RELEASES_REPO: z.string().default(''),
  /** Cache window for the GitHub release lookup (GitHub's unauthed limit is 60/h). */
  UPDATE_CHECK_TTL_MS: z.coerce.number().int().min(60_000).default(3_600_000),

  // --- GGG trade API ---
  POE_BASE_URL: z.string().url().default('https://www.pathofexile.com'),
  /** League used when a search is added by bare id without an explicit league. */
  DEFAULT_LEAGUE: z.string().min(1).default('Standard'),
  /** Realm for trade2 (poe2). */
  DEFAULT_REALM: z.string().min(1).default('poe2'),
  // --- Price check (#37) ---
  /** Keep at least this fraction of the SEARCH budget free for detection — a
   *  price check declines the live trade2 query below it (D-pc-2). */
  PRICE_CHECK_MIN_SEARCH_HEADROOM: z.coerce.number().min(0).max(1).default(0.3),
  /** Comparable listings fetched per rare-item price check. */
  PRICE_CHECK_LISTING_LIMIT: z.coerce.number().int().min(1).max(20).default(10),
  /** Rolling cap on the persisted price-check history (#17) — "recent", not audit. */
  PRICE_CHECK_HISTORY_MAX: z.coerce.number().int().min(10).default(100),
  // --- Deal-watch (#41) ---
  // NOTE: the concurrent-deal-watch cap moved to the operator-editable
  // `AppSettings.dealMaxWatches` (D-dw-17) — it is no longer an env var.
  /** Baseline re-check cadence (R3). Scheduled relatively (now + interval ± jitter).
   *  Default shared with the UI's "Default" interval option (DEFAULT_DEAL_REFRESH_INTERVAL_MS). */
  DEAL_REFRESH_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(300_000)
    .default(DEFAULT_DEAL_REFRESH_INTERVAL_MS),
  /** Jitter ratio on the relative refresh schedule — the phase random-walks (R7). */
  DEAL_REFRESH_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.15),
  /**
   * Baseline drift vs the cap's reference baseline that triggers a re-derive.
   * The GGG cap is a COARSE server-side pre-filter; the hit decorator applies the
   * EXACT cutoff against the live baseline, so a slightly-stale cap only lets a
   * few sub-threshold listings through (suppressed), never a wrong alert. A wide
   * band (0.20) cuts ws re-connect churn ~4× and keeps the ws-connect rate under
   * the OutboundGuard ceiling — a re-derive burst tripped it live (D-dw-20).
   */
  DEAL_DRIFT_THRESHOLD: z.coerce.number().min(0.005).max(1).default(0.2),
  /** Forced re-derive age for the derived id — bounds id lifetime even in a flat
   *  market (id aging is TODO(verify), P0.2b — keep conservative until it lands). */
  DEAL_MAX_ID_AGE_MS: z.coerce.number().int().min(3_600_000).default(259_200_000),
  /** A listing below ratio × sample median is a price-fixer decoy — dropped. */
  DEAL_OUTLIER_RATIO: z.coerce.number().min(0).max(1).default(0.5),
  /** Fewer usable listings than this → insufficient-data (no baseline, no alerts). */
  DEAL_MIN_SAMPLE: z.coerce.number().int().min(1).default(5),
  /** Governor headroom reserve for DEAL work — derive/refresh is operator-facing
   *  and time-sensitive, so it wins budget over the background market loop (it
   *  keeps a lower reserve). Detection still outranks it (detection never gates).
   *  Lowered 0.3→0.15 after the D-dw-18 starvation incident. */
  DEAL_MIN_HEADROOM: z.coerce.number().min(0).max(1).default(0.15),
  /** Baseline older than this is surfaced as stale (alerts keep firing, flagged). */
  DEAL_BASELINE_STALE_MS: z.coerce.number().int().min(600_000).default(10_800_000),
  /** Debounce for threshold-edit re-derives (rapid edits coalesce). */
  DEAL_REDERIVE_DEBOUNCE_MS: z.coerce.number().int().min(0).default(5_000),
  /** Per-search cooldown on POST /searches/:id/deal-refresh (operator impatience). */
  DEAL_MANUAL_REFRESH_COOLDOWN_MS: z.coerce.number().int().min(0).default(60_000),
  /** Extra GGG-cap headroom above the exact cutoff. MUST be ≥ DEAL_DRIFT_THRESHOLD
   *  (review S2): the cap is a coarse server-side pre-filter set at the LAST
   *  re-derive's baseline, and GGG returns only listings ≤ cap. In a RISING
   *  market the live cutoff (baseline×(1−t)) grows with the baseline, so without
   *  this headroom a genuine deal priced between the stale cap and the higher
   *  live cutoff would be filtered out server-side and never reach the decorator
   *  = a silently missed deal, up to the full drift band. 0.25 covers the 0.20
   *  drift band with a small buffer; the decorator suppresses the extra
   *  sub-cutoff listings this lets through. (Also absorbs GGG's own
   *  currency-conversion drift vs poe2scout, Q3.) */
  DEAL_CAP_MARGIN_RATIO: z.coerce.number().min(0).max(0.5).default(0.25),
  /** Rolling per-watch cap on baseline-history rows (D-dw-12) — ~3 weeks hourly. */
  DEAL_BASELINE_HISTORY_MAX: z.coerce.number().int().min(50).default(500),
  /** Deal queue beat — due-refresh scans + queued jobs are picked up on this cadence. */
  DEAL_QUEUE_TICK_MS: z.coerce.number().int().min(5_000).default(30_000),
  // --- Universal market price (D-dw-14) ---
  /** Killswitch for the hourly market checks on non-deal searches. */
  MARKET_CHECK_ENABLED: z
    .string()
    .default('true')
    .transform((value) => value !== 'false' && value !== '0'),
  /** Market-price check cadence per active search (relative + jittered, R7).
   *  3h: the 19-search sweep is heavy and the price is a rough reference, not
   *  live-critical (D-dw-18). */
  MARKET_CHECK_INTERVAL_MS: z.coerce.number().int().min(900_000).default(10_800_000),
  /** Governor headroom reserve for the BACKGROUND market loop — higher than the
   *  deal reserve so market checks only run with ample spare, yielding to both
   *  detection and deal work (D-dw-18: the tier that stops market checks from
   *  starving deal derives). */
  MARKET_CHECK_MIN_HEADROOM: z.coerce.number().min(0).max(1).default(0.5),
  /** Jitter ratio on the market-check schedule — no fleet-wide pattern. */
  MARKET_CHECK_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.15),
  /** A market snapshot fresher than this seeds a deal enable for free (no GGG spend). */
  MARKET_SNAPSHOT_REUSE_MS: z.coerce.number().int().min(0).default(900_000),
  /** Hard deadline for every outbound GGG call (AbortController). */
  OUTBOUND_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15_000),
  /**
   * UA used when the operator pastes cookies without one. When cf_clearance
   * is pasted, the operator should supply their real browser UA instead —
   * Cloudflare binds clearance to it.
   */
  FALLBACK_USER_AGENT: z
    .string()
    .min(1)
    .default(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ),

  // --- detection tunables ---
  /**
   * Scheduler tick — one search POST per tick, round-robin across searches.
   * Floor 6000: the search budget is shared per IP and lockouts stack.
   */
  POLL_INTERVAL_MS: z.coerce.number().int().min(6_000).default(12_000),
  /** Share of the guard's HTTP ceiling that a queued live burst may fill. */
  GUARD_DEFERRABLE_HTTP_SHARE: z.coerce.number().min(0.1).max(1).default(0.8),
  /** Share that background reads (listing read) may fill. */
  GUARD_BACKGROUND_HTTP_SHARE: z.coerce.number().min(0.1).max(1).default(0.5),
  /** How long a queued live fetch waits before asking the guard again. */
  LIVE_FETCH_HOLD_MS: z.coerce.number().int().min(10).default(1_000),
  /** Tries per queued live fetch before the listing is reported as missed. */
  LIVE_FETCH_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
  /**
   * How much older than the poll's first round a listing may be and still count
   * as new. Covers indexing lag and clock skew.
   */
  POLL_LISTING_AGE_SLACK_MS: z.coerce.number().int().min(0).default(120_000),
  /** Spacing between /fetch calls (account rule seen 2026-12-08: 6 per 4 s). */
  FETCH_SPACING_MS: z.coerce.number().int().min(100).default(750),
  /** How long every policy steps back after any one of them gets a 429. */
  RATE_LIMIT_COOLDOWN_MS: z.coerce.number().int().min(0).default(10_000),
  /** Least gap between two calm polls, all calm searches together. */
  CALM_POLL_MIN_SPACING_MS: z.coerce.number().int().min(60_000).default(60_000),
  /** Queued live listings per search; the oldest beyond this are reported missed. */
  LIVE_QUEUE_MAX: z.coerce.number().int().min(1).default(60),
  /** /api/trade2/fetch accepts at most 10 ids per call. */
  FETCH_BATCH_SIZE: z.coerce.number().int().min(1).max(10).default(10),
  /** A broad search can turn over 100+ ids per poll — fetch only the newest N. */
  MAX_FRESH_IDS_PER_TICK: z.coerce.number().int().min(1).default(20),
  /** Bounded-growth cap for per-search seen-id sets. */
  SEEN_IDS_CAP: z.coerce.number().int().min(100).default(5_000),
  /**
   * Gap between starting each search's engines when detection is (re)enabled.
   * Enabling detection with N searches otherwise fires N ws-connects at once and
   * trips the per-minute ws-connect latch (GUARD_MAX_WS_CONNECTS_PER_MINUTE);
   * dripping them out one-by-one keeps the burst under the ceiling. 0 = no gap.
   */
  DETECTION_STAGGER_MS: z.coerce.number().int().min(0).default(500),

  /** League list barely changes — cache window for GET /api/leagues. */
  LEAGUE_CACHE_TTL_MS: z.coerce.number().int().min(60_000).default(3_600_000),
  /** Stat dictionary is static game data — cache window for GET /api/stats. */
  STATS_CACHE_TTL_MS: z.coerce.number().int().min(3_600_000).default(86_400_000),

  // --- travel ---
  /** Minimum gap between whisper POSTs (separate GGG policy; travels are rare). */
  TRAVEL_MIN_SPACING_MS: z.coerce.number().int().min(0).default(2_000),
  /**
   * Queue entries older than this are dropped, not fired — hideout tokens
   * expire at ~300 s and a stale travel would just 4xx.
   */
  TRAVEL_TOKEN_MAX_AGE_MS: z.coerce.number().int().min(10_000).default(240_000),
  /**
   * Listings re-enter the live stream as "new" when the buyer returns to
   * hideout without purchasing (trade-site behavior) — remember this many
   * successfully-traveled listing ids so auto-travel never re-fires for them.
   */
  TRAVEL_DEDUPE_MAX_ENTRIES: z.coerce.number().int().min(10).default(500),
  /**
   * After an auto-travel fails for a non-definitive reason, the service does ONE
   * automatic retry — exactly the operator's manual Retry: re-resolve a fresh
   * token and travel again (or surface item_gone if the offer is gone). That
   * re-resolve spends a SEARCH-bucket hit (the 30-min-lockout path), so it only
   * fires when at least this fraction of the search+fetch budget is free —
   * detection and deal alerts always win. Single-flight + auto-only + bounded to
   * one attempt besides. Set 0 to disable the gate; >1 is clamped to never fire.
   */
  TRAVEL_RETRY_MIN_HEADROOM: z.coerce.number().min(0).default(0.3),

  // --- live WebSocket ---
  /** Tarpit guard: unauthenticated handshakes hang forever — always time out. */
  WS_HANDSHAKE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10_000),
  /**
   * Reconnect ladder (comma-separated ms), advanced per consecutive failure,
   * reset on a successful connect. Fast first retry: GGG drops live sockets
   * periodically and every reconnect gap is missed listings; repeated
   * failures back off — aggressive retry loops burn the per-IP budget.
   */
  WS_RECONNECT_LADDER_MS: z
    .string()
    .regex(/^\d+(,\d+)*$/, 'comma-separated milliseconds, e.g. 1000,5000,20000,60000')
    .default('1000,5000,20000,60000')
    .transform((csv) => csv.split(',').map(Number)),
  /**
   * A connection must survive this long to count as "stable" — the backoff
   * ladder resets only after a stable connection, so a connect→instant-drop
   * loop can't keep retrying at the fastest rung.
   */
  WS_STABLE_CONNECTION_MS: z.coerce.number().int().min(5_000).default(60_000),
  /**
   * On a 1013 "Try Again Later" close, GGG is explicitly rate-limiting our live
   * sockets — stop hammering and wait this long before ONE retry (poll covers
   * detection meanwhile). Retrying on the fast ladder just sustains the 1013.
   */
  WS_RATE_LIMIT_BACKOFF_MS: z.coerce.number().int().min(30_000).default(300_000),

  // --- sticky degraded + timed recovery (plan 43) ---
  /** This many ws closes inside the flap window escalate a masked reconnect
   *  churn to a STICKY degraded ('ws-unstable') — one drop is routine, a
   *  pattern is a problem the operator must see (D-deg-1). */
  DEGRADED_FLAP_DROPS: z.coerce.number().int().min(2).default(3),
  /** The flap-detection window. */
  DEGRADED_FLAP_WINDOW_MS: z.coerce.number().int().min(60_000).default(600_000),
  /** Recovery-restart ladder for sticky-degraded watchers (capped at the last
   *  rung) — each attempt is a full guard-safe engine recycle (D-deg-2). */
  DEGRADED_RESTART_BACKOFF_MS: z
    .string()
    .regex(/^\d+(,\d+)*$/, 'comma-separated milliseconds, e.g. 300000,600000,1800000')
    .default('300000,600000,1800000')
    .transform((csv) => csv.split(',').map(Number)),
  /** A sticky degraded clears only after the live socket stays healthy this
   *  long — no more instant active↔degraded flapping (D-deg-3). */
  DEGRADED_CLEAR_STABLE_MS: z.coerce.number().int().min(30_000).default(300_000),
  /** After this many recovery restarts the search goes HALTED (plan 44) — the
   *  system stops burning budget on it and waits for an explicit operator act
   *  (Restart / its own toggle). Default ≈ 2.2 h of healing (5+10+30×4 min). */
  DEGRADED_MAX_RECOVERY_ATTEMPTS: z.coerce.number().int().min(1).default(6),
  /**
   * Proportional jitter added to every ws reconnect delay (0..1 of the delay), so
   * a synchronized mass close (a fleet-wide 1013) doesn't resync all searches into
   * one reconnect burst that re-trips the limit. Scales with the delay: fast
   * ladder retries stay fast, long backoffs spread out.
   */
  WS_RECONNECT_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.25),

  // --- in-app login capture (web mode, D-12) ---
  /** Real Chrome binary used for the login window. */
  CHROME_BINARY: z
    .string()
    .min(1)
    .default('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  /** Where the dedicated login Chrome profile lives. */
  LOGIN_PROFILE_DIR: z.string().min(1).default('./data'),

  // --- persistence hygiene ---
  /** Hit history is pruned to the newest N rows (bounded growth). */
  HITS_MAX_ROWS: z.coerce.number().int().min(100).default(10_000),
  /**
   * Activity timeline is pruned to the newest N sequences (bounded growth).
   * Lower than HITS_MAX_ROWS on purpose: a row carries a full item + steps JSON
   * snapshot (multi-KB), and one row is written per travel→buy→return, not per
   * detection.
   */
  ACTIVITY_MAX_ROWS: z.coerce.number().int().min(50).default(2_000),

  // --- outbound safety guard (the runaway watchdog) ---
  /** Hard ceiling on ALL GGG HTTP requests per rolling minute. */
  GUARD_MAX_HTTP_PER_MINUTE: z.coerce.number().int().min(10).default(90),
  /** Hard ceiling on ws connection attempts per rolling minute (all searches). */
  GUARD_MAX_WS_CONNECTS_PER_MINUTE: z.coerce.number().int().min(2).default(12),
  /** Share of the ws ceiling that paced (re)connects may fill. */
  GUARD_DEFERRABLE_WS_SHARE: z.coerce.number().min(0.1).max(1).default(0.8),
  /** Smallest gap between two ws connects. */
  WS_CONNECT_MIN_SPACING_MS: z.coerce.number().int().min(0).default(1_000),

  // --- desktop: focus the game window after an auto-travel ---
  /**
   * When true, a successful AUTO travel brings the game window to the
   * foreground (macOS only) — it runs at a low frame rate in the background,
   * so focusing it the moment the character teleports restores full FPS.
   */
  GAME_FOCUS_ON_TRAVEL: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /**
   * macOS WINDOW TITLE of the game. PoE2 runs under Wine, where the process is
   * just "wine" — and there are TWO such processes (Steam + the game), so
   * matching by process name focuses the wrong one. We match the window title
   * instead. Charset-validated (no quotes) so it can be inlined into AppleScript.
   */
  GAME_WINDOW_TITLE: z
    .string()
    .regex(/^[A-Za-z0-9 ._-]+$/, 'letters, digits, space, . _ - only')
    .default('Path of Exile 2'),

  // --- buy automation (Phase 2; Electron-only, gated) — no magic numbers inline ---
  /** Capture-loop cadence while waiting for the trade window to appear. */
  BUY_CAPTURE_POLL_MS: z.coerce.number().int().min(20).default(100),
  /** Give up detecting the trade window after this long. */
  BUY_CAPTURE_TIMEOUT_MS: z.coerce.number().int().min(500).default(5_000),
  /** uiohook events within this window of a synthetic move are treated as ours, not the user's. */
  BUY_SYNTHETIC_INPUT_GRACE_MS: z.coerce.number().int().min(0).default(120),
  /** Wait after focusGameWindow before verifying focus actually landed (Wine can no-op). */
  BUY_FOCUS_VERIFY_MS: z.coerce.number().int().min(0).default(250),
  /** Wait this long for the trade window (merchant UI) to appear after travel —
   *  covers the teleport loading screen, which varies by the seller's hideout. */
  BUY_SHOP_TIMEOUT_MS: z.coerce.number().int().min(500).default(15_000),
  /** Once the shop is open, keep checking for the item this long before concluding
   *  it sold (items can take ~1s to render in). */
  BUY_ITEM_GRACE_MS: z.coerce.number().int().min(0).default(2_500),
  /** After the buy outcome, wait this long before starting the return-to-hideout
   *  (close shop + leave). */
  BUY_RETURN_DELAY_MS: z.coerce.number().int().min(0).default(5_000),
  /** After pressing Escape (close shop), wait this long for it to close before
   *  opening chat to type the `/hideout` command. */
  BUY_LEAVE_SETTLE_MS: z.coerce.number().int().min(0).default(1_000),
  /** After pressing Enter to open chat, wait this long for the chat input to be
   *  ready before typing. */
  BUY_CHAT_OPEN_MS: z.coerce.number().int().min(0).default(700),
  /** After typing the command, wait this long before pressing Enter to send it. */
  BUY_CHAT_SEND_MS: z.coerce.number().int().min(0).default(400),
  /** After sending `/hideout`, wait this long for the teleport to land before emitting
   *  `returned` + releasing the buy session. Sized to the teleport (~a few seconds), not
   *  a long cooldown — the operator is already home and waiting. */
  BUY_HIDEOUT_WAIT_MS: z.coerce.number().int().min(0).default(4_000),
  /** Hard wall-clock cap on a whole buy run (incl. the return-to-hideout sequence)
   *  — guarantees the single-flight lock + buy-session lock reset even if a desktop
   *  port call (osascript/screencapture) hangs. */
  BUY_RUN_TIMEOUT_MS: z.coerce.number().int().min(100).default(50_000),
});

export type AppConfig = z.infer<typeof envSchema>;

/** Injection token for the validated config object. */
export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}
