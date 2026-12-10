# Tweet feed

Follows X accounts that post options flow — the first is **@CTLNews** — stores
every post, parses the flow lines into structured alerts and, in later phases,
alerts on them and tracks what happened next. Many accounts, not one:
everything downstream (tweets, flow alerts, health, alert rules, performance
slices) is keyed by source so accounts can be compared against each other.

**Phases 1–7 (what exists today): configuration, schema, the parser, the
poller with its admin and source endpoints, the Flow Feed panel with its API
and live stream, rule-based alerts with phone pushes, performance tracking —
what happened after each flow, sliced by source, side, premium and more
(`outcomes.ts`, `performance.ts`, the Performance sub-tab) — and Phase 7:
news extraction (`news.ts`), trades linked to the flow they were taken on
(`src/db/round-trips.ts`), and the X API as a second reader for protected
accounts (`xauth.ts`).** Research tooling — it never places orders.

Not built from Phase 7: self-hosting FixTweet on Cloudflare Workers. It
needs the owner's Cloudflare account, and for protected accounts — the ones
followed here — fxtwitter sees nothing whether self-hosted or not; the
`FXTWITTER_BASE_URL` setting already points the public path at any instance.

## The protected-account problem, and the two readers

The accounts the owner follows are **protected**: their posts are visible only
to approved followers. None of the public, no-login paths (X's syndication
timeline, fxtwitter, an app-only X API token) can see them — verified
2026-10-25: the syndication timeline for @CTLNews is an empty list and
fxtwitter's user record says `protected: true`. So a source has an `access`
mode:

| `access` | Who reads it | For |
|---|---|---|
| `public` | The backend poller in this directory: syndication → fxtwitter → X API. | Public accounts. |
| `browser` | **The desktop app's X reader** (`electron/x-reader.cjs`): an Electron session logged into X as the owner, which loads each handle's profile page in a hidden window every poll interval, captures the `UserTweets` GraphQL response X's own front end fetches, and POSTs it to `/tweet-feed/api/ingest`. The backend parses and stores it like any other tweet (`source = 'browser'`). | Protected accounts the owner follows. Free; needs the desktop app open on the live computer. |

The poller flips a public source to `browser` by itself the first time it finds
the account is protected. Connect the X login once: desktop app → press Alt →
**Tweet feed → Connect X account…** (the app also offers the window once per
run when there is something to read and no login). The login lives in the
`persist:x-reader` session partition in `%APPDATA%/Portfolio Command Center`,
so it survives restarts; **Disconnect X account** clears it. The reader checks
in with the backend every 15 s (so "Read now" and "Connect" requests from the
API are picked up quickly) and reads the handles every `TWEET_FEED_POLL_SEC`.

The planned second route — the X API with a **user-context** OAuth login (pay-
per-use, ~$0.005 per post read in 2026) — is not built; `X_BEARER_TOKEN`
(app-only) stays as the public-account fallback it was specified as.

## Files

| File | Role |
|---|---|
| `config.ts` | Env-driven settings with defaults and validation (`tweetFeedConfig`). |
| `schema.ts` | `ensureTweetFeedSchema(db)` — tables, indexes, later columns (`access`), the CTLNews seed. Called from `initSchema` in `src/db/schema.ts`. |
| `parser/` | `parseTweet(text, { profile, tweetDate, mediaCount })` → `{ kind, alerts, cashtags }`. Pure. Profiles `ctl` and `generic`; `expiry.ts`, `cashtags.ts`, `classify.ts`. |
| `http.ts` | axios GETs with the two User-Agents, timeouts and `HttpError` (status + body). |
| `discovery.ts` | Public discovery chain and its pure parsers (`idsFromSyndicationHtml`, `tweetIdsIn`, `fxUserFrom`), `lookupFxUser`, `fetchFxTweet`, X API calls. |
| `normalize.ts` | Each reader's response → one `TweetInput`: `normalizeFxTweet`, `normalizeXTweet` / `parseXTimeline`, `tweetsFromGraphql` (the browser reader's payload). Pure. |
| `db.ts` | Query layer: sources, health, idempotent tweet + flow inserts, counts, purge. |
| `poller.ts` | The tick, per-source polling, backoff, the browser ingest, reader protocol state, source management (`addSource`), `startTweetFeed` / `stopTweetFeed`, `tweetFeedEvents`. Tests swap the network out with `useTransport()`. |
| `reparse.ts` | Re-run the parser over stored tweets and rebuild `flow_alerts`. |
| `queries.ts` | The panel's read queries with the spec's filters (`parseFlowFilters`, `queryFlows`, `queryTweets`, `tweetView`). |
| `confirm.ts` | Cross-source confirmation (`confirmedIds`): same ticker/right/direction from two sources within 30 min. Pure. |
| `context.ts` | Watchlist and held symbols for highlighting and rules (30 s cache). |
| `stream.ts` | The SSE stream: every `tweet:new` fans out to the connected panels. |
| `alerts.ts` | Phase 5: alert rules (seed once, CRUD, validation), pure matching (`matchRules`) and message building (`buildPush`), `evaluateTweet` on every `tweet:new`, the delivery log. |
| `outcomes.ts` | Phase 6: the nightly fill of `flow_outcomes` — session mapping (`sessionsForPost`), the pure `computeOutcome`, the hedge rule, bar providers (swappable in tests with `useOutcomeProviders()`), `runOutcomes`, the 5:30 PM ET cron + startup catch-up, `outcomesStatus`. |
| `performance.ts` | Phase 6 read side: filters, per-row returns for a basis and return kind (`rowReturns`), the slices with N (`aggregate`), best/worst, coverage — `performance(filters)` is the panel payload. |
| `../../config/flow-hedge.json` | The hedge rule's index/ETF list and premium line, re-read on every run. |
| `news.ts` | Phase 7: one structured-output call per news / chart post → `news_extractions` (tickers, sentiment, summary); on `tweet:new` plus a sweep at startup and every 30 min; spend recorded in `jack_llm_spend` under the JACK caps; `newsByTicker` / `tickersInNews` for the panel. Tests swap the call out with `useExtractor()`. |
| `xauth.ts` | Phase 7: OAuth 2.0 user-context login to the X API (PKCE), tokens in `auth_tokens` under broker `x`, refresh with rotation, `getXUserToken` for the poller's `xapi` path. Tests swap the HTTP out with `useXHttp()`. |
| `../db/round-trips.ts` | (shared) `trade_journal.flow_tweet_id` / `flow_line_no`: a round trip linked to a flow line; `flowTrades()` tallies them. |
| `index.ts` | Module entry for `src/index.ts`. |
| `../server/tweet-feed.ts` | The router (endpoints below), mounted in `src/server/app.ts`. |
| `../../electron/x-reader.cjs` | The desktop app's X reader (see above). |

Environment, Phase 7: `TWEET_FEED_NEWS_EXTRACTION`, `TWEET_FEED_NEWS_MODEL`,
`X_CLIENT_ID`, `X_CLIENT_SECRET`, `X_REDIRECT_URI` — see `.env.example`.

## Poller

Every `TWEET_FEED_POLL_SEC` (first run 25 s after start), for each enabled
`public` source in `poll_priority` order:

1. **Discover** recent tweet IDs: syndication (`syndication.twitter.com/srv/timeline-profile/screen-name/{handle}`, ~100 ids, browser User-Agent) → syndication CDN (`cdn.syndication.twimg.com/timeline/profile`, answered an empty body on 2026-10-25, kept as the spec's fallback) → fxtwitter user record (caches the X user id and display name; reveals `protected`) → X API v2 (only with `X_BEARER_TOKEN`; `since_id` = newest stored id; its full tweet objects are the content fallback when fxtwitter can't serve one). First path with ≥ 1 id wins; `feed_sources.last_source` records it.
2. **Filter** ids already in `tweets`, plus ids fxtwitter 404'd or that were retweets/replies without flow lines (remembered in memory for 6 h). At most **25 fetches per source per tick**, newest first.
3. **Fetch** each via `GET {FXTWITTER_BASE_URL}/{handle}/status/{id}`, 300 ms apart. The full response is `raw_json`.
4. **Parse** with the source's `parser_profile`; a retweet or reply is dropped unless it has flow lines.
5. **Store** tweet + flow rows in one transaction (`INSERT OR IGNORE` on the natural keys).
6. **Emit** `tweet:new` on `tweetFeedEvents` once per inserted tweet, with the source row.
7. **Health**: `last_run_at`, `last_success_at`, `last_source`, `last_new_count`, `last_error`, `consecutive_fails`. A discovery failure counts; a single tweet's fetch failure is noted in `last_error` but the run is a success and the tweet is retried next tick.

Backoff: nothing after one failure, then 2× / 4× … the poll interval, capped
at 15 min; reset on success. Sources are never polled concurrently. Logging:
`[tweet-feed]` only on new tweets and on a *changed* error.

`browser` sources are skipped by the tick; their health is written by the
desktop reader's ingests (`last_source = 'browser'`). If the desktop app is
closed, no ingests arrive and the badge goes amber then red — which is what
the health badge is for.

## Endpoints

Paths follow the module spec (outside `/api`; the Vite dev proxy forwards them).
Errors are `{ error }` with 400 / 404 / 409 / 502 / 500.

| Method, path | Does |
|---|---|
| `POST /tweet-feed/poll` | One tick over every enabled public source now (backoff ignored). 409 while a tick runs. |
| `POST /tweet-feed/poll/:handle` | One source now. For a `browser` source, asks the desktop reader to read now. |
| `POST /tweet-feed/reparse[?handle=]` | Re-run the parser over stored tweets (one source or all) under each source's *current* profile; rebuilds `flow_alerts` in one transaction, never duplicating. `flow_alerts.id` changes — key anything to `(tweet_id, line_no)`. |
| `GET /tweet-feed/health` | `{ enabled, pollSec, running, startedAt, lastTickAt, reader: { loggedIn, lastSeenAt, lastError, machine }, sources: [...] }` — each source with its health columns, `tweets`, `flows` and `status` (`green` < 2× poll interval since the last success, `amber` < 30 min, `red`, `disabled`). |
| `GET /tweet-feed/api/sources` | The same source list. |
| `POST /tweet-feed/api/sources` | `{ handle, display_name?, parser_profile?, poll_priority?, access? }`. Validates the handle, looks it up on fxtwitter (404 with its reason: "User not found", "User is suspended"), stores X's casing, id and name, and runs the first poll — or, for a protected account, stores it as `browser` and asks the desktop reader to read it. 201 `{ source, initial }`; 409 if already a source. |
| `PUT /tweet-feed/api/sources/:id` | `{ display_name?, parser_profile?, enabled?, poll_priority?, access? }`. |
| `DELETE /tweet-feed/api/sources/:id` | Disables (`enabled = 0`). `?purge=1` deletes the source with its tweets, flows, alert rules and log rows in one transaction. |
| `GET /tweet-feed/api/parser-profiles` | `{ profiles: ['ctl', 'generic'] }`. |
| `GET /tweet-feed/api/reader/targets` | For the desktop reader: `{ pollSec, handles, loginRequested, readNow }` — the one-shot flags clear when read. |
| `POST /tweet-feed/api/reader/status` | `{ loggedIn, error?, machine? }` from the reader; shown in `health.reader`. |
| `POST /tweet-feed/api/reader/login` | Ask the reader to open the X login window (within ~15 s while the desktop app runs). |
| `POST /tweet-feed/api/ingest` | `{ handle, payload }` — a captured timeline (X's UserTweets GraphQL JSON); stores the new tweets and marks the source healthy. `{ handle, error }` marks it failed. |
| `GET /tweet-feed/api/flows?source=&ticker=&right=&side=&min_premium=&from=&to=&limit=&offset=` | Flow lines newest first, joined to source and tweet (`handle`, `url`, `kind`), with `confirmed` (another source posted the same ticker/right/direction within 30 min — `confirm.ts`), `on_watchlist` and `in_position` (`context.ts`: the ticker watchlist (Playbook → Checklist) and held equity/option underlyings). `source` = handle or comma list; `right` C/P (calls/puts), `side` buyer/seller; a bare `YYYY-MM-DD` bound spans the day; `limit` ≤ 1000, default 200. |
| `GET /tweet-feed/api/tweets?source=&kind=&from=&to=&limit=&offset=` | Raw posts without `raw_json`, `media` parsed, `flow_count`. |
| `GET /tweet-feed/api/stream?source=` | Server-Sent Events: `hello` on connect, then `tweet` `{ handle, tweet, flows }` per new post (optionally only some handles); a comment every 25 s keeps the connection open. |
| `GET /tweet-feed/api/context` | `{ pollSec, reader, watchlist, positions, alertRelay, alertKindRelayed, profiles, stream }` — what the panel highlights with, whether `ALERT_WEBHOOK_URL` is set and whether the `tweet-feed` kind passes `ALERT_WEBHOOK_KINDS`. |
| `GET /tweet-feed/api/rules` | `{ rules, kinds, help, relayed, relayConfigured }`. |
| `POST /tweet-feed/api/rules` | `{ kind, value?, source_id?, push?, enabled?, name? }` — validated per kind (below); 201 `{ rule }`. |
| `PUT /tweet-feed/api/rules/:id` | Any of those fields. |
| `DELETE /tweet-feed/api/rules/:id` | |
| `GET /tweet-feed/api/alerts?limit=` | The delivery log, newest first, joined to the rule, the post and its source. |
| `GET /tweet-feed/api/news-tickers?hours=` | Tickers the news / chart posts were about over the trailing hours (default 24): `{ ticker, n, bullish, bearish, latest }`, most mentioned first. |
| `GET /tweet-feed/api/news/status` | Whether extraction runs (and why not), the model, ok / failed / pending counts, the last sweep. Also in `context.news`. |
| `POST /tweet-feed/extract[?limit=]` | Extract pending posts now (409 while a sweep runs); stops at the AI cap. |
| `GET /tweet-feed/api/traded` | Round trips the trade journal links to a flow line, newest first, with `{ n, pnl, wins, winRate, avgR, rCount, avgPnl }`. The link itself is saved through `PUT /api/trades/journal` with `flowRef: { tweetId, lineNo }` (or `null`). |
| `GET /tweet-feed/api/x/status` | X API login: `configured` (`X_CLIENT_ID` set), `connected`, `user`, `expiresAt`, `hasRefreshToken`, the `redirectUri` to register, `scopes`. Also in `health.xapi`. |
| `GET /tweet-feed/x/login` | Redirects to X's authorize page (open in the browser). |
| `GET /tweet-feed/x/callback` | X's redirect back: checks the state, trades the code (PKCE + client auth) for tokens, stores who logged in. |
| `POST /tweet-feed/api/x/disconnect` | Revoke (best effort) and forget the token. |
| `GET /tweet-feed/api/performance?source=&basis=&returns=&exclude_hedge=&from=&to=&rank=&top=` | The Performance sub-tab's payload (below): `{ filters, summary, slices, best, worst, coverage, job }`. `basis` `at_post` (default) / `next_open`; `returns` `underlying` (default: excess vs SPY) / `option`; `exclude_hedge` 0/1; `rank` the horizon the best/worst lists sort on (`1d` / `5d` / `20d` default / `expiry`); `top` ≤ 50. |
| `GET /tweet-feed/api/outcomes/status` | The nightly job: last run summary, next run, coverage counts, the hedge config in force. |
| `POST /tweet-feed/outcomes/run[?force=1]` | Fill `flow_outcomes` now for every flow with a horizon that has become reachable (`force` recomputes every row). 409 while a run is in progress. |

## Panel

The **Flow Feed** tab (`frontend/src/components/tweetfeed/`, also a pop-out at
`/panel/tweetfeed`). Header: one health badge per source — green / amber / red
per the thresholds above, tooltip with the last error and discovery path,
click to filter to that source — and the desktop X reader's state with a
"Connect X…" button when a login is needed. Sub-tabs:

- **Flow** — filter bar (ticker, calls/puts, buyers/sellers, minimum premium,
  date range; sources via the badges) over the flow table: posted time
  (America/Chicago), source, ticker (click sends it to the window's link
  group), qty, expiry with days left, strike, right, side, direction, price,
  premium (`$1.32M`), note, link to the post. A held name gets an emerald left
  edge and `held` tag, a watchlist name amber and `watch`, a cross-source match
  `confirmed`.
- **News & charts** — the non-flow posts with media thumbnails.
- **Performance** — Phase 6 (next section): toggles for entry basis (at post /
  next open), underlying-vs-SPY or option returns, exclude hedge-flagged, the
  ranking horizon and a date range (sources via the header badges); summary
  tiles (flows tracked, 5d hit rate, average excess per horizon with N and
  median); slice tables by source, cross-source confirmation, side, right,
  direction, premium bucket, days to expiry and ticker (top 20), every cell
  with its N and greyed below 10; two bar charts (by source, by premium); the
  best and worst flows with links back to the post; and the job line (last /
  next run, coverage, data gaps, a Run-now button).
- **Sources** — the editor: display name, parser profile, access (public /
  browser / xapi), priority, enabled, health, counts; add a handle; Poll,
  Reparse, Disable / Enable, Purge (asks first); and the **X API** card
  (configure → Connect → connected as @you → Disconnect).

Phase 7 on the panel: flow rows carry a **news** tag when a news / chart post
was about the ticker in the two days before the flow (the summaries in the
tooltip, tone = the latest post's sentiment), a **taken** tag when a journal
entry links a trade to the line, and an **In the news** strip above the table
lists the day's names (click = ticker filter). Feed posts show what the model
read out of them. The Performance sub-tab ends with **Flows I traded · real
money**; the Portfolio tab's closed trades get a "link flow" picker per trip.

Live: the tab holds one SSE connection; a new post's flow lines go to the top
of the table (highlighted for 15 s) and a toast shows for every post, bullish
green / bearish red, click-through to X. The lists also refresh every 60 s, the
health every 15 s.

Two more sub-tabs belong to Phase 5: **Alert rules** (the editor, with a banner
saying whether a push can reach the phone) and **Alert log**.

## Outcomes (`outcomes.ts`, `performance.ts`)

"Is there alpha?" — for every flow line, what the underlying (and the
contract) did next, direction-adjusted, against SPY.

**Sessions.** Only daily bars exist for the underlying, so a post maps to two
ET sessions: the **entry session** — the one in progress or most recently
closed when the post landed (10 AM Monday → Monday; 5 PM Monday, 8 AM Monday
or Saturday → Friday) — and the **next session**, the first that opens after
the post. The two entry bases are *at_post* = the close of the entry session
(within hours of the post; for options, the fill price the post reported) and
*next_open* = the next session's open. Both share the horizon closes **1 / 5 /
20 sessions after the entry session** and **at expiry** (the last session on
or before `expiry_date`), so one row serves both bases and the panel just
picks the entry column. For an intraday post, 1d under either basis is the
same Tuesday close — the bases differ only in where you got in.

**Returns.** `ret = sign × (px / entry − 1)` with `sign = −1` for bearish
flows (a put buyer earns when the stock falls). `spy_ret` is SPY over the
same sessions with the same sign; `excess = ret − spy_ret` is the headline
metric. Option returns are from the buyer's side, sign-flipped for sellers,
with no benchmark. Horizon marks for a contract are the last print at or
before the horizon session (illiquid contracts don't trade every day); the
expiry mark is the intrinsic value at the expiry close.

**Prices.** Underlyings come from the shared `idea_bars` cache through
`refreshBars` (TradeStation barcharts, incremental; cash indexes under
`$SPX.X`-style symbols). Contract bars come from the same endpoint under the
TradeStation option symbol (`AMZN 261120C262.5`; it serves expired contracts
too) and are cached in `flow_option_bars`, one request per contract per run,
at most 300 per run, 150 ms apart, behind the shared 429 backoff; a contract
that fails three times is given up on (`tweet_feed_meta.option_fail:*`).

**Hedge flag.** A put *buy* on a ticker in `config/flow-hedge.json`'s
`indexTickers` (SPY, QQQ, IWM, sector ETFs…) or at/above its `premiumUsd`
(default $5M) is probably protection, not a bet; the panel can exclude them.
The file is re-read every run and the flags re-applied to every row.

**The job.** `30 17 * * 1-5` America/New_York — after the 4:10 PM bar-final
point and the 4:15 snapshot, before the 8 PM idea scan — plus a startup
catch-up 90 s after boot when the last completed session was never filled.
Each run takes the flows that are new, have a horizon whose session has now
completed (`next_due`), or carry a data error; refreshes their bars; computes
and upserts. A row is complete when every horizon's session has passed
(`next_due IS NULL`); rows with `error` (a ticker TradeStation has no bars
for) are retried nightly. Idempotent: rerunning changes nothing once a row is
complete. Reparse and purge delete flow rows, and the outcomes go with them
(`ON DELETE CASCADE`); reparse kicks a recompute. The run summary lands in
`tweet_feed_meta.outcomes_last_run`.

**What the panel can't tell you yet.** With days of data every cell is grey
(N < 10) — the slices are the hypotheses; the data has to accumulate. Posts
whose expiry comes before the 20-session horizon never get a 20d value but do
get `expiry`.

## News extraction (`news.ts`)

Every post the parser classified `news` or `chart` goes through one small
structured-output call (`callClaudeJson`, the repo's axios helper; model
`TWEET_FEED_NEWS_MODEL`, default `claude-haiku-5-5` — a bulk extractor on
~450-token prompts, about $0.0001 a post) that returns the tickers the post is
about, a sentiment (`bullish` / `bearish` / `neutral` / `mixed`) and a one-line
summary. The post's own cashtags are always included; symbols are tidied and
capped at 12. Runs on `tweet:new`, at startup, and every 30 minutes for
anything missed (`sweepNews`, 40 posts a sweep, 250 ms apart). Every call is
recorded in `jack_llm_spend` (purpose `tweet-news`) and gated by the JACK AI
caps in settings (`jackLlmDailyCap` / `jackLlmMonthlyCap`) — a burst of posts
can't run up a bill; a cap block writes nothing and the sweep picks the post
up later. A failed call keeps a `failed` row and is retried up to three
times. Kill switch `TWEET_FEED_NEWS_EXTRACTION`; nothing runs without
`ANTHROPIC_API_KEY`.

## Trades taken on flows (`src/db/round-trips.ts`)

`trade_journal.flow_tweet_id` + `flow_line_no` link a round trip to the flow
line it was taken on — by post id and line, so the link survives a reparse.
`upsertJournal({ flowRef })` validates that the line exists (`null` unlinks);
`getRoundTrips` attaches the line as `trip.flow`; `flowTrades()` tallies the
linked trips for this year and last (n, P&L, win rate, average R from the
risk entered). This is the real-money answer to "did following the feed
pay?", beside the price-based Performance slices.

## The X API login (`xauth.ts`)

The second reader for protected accounts, for when the desktop app isn't
open: OAuth 2.0 user context with PKCE against an X developer app
(`X_CLIENT_ID`, `X_CLIENT_SECRET` for a confidential client, `X_REDIRECT_URI`
registered on the app exactly, default
`http://localhost:8080/tweet-feed/x/callback`; scopes `tweet.read users.read
offline.access`). Connect under Sources → X API; the token is stored in
`auth_tokens` under broker `x`, refreshed a minute before expiry (X rotates
the refresh token; the new pair is always saved, one refresh at a time). A
source with `access = 'xapi'` is then polled by the server through
`GET /2/users/:id/tweets` with that token (20 posts a read, `since_id` from
the newest stored id); a protected account found on the public path flips to
`xapi` when the login exists, else `browser`. Pay-per-use: X bills per post
read, roughly $35–40 a month at @CTLNews's volume — the desktop reader does
the same job for free.

## Alerts (`alerts.ts`)

Two tiers, so 250 posts a day don't become phone noise:

- **Tier 1 — every post:** the panel's toast, from the SSE stream. Nothing is
  stored or pushed.
- **Tier 2 — rule-matched posts:** on every `tweet:new`, the enabled rules
  whose `source_id` is NULL or the post's source are evaluated. A match
  becomes a dashboard alert through `emitAlert()` in `src/alerts/engine.ts`
  (row in `alerts`, toast in every dashboard window) with kind **`tweet-feed`**,
  and — when any matched rule has `push` on — relays to the phone via
  `ALERT_WEBHOOK_URL`. For that the kind must be in `ALERT_WEBHOOK_KINDS`
  (added 2026-10-25); with `push` off the alert stays in-app. At most **one
  alert per post**, naming every matched rule; **never twice**, even across
  restarts — `alert_log` is checked first and `emitAlert`'s dedupe key
  (`tweet-feed:<tweet id>`) backs it up. A post older than an hour when it
  arrives (a reader backfill, a reparse) never alerts.

Rule kinds (`alert_rules.kind`; `value` as noted; `source_id` NULL = every source):

| Kind | Fires when | `value` |
|---|---|---|
| `watchlist` | a flow ticker or `$cashtag` is on the watchlist (Playbook → Checklist) | — |
| `positions` | a flow ticker or `$cashtag` is a held equity / option underlying | — |
| `min_premium` | a flow line's premium ≥ value | dollars |
| `ticker` | a flow ticker or `$cashtag` equals value | symbol |
| `keyword` | the text contains value (case-insensitive) | text |
| `source_all` | every post from one source | — (`source_id` required) |
| `confirmed` | another source posted the same ticker/right/direction within 30 min | — |

Seeded once, on first start after Phase 5 (`tweet_feed_meta.rules_seeded`):
`watchlist`, `positions`, `min_premium` = 1,000,000, all push on, every source.
Deleting them is respected; disable instead to keep them around.

The push: title `@CTLNews flow: $AMZN · $1.32M · call seller` (the biggest
line; ` +N` when the post has more) or `@handle news` / `@handle chart`; body =
the flow lines (or the text), `Confirmed by another source.` when it was, and
`Rules: …`; click opens the post on X; ntfy tag `chart_with_upwards_trend` /
`chart_with_downwards_trend` by the biggest line's direction (`newspaper` for
non-flow); priority high (ntfy 4) when any line's premium ≥ $5M, else default.
The engine's `emitAlert` gained `url`, `tags` and `relay` for this; nothing
else about the dashboard's alerts changed.

`alert_log` gets one row per matched rule per post: `channel` `ntfy` when
that rule pushes, `toast` when it doesn't; `payload` = the message; `error`
when the engine refused (dedupe) or threw. The panel's Alert log reads it.

## Parser

A flow line, one per line of the post:

```
qty $TICKER Month [Nth | YYYY] [-] strike (calls|puts|call seller|put seller|call buyer|put buyer|call|put) price [($premium Premium)] [- note]
2000 $EWY November 156 put seller $8.03 ($1.6M Premium)
4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)
1500 $SIL April 2027 - 65 put seller $2.80 ($420K Premium)
```

- **Kind:** `flow` when at least one line parses; else `chart` when the post is
  media with at most one short caption; `other` when there is nothing at all;
  else `news`.
- **Direction:** call buyer / put seller → bullish; put buyer / call seller →
  bearish. `calls` / `puts` are buyers.
- **Expiry** (relative to the tweet's own date, never ingestion time — a
  re-parse lands on the same dates): `Month YYYY` → that month's third Friday;
  `Month` → the third Friday of the month's next occurrence; `Month N` → that
  day in the next occurrence, rolling to next year once past. A date that lands
  on a Saturday/Sunday is kept and flagged `weekend-expiry`; an impossible day
  (February 30th) resolves to nothing and is flagged `invalid-expiry`. An
  instant passed as `tweetDate` is read as its US-Eastern calendar date.
- **The ambiguous form** `November 10 calls`: a number followed by a dash is
  the day; with no dash and only one number before calls/puts it is the strike
  and the expiry is the monthly, flagged `ambiguous-expiry` when the number
  could have been a day (1–31).
- **Premium** normalises `$1.32M` / `$420K` / `$9M` to dollars; missing → null;
  present but unreadable (`$1.6MM`) → null and flagged `unparsed-premium`. A
  `($… Premium)` or `- note` wrapped onto its own line is joined back onto the
  line above.
- **Note** holds the trailing text after the premium (`over $1M Premium now`)
  and any flags, `; `-joined. List punctuation and the `t.co` link X appends
  to posts with media are dropped.
- **Tolerated variants:** en/em dashes, `Nov.` abbreviations, `$.80` and
  `$1,250.00` prices, commas in the quantity, a leading emoji or bullet. A
  `#1` rank or `@handle` prefix is not a quantity, and a strike must be under
  $100,000 (the OSI field's width).
- **OSI symbol:** `TICKER + YYMMDD + C|P + strike×1000` zero-padded to 8 digits
  (`AMZN251121C00262500`), only once the expiry resolved.

Adding a flow format = one `parser/<profile>.ts` exporting a `ParserProfile`,
registered in `parser/index.ts`, plus its tests. A source's profile can be
switched in the sources editor and its history rebuilt with `/tweet-feed/reparse`.

## Environment variables

Declared in `src/config/env.ts`, documented in `.env.example` ("Tweet feed"
section), parsed in `config.ts`. Read once at startup — a change needs a
backend restart.

| Var | Default | Purpose |
|---|---|---|
| `TWEET_FEED_POLL_SEC` | `180` | Poll interval in seconds, applied to every source and to the desktop reader. Positive whole number; anything else falls back to the default. |
| `TWEET_FEED_ENABLED` | `true` | Kill switch for the backend poller. `0`, `false`, `no`, `off` (any case) disable; everything else enables. |
| `FXTWITTER_BASE_URL` | `https://api.fxtwitter.com` | FixTweet API base; trailing slashes are stripped. Swap for a self-hosted FixTweet instance later. |
| `X_BEARER_TOKEN` | *(empty)* | Optional X API v2 bearer token (app-only: public accounts only). Set = X API is the last discovery fallback; empty = skipped. |

**Push alerts reuse the dashboard's relay — there is no `NTFY_URL` or
`TWEET_FEED_NTFY_TOPIC`.** `src/alerts/engine.ts` relays every alert to
`ALERT_WEBHOOK_URL` (ntfy-aware), filtered by `ALERT_WEBHOOK_KINDS`. Phase 5
pushes go through `emitAlert()` with kind `tweet-feed`, which is in
`ALERT_WEBHOOK_KINDS` on the live computer (and in the kinds list in
`.env.example`); remove it to keep them in-app. `tweetFeedConfig.alertWebhookUrl`
exposes the URL only so the panel can say whether a relay is configured; the
Alert rules sub-tab also says whether the kind is relayed.

## Tables

All created by `ensureTweetFeedSchema(db)`. Every statement is
`IF NOT EXISTS`, later columns are added with `ALTER TABLE … ADD COLUMN` when
missing, so re-running is safe; `getDb()` runs SQLite with
`foreign_keys = ON`, so the `REFERENCES` below are enforced. Times the module
writes (`tweets.created_at`, `flow_alerts.posted_at`, the `feed_sources.last_*`
health columns) are ISO 8601 UTC with the `T` and `Z`; the `datetime('now')`
column defaults are SQLite's own UTC form, `YYYY-MM-DD HH:MM:SS`.

| Table | Holds | Key points |
|---|---|---|
| `feed_sources` | One row per followed account, with its **per-source health** (`last_run_at`, `last_success_at`, `last_error`, `last_source`, `last_new_count`, `consecutive_fails`) and its **`access`** mode (`public` \| `browser`, above). | `handle` without the `@`, `UNIQUE COLLATE NOCASE`; `parser_profile` `'ctl'` \| `'generic'` \| future; `enabled`; `poll_priority` (higher polls first within a tick); `x_user_id` cached from fxtwitter's user record. Seeded with `CTLNews` (`ctl`, priority 10) **only when the table is first created**, so an account removed from the panel stays removed across restarts. |
| `tweets` | Every ingested post. | `id` is the tweet ID as **TEXT** (too large for a JS number — never parse it); `kind` ∈ `flow` / `news` / `chart` / `other`; `raw_json` keeps the reader's full object for re-parsing; `media_json` is `[{ type, url, thumbnail }]`; `source` ∈ `fxtwitter` / `xapi` / `browser`. Index `(source_id, created_at)`. |
| `flow_alerts` | One parsed flow line per tweet line. | `UNIQUE (tweet_id, line_no)`; `right` C/P, `side` buyer/seller, `direction` bullish/bearish; `premium_usd` normalized (`$1.32M` → 1320000); `osi_symbol` once `expiry_date` resolves; `source_id` and `posted_at` denormalized for slicing. Indexes on `ticker`, `posted_at`, `(source_id, posted_at)`. Rows are rebuilt by `/tweet-feed/reparse`, so their `id` is not stable. |
| `alert_rules` | Phase 5 alert rules. | `kind` ∈ `watchlist` / `positions` / `min_premium` / `ticker` / `keyword` / `source_all` / `confirmed`; `source_id NULL` = every source. Created now, seeded in Phase 5. |
| `alert_log` | Phase 5 delivery log. | `channel` `toast` / `ntfy`, `payload`, `error`. |
| `tweet_feed_meta` | Module bookkeeping. | `rules_seeded`; `outcomes_last_run` (JSON summary), `outcomes_last_session`; `option_fail:<symbol>` counts. |
| `flow_outcomes` | Phase 6: one row per flow line, both entry bases. | `flow_alert_id` PK → `flow_alerts(id)` **ON DELETE CASCADE**; `entry_session`, `next_session`, `expiry_session`; `entry_px` (at_post) / `entry_px_next_open`; `px_*`, `ret_*`, `spy_*`, `excess_*` for 1d / 5d / 20d / expiry (the `ret`/`excess` columns are the at_post basis; next_open is recomputed from the prices); `opt_entry_mark` (the posted fill), `opt_entry_mark_next_open`, `opt_mark_*`, `opt_ret_*`, `opt_bars` (contract bars were available); `hedge_flag`; `next_due` (earliest horizon session still to come, NULL = complete); `error`; `updated_at`. |
| `flow_option_bars` | Daily bars of the contracts behind flow lines. | `(symbol, date)` PK, TradeStation symbol form; only sessions already final are stored. |
| `news_extractions` | Phase 7: what the model read out of each news / chart post. | `tweet_id` PK → `tweets(id)` **ON DELETE CASCADE**; `status` `ok` / `failed`; `tickers_json`; `sentiment`; `summary`; `model`; `cost_usd`; `attempts`; `error`. |
| `trade_journal` (shared, `src/db/schema.ts`) | `flow_tweet_id`, `flow_line_no` — the flow line a round trip was taken on. | Added with `addColumnIfMissing`; keyed to the post + line, not `flow_alerts.id`. |
| `auth_tokens` (shared) | The X API login under broker `x`. | Beside the broker tokens; `refresh_token` rotates. |

Moving between computers: `feed_sources`, `alert_rules` and `tweets` are in the
`CHECKS` registry in `src/transfer/containment.ts`, so a takeover stops when
this computer has an account, a rule or an ingested post the incoming file
lacks. Outcomes and option bars are derived and recomputed by the next run.
The X login lives in the desktop app's profile, not the database, so it is per
computer.

## Non-negotiables (whole module)

- Nothing in this module may crash the dashboard process: every network call
  is wrapped, the tick is try/caught end to end, the desktop reader reports
  failures instead of throwing.
- No Discord user-token scraping, ever. The X reader uses the owner's own
  browser session on the owner's own computer and reads only what that
  account is allowed to see.
- `tweets.id` is a string everywhere — never parse it as a number.
- All times stored UTC ISO 8601.
- Idempotent: re-running the poller, an ingest, or reparse never duplicates rows.

## Tests

```bash
npm test                                                      # whole suite
node --import tsx --test "tests/tweet-feed/*.test.ts"         # this module
node --import tsx --test tests/tweet-feed/parser.test.ts      # parser: every spec line + edge cases
node --import tsx --test tests/tweet-feed/discovery.test.ts   # discovery parsers, normalizers, backoff, badge thresholds
node --import tsx --test tests/tweet-feed/poller.test.ts      # the tick against a scratch DB with a fake network
node --import tsx --test tests/tweet-feed/router.test.ts      # every endpoint on an in-process Express app
node --import tsx --test tests/tweet-feed/outcomes.test.ts    # sessions, the pure outcome math, the job with fake bars, the slices, the routes
node --import tsx --test tests/tweet-feed/news.test.ts        # the prompt + normalizer, the sweep with a fake model, the cap, tickers-in-news, the routes
node --import tsx --test tests/tweet-feed/traded.test.ts      # flow ↔ trade links, the tally, the "taken" mark, reparse-proof
node --import tsx --test tests/tweet-feed/xauth.test.ts       # PKCE, the login round trip with a fake X, refresh rotation, the xapi poll path, the routes
```

Fixtures in `tests/tweet-feed/fixtures/` are real responses captured
2026-10-25 (fxtwitter status + user, the protected account's empty syndication
page) plus hand-built ones in the documented shapes (a public syndication page,
X's UserTweets GraphQL, an X API v2 timeline). The DB tests run the real
`getDb()` against a throwaway database in the OS temp directory (`DB_PATH` is
set before any `src/` module is imported) — never `data/portfolio.db`. Static
`import` of a `src/` module is hoisted above that line, so every `src/` module
must be loaded with a dynamic `await import()` (the DB tests assert the open
database is the scratch one). No test touches the network.
