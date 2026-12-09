# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **A request-budget meter on the Searches page.** It shows how much of GGG's search and fetch
  limits is used per time window, counts down a lockout, and, expanded, lists which searches
  spend the budget, each with a switch to calm and a pause. Figures between GGG's responses are
  estimates.
- **Read a search once.** `POST /api/listings/read` returns what a query lists — name, stack
  size, tab and price — without watching or saving anything. It waits for room under the safety
  guard instead of tripping it.
- **The logs say how many listings a live signal stood for**, next to how many the fetch
  returned.
- **Calm searches, for upgrade shopping.** Switch a search to calm (in its panel, or when adding
  it) and it opens no live connection: every few minutes (5 by default, at least 2) it looks at the ten cheapest
  listings and alerts on those it has not shown yet. All calm searches together send at most one
  search a minute and wait behind live traffic. They never auto-travel or auto-buy.

### Fixed

- **A rate-limit lockout is remembered across a restart**, so the app no longer walks back
  into it.
- **Listings are no longer lost when several arrive at once.** The live socket's
  tokens were joined into one request, which the trade site rejects, so everything
  queued behind the first one vanished without a trace.
- **Old listings no longer show up as new** while the app is polling because the
  live socket dropped.
- **Rate limits are respected on every bucket, without hours-long standstills.**
  Near a limit the app now spaces requests out, a lockout on searches no longer
  freezes travel for as long, and the status bar says when it is waiting.
- **Listings posted while the live socket was reconnecting now alert.** Polling
  searches from the moment the socket was lost and runs one last round when it
  returns. A failed history write no longer swallows the alert, and listings that
  cannot be delivered are counted as missed.
- **A long live outage no longer leaves searches deaf.** While the trade site is
  asking clients to wait, searches keep retrying; and one whose live connection is
  given up on ("halted") still detects by polling.
- **Deal watches no longer rely on a signal the new search ids never give.**
- **The app now keeps its own log file** (`app.log`, next to the network log, a few
  rotations deep, without tokens), so a halt or a guard trip can be read afterwards.
- **Travel no longer fires at the wrong moment.** Queued travels stop when a Buy
  starts or auto-travel is switched off, and a Buy click that failed no longer
  carries over to a later Travel.
- **The safety guard no longer trips when the trade site drops many connections at
  once** (such as its daily restart). Reconnects now queue at a safe rate, with
  polling covering the searches that are still waiting.
- **A failed or rate-limited fetch no longer loses listings.** They are tried
  again, bursts larger than one round are finished in the next ones, and whatever
  still cannot be fetched is shown on the search row as missed.

### Security

- **Hardening of the local app**: the in-app login no longer opens a network port,
  a failed login attempt cannot replace a working session, the packaged app
  refuses debug launch switches and has no developer routes, the price-check
  hotkey ignores clipboard text that is not an item, and other websites are turned
  away from the local API.
- **Your PoE session is now encrypted at rest on Windows and Linux too.** It
  always was on macOS, but the other two platforms silently fell back to storing
  it in plain text — the code promised an encrypted path that had never been
  built. The packaged app now protects the key with the OS itself (Keychain on
  macOS, DPAPI on Windows, libsecret/kwallet on Linux). If a machine genuinely
  has no secure store (a Linux box with no keyring), the app says so plainly
  instead of quietly pretending. A session that can no longer be decrypted — a
  restored backup, a reset keychain — now simply asks you to log in again
  instead of erroring.

### Added

- **Local API: watch a search built from a query** (`POST /api/searches/from-query`,
  auto-travel and Buy always off) and **look up trade stat ids by text**
  (`GET /api/trade-data/stats?contains=`).
- **A licence, at last.** PoE Trade Sniper is **free to use, but not open
  source** (see `LICENSE`). You may read the code — the repo is public precisely
  so you can audit what the app does with your PoE session before trusting it —
  but not copy, modify, republish or sell it. Donations are gifts: they buy no
  feature, no support and no entitlement, and nothing is ever locked behind
  them. The licence also spells out what the README already hinted at: the app
  comes with no warranty, and your account is your own risk. `THIRD-PARTY-NOTICES.md`
  now credits every open-source component the app is built on, and both files
  ship inside the app.
- **Activity history no longer grows forever.** The timeline is capped at the
  newest 2000 travel→buy sequences (`ACTIVITY_MAX_ROWS`), matching the existing
  caps on hit history and price checks.
- **Report-a-bug and repo links** on the About page — previously placeholders, so
  there was no way to reach the project from inside the app.
- **Search phase model — clear states everywhere (plans 43 + 44).** A search's
  intent (its Active toggle, its room's toggle, global detection) is now cleanly
  separated from its live phase, so the toggle never lies: it stays gold only
  while actually detecting, turns amber when on-but-not-running (starting or in
  trouble), and blue when a room/global pause is holding it. A failing search is
  flagged **degraded** and auto-restarts on a back-off schedule; if it still
  can't recover it goes **halted** and waits for you (Restart detection in the
  panel, or toggle it off/on). Rooms now show a per-state breakdown of their
  members (e.g. "4 active · 2 paused · 1 degraded") right in the header — visible
  even when collapsed — and the app bar lights a beacon when something needs
  attention.
- **Room master switch is a true group gate.** Turning a room off no longer
  overwrites each search's own on/off — an individually-paused search stays
  paused through a room off→on, and members held by a disabled room read
  "paused", not "off".
- **Manual "Restart detection"** action per search (clears a stuck degraded).
- **Travel & Buy from the Hits view (plan 45).** Recently-detected hits (up to 60
  minutes old) now carry Travel and Buy buttons in the browsable Hits view, not
  just the live panel — a missed hit can still be actioned. Because a stored hit
  no longer holds a live token, each action re-resolves a fresh one server-side;
  Buy now does this for aged hits too (it previously greyed out). The manual
  re-resolve is budget-guarded so a burst of clicks can't drain detection budget,
  and a re-resolve that fails (offer gone, no budget, or a search error) reports
  back on the hit instead of silently doing nothing.

### Fixed

- **README no longer overstates privacy.** It claimed nothing is sent anywhere
  except Path of Exile; the packaged app also asks GitHub whether a newer version
  exists. That check sends no account, machine or usage data — but the claim was
  inaccurate, so it now says what actually happens.
- **Deal watches show the true buy-below price.** The BUY BELOW readouts (the row
  chip and the deal card) now display the deal cutoff — baseline minus your
  threshold — instead of the wider GGG price-filter cap. Previously a watch with a
  699-div baseline and a 30-div threshold showed "buy below 836 div" (a value
  _above_ the baseline); it now correctly reads 669 div. The actual GGG search
  filter is unchanged — only the displayed number was wrong.
- **Currency rates come from GGG's own bulk exchange** now that the poe2scout
  aggregator's API went offline — divine/exalted pricing works again (deal
  thresholds set in divine no longer silently show everything in exalted).
- **Hideout-travel failures read clearly**: the app tells apart "not in game",
  "on a map (must be in town/hideout)", and "your own listing" instead of a
  generic failure, and auto-retries only the transient ones.
- **The Hits view updates live** when a new hit arrives (it matched the Live Hits
  panel before only after a manual refresh).
- **The Active toggle and status can no longer disagree** — a paused or degraded
  search never shows a healthy "active" toggle.
- Security: the local API rejects cross-site requests (Origin/CSRF hardening).

- **Rate-limit aggressiveness slider** (Settings, plan 41 D-dw-19): choose how
  hard the app runs against the trade site's own request limits (learned live,
  never guessed) — from 50% (extra margin) up to 100% (right at the limit),
  scaling market checks and deal re-derives. A clearly-warned risk zone above
  100% deliberately exceeds the limits and is not recommended (periodic lockouts
  that pause all detection). Default 85%.
- **Market price for every active search (plan 41, D-dw-14)**: the app now
  checks each active search's approximate market price about once an hour (the
  same manipulation-resistant instant-buyout baseline deal watch uses, with the
  search's own price filter set aside) so you always know what a purchase price
  compares against. Deal-watch rows reuse their own baseline — no extra
  traffic — and enabling deal watch on a freshly-checked search skips the
  initial market call entirely. The row display and per-hit price context land
  in the web UI alongside this release; `MARKET_CHECK_ENABLED=false` turns the
  loop off.

- **Unified search detail panel (plan 42)**: clicking anywhere on a search row
  (except its switches and buttons) expands one animated panel that replaces the
  old criteria dropdown and both popups — item criteria, the full deal-price
  controls, a proper price-history chart (crosshair, cap-move markers, keyboard
  navigation with screen-reader announcements, table fallback), and inline
  label/id editing. The DEAL chip and the pencil open the panel scrolled to the
  right card; locating a deal hit from the live panel auto-expands it. Multiple
  panels can stay open; expand/collapse animates (~200 ms, disabled under
  reduced motion).

- **Deal-watch UI (plan 41, Phase 2)**: the operator surface for deal mode — a
  gold threshold chip with a live status dot on each search row, and a deal
  modal with the threshold/mode/unit editor, a market-baseline card (robust
  price, raw lowest, sample size, staleness), a baseline-history sparkline with
  cap-move markers, a detection-honesty line (live socket vs poll), and a
  cooldown-aware "refresh market price" action. Deal hits render with a
  discount badge and a "listed X · resale ≈ Y" flip context in the live panel,
  the Hits history and the Activity feed (new "deals" filter chip), and fire a
  distinct three-tone alert plus a richer system notification. Stack-priced
  items (currency, essences…) are refused with a clear message until per-unit
  pricing ships. Full English + Polish.
- **Deal-watch (server core, plan 41)**: flip any search into deal mode — the app
  computes a price-fixer-resistant market baseline for the item (median of the
  cheapest listings after dropping decoys, all prices normalized to exalted),
  creates its own price-capped search on the trade site (self-generated id,
  auto-updated in place as the market moves — the row's "open on trade site"
  always shows the current capped view), and raises distinct deal alerts with the
  computed discount when a listing undercuts the baseline by your threshold
  (percent, or an absolute amount in exalted/divine). Baseline history is
  recorded per watch for price trends. The operator controls shipped alongside —
  see the "Deal-watch UI" entry above.

- **About & Support view** (new nav item): who makes the tool, a calm "support development"
  section with donation buttons, and non-monetary ways to help — plus a GGG fan-tool
  disclaimer. Links live in one config; buttons appear as they're filled in.
- **Open a search on the trade site**: each search row now has an external-link button
  that opens its Path of Exile trade page in the browser.
- **Hover popovers on the status badges**: the POLL / WS / ACTIVE (and every other status)
  badge now explains itself on hover or keyboard focus.
- **macOS permissions in Settings** (desktop only): Screen Recording +
  Accessibility toggles that reflect the live OS status and prompt / deep-link to
  grant them — the foundation for screen-capture-based automation.
- **Per-search Buy automation** (macOS desktop only, opt-in): on a successful
  travel it focuses the game, finds the open trade window, and moves the cursor
  onto the selected item. It never clicks — you confirm the purchase. Requires
  the Screen Recording + Accessibility permissions; independent of auto-travel.
- The Searches view shows a clear "log in to start sniping" prompt with a button
  to Settings when there is no valid Path of Exile session, instead of an
  add-search form that could not work yet.
- **Database export / import** (Settings → "Backup / data"): export your configured
  searches as a restorable JSON file and the hits + activity logs as CSV (opens in
  Excel), and import searches back (skip or replace). Credential-free by design — the
  encrypted session is never exported; the import is strictly validated (and CSV cells
  are guarded against spreadsheet formula injection).

### Fixed

- **Deal watches no longer stall when many searches compete for the rate-limit budget.**
  With enough active searches, the background market-price checks could eat the whole
  search budget and leave a newly enabled deal watch stuck on "Setting up the capped
  search…" indefinitely. Budget priority is now tiered: deal work (the price you're
  buying against) wins over the background market-price sweep, and both yield to live
  detection — so enabling a deal watch derives promptly even under load.
- **Faster reaction on contested bursts.** When several matching listings dropped at once, they
  were fetched one-by-one (each waiting on the rate-limit spacing), so the 5th could lag seconds.
  They're now coalesced into a single fetch — the first still fires instantly, the rest ride
  along. Also removed a per-hit disk-sync that sat in front of the auto-travel trigger. (No
  change to the rate-limit safety margins.)
- **Window title no longer overlaps the macOS window buttons**, and the app shows its proper
  name **"PoE Trade Sniper"** in the title bar (the traffic lights are pinned so the title
  clears them on every macOS version).
- **Travel failures now say _why_.** A failed teleport shows a clear reason parsed from GGG's
  response — e.g. a calm "no longer available" (muted, not alarming) when the item sold before
  you arrived, or "rate-limited — try again shortly" — instead of a generic red "failed". Other
  cases keep the plain "failed" with the raw detail on hover.
- **Enabling detection no longer bursts past the connection limit.** Turning detection back
  on with many searches used to open all their live connections at once and trip the rate
  limit; the searches now start one-by-one with a short (500 ms) gap between each.
- Dropped the redundant "live websocket connected" line under an active search — the WS badge
  (now with a hover explanation) already says it; error/degraded details still show.
- **Travel retry on aged hits now works.** Retrying travel/buy on an old live hit used to
  fire the stored hideout token, which is dead by then (~300 s TTL) — and GGG re-serves
  offers under fresh ids, so the old id may not resolve either. The retry now re-resolves a
  FRESH token (re-fetch by id, else re-search matched by offer identity) before travelling;
  if the offer is gone it says "no longer listed" instead of failing silently. Auto-travel
  is unchanged (fire-once on fresh hits; never re-searches).
- Live WebSocket detection now actually delivers hits on PoE2 (it was silently
  doing nothing and the search ran on polling only). Two distinct bugs, both
  found by comparing our socket to a real browser tab against live GGG:
  1. We sent a WebSocket keepalive ping every 30s. A browser cannot send ws
     ping frames, so GGG's live endpoint treats a client ping as a policy
     violation and closed every connection with code 1008 at the 30s mark —
     which is why the socket never stayed up and detection fell back to polling.
     We now stay silent and let the library auto-pong GGG's server pings, like a
     browser; the socket holds for minutes.
  2. PoE2's live feed does not send `{"new":[ids]}` (the PoE1 shape we parsed) —
     it sends one `{"result":"<jwt>"}` per new listing, an opaque short-lived
     signed fetch token. We now pass that token straight to
     `/api/trade2/fetch/<token>?query=<id>&realm=poe2`, exactly as the official
     client does, so a new listing becomes a hit within seconds.

## [0.1.0] - 2026-06-13

First public release: cross-platform desktop installers (Windows, macOS,
Linux) published via GitHub Releases, with a lightweight in-app update check.

### Added

- Lightweight in-app update check: the app polls `GET /api/update` (GitHub
  Releases for a configurable `owner/repo`) and shows a "new version available
  — download" banner that opens the installer in the real browser. No silent
  install (that needs a signed/notarized build); dormant until the repo is set.
- Hits view overhaul: free-text search (item or seller), date-range filter,
  sort (newest / oldest / name), and infinite scroll that lazy-loads 20 at a
  time with a loading spinner — backed by a paginated, filtered, sorted
  `GET /api/hits`. The expanded item detail now renders as the same group cards
  as the search-criteria view (shared `DetailCard`), so the two read alike.
- Live hits show a relative "x ago" time (recalculated live) next to the
  absolute detection time, and a manual **Retry** button when an auto-travel
  failed (enabled while the hideout token is still fresh).
- Developer "Network" view + shareable log file: every GGG request/response and
  live-socket event is captured (redacted — never a cookie, User-Agent or
  hideout token) at the two existing choke points (`TradeApiClient.request`,
  `WsEngine`). One `NetworkLog` sink fans out to an in-memory ring
  (`GET /api/network`), a live `network` SSE event, and a rotating JSONL file at
  `LOG_DIR` (always written, so an end user can share it). New `/network` page
  (live table, filters, detail expand, log-path copy) gated by a Settings
  toggle — hidden for an operator build, file logging stays on.
- App-bar detection pills (WS / POLL) showing the global push-vs-poll posture,
  lit from the live searches list — they follow ws→poll demotions and
  re-promotions in real time.
- Search criteria view: every search row gets a criteria accordion and the
  add form a "Show criteria" preview (`POST /api/searches/preview`, resolve
  without persisting). Stat ids resolve to human labels via the new
  `GET /api/stats` dictionary (server-cached static game data); the renderer
  never hides data — unrecognized query parts show as raw JSON.
- Custom listbox Select matching the PoE theme (closes on selection,
  keyboard navigation, gold check on the selected row) — replaces the
  native dropdown that ignored the dark theme.
- Full i18n (English + Polish) mirroring the card-bridge pattern: typed
  message catalog (`EN` as const drives the key set, `PL` compiler-checked),
  `I18nProvider` with localStorage persistence and `Intl.PluralRules`
  (Polish one/few/many), language select in Settings, `translateStatic` for
  out-of-tree code (system notifications). Every user-facing string swept
  into the catalog.
- Alert volume control in Settings: gain-scaled WebAudio synth (0–100 %,
  persisted), themed `Slider` atom, preview on release. System notifications
  are sent `silent` so the slider governs all alert audio.
- Per-search ACTIVE toggle: pause a search without deleting it (persisted
  `enabled` flag, migration 0003) — the engine stops, config and hit history
  stay, re-enabling restarts detection; paused searches boot as `stopped`.
- Phase 5 desktop: frameless window (traffic lights over the app bar,
  data-shell switch via preload), server bundled to one CJS file (esbuild —
  enabled by the explicit-@Inject rule), electron-builder .dmg (arm64,
  unsigned) with web build + migrations as resources and better-sqlite3
  rebuilt for Electron automatically.
- Phase 4 session productionization: session encrypted at rest (AES-256-GCM,
  key in the OS keychain — D-7 closed); in-app "Log in with Path of Exile"
  for web mode (real Chrome + CDP cookie capture, probe-gated); boot-time
  session validity probe. Security review pass: loopback-only bind,
  Host-header guard (DNS-rebinding), Electron renderer hardening, isolated
  e2e server (was able to wipe the dev session).
- Outbound safety guard (runaway watchdog): hard per-minute ceilings on all
  GGG HTTP/ws traffic, trip-and-halt with red UI banner and manual reset
  (`POST /api/guard/reset`); ws reconnect ladder resets only after a stable
  connection; close code 1013 jumps to max backoff; ws→poll demotion after
  repeated unstable cycles; hit-history pruning (`HITS_MAX_ROWS`); hit alert
  sound with Settings toggle; expired-session banner.
- Preliminary Electron desktop shell (`apps/desktop`): embedded NestJS server
  in the main process serving the web build over loopback (one origin); dev
  mode (`SNIPER_DEV_URL`) rides the Vite/tsx watch stack with full HMR;
  `preview` mode runs the embedded server with the better-sqlite3 Electron-ABI
  swap (`abi:electron`/`abi:node`). Live ws reconnect ladder + league select
  from live trade data + D-14 URL-as-source-of-truth form simplification.
- Phase 3 web UI: live SSE event stream into the shell (one `EventSource`,
  capped live-hits feed, per-listing travel states); Searches page (add by
  id/URL, purchase-type + AUTO inline edits, live engine/status badges);
  persistent live-hits panel with token-gated Travel button; Hits history
  with item-detail accordion; Settings (session card with live probe via new
  `POST /api/session/probe`, cookie-paste form, in-app login placeholder per
  D-12, rate-limit budgets); status bar shows session/budget/travel queue.
- Phase 2 travel: browser-free hideout travel (`/api/trade2/whisper` with the
  X-Requested-With header discipline) under a dedicated whisper rate-limit
  policy; `TravelService` FIFO queue (one travel at a time, stale tokens
  dropped); auto-travel as a hit-event consumer (per-search opt-in); manual
  `POST /api/travel`; `travel` lifecycle events on SSE and travel section in
  `/api/status`.
- Phase 1 detection core: trade-api adapter (single GGG gateway), rate-limit
  governor driven by live `X-Rate-Limit-*` headers, ws/poll engine registry
  with tarpit-guarded probe and automatic poll→ws upgrade, SearchManager with
  shared round-robin scheduler and hit persistence, session module (manual
  cookie paste + prototype import behind `SessionStore`), per-search purchase
  mode (Instant Buyout verified, rest `TODO(verify)`), RealtimeBus → SSE
  stream, REST API (`/api/searches`, `/api/hits`, `/api/status`,
  `/api/session/*`, `/api/events`).
- Phase 0 foundation: pnpm monorepo, strict TypeScript, ESLint/Prettier, Husky
  hooks (lint-staged, audit, gitleaks), CI.

### Changed

- Per-search auto-travel toggle is now labeled "TRAVEL" (was "AUTO").
- Detection now runs **one persistent ws connection per search** (like a single
  browser trade tab) with a poll engine that covers only the reconnect gaps.
  The ws engine never gives up — every close, including 1013 "Try Again Later",
  just reconnects on a backoff ladder — so it stops churning connections (the
  cause of the constant 1013 bounce that left searches stuck on poll ~95% of
  the time). When ws is connected poll is off (no double traffic); when ws
  drops poll covers instantly (no detection gap). Replaces the earlier
  ws→poll demote + shared re-promotion probe.

### Fixed

- Hit count and last-hit time are restored from persisted hits on startup —
  a long-running search no longer shows "0 hits" after every restart (the
  counters were in-memory only and reset to zero on boot).
- Auto-travel no longer re-fires for a listing that re-enters the live
  stream after traveling to it and returning without purchasing —
  successfully-traveled listing ids are remembered
  (`TRAVEL_DEDUPE_MAX_ENTRIES`, default 500); manual travel and retries
  after a failed travel are unaffected.
