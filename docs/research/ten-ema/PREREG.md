# 10 EMA strat study: pre-registration

Written 2026-11-25, before any confirm or holdout run, after the owner's outcome-blind calibration (CALIBRATION.md). The study's code refuses to run the confirm mode unless today's code hashes to the values below, and refuses the holdout until the confirm run has written VERDICTS.md.

Amended the same day, before any confirm or holdout run, and re-frozen each time:
- bad prices are cut by window instead of dropping the symbol (Definitions);
- the verdict's second criterion is a month-block bootstrap interval of the mean excess, the beat rate being descriptive only (Verdict);
- after an independent review of the harness: stocks are priced in a research mode on their split-adjusted history (a 1 bp tick, commission in bps of notional); cells that can't be judged enter the false-discovery correction with p = 1; the harness itself is pinned (harnessHash) and a confirm run is made once, complete, over a complete store; unmatched trades get fallback match tiers; the walk-forward counts a trade only once it has exited; dev runs and the owner's trades stay out of the holdout's dates; the $1 floor became a quantization guard; the t's p reads Student's t on the months;
- after a second independent review: a confirm and a holdout are each run once, recorded in ATTEMPTS.json as they start, and a partial or replaced attempt can never be reported or published; the holdout runs complete too, judges by a pre-registered minimum n, and takes the discovery and confirm verdicts from VERDICTS.md; C1 uses the research price mode like the family trades; the harness hash covers the universe's fund lists and the early-close calendar, and each run records a fingerprint of the theme baskets and name map it read; the store counts as complete only when every planned download has finished; superseded verdicts are all kept; finer bars reconcile within a cent; example and audit charts stop at the run's as-of date; the walk-forward waits for the matched control's exit too; the clustered t carries the small-sample factor G/(G−1).

- specVersion: 4
- specHash: `9c534ec9d99b9ed890ce674cf77a623df646445a05a57377759b730ecd901530`
- codeHash: `a9865741a0d47b58eab44b0d787dbca189fb427494cb668892ba54f221ab38ca`
- harnessHash: `9569766fc4b5c79044008063f004e17b2aa7415e065bb5e0991d192e829339f5`

`specHash` is the sha256 of the canonical JSON of `SPEC` (src/strategies/ten-ema/spec.ts; the same JSON is in SPEC.json beside this file). `codeHash` is the sha256 over the strategy folder's sources (src/strategies/ten-ema/fingerprint.ts). `harnessHash` is the sha256 over the harness (src/research/ten-ema/ except the report's rendering), the bar plumbing (src/research/store/resample.ts, pack.ts), the indicators and statistics it calls (src/ideas/indicators.ts, src/jack/event-study.ts, src/factors/math.ts), the session code (src/util/et-wall.ts, market-hours.ts, and src/calendar/mechanics.ts for the early-close sessions), the universe's leveraged and inverse fund list and name rule (src/research/fetch/tiers.ts) and the CLI with its gates (scripts/research/ten-ema.ts); the list is in src/research/ten-ema/harness-hash.ts. Confirm and holdout both refuse unless all three match.

The data the harness reads besides bars is fingerprinted per run (src/research/ten-ema/inputs.ts): the sha256 of the theme baskets as read (config/factors.json and the main database's jack_themes, each basket's name, source and sorted tickers) and of the jack_symbols name map the leveraged / inverse rule reads. Each run stores them when it starts, a resumed run refuses when they changed, VERDICTS.md records the confirm run's, and the holdout refuses unless today's are the same.

## Hypotheses

For each timeframe (15m, 60m, 240m, D, W, M, Q) and each side (long, short), on stocks:

1. Does the owner's primary rule earn a positive net R after costs?
2. Does it beat matched random entries made with the same entry and exit mechanics (C2)? This is the test: a rule that only rides a trend its random twins also ride has no edge of its own.
3. Does the 6-bar streak add anything over touches after short runs (C1)?

The null for each cell: the rule's trades do no better than their matched random entries.

## Definitions (all in spec v4)

- **The rule** (`SPEC.primaryRule`, `SPEC.detector`): at least 6 completed away bars (low above the 10 EMA for a long, high below it for a short), then the first touch after that run (`ordinal === 1`, counted since the last close on the far side of the EMA), taken only when the higher timeframe agrees on its 3-bar slope (`SPEC.higherTimeframe`, slopeBars 3: on the last higher-timeframe bar complete before the touch bar, the close is on the trade's side of its EMA and the EMA moved that way over 3 bars). Higher timeframes: 15m→60m, 60m/240m→D, D→W, W→M, M→Q, Q→Y. An untestable reading fails the gate.
- **Entry**: a resting limit at E(t−1), filled when price trades at least one tick through it, or at the open when the bar opens through it. **Price modes** (`SPEC.priceModes`): stocks and ETFs are studied in the research mode, because TradeStation's split-adjusted history is rounded to whole cents and early prices can be pennies: the limit is the exact E(t−1), the tick is 1 bp of it (the trade-through threshold), and the stop is the exact level. Finer bars (15-minute inside a daily, 60- or 240-minute bar; daily inside a weekly, monthly or quarterly one) are walked only when they reconcile with their bar (open, close, high and low, covering its period): in the research mode within max($0.01, 1 bp of the price) (`SPEC.priceModes.research.reconcile`), because the stored bars are cent-rounded and a cent of rounding is more than 1 bp below $100; otherwise the bar itself decides. Phase 2 on current prices uses the live mode ($0.01 tick, limits rounded down for a long and up for a short). Futures keep their real ticks (the continuous series are back-adjusted additively).
- **Exit** (`SPEC.exit`): X1, the first close through the EMA from the entry bar on (at that close on D/W/M/Q, at the next bar's open intraday), or the hard stop k = 1 ATR14(t−1) from the limit; no target. 1R = the limit-to-stop distance = the owner's max loss for the timeframe, so every result is in R.
- **Costs** (`SPEC.costs`): stocks 2 bps on exits at a close, 5 bps on other market exits and stops, and a commission of 0.5 bp of notional each side in the research mode (about $0.005 a share at $100; the live mode charges $0.005 a share); futures 1 tick on every exit plus $2.50 a contract each side.
- **Universe** (`SPEC.universe`), point in time at the decision session (the last daily session complete before the touch bar starts): 20-session mean dollar volume of at least $50M a day for 15m / 60m / 240m and $20M for D / W / M / Q; an adjusted close of at least $5, the quantization guard: every adjusted price in the store sits on a whole cent (checked on 527,368 prices of 12 large caps), so half a cent must be at most 0.1% of the close. The guard removes the early years of later winners (NVDA read $0.04 in 1999); the report shows a slice without it. Leveraged and inverse ETFs are out. Stocks are the family; ETFs and futures (10 roots with 15-minute bars eventually, results in R = ATR units on back-adjusted series) are reported apart.
- **Bad prices, by window** (`SPEC.universe.exclude.badPrices`, src/research/ten-ema/bad-bars.ts): a symbol whose own TradeStation history holds a bad bar (an open, high, low or close that is not a finite number above 0), daily or 15-minute, is used only after its LAST bad bar (the later of the two, by session date), on every timeframe. Every series starts after that cut, so no EMA or ATR is computed across a bad bar and the warm-up restarts there; a session within the 20-session dollar-volume window after it is not eligible. A symbol left with fewer than warm-up + streak + 2 daily bars is out entirely. The controls draw only from the same cut bars. In confirm mode the cut is taken from the bars through 2025-06-30 only. The report states how many symbols were affected, the median years dropped, and which were left with nothing. (Amended before any evidence run: dropping such symbols whole had removed 117 stocks, ASML, AIG and BBY among them, over a few bad bars decades ago.)
- **Reported variants** (stored as flags on every trade): quiet pullback (`SPEC.filters.quiet`), theme leader and RS leader (`SPEC.filters.leader`: 63-session RS vs SPY in the top 20% of eligible stocks at the decision session; theme = also in a working basket of config/factors.json or jack_themes).
- **Development split** (`SPEC.study.split`): one symbol in five by hash. It is never evidence. Confirm and holdout runs read only the evaluation split.

## Samples (`SPEC.study.samples`)

- **Discovery**: touch bars whose first session is on or before 2020-12-31.
- **Confirm**: 2021-01-01 to 2025-06-30. The confirm run reads no bar after 2025-06-30; a trade still open then is marked at that day's close.
- **Holdout**: 2025-07-01 onward, unlocked only after VERDICTS.md is written (by the confirm run, under these hashes).

## Controls (`SPEC.study.controls`; both run through the same `simulate`)

- **C1**: the same detector with a minimum streak of 1, its fills whose streak was 1 to 5 bars, the same side, eligible, the same HTF gate, ordinal 1 under that detector, with exactly the family trades' instrument (the research price mode for stocks: the exact limit, the 1 bp tick). It isolates what the 6-bar streak adds.
- **C2**: for every family trade (ordinal 1, eligible), random entries in other symbols of the same pool on the same session (W/M/Q: the same period; intraday: the same session and the same hour bucket of the bar start), matched in tiers by the decile of daily ATR14% at the decision session: tier 1 the same decile, tier 2 an adjacent decile, tier 3 any decile on the same session (and hour) on the same side and trend (futures: tier 1 always), eligible by the same gate, with the prior close on the trade's side of the EMA and the EMA moving the trade's way; a limit at the same distance from the prior close in ATR14 units, the same exits and stop. Each candidate gets a seeded hash priority; each trade keeps, per tier, the 3 lowest-priority candidates whose limit filled (a uniform draw among filled candidates, independent of processing order: pass 1 records the session cells, pass 2 streams every symbol again, one pool and timeframe at a time). The lowest is the matched control. Seed `ten-ema-c2-v4`. Each trade's tier is recorded; the matched control is the first draw of its best tier. **The verdict applies to the trades that found a match in tiers 1 to 3**; tier 1 alone, the match rate, and the trades that found no match (with their own mean R) are reported beside it.

## Metrics, per cell

n; independent episodes (distinct entry months, the clusters the tests use); mean and median R net; win %; profit factor; % reaching +1R; mean MFE and MAE; median hold; excess R vs C2 (paired, month-clustered t, 95% month-block bootstrap interval); the beat rate vs the matched C2 (ties ½, with its clustered z: descriptive only); excess vs C1 (difference of means, t from both clustered standard errors); by year; by SPY over or under its 200-day; portfolio drawdown in R.

## Verdict (`SPEC.study.verdict`)

A cell **holds up** on a sample when all of these hold on it:

- **The test:** the month-clustered t of its mean net R excess over the matched C2 is at least 2.5, one-sided (positive). The clustered variance carries the small-sample factor G/(G−1), G the months (as does every clustered t in the study: tier 1, C1, the exploratory rows, the walk-forward). Its p reads Student's t with G − 1 degrees of freedom; under 30 months the report marks it "few months".
- **Also required:** the 95% bootstrap interval of that mean excess, resampling whole months with replacement (2,000 draws, seeded), lies above 0.
- At least two thirds of its years (years with at least 5 matched trades, at least 3 such years) show a positive mean excess.
- Net mean R > 0.
- n ≥ 100 trades with a matched C2 (≥ 30 for M and Q); fewer is "too few to judge".
- Benjamini–Hochberg q ≤ 0.10 across the pre-registered family on that sample, from each cell's one-sided p of its t. A cell that can't be judged (under the minimum n, or without a t or an interval) enters with p = 1, and the family stays 70 cells.

**The beat rate is not a criterion.** The share of trades that beat their matched control (ties ½) is reported for description only. A trend-following exit makes many small losses and a few large wins, and its random twin's exit is shaped differently, so that share sits far from 50% even when the mean excess is 0 (a development-split run showed beat-rate z of 2 to 9 at zero excess). The verdict reads the mean.

The **family** is 7 timeframes × 2 sides × 5 rule sets = 70 cells (stocks): primary; primary + quiet pullback; primary + theme leader; primary + RS leader; primary without the HTF gate. Cells with no trades count as p = 1.

**Both samples.** A cell's verdict is "holds up" only when it holds up on discovery AND, separately, on confirm, each judged by every rule above with BH over that sample's 70 cells. Holding up on one sample only is reported as such and is not a verdict. "Worse than random" (t ≤ −2.5 and the interval below 0) is reported in plain words and is not a reason to trade the other side.

On the **holdout** (`SPEC.study.verdict.holdout`), only the cells VERDICTS.md records as holding up (by the confirm run's id, which the holdout run records) are judged, on the holdout sample alone: a cell **keeps its verdict** when it has at least 30 trades with a matched C2 on D and the intraday timeframes (at least 10 on W, M and Q), a net mean R > 0 and a positive mean excess vs C2; with fewer matched trades it is "too few to judge in the holdout"; otherwise it loses its verdict. Every other cell is "not judged". The holdout report takes the discovery, confirm and combined verdicts from VERDICTS.md and shows the holdout sample's tables only; a holdout publish writes only the recorded cells' holdout rows, with that judgement. Nothing is recomputed into a verdict there.

## Running it once, completely

- A confirm run and a holdout run each cover every timeframe, every eligible evaluation symbol and the variants (no `--symbols`, `--limit`, `--tf` or `--no-variants`), and run only over a finished store: read from rb_symbols directly, every planned symbol's daily download is `ok`, and every 15-minute tier symbol's is `ok` with its backwards paging done (`m15_done = 1`); a refused, failed or empty download is final and listed in VERDICTS.md, and anything else (pending, or `ok` but not paged to its floor) refuses the run, naming the symbols.
- Each runs once. When it starts, before any work, it is recorded in ATTEMPTS.json beside this file (mode, run id, study file, time, the three hashes, the override reason if any; a holdout also the confirm run it judges). A second confirm or holdout refuses while an earlier attempt of its mode exists (in ATTEMPTS.json, or as a run of that mode in the study file) unless given `--override "<reason>"`, which is recorded with the attempt. The one exception is resuming the very run the attempts name (stopped or interrupted, under today's hashes): that is the same attempt, and the resume is logged on it.
- Confirm and holdout run only on this docs folder (never with `TEN_EMA_DOCS_DIR` set) and only in the configured study file (`STUDY_DB_PATH`, else data/research/study.db), never one named with `--study-db`.
- The confirm run writes VERDICTS.md before its report, with the run id, its study file, its parameters, the store's state, the inputs' fingerprints, every confirm attempt and every cell's verdict. A second confirm over it needs `--override "<reason>"`; the reason is appended with its time, and every earlier verdicts section is carried forward, newest first, as superseded. The holdout refuses unless VERDICTS.md records a complete confirm run over a finished store under today's three hashes, done in this study file, with today's baskets and name map unchanged.
- A report or a publish refuses a dryrun, a confirm or holdout run that isn't done, a confirm run VERDICTS.md doesn't name, a holdout run that judged another record than the one VERDICTS.md holds, and any evaluation run outside the configured study file or with `TEN_EMA_DOCS_DIR` set. A publish writes only the cells VERDICTS.md records, with its verdicts and, for the holdout, the holdout rule's.
- A resumed run keeps the symbols and the as-of date it started with.

## Keeping the holdout unseen

- Development-split runs read nothing after 2025-06-30 until VERDICTS.md exists; the example charts in a report and the audit page's charts show nothing after the run's as-of date.
- The owner's own trades are 2026 trades, inside the holdout. Before the holdout report, the report shows only which setups and timeframes they matched, never the rule's outcome on them; their outcomes and charts appear only in the holdout report.

## Exploratory (reported and labelled, never a verdict)

The 0.5% band; touch fill; exit X2; intraday flat at 15:55; stop k 0.5 / 1.5 / 2; the minimum-slope variant; touchesSinceFlip === 1 as the first-touch reading; the HTF 1-bar reading; $20M a day intraday (no vs-random figure: random entries are drawn for the $50M trades only); later touches (ordinal 2+); the 2nd-touch adds; each filter's marginal effect (all four vs all but one); the walk-forward (each year, the filter set with the best t vs C2 on the trades that, with their matched controls, had exited before January 1 of that year, its trades in that year concatenated); listed before 2021 vs after (the survivorship slice); without the quantization guard; tier-1 matches only; ETFs; futures; the owner's own trades through the rules.

## Decision rules for Phase 2

- A cell that holds up goes live in Phase 2 and is Shadow-traded (Shadow Book v2), so the forward paper record is the final arbiter.
- A no-edge cell is shown with its record, paper-traded, and never ranked.
- Nothing in this study places an order.
