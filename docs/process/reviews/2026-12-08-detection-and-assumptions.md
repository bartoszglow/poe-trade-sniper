# Review 2026-12-08 — detection, GGG assumptions, long runs (#6)

Reviewed: `main` plus the detection fixes up to `5943c0f`. Evidence: code, tests, git history, the app's
redacted network log. No code changed, no traffic sent. Findings are traced, not reproduced, unless
marked **log** (seen in the network log).

Security findings are not here: private advisory `GHSA-66xx-76fc-4mph`.

## Findings by severity

| Sev        | Finding                                                          | Issue    |
| ---------- | ---------------------------------------------------------------- | -------- |
| S1 **log** | Safety guard trips on ordinary mass reconnects and never re-arms | #8       |
| S1 **log** | Governor honours only the first crowded rule, runs into 429      | #9       |
| S2         | Near-limit hold lasts a whole bucket period (3–6 h), invisible   | #9       |
| S2         | A reserved slot is used after a 429; one 429 pauses every policy | #9       |
| S2         | Queued travel fires while a Buy is running                       | #10      |
| S2         | Listings from a socket reconnect gap are never alerted           | #11      |
| S2         | An all-null fetch answer is silent                               | #11      |
| S2         | About 2 h of 1013 halts searches and stops their poll cover      | #12      |
| S2         | No application log in the desktop app                            | #13      |
| S3         | Other silent losses, stale Buy intent, travel after stop         | #10, #11 |
| S3         | Deal watch and notes assume the old search ids                   | #14      |
| S3         | Smaller items                                                    | #15      |

**Before 2026-12-11:** #8, #9, #10, #11, #12, #13, #14. **After:** #15.

## Verdicts on assumptions about GGG

| Assumption                                         | Verdict                | Evidence or cheapest proof                                |
| -------------------------------------------------- | ---------------------- | --------------------------------------------------------- |
| Search id is base64url(gzip(query))                | confirmed              | 13/13 logged ids decode; no `sort` inside                 |
| Resolve of such an id is 404                       | confirmed              | 3/3                                                       |
| Live socket accepts such ids                       | confirmed              | 17 auth acks                                              |
| Fetch with such an id as `query=` returns listings | partly                 | 200s logged, payloads not; log the non-null count         |
| Short slugs still work                             | unproven               | no slug traffic since July; start one old Standard search |
| One live token per fetch; joined gives 400         | confirmed              | 1002/1004 single OK, 2/2 joined fail                      |
| At most 10 ids per fetch                           | confirmed              | 247 ten-id calls                                          |
| Live and hideout token lifetimes                   | unproven               | log `exp - iat` only                                      |
| Search page holds 100 ids, newest first            | unproven               | log result length and total                               |
| `indexed` is on GGG's clock; re-pricing updates it | unproven               | one redacted payload fixture                              |
| Fetch 403/405/5xx are retryable, other 4xx final   | unproven               | only 400 and 429 seen                                     |
| A null fetch entry means the listing is gone       | unproven, contradicted | a bogus query also gives nulls                            |
| Logged out is 302 (test fake)                      | refuted                | GGG answers 401                                           |
| Search limit about `60:300:1800`                   | refuted, outdated      | December adds 6-hour and 3-hour rules                     |
| Fetch limit about 12 per 6 s                       | refuted                | account `6:4`, ip `12:4`, `100:300`, `1000:10800`         |
| Holding near the cap prevents 429                  | refuted                | 5 search 429s                                             |
| A 429 locks out every policy                       | unproven               | read another policy's state after one                     |
| Purchase-mode override applies to the live feed    | refuted                | the socket URL carries only the id                        |
| Whisper accepts a self-contained id in Referer     | unproven               | check the first real travel                               |

## Decisions and code comments checked

| Claim                                                             | Verdict                        |
| ----------------------------------------------------------------- | ------------------------------ |
| Poll cover means there is no detection hole (`ws-engine.ts`)      | refuted                        |
| No new travel starts during a Buy (`buy-session-lock.service.ts`) | refuted for queued travel      |
| Expiry detection must use GET-resolve (`api-notes.md`)            | refuted for self-contained ids |

## Not covered

Deal-watch internals beyond the GGG calls, price-check internals, native desktop adapters, the web UI
beyond status and event handling. Nothing was booted.
