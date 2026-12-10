# Playbook + Morning Checklist: integration plan

Read-only research, 2026-11-22, at HEAD 6521906. Spec: [SPEC.md](SPEC.md). Sections 1–5 are the planner's design. Section 6 holds the review amendments, which win where they differ. Section 8 lists the owner's decisions.

Nothing in this plan places, changes or cancels an order. Everything is research and journaling.

---

## 0. Where the spec's assumptions stand

| Spec assumes | Here | Plan |
|---|---|---|
| Fill import needs per-broker adapters | Already running. `syncClosedTrades` (src/history/trade-sync.ts:92) merges TS + Schwab into the durable `fills` table (schema.ts:713-731) every 2 min in RTH and every 30 min otherwise (snapshot-scheduler.ts:112-131). | Reuse it as is. Add no importer and no second `fills` table. |
| A FIFO round-trip builder | `fifoLots()` already exists: pure, FIFO, ET dates, open lots, unmatched closes, assumed option expiries (src/tax/lots.ts:201-212). | Playbook trades are built from it. |
| `trades`, grade, setup and R on a trade | Already exist as round trips + `trade_journal` (round-trips.ts:139-302, schema.ts:343-352). Different grain (date-chained, UTC), grades A–D, 0 rows. | A finer, nested trade unit (§1) plus a small review table. trade_journal is kept. |
| Setups start empty | `rc_setups` is seeded with 5 names (schema.ts:947-954) and feeds the journal dropdown, the Report Card and trip-context suggestions (trip-context.ts:509). | Extend `rc_setups` and retire the seeds (decision). |
| Reuse the report card's tag system and its trade join | `rc_tags` is good/bad only (schema.ts:206). The only join, `rc_entry_tags`, tags days (schema.ts:210-214). | Reuse `rc_tags` and add join tables. |
| Report Card has a heatmap, streaks and tag-to-P&L correlation | None exist. TrendsPanel has bucket tables, and Pearson correlations for discipline only (reportcard-auto.ts:238-275). | A calendar heatmap is new code (Phase 5). |
| Hyperliquid integration | Not found anywhere in the repo. Crypto sources are holdings only (Coinbase, Zerion, Helius). | Dropped (decision). |
| OpenAI-compatible LLM client | Anthropic only, over raw HTTP: `callClaudeJson` (src/ideas/anthropic.ts:197), caps via `capBlock`/`recordSpend` (src/jack/brief.ts:100-117). | Use these. Model comes from an env var. |
| An ntfy helper | Only `emitAlert` (src/alerts/engine.ts:52), which relays to ntfy for the kinds in `ALERT_WEBHOOK_KINDS`. | Use `emitAlert`. |
| Holiday list in config | `isTradingDay`/`prevTradingDay` (src/util/market-hours.ts:65-89, list through 2027) and rule-based `nyseHolidays` (src/calendar/mechanics.ts:112). | Reuse them. |
| `bars` table | Daily bars are already in `idea_bars` (schema.ts:236); `stretch_bars` is a separate daily cache on purpose. Intraday bars are never stored (jack/chart.ts:78 is in-memory only). | Add only a packed intraday cache. |
| Screenshot files under data/playbook/img | Would not travel in a handoff. The pack list is the DB, .env, config/**, 4 named data files and memory notes (src/transfer/cli.ts:756-773). data/ is gitignored. | Store images as BLOBs in SQLite (decision). |
| marked + DOMPurify | Neither is installed. No markdown renderer and no `dangerouslySetInnerHTML` anywhere in frontend/src. | Two new frontend deps, confined to one component. |
| Candidates at 16:30 from the existing scanners | The Idea Engine scans at 8 PM (ideas/scheduler.ts:56). The JACK pipeline runs after it (8:45 PM fallback). Daily Five is ready about 8:10–8:20 PM. Doji & Coil only runs on demand (last run 2026-10-24). | Hang the candidate step on `onPipelineComplete`, as Daily Five does. |

---

## 1. What a Playbook "trade" is

Everything keys on this definition, so it is settled before Phase 1.

**Definition.** A trade is a *position episode*: flat → flat on one account + exact contract + side.
- It is built by grouping the tax desk's FIFO lots (`fifoLots`, src/tax/lots.ts:212) over the same stored fills, loaded the same way as `loadTaxInputs` (src/tax/data.ts:13-23).
- `expiryCloses` (tax/data.ts:26) closes options past expiry by the tax desk's rule: OTM → 0, cash-settled ITM → intrinsic. Those trades are flagged `expiry assumed`. Options that were exercised or assigned are flagged "check statement".
- Unmatched closes (a position opened before the store begins at 2026-01-01) are left out, as `matchLifo` does (trade-sync.ts:482).

**Why this works with the existing stack:**
- **P&L agrees.** Under any matching that pairs only opposite sides inside one book, a flat-to-flat episode's net is dir × (Σ close·qty − Σ open·qty) × mult − fees, whatever the matching order. So its net equals the sum of the LIFO `closed_trades` lots inside it. tax/lots.ts:5-6 states the same; a tie-out test pins it.
- **Trades nest inside round trips.** Lot intervals inside an episode are connected, so every episode lies inside exactly one date-chained round trip (`groupLots`, round-trips.ts:139). Each Playbook trade carries its parent `trip_key`, so the edge view, rule ledger, exit review and discipline scoreboard keep their own definition and can be cross-referenced.
- **It honours the spec's FIFO,** and the Playbook and the tax desk share one matcher and one expiry rule.

**Where it differs from what other views show (labelled in the UI):**
1. There are more trades than round trips: a same-day flat-and-re-enter splits. The discipline scoreboard keeps counting the date-chained trip, on purpose (discipline/rules.ts:345-356).
2. Open trades exist; round trips are closed lots only.
3. Assumed option expiries appear here and in the tax desk, never in `closed_trades` or the edge view. 16 contracts are affected today (a pre-existing gap).
4. Sessions:
   - stocks and options are dated by ET date;
   - futures by Globex session (`futuresSessionOf`, market-hours.ts:101), as discipline dates them;
   - intraday vs swing follows `oneDay` (discipline/rules.ts:87).
5. Multi-leg option trades are grouped into one trade (§3.2). Round trips stay per leg.
6. Futures rolls (/NQU26 → /NQZ26) are two trades, and can be merged by hand.

**Keys.**
- An episode's key is `E|<account_id>|<symbol>|<long|short>|<first open fill_id>`. It is deterministic across syncs and stable unless the broker busts that fill.
- A grouped trade's `trade_key` is its *anchor* (earliest-opened) leg's episode key, so a leg joining later never re-keys a saved review.
- Reviews whose key disappears (a bust) are listed in the Inbox as "review without a trade", never deleted.

**R.**
- risk $ = |avg entry − planned stop| × max qty × multiplier. This is heat's `initialRisk` formula (heat.ts:244-249) with max qty instead of current qty. A typed risk $ (spreads, or any trade) overrides it.
- R = net / risk; it shows "—" when there is no risk.
- Stop lookup order:
  1. the matching stocks_in_play row for that ticker and session (Phase 3);
  2. a stop entered at review;
  3. optional: the first broker or plan stop observed while the trade was open (Phase 4, decision).
  4. Otherwise null.

---

## 2. Per spec section: reuse vs new

### Feature A: Morning Checklist (Phase 3, post-close in Phase 4)

**2.1 Sessions.**
- New `src/checklist/index.ts`, started from `src/index.ts` like `startCalendar` (index.ts:142), with node-cron `{timezone:'America/New_York'}`:
  - `30 7 * * 1-5` creates the daily session, gated by `isTradingDay`;
  - `25 9 * * 1-5` re-reads the auto items and raises the soft-lock prompt as an in-app alert (`relay:false`) at 09:30;
  - `0 18 * * 0` creates the weekly session, dated the coming Monday.
- Startup catch-up after about 60 s creates today's session if it is missing (the `morningDue` style, jack/morning-briefs.ts:141).
- Locking sets `locked_at`. The post-close review stays editable.

**2.2 Items.** Each auto item is a `source_key` in a registry, `src/checklist/sources.ts`. Each source wraps an existing function, stores `auto_value_json` with `asOf`, and never throws past the registry: a failure stores `{error}`.

**Section A: Big Picture**
- `index_vs_dma`: `buildRows(['SPY','QQQ','IWM'])` distSma20/50/200 (jack/rows.ts:92), plus `$SPX.X` from `getBars` (vol monitor keeps it, vol/monitor.ts:42). `$NDX.X`/`$RUT.X` have no stored bars (decision).
- `vol`: `macroStrip()` (jack/macro.ts:78), which gives VIX, VIX/VIX3M and VVIX.
- `crash_risk`: `getCrashRiskSnapshot()` (crash-risk/monitor.ts:308); live reading if present, else settled. Never recomputed.
- `breadth`: `marketMonitor().breadth.above50` (jack/market.ts:210), labelled "tracked universe, not S&P 500". NYSE A−D from the last `$ADV`/`$DECL` `stretch_bars`; Bottom Watch is committed and downloads them.
- `credit`: HYG/LQD ratio vs its 20-day from `idea_bars` (both have 1,327 bars) plus the HY OAS line from `getMarketCurves()` (src/markets/curves.ts:213).
- `cross_asset`: `futuresQuotes()` for /GC and /ZN (jack/futures.ts:158); `$TNX.X`, UUP, USO and @BTC via the market monitor groups (market.ts:30-56); Coinbase spot 24h as the alternative BTC reading. DXY and WTI are proxies, because TS can't serve them (market.ts:7-9).
- `es_nq_overnight`: new function `overnightRange(root)` in `src/checklist/sources.ts`. Gap = `futuresQuotes` last vs the prior 16:00 RTH bar. High/low = max/min of 5m bars from 18:00 ET of the prior day, fetched through the Phase 2 bar module. Nothing computes this today.
- User inputs (regime, drivers, Street worries, key SPY/ES levels) are manual items stored in `checklist_responses`.

**Section B: Calendar**
- `econ_today` / `econ_week`: `econEvents(from, to, {usOnly:true, minImportance:2})` (calendar/econ.ts:717).
- `fed_speakers`: the same rows filtered on /Speaks$/ (econ.ts:167).
- `mechanics`: `mechanicsEvents()` (calendar/mechanics.ts:223).
- `earnings`: `reportingWithin([...positionSymbols(), ...getWatchlist()], 0|7)` + `nextEarnings` for bmo/amc (jack/earnings.ts:261/291). "Time not supplied" is shown as such; 77 of next week's 153 rows have no time.

**Section C: Themes**
- `themes`: `factorBaskets()` theme baskets' `spread.returns.d1/w1/m1` (jack/factors.ts:497); leader and laggard from `long.members`, re-sorted per window from `getBars`.
- The spec's three default baskets are seeded as `jack_themes` rows through `saveTheme` (factors.ts:251-284), so they are edited in JACK and already travel in handoffs (containment.ts:151).
- JACK's "20D" is 21 sessions; it is labelled that way (deviation).

**Section D: Stocks In Play** (new table)
- Auto columns:
  - gap % from `quoteNow` after the job calls `refreshQuotes(candidates)` (jack/quotes.ts:119,146), because JACK's poller is asleep at 07:30;
  - RVOL = prior session's from `buildRows`, labelled. There is no premarket RVOL (deviation).
  - Levels from exported `intradayLevels` (jack/chart.ts:189) over Phase 2 cached 5m bars; editable, with the auto copy kept.
- Suggested rows (`src/checklist/suggest.ts`), each with its source:
  - tonight's Daily Five (`getList`, daily-five/db.ts:52);
  - Idea Engine hits (`hitsForDate`, db/ideas.ts:284), labelled with that setup's Shadow Book avg R, which is negative for all five today;
  - setup-linked JACK screens (Phase 4);
  - earnings today;
  - flow lines since the prior 4 PM (`recentFlowLines`, jack/flow.ts:128);
  - `liveMovers().gaps` when quotes are fresh.
- "Resembles" is a dropdown of `rc_setups` (and entries), or free text while empty.
- A soft warning when more than `aListMax` (default 5) rows are A-list.

**Section E: Portfolio**
- `computeHeat(getDashboardSnapshot())` (risk/heat.ts:209):
  - positions within `nearStopPct` of stop or target. Only broker stops exist today, since position_plans has 0 rows, so "no stop" rows are listed too.
  - `reportingWithin(positionSymbols(), 5)`;
  - exposure by theme = `singleName` joined to `listThemes()`, else `symbolMeta().sector`.

**Section F: Risk**
- Max daily loss *is* the existing `dailyLossCap` setting ($15k in the DB). The checklist shows it and edits it through `applySettingsPatch` (db/settings.ts:84); there is no second number.
- R display divides by a new `riskUnitUsd` setting (null → "—").
- Max trades = Playbook trades opened this session (new `maxTradesPerDay`).
- Giveback: new, in the discipline module (§4 Phase 3).
- "Trades to avoid" is a manual item.

**Section G: Bias**
- User fields live on `checklist_sessions`.
- The AI suggestion is one `callClaudeJson` over the session's auto readings, with no web search:
  - schema `{bias: risk_on|risk_off|neutral, conviction 1-5, rationale: 3 strings}`;
  - `capBlock`/`recordSpend('checklist-bias')`;
  - model from env `CHECKLIST_AI_MODEL`, default `claude-sonnet-5-5`, which the brief already uses (services/morningBrief.ts:21).
- The result is stored in `ai_*` columns only. With no key, a refusal or a cap hit, nothing is stored and the UI says why (the Daily Five fallback pattern, daily-five/write.ts:220-265).
- Today's Morning Brief TL;DR tone is shown beside it when a brief exists for today's ET date. That needs a new `getBriefForEtDate` in src/db/morningBrief.ts; today there is only `getLatestBrief`, :73.

**Section H: Post-close**
Filled by the Phase 4 nightly step, from data that already exists:
- A-list P&L share = the session's Playbook trades joined to A-list tickers by underlying.
- Max loss = whether a `daily-loss-cap:<date>` alert row exists, plus entries after the stop.
- Giveback = the stored day peak.
- Max trades = the count of the session's trades.

The user fields (bias correct, AI correct, lesson) are manual.

**2.3 Templates.** `checklist_templates`/`checklist_items` are seeded with the spec's items. Items carry a stable `item_key`. Edit, reorder and disable work in a settings view. Items are never hard-deleted once a response uses them.

**2.5 UI.**
- View toggle in `MorningBriefTab.tsx`: Brief | Checklist | History, copying RiskTab's `SUB_TABS` (RiskTab.tsx:12-51); the last view is remembered in localStorage (IdeasTab.tsx:21,38).
- Keyboard handling copies TopBar's window keydown with the input guard (TopBar.tsx:56-72).
- `TodaysPlanCard` sits between `<KpiGrid/>` and `<DisciplinePanel/>` (Dashboard.tsx:32-33). It polls 60 s, and listens for WS `{type:'checklist'}` sent with `broadcastMessage` (server/ws.ts:103).
- History calendar: new component; the only existing heatmap is risk/CorrelationHeatmap.tsx (Phase 5).

### Feature B: Playbook

**3.1 Entities.**
- Trade = §1, computed on read, never stored.
- Entry = `playbook_entries`, linked by `trade_key` or unlinked with manual trade fields. Unlinked covers testing, pre-2026 history and crypto.
- Setup = `rc_setups` extended.

**3.2 Fill import.**
- Reuse the trade sync. Add a single-flight wrapper so the nightly job, the 2-min tick and `POST /api/admin/sync-trades` (routes.ts:188) never fetch twice at once.
- No new columns on `fills`. Values are derived on read:
  - order id from the TS fill_id `tradestation-<OrderID>-<leg>` (trade-sync.ts:265);
  - underlying and option meta via `optionTerms`/`futuresOptionParts`/`underlyingName` (tax/instruments.ts:164/71/128);
  - multiplier is stored (`contractMultiplier`, :90).
- Spread grouping:
  - TS: legs sharing an OrderID.
  - Schwab: no order id is stored, so the rule is same account + underlying + expiry opened within 2 s, the same time-window idea as discipline's `BURST_MS`.
  - Manual merge/split is stored in `playbook_leg_links`.
- Known inherited gap: Schwab keeps only the first non-currency transferItem per transaction (trade-sync.ts:495-497). Not verified whether Schwab sends multi-leg transactions.

**3.3 Charts.**
- Daily and weekly bars from `idea_bars` (+ `refreshBars` for missing names, ideas/bars.ts:130; `toWeeklyBars`, ideas/indicators.ts:77).
- Intraday: new `src/playbook/bars.ts` caches 1m extended-hours bars per symbol-session, packed. It fetches like `intradayBars` (jack/chart.ts:87-130, not exported) under `withTsBackoff` (brokers/tradestation/throttle.ts:25). 5m is folded from 1m.
- Overlays reuse `sessionVwap`, `intradayLevels` and `placeFills` (jack/chart.ts:152/189/281) and `sma` (ideas/indicators.ts:100). Fill markers come from `fills`, not `fillsFor`, which is equities-only and lot-reconstructed (jack/review.ts:135-153).
- Options are drawn on the underlying, futures on the contract month (`tsMarketSymbol`, config/constants.ts:140), so fill prices line up.
- Frontend: a new standalone `TradeChart.tsx` on lightweight-charts 5.2.1, copying ChartPanel's marker and price-line code (ChartPanel.tsx:303-390), not its PanelProps frame.
- Screenshots: paste (Ctrl+V works in Electron via editMenu, electron/main.cjs:464-468), drop with a document-level dragover/drop preventDefault, or a file picker.
  - The client re-encodes to WebP (canvas.toBlob) at up to 2560 px.
  - Upload goes through a route-local `express.raw({type:['image/png','image/jpeg','image/webp'], limit:'8mb'})`.
  - The server checks magic bytes and never accepts SVG.
  - Images are stored content-addressed by sha256 and served only by id with `nosniff`, following the daily-five file route's validation (server/daily-five.ts:137-149). No path is ever taken from the URL.

**3.4 Entry template.** Markdown fields render through one `Markdown.tsx` (marked + DOMPurify). It allows `<img>` only for `/api/playbook/images/<id>`.

Pre-fill on create:
- Big Picture from that session's checklist (Phase 3).
- Intraday Fundamentals from the stocks_in_play row.
- TA from the trip-context chart facts (trip-context.ts, via the parent trip).
- Trade Management = the fill timeline.

Tags use `TagInput.tsx` + `/api/reportcard/tags`. The AI assist uses `callClaudeJson` under the same caps (purpose `playbook-assist`). It drafts only Trade Management and suggests similar past entries; it never writes review or intuition.

**3.5 Setups and stats.**
- `src/playbook/stats.ts` (pure) covers all trades whose review names the setup, not only promoted ones, lifetime:
  - count, win rate, avg R and expectancy R (over trades with R), $ expectancy, avg hold in hours or days, P&L;
  - breakdowns by regime (checklist `user_regime`, plus SPY vs 50d), ET entry bucket (the same buckets as trip-context.ts:123), weekday, grade.
- Grade is shown but never used to rank setups: it is assigned after the fact, the edge view's rule (edge.ts:9-14).
- Decay: the latest 20 trades with R have expectancy < 50% of lifetime, or < 0 while lifetime > 0. It needs ≥ 30 lifetime trades, and is labelled "context, not a test".
- `rc_setups.jack_screen` (Phase 4) links a setup to a JACK named screen (`jack_screens`, schema.ts:388; membership recorded per session in `jack_screen_members`). That gives "rule matches vs setup criteria" without a new scanner.

**3.6 Nightly job.**
- `src/playbook/nightly.ts`: `30 16 * * 1-5` + `isTradingDay`, with startup catch-up over missed sessions (at most 10, walked with `prevTradingDay`). Each step is logged to `playbook_runs`, and a failed step never blocks the next.
- Steps:
  1. shared sync, then verify fill counts;
  2. capture today's 1m bars for every symbol filled today, plus daily bars for open swing trades' underlyings;
  3. Inbox (computed: closed trades without a review), plus a mark-to-market line for open swing trades computed from the snapshot;
  4. stats and decay;
  5. checklist post-close auto fields;
  6. candidates, as a separate step on `onPipelineComplete` (jack/pipeline.ts:61), computed from stored sources, with no table;
  7. `emitAlert({kind:'playbook-nightly', severity:'info', dedupeKey:'playbook-nightly:<session>'})`. It reaches the phone only once the owner adds the kind to `ALERT_WEBHOOK_KINDS`.

**3.8 UI.**
- New top-level tab `playbook` in the four places: types.ts:4 TabId, LinkControls.tsx TAB_LABELS, App.tsx TabContent, Sidebar.tsx TABS. `/panel/playbook` comes for free.
- Sub-views: Inbox | Playbook | Setups | Runs.
- The JACK ReviewPanel and RoundTripsTable stay; see the decision on their setup/grade inputs.

---

## 3. Data model

**Reused unchanged:**
- `fills`, `closed_trades`, `trade_journal`
- `idea_bars`, `stretch_bars`
- `jack_themes`, `jack_screens`/`jack_screen_members`, `idea_hits`, `daily_five_items`, `jack_earnings`, `econ_events`, `flow_alerts`
- `watchlist`, `morning_briefs`
- `alerts`, `settings`, `jack_llm_spend`

**Extended**, in src/db/schema.ts via `addColumnIfMissing`, where its DDL lives (schema.ts:216):
- `rc_setups` + timeframe TEXT (intraday|swing|both), description, ideal_conditions, rules_entry, rules_stop, rules_target, invalidation (markdown TEXT), origin TEXT ('seed'|'user'), created_at, updated_at; Phase 4: jack_screen TEXT.
- `seedReportCardDefaults` (schema.ts:947-954) stops seeding setups. Tags are still seeded.
- One-time: the 5 seed names get origin='seed'. Those not referenced by `trade_journal.setup`, `rc_entries.setup_type` or `position_plans.setup` (0 rows each today) get active=0.

**New, Phase 1** (`src/playbook/schema.ts`, lazy DDL in the calendar/schema.ts pattern with a once-per-connection guard and LATER_COLUMNS):
- `playbook_entries`
  - id INTEGER PK, uid TEXT UNIQUE NOT NULL, trade_key TEXT UNIQUE NULL
  - setup_id INTEGER NULL REFERENCES rc_setups(id) ON DELETE SET NULL
  - title TEXT NOT NULL, timeframe TEXT CHECK(intraday|swing) NULL, session_date TEXT
  - big_picture, intraday_fundamentals, ta_long, ta_short, tape, intuition, trade_management, trade_review, trade_idea TEXT
  - grade TEXT CHECK(A|B|C) NULL
  - manual_symbol, manual_direction CHECK(long|short), manual_opened_on, manual_closed_on, manual_net_pnl REAL, manual_r REAL
  - created_at, updated_at
- `playbook_images`
  - id INTEGER PK, sha256 TEXT NOT NULL, entry_uid TEXT NULL, setup_id INTEGER NULL
  - section TEXT CHECK(big_picture|intraday_fundamentals|ta_long|ta_short|tape|intuition|trade_management|trade_review|trade_idea|setup)
  - caption, mime CHECK(image/png|image/jpeg|image/webp), width, height, bytes, sort_order, created_at
- `playbook_image_data`(sha256 TEXT PK, data BLOB NOT NULL): content-addressed. A row is deleted when no image references it.
- `playbook_entry_tags`(entry_uid, tag_id → rc_tags ON DELETE CASCADE, PK both)

**New, Phase 2:**
- `playbook_reviews`
  - trade_key TEXT PK, status TEXT CHECK(inbox|reviewed|dismissed|promoted)
  - grade CHECK(A|B|C), setup_id, planned_stop REAL, planned_risk_usd REAL, stop_source CHECK(sip|review|observed)
  - note, reviewed_at, updated_at
  - No row = inbox.
- `playbook_trade_tags`(trade_key, tag_id, PK)
- `playbook_leg_links`(episode_key TEXT PK, anchor_key TEXT NOT NULL, `'solo'` = split from an auto group, created_at): manual overrides only.
- `trade_chart_bars`
  - symbol, interval CHECK('1m'|'1d'), session_date
  - bars BLOB (gzip JSON columnar t/o/h/l/c/v, t = UTC epoch seconds), n, source, fetched_at
  - PK(symbol, interval, session_date)
  - `1d` holds futures contract-month dailies, which idea_bars doesn't have.

**New, Phase 3** (`src/checklist/schema.ts`, lazy):
- `checklist_templates`(id, kind CHECK(daily|weekly), version, created_at)
- `checklist_items`(id, template_id, item_key, section CHECK(A..H), label, item_type CHECK(auto|manual|hybrid), source_key NULL, input_kind, options_json, sort_order, enabled, updated_at, UNIQUE(template_id, item_key))
- `checklist_sessions`
  - id, kind, session_date, template_id
  - user_bias CHECK(risk_on|risk_off|neutral), user_conviction 1–5, game_plan
  - ai_bias, ai_conviction, ai_rationale_json, ai_model, ai_at
  - locked_at
  - review_bias_correct CHECK(yes|partly|no), review_ai_correct, review_lesson, review_auto_json
  - created_at, updated_at, UNIQUE(kind, session_date)
- `checklist_responses`(id, session_id, item_id, auto_value_json, auto_at, user_value, note, updated_at, UNIQUE(session_id, item_id))
- `stocks_in_play`
  - id, uid UNIQUE, session_id, ticker, direction CHECK(long|short|either)
  - catalyst, catalyst_kind, rvol, gap_pct, levels_auto_json, levels_json
  - playbook_entry_uid NULL, setup_id NULL, resembles_text
  - entry_plan, stop, targets_json, size, invalidation, a_list
  - source CHECK(user|daily_five|idea|gap|earnings|flow|jack|setup_screen), sort_order, created_at, updated_at
- `discipline_day_peak`(et_date PK, peak, peak_at, last, updated_at): in src/discipline, for the giveback rule.

**New, Phase 4:**
- `playbook_runs`(id, job, run_date, step, started_at, finished_at, status CHECK(running|ok|failed|skipped), summary_json, error)

**Not created:** a second `fills`, `trades`, `setups`, `bars`, `playbook_candidates` or generic `job_runs`.

**Transfer.** New `CHECKS` entries in src/transfer/containment.ts:68-301, using its {l.col}/{x.col} placeholders. A table missing on the incoming side already reads as empty (:331-346).
- Blocking:
  - `rc_setups` (name; newer updated_at). It was never checked before.
  - `rc_tags` (name+kind). Now referenced by trades.
  - `playbook_entries` (uid / updated_at)
  - `playbook_images` (entry_uid|setup_id + sha256 + section)
  - `playbook_image_data` (sha256)
  - both tag joins (via rc_tags name)
  - `playbook_reviews` (trade_key / updated_at)
  - `playbook_leg_links`
  - `checklist_items` (template kind + item_key / updated_at)
  - `checklist_sessions` (kind+date / updated_at)
  - `checklist_responses` (session kind+date + item_key)
  - `stocks_in_play` (uid / updated_at)
- Info: `trade_chart_bars`, `playbook_runs`, `discipline_day_peak`.

---

## 4. Phases

### Phase 1: Playbook foundation (small)

**Add:**
- `src/playbook/schema.ts`
- `src/playbook/entries.ts` (CRUD, filters setup/timeframe/grade/ticker/date, uid via crypto.randomUUID)
- `src/playbook/setups.ts` (CRUD on extended rc_setups, soft delete as reportcard.ts:164-168 does)
- `src/playbook/images.ts` (validate magic bytes / type / size, sha256 dedupe, list, reorder, delete)
- `src/server/playbook.ts`:
  - `/api/playbook/setups[/:id]`
  - `/api/playbook/entries[/:uid]`
  - `/api/playbook/entries/:uid/tags`
  - `POST /api/playbook/images?entry=&setup=&section=` (express.raw)
  - `GET/PUT/DELETE /api/playbook/images/:id`
  - `PUT /api/playbook/images/order`
- `frontend/src/components/playbook/`: PlaybookTab.tsx, PlaybookGrid.tsx, EntryPage.tsx, EntryForm.tsx, SetupsList.tsx, SetupPage.tsx, Markdown.tsx, MarkdownField.tsx (edit/preview), ImageStrip.tsx (paste, drop, picker, WebP re-encode, drag reorder, lightbox), api.ts, types.ts

**Modify:**
- src/server/app.ts: mount `playbookRouter` beside the others (app.ts:62-77).
- src/db/schema.ts: rc_setups columns, seed change, one-time seed retirement.
- src/transfer/containment.ts: Phase 1 checks.
- frontend/src/types.ts, components/LinkControls.tsx, App.tsx, components/Sidebar.tsx: tab registration.
- frontend/package.json: + marked, dompurify, pinned exactly.
- CLAUDE.md, MIGRATION.md: one paragraph each; images travel inside the DB.

**Tests:**
- `tests/playbook-entries.test.ts`: scratch DB set before any import, `await import()` (tests/daily-five.test.ts:7-35 pattern); CRUD, setup link, soft-deleted setup, grade CHECK, seed retirement leaves referenced names active.
- `tests/playbook-images.test.ts`: router on port 0; PNG/JPEG/WebP accepted, SVG/HTML/oversize rejected (415/413), duplicate bytes share one blob, delete frees an unreferenced blob, GET sets nosniff and the mime from the row.
- Containment test addition in `tests/transfer.test.ts`: an entry or image only here blocks.

**Proves:** an entry with 3 pasted screenshots and markdown notes can be created, edited, grouped into a user-created setup and viewed. The Playbook starts with no setups, and the data survives a handoff.

### Phase 2: Trades from stored fills, charts, Review Inbox

**Add:**
- `src/playbook/trades.ts` (pure):
  - `buildTrades(fifo: FifoResult, fills)` → episodes;
  - `groupSpreads(episodes, links)`;
  - `riskOf`/`rMultiple`;
  - `sessionOf` (ET date, or `futuresSessionOf` for futures).
- `src/playbook/trades-data.ts`: loads fills like `loadTaxInputs`, runs `fifoLots` with exported `expiryCloses`, memoizes on the tax fingerprint (tax/data.ts:45), and attaches reviews, tags, the parent trip_key (closed_trades trade_id = `<broker>-<openFill>-<closeFill>`, trade-sync.ts:459 → `groupLots`/`tripKeyOf`) and open-trade marks from the snapshot.
- `src/playbook/reviews.ts`
- `src/playbook/bars.ts`: fetch, pack and store 1m by session; 5m fold; futures contract dailies; `withTsBackoff`.
- `src/playbook/chart.ts`: per-trade payload.
  - intraday: session 1m + 5m + about 120 daily bars, VWAP, PDH/PDL/PDC, premarket H/L;
  - swing: daily from 60d before to 20d after, plus weekly, SMA 20/50/200;
  - fill markers with size; stop and target lines.
- Routes in `src/server/playbook.ts`:
  - `GET /api/playbook/trades?from=&to=&status=`
  - `GET /api/playbook/trades/:key`
  - `GET /api/playbook/trades/:key/chart`
  - `GET /api/playbook/inbox`
  - `PUT /api/playbook/trades/:key/review`
  - `POST /api/playbook/trades/:key/promote` (creates an entry with Trade Management pre-filled)
  - `POST /api/playbook/legs/merge|split`
- Frontend: playbook/TradeChart.tsx, ReviewInbox.tsx (cards, lazy mini charts, j/k, 1/2/3, p, s = set stop, d = dismiss), TradesTable.tsx; EntryForm gains "link trade".

**Modify:**
- src/tax/data.ts: export `expiryCloses` and the fingerprint (no behaviour change).
- src/jack/chart.ts: export `etWall` (no behaviour change).
- src/history/trade-sync.ts: `syncClosedTradesShared()` single-flight.
- src/history/snapshot-scheduler.ts:122 and src/server/routes.ts:188: use the wrapper.
- src/playbook/schema.ts: Phase 2 tables.
- containment.ts: Phase 2 checks.

**Tests:**
- `tests/playbook-trades.test.ts`:
  - scale in/out = one trade; short; same-instant flip (the /NQU26 case, trade-sync.ts:431-435);
  - futures multipliers (/ES 50, /MNQ 2, /LOX26_P95 1,000);
  - option OTM expiry closes at 0; cash-settled ITM at intrinsic; exercised flagged;
  - orphan close excluded; roll = 2 trades; TS spread by OrderID; Schwab spread by window; manual split/merge;
  - tie-out: Σ episode net = Σ `matchLifo` lots inside it;
  - keys identical across two builds after a re-sync (idempotence);
  - R long/short/futures; no stop → null; typed risk overrides.
- `tests/playbook-bars.test.ts`: pack round-trip; UTC fills placed on ET bars (`placeFills`); 5m fold equals the 5m aggregation.

**Proves:**
- Syncing twice yields the same trades with the same keys and no duplicates (the `fills` PK already guarantees fill idempotence).
- Yesterday's trades render with correct markers.
- Every closed trade lands in the Inbox and can be graded, stopped, assigned a setup and promoted.

### Phase 3: Morning Checklist

**Add:**
- `src/checklist/schema.ts`, `templates.ts` (seed v1 daily + weekly), `sources.ts` (registry above), `sessions.ts`, `suggest.ts`, `ai-bias.ts`, `index.ts` (crons + catch-up)
- `src/server/checklist.ts`:
  - `GET /api/checklist/today`
  - `GET/PUT /api/checklist/sessions/:id`
  - `POST /api/checklist/sessions/:id/refresh|lock|ai`
  - `/api/checklist/sessions/:id/sip[/:uid]`
  - `GET/PUT /api/checklist/templates/:kind`
  - `GET /api/checklist/history`
- Frontend: brief/checklist/ChecklistView.tsx, Section.tsx (reuse DailyForm's Section/StarRating, reportcard/DailyForm.tsx), StocksInPlayTable.tsx, TemplateEditor.tsx, components/TodaysPlanCard.tsx, hooks/useChecklist.ts (the `useX(enabled)` pattern, useActionable.ts:88-124)

**Modify:**
- src/discipline/rules.ts: pure `dayGiveback(peak, now, pct, minPeak)` and `tradesToday`.
- src/discipline/monitor.ts: tracks the confirmed peak of `report.day.pnl` (reporting accounts only, the `confirmed()` guard, monitor.ts:352-364) into `discipline_day_peak`. The alert kind `discipline` is already relayed to the phone.
- src/db/settings.ts: `givebackPct` 30, `givebackMinPeak` (decision), `maxTradesPerDay` null, `aListMax` 5, `nearStopPct` 2, `riskUnitUsd` null; booleans and NULLABLE entries.
- src/db/morningBrief.ts: `getBriefForEtDate`.
- src/index.ts: start/stop.
- components/brief/MorningBriefTab.tsx: view toggle.
- components/Dashboard.tsx: card.
- components/DisciplinePanel.tsx: giveback and trades-today cells.
- components/reportcard/DailyForm.tsx:34: regime choices (decision).
- containment.ts: Phase 3 checks.

**Tests:**
- `tests/checklist.test.ts`:
  - seeding is idempotent;
  - a session creates once per date (UNIQUE) and the catch-up never duplicates;
  - a failing source stores `{error}` and the rest populate;
  - the AI call stores nothing on no-key / cap / refusal (fake transport);
  - user fields are never overwritten by refresh or AI;
  - the A-list soft warning;
  - template reorder/disable keeps old sessions readable.
- `tests/discipline.test.ts` additions: giveback arms only above minPeak, fires once per day, ignores a one-reading spike.

**Proves:** a daily session auto-creates at 07:30 ET on a trading day (skipped on holidays), auto items are populated with their asOf, user inputs save, and the Today's-plan card shows bias, A-list, limits and giveback.

### Phase 4: Nightly job and loop closure

**Add:**
- src/playbook/nightly.ts + `playbook_runs`
- src/playbook/stats.ts (pure)
- src/playbook/candidates.ts (computed; setup-screen members; Daily Five; hits; earnings; flow)
- src/playbook/decay.ts (pure)
- Routes: `GET /api/playbook/stats[/:setupId]`, `GET /api/playbook/runs`, `POST /api/playbook/nightly/run`
- Frontend: Runs view, setup page stats + sparkline (recharts, already a dep) + decay badge, A-grade gallery

**Modify:**
- rc_setups + jack_screen.
- src/db/round-trips.ts: read-only roll-up `suggestedFrom: 'playbook'` (setup when all episodes agree), so edge, JACK `ask`/position (jack/position.ts:127) and `getSetupStats` (round-trips.ts:373) see Playbook labels.
- RoundTripsTable.tsx / jack/panels/ReviewPanel.tsx: replace the setup/grade inputs with the Playbook link (decision).
- checklist post-close writer.
- Optional: discipline monitor records the first stop seen per open trade.

**Tests:**
- `tests/playbook-stats.test.ts`: expectancy in R and $, win rate, hold, breakdown buckets, rolling-20, the decay threshold and minimum sample, untagged excluded.
- `tests/playbook-nightly.test.ts`: a simulated day with fake sync and bars:
  - fills → inbox → stats → post-close fields → candidates in the next session's suggestions → one `playbook-nightly` alert, deduped;
  - a failed bars step still runs the later steps;
  - catch-up over 2 missed sessions.

**Proves:** the loop runs end to end, unattended.

### Phase 5: Analytics polish

- Breakdown views (regime, time of day, grade).
- User vs AI bias-accuracy calendar (new heatmap) and stat.
- Ranking by expectancy × frequency.
- Weekly checklist review of the prior week.
- Optional pre-fill of the Report Card day (`rc_entries` regime/reflection) from the session.

---

## 5. Pre-existing gaps found (not fixed by this plan, noted so nobody is surprised)

- `closed_trades` and round trips omit expired, assigned or exercised options; 16 contracts are affected.
- `closed_trades` open/close dates are UTC (trade-sync.ts:422,468).
- `jack/review.ts:54` `unitMultiplier` uses 100 for futures options.
- `rc_setups`, `rc_tags` and `jack_screens` aren't in the handoff containment checks.
- Schwab multi-leg transactions may lose legs (trade-sync.ts:495-497).
- CLAUDE.md's `npm test -- --grep` doesn't map to node:test, which uses `--test-name-pattern`.
- The schema.ts:339-342 comment saying `closed_trades` is "wiped and rebuilt" is outdated.
---

## 6. Review amendments (adopted)

Two independent critics reviewed this plan against the code: one for accuracy and duplication, one for spec completeness. Their upheld findings change the plan as follows. Where an amendment contradicts the text above, the amendment wins.

**Accuracy and duplication**

- **A1. Setup/grade roll-up.** `getRoundTrips` gains first-class `playbookSetup` / `playbookGrade` fields. These readers switch to `journal?.setup ?? playbookSetup` (same for grade), in the same change that retires the trip-level setup/grade inputs:
  - `getSetupStats`
  - the untagged count and the `setup` filter (round-trips.ts:255-257, 377-388)
  - `jack/review.ts:92`
  - `jack/position.ts:127`

  The edge view is not a reader: it has no setup dimension.
- **A2. Containment checks stay single-table.** The engine resolves placeholders against one table only, and a join against a table missing on the incoming side would throw inside takeover. So child rows carry their own natural keys:
  - tag joins: the tag name;
  - checklist responses: session kind + date and item_key;
  - checklist items: template kind;
  - image rows: entry uid or setup name, plus sha256 and section.

  transfer.test gains a case where the incoming DB lacks the new tables.
- **A3. Bias-accuracy calendar.** It reuses History's `PnlCalendar` (history/PnlCalendar.tsx), generalized to a value → colour/label function with a categorical yes/partly/no mode. No new heatmap.
- **A4. Parent trips are `trip_keys: string[]`.** An open episode can span several round trips, or none. Pre-fills use the first trip. The P&L tie-out covers closed episodes only, and excludes assumed-expiry and exercised lots: LIFO `closed_trades` has none.
- **A5. Giveback peak.** It is tracked only inside the daily stop's 9:30–20:00 window:
  - reporting accounts only, and a reading is skipped whenever any account is missing;
  - peak = the lower of the last two confirmed readings, reset per ET date;
  - a test checks that a 9:05 reading never arms it.
- **A6. One FIFO model.** Playbook trades consume `taxModel().fifo`, which is already memoized on the fills fingerprint. No second memo and no new exports from tax/data.ts.
- **A7. "Trades opened today" reuses discipline's `Entry.first`.** It is already flat-detected per account and contract, with the pre-store guard. The episode builder adds only spread grouping and the expiry closes.
- **A8. rc_setups migration.** New columns are added as plain TEXT, since SQLite rejects non-constant defaults on ADD COLUMN, and backfilled once. `updated_at` is set by every writer, the Report Card's own setup routes included. One setups module serves both routers. Creating a setup whose name matches a retired seed revives that row instead of hitting UNIQUE.
- **A9. Tags.** `usage_count` counts all three joins, and deleting a tag is refused while anything references it, so trades never silently lose tags.
- **A10. R uses signed per-unit risk:** long = entry − stop, short = stop − entry. When it is ≤ 0 (a trailed, profit-locking stop), R reads "—" and the review asks for a typed risk $.
- **A11. Single-flight sync.** The wrapper also covers the boot sync (index.ts:145), and the nightly catch-up awaits an in-flight sync.
- **A12. Bar capture.** Bars are captured after 20:05 ET, because equity post-market runs to 20:00. Futures are keyed by Globex session. A session's row is never stored before the session settles.
- **A13. Each phase ends the same way:**
  1. `cd frontend && npm run build`;
  2. a manual backend restart;
  3. a check on :8080, since the desktop app serves the built UI.
- **A14. Citations.**
  - `LATER_COLUMNS` exists only in tweet-feed/schema.ts.
  - The lightweight-charts chart is JACK's chart panel, not components/ChartPanel.tsx (the TradingView iframe).
  - Phase 3 also exports Section/StarRating from DailyForm.

**Spec completeness**

- **C1. Inbox start date.** Without one, the Inbox would open on the entire year's historical flat-to-flat trades.
  - A `playbookInboxFrom` setting defaults to Phase 2's ship date.
  - Older trades are browsable in the Trades list as "history, not reviewed", with a bulk dismiss.
  - Card mini charts read cached bars only and fetch when a card is opened (the TradeStation barchart throttle).
  - Test: a trade closed before the cutoff never appears in /api/playbook/inbox.
- **C2. Phase 3 wires the Playbook side of the checklist.**
  - trades-data reads the stocks-in-play stop (by underlying + session, `stop_source 'sip'`).
  - Promote/create pre-fills Big Picture (that session's checklist), Intraday Fundamentals (the SIP row) and TA (trip context).
  - Tests pin the stop lookup order SIP → review → null.
- **C3. Setup suggestion on each Inbox card** (Phase 4). It comes from that session's SIP row setup for the same underlying, else the setup most used with the trade's tags. It is shown with its source and never written.
- **C4. Options and R.** An underlying stop (a SIP level) never feeds R for an option or spread trade. Their R needs a typed risk $ or a premium stop entered at review, else "—". The SIP level is drawn on the underlying chart, labelled as an underlying level. The R tests include option trades.
- **C5. One writer for grade and setup: `playbook_reviews`.**
  - A linked entry reads them through its trade_key, and promote/link moves an entry's values into the review.
  - Only unlinked entries carry their own copy.
  - Unlinked entries' manual R and P&L count in setup stats, marked "manual".
- **C6. AI assist is Phase 4:** `src/playbook/assist.ts`, `POST /api/playbook/entries/:uid/assist`, a button in EntryForm. The test checks it never writes Trade Review or Intuition and stores nothing on a cap hit or with no key.
- **C7. Decay follows the spec.** A setup is flagged when its rolling-20 expectancy is < 0, or < 50% of a positive lifetime expectancy. Below 30 lifetime trades the badge says "small sample" instead of being suppressed. Both branches are tested.
- **C8. Daily mark-to-market note.** Each open swing trade's note is kept per session in `playbook_runs.summary_json`, so its day-by-day history can be shown.
- **C9. Regime.** It comes from the checklist's `regime` item joined on the trade's session date. The Playbook grid's regime filter lands in Phase 3.
- **C10. Setup UI.** Phase 1 adds multi-select "New setup from selection" in the grid and the day-one empty-state copy. Phase 2 adds the linked-trades list on the setup page. The checklist History view arrives in Phase 5.
- **C11. Sanitizer test.** The marked + DOMPurify config and the img-src allow-list live in a pure module with a node test (jsdom dev dependency). It checks that script tags, event handlers, javascript: URLs and foreign image sources are stripped.
- **C12. Phase 2 bars.** Phase 2 already schedules a small post-close bar capture instead of waiting for Phase 4. Its first step verifies that TradeStation date-range fetches work on this account.
- **C13. Schwab spreads.** Before grouping, inspect one raw Schwab multi-leg transaction. If legs beyond the first are dropped, fix `parseSchwabTransactions` to emit every non-currency item. Until then the UI labels Schwab spread grouping "unverified".
- **C14. Timing of post-close.** The post-close fields and the summary run after 17:15 ET, since the futures session ends at 17:00. A nightly test includes a 16:45 futures fill.
- **C15. Phase 4 "done when".** An in-app alert counts as done; it reaches the phone once the owner adds `playbook-nightly` to `ALERT_WEBHOOK_KINDS`.
- **C16. One candidates module.** Step 6 writes tonight's list into `playbook_runs.summary_json`. The morning's suggest.ts reads that list, and the Phase 4 test checks the morning suggestions come from it.
- **C17. Trade output fields.** `buildTrades` returns gross, fees, net, avgEntry, avgExit, qtyMax, openedAt, closedAt, and a test asserts gross − fees = net.
- **C18. Checklist tests and marking.**
  - Added tests: no session on an NYSE holiday; lock enforcement (morning fields read-only, post-close editable); the max-trades alert fires once.
  - `checklist_responses.checked_at` backs Tab/Enter marking.
- **C19. Fill markers.** TradeStation markers are one per order at completion (one stored fill per order leg). The chart legend says so.

## 7. Facts that shaped the plan (read-only DB check, 2026-11-22)

- **Fills.** Stored fills across connected TradeStation and Schwab accounts reconstruct flat-to-flat trades on read.
- **Options.** Option fills group into multi-leg episodes by underlying and order/time window.
- **Never-used tables.** `trade_journal`, `position_plans`, `rc_entries` and the watchlist have **0 rows**, so restructuring the journal costs nothing. `rc_setups` holds the 5 seeded names.
- **Crypto.** CB, W-EVM and W-SOL are holdings only, with no fills. There is no Hyperliquid code, account or env var.
- **Schedules.** The Idea Engine scans at 8 PM ET, the JACK pipeline runs after it, and Daily Five is ready at about 8:10–8:20 PM. Doji & Coil only runs on demand.

## 8. Owner decisions

The owner answered "Go" on 2026-11-22, taking every recommendation:

1. **Trade unit:** a flat-to-flat episode per account + contract + side.
2. **Seeded setups:** retired, so the Playbook starts empty. The Report Card dropdown is empty and chart-pattern suggestions stop until setups exist.
3. **Trip-level grading:** the setup/grade inputs on round trips and in the JACK review are replaced by the Playbook review (Phase 4, with amendment A1).
4. **Hyperliquid:** dropped.
5. **Inbox start:** `playbookInboxFrom` defaults to Phase 2's ship date.
6. **Screenshots:** SQLite BLOBs.
7. **Giveback:** 30% of the day's peak, armed once the peak is ≥ $2,000, alert kind `discipline` (relayed to the phone).
8. **Nightly summary on the phone:** no recommendation was given, so the owner is asked again at Phase 4. It needs an `ALERT_WEBHOOK_KINDS` edit in `.env`.

The planner's other recommendations, listed with their reasons as D1–D24 in [decisions.json](decisions.json), are adopted as written unless an amendment above changes them.
