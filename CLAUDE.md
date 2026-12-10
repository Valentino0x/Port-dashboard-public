# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Portfolio Command Center — a real-time, multi-broker portfolio dashboard aggregating open positions across 4 live accounts on 2 brokers (TradeStation `TS-R`, `TS-M`; Schwab `SC-4k`, `SC-M`) plus crypto sources (`src/config/accounts.ts`), grouped by asset class (equities, options, futures, cash). Includes a SQLite-backed historical layer for YTD P&L tracking, equity curves, and closed trade analysis.

Detailed per-module invariants, data flows, and historical design notes live in `docs/MODULE_NOTES.md` — consult the relevant section there before editing a specific subsystem.

## Build & Run Commands

```bash
# Backend (root)
npm install
npm run dev                       # Dev server with watch (tsx)
npx tsc --noEmit                  # Type check backend

# Frontend (frontend/)
cd frontend && npm install
npm run dev                       # Vite dev server on :5173
npm run build                     # Production build
npx tsc --noEmit                  # Type check frontend

# Run tests
npm test
npm test -- --grep "pattern"      # Single test

# Moving between computers (MIGRATION.md) — or double-click Handoff.cmd / Takeover.cmd
npm run handoff                   # on the computer being left: pack + lock
npm run takeover                  # on the computer arrived at: verify + swap + start
npm run transfer:status

# Nightly encrypted backup (src/backup/; the backend makes one at 21:30 ET)
npm run backup                    # one now
npm run backup:status             # the backups in the folder + the last runs
npm run backup:restore -- <file>  # decrypt into data/restore-<stamp>/ and check it; never the live DB

# Research bar store (src/research/; data/research/bars.db). Calls the running backend's routes only
npm run research:bars -- status [--plan]
npm run research:bars -- probe    # once, before any 15-minute fetch
npm run research:bars -- fetch --tier daily|t1|t2|all [--symbols A,B]
npm run research:bars -- stop
npm run research:calibrate -- [--out DIR] [--seed S] [--n 30] [--touch-bar at-touch|full]   # 10 EMA blind calibration page; read-only
npm run study:ten-ema -- --mode dev|report|spec|calibration|audit [--tf D,W] [--symbols A,B] [--limit N] [--out DIR]   # the 10 EMA study; read-only on bars.db + portfolio.db
npm run study:ten-ema -- --mode confirm|holdout|publish   # gated: PREREG/SPEC.json hashes; holdout needs VERDICTS.md. Only after the owner signs off
```

## Architecture

**Two-tier app**: Express + WebSocket backend (root `src/`) serving a React frontend (`frontend/`).

### Data Flow

```
TradeStation API v3 (accounts 1-2)  ──┐
                                       ├──► Unified Data Layer ──► Express API + WS ──► React Dashboard
Schwab Trader API (accounts 3-5)    ──┘
                                                    │
                                               SQLite DB
                                          (snapshots + closed trades)
```

### Key Source Directories

> Detailed per-module contracts, edge cases, and history live in `docs/MODULE_NOTES.md`. Read the matching section before modifying a subsystem.

- `src/brokers/` — Central types (`types.ts`) + broker adapters: TradeStation (`TS-R`, `TS-M`), Schwab (`SC-4k`, `SC-M`), IBKR, Coinbase, EVM/Solana wallets.
- `src/engine/` — Portfolio aggregation: grouper, P&L, Greeks, allocation, exposure, single-flight cache.
- `src/db/` — SQLite schema (WAL), snapshots, durable fills, closed trades, trip context/edge, history export/import.
- `src/history/` — Daily snapshot scheduler (10 PM ET), durable fill sync + LIFO rebuild, closed accounts, YTD P&L, statement watcher.
- `src/ideas/` & `src/shadow/` — Nightly 10 EMA Idea Engine (with split-healing bars) and simulated Shadow Trade Engine (no live orders).
- `src/scans/doji-coil/` — Multi-timeframe Doji & Coil scanner.
- `src/factors/`, `src/vol/`, `src/stretch/`, `src/crash-risk/`, `src/bottom-watch/` — Macro monitors: Factor regimes, VIX skew/term structure, QQQ stretch strip, Crash Risk Index, and 23-signal Bottom Watch checklist.
- `src/jack/` & `frontend/src/components/jack/` — Bloomberg-style research terminal (linked panels, screener formulas, SEC filing events, AI briefs, read-only `ask` tool loop, pre-trade check, futures/COT, options, earnings).
- `src/tweet-feed/` & `src/daily-five/` — Options flow feed (desktop X reader + X API OAuth + outcomes/news extraction) and Daily Five draft workflow.
- `src/alerts/`, `src/discipline/`, `src/risk/`, `src/calendar/`, `src/tax/` — Alert engine, live discipline rules & rule ledger, portfolio heat / VaR / what-if, economic calendar, and tax/wash-sale desk.
- `src/playbook/` & `src/checklist/` — Trading Playbook (setups, entries, trade charts, nightly loop, analytics) and Morning Checklist / Weekly Review.
- `src/backup/` & `src/transfer/` — Nightly encrypted backups (`npm run backup`) and machine handoff/takeover (`npm run handoff` / `takeover`).
- `src/research/` & `src/strategies/ten-ema/` — Research bar store (`data/research/bars.db`) and 10 EMA study/calibration harness.
- `src/server/` — Express routers, localhost CORS, WebSocket push (`ws.ts`), and `/basket` mount.
- `frontend/src/` — React 19 + Vite + Tailwind v4 SPA (lazy-loaded tabs, singleton `portfolioStore`, multi-window link groups).
- `reports/` — Gitignored local research reports (not read by the app or included in handoffs/backups).


### Core Design Principles

1. **Asset class first, accounts second** — Top-level grouping is Equities/Options/Futures/Cash, not per-account. Each position carries an `accountTag` (TS-R, TS-M, SC-4k, SC-M; crypto CB, W-EVM, W-SOL).
2. **Greeks aggregate across all accounts** — All option positions from every account contribute to portfolio-level Greeks.
3. **Futures use notional value** (price × multiplier × quantity) for allocation percentages. Multipliers defined in `src/config/constants.ts`.
4. **Broker transforms** — Each broker module has a `transform.ts` that maps broker-specific responses to `UnifiedPosition`.

## API Integration Notes

### TradeStation v3
- OAuth 2.0, access tokens ~20 min TTL, auto-refresh
- Base: `https://api.tradestation.com/v3`
- Streaming: chunked HTTP on `/v3/marketdata/stream/quotes/{symbols}`
- Greeks come from option chain endpoint

### Schwab Trader API
- OAuth 2.0, access token 30 min, refresh token 7 days
- **Rate limit: 120 req/min** — respect via in-memory cache with TTLs
- Base: `https://api.schwabapi.com`
- Account IDs are encrypted hashes in API responses — must map back to raw IDs
- Account 20000002 (`SC-M`, Schwab Main) can hold equities + options + futures; classify each position individually. Its futures division (SCHFUT01) is invisible to the Trader API, so its futures are entered in the Futures Admin panel under 20000002 and marked off TradeStation quotes

## P&L Calculation Rules

```
Day P&L:
  equity/option: (currentPrice - previousClose) × quantity [× 100 for options]
  future:        (currentPrice - previousClose) × quantity × contractMultiplier

Open P&L:
  equity/option: (currentPrice - averageCost) × quantity [× 100 for options]
  future:        (currentPrice - averageCost) × quantity × contractMultiplier
```

## Auto-Trading Roadmap (shadow → live)

The Idea Engine's end goal is automatic execution of the trades it generates.
The escalating-autonomy plan (owner direction, 2026-07-23):

1. **Phase 1 — shadow mode (SHIPPED 2026-07-23).** `src/shadow/` simulates
   brackets and builds the expectancy dataset in the Shadow Book tab.
2. **Phase 2 — one-click execution (NEXT).** When a shadow bracket triggers,
   surface a pre-filled TradeStation bracket ticket (entry + OCO stop/target,
   R-based sizing from the same $risk model) in the dashboard plus a push
   notification; the user approves each trade individually.
   **Gate: several weeks of shadow data showing positive expectancy by
   setup/timeframe** in the Shadow Book per-setup table — don't build Phase 2
   until the data says the setups deserve it.
3. **Phase 3 — full auto with guardrails.** No-click execution gated by hard
   limits: max risk/trade, max concurrent positions, max daily loss with kill
   switch, liquidity floor, market-hours only, idempotent order records.
   Prove on TradeStation SIM (`sim-api.tradestation.com`) for weeks before
   live, then run live in ONE designated account at small size.
   Open questions: re-arm after stop-out; which account runs the automation.

TOS/TradingView alert integration was evaluated and rejected — no broker or
platform exposes an API to create alerts; execution APIs are the automatable
path.

## Environment Variables

See `.env.example`. Required: `TS_API_KEY`, `TS_API_SECRET`, `SCHWAB_APP_KEY`, `SCHWAB_APP_SECRET`, and redirect URIs for both brokers. Database path defaults to `./data/portfolio.db`.

## Multi-Window / Desktop Shell

The dashboard runs as one page with tabs, as pop-out windows, or inside an
Electron shell — same React build in all three.

- **Link groups** (`src/server/groups.ts`, `frontend/src/lib/groups.ts`): every
  window belongs to group A–D or none (URL `?group=X`). Selecting a symbol in
  any window (position row, idea hit, Doji & Coil row, chart symbol box)
  POSTs `/api/groups/:id`; the backend persists it (`settings.linkGroups`) and
  broadcasts `{type:'group', group, symbol, source}` over the WS, so every
  window in that group follows. `useLinkedSymbol()` is the one hook components
  use to read/publish; "hold" freezes a window on its current symbol.
- **Pop-outs**: `/panel/<tab>?group=X` renders a single tab full-window with a
  group/hold bar (`LinkControls.tsx`). The sidebar's pop-out button calls
  `window.open` on that URL — a browser popup, or a native window in Electron.
- **Chart tab** (`ChartPanel.tsx`): TradingView embed that follows the group.
  Research only.
- **Electron** (`electron/main.cjs`): `npm run desktop`. Loads the production
  UI from the backend on :8080 whenever `frontend/dist` is newer than
  `frontend/src` (build with `npm run desktop:build`); falls back to Vite on
  :5173 when the build is missing/stale, or on demand with
  `npm run desktop -- --dev` / `PCC_UI=dev`. React's dev build records a
  performance entry per render and Recharts <3.8.1 leaked a ResizeObserver
  per re-render, so a dev-server window left open all day grew until
  Chromium killed the renderer (blank window). Spawns the backend under the
  system `node` if :8080 is down (compiled `dist/` only when newer than
  `src/`, else tsx — never in-process, better-sqlite3 is built for Node's
  ABI). Saves/restores every window's bounds + group in
  `%APPDATA%/Portfolio Command Center/windows.json`; writes crash/load/memory
  diagnostics to `desktop.log` there, reloads a window whose renderer dies or
  exceeds `PCC_RENDERER_MAX_MB` (default 2048). Also hosts the tweet feed's
  **X reader** (`electron/x-reader.cjs`, menu *Tweet feed → Connect X
  account…*, bar shown with Alt): a `persist:x-reader` session logged into X
  reads the protected accounts the owner follows and hands the timelines to
  the backend — only while the app is open on the live computer.
- **Phone / remote access (planned)**: the built UI on :8080 already works from
  another device on the LAN; hosting needs auth in front of it plus the WS port.

## Moving Between Computers

The owner travels between computers; exactly one is "live" (full guide:
`MIGRATION.md`, code `src/transfer/`, tests `tests/transfer.test.ts`).
`npm run handoff` stops the backend (and any idle VS Code `tsx watch`), VACUUMs
the DB into one encrypted `.pccx` file (AES-256-GCM, scrypt key from
`PCC_TRANSFER_PASSPHRASE`, KDF params in the authenticated header) together with
`.env`, `config/`, `data/earnings.json` / `options-notes.json`, the HTTPS cert
and Claude's memory notes, writes it to `PCC_TRANSFER_DIR` (cloud folder or
USB), and leaves `data/HANDOFF.json`. It refuses while the tool itself isn't on
GitHub or another computer's file is waiting. `npm run takeover` tries the newest
files that decrypt (junk is skipped; header fields are validated and never used
for paths), proves nothing local would be lost (fast path: local DB
byte-identical to its own handoff and the file's lineage contains that handoff;
otherwise `containment.ts` compares by natural key, NULL-filling columns the
other side's older schema lacks, and stops on anything only this computer has —
since 2026-11-20 that includes broker fills older than `RECENT_FILL_DAYS` (7):
fills are kept for good and the brokers serve only about a year, so a fill only
here may be the only copy; fresher ones only inform, the next sync refetches
them — and `tax_prior_1256` rows typed in by hand, analyzer rows only informing),
backs up to `data/transfer-backups/` (last 3, plus `-discarded` ones kept),
swaps, keeps the newer broker token per broker, merges `.env` (`envfile.ts`:
incoming wins, except machine keys `PCC_TRANSFER_DIR` / `PCC_BACKUP_DIR` / `PCC_MACHINE_NAME` /
`TS_TRADELIST_DIR` / `DB_PATH` / `RESEARCH_DB_PATH` / differing absolute paths / non-empty-over-empty),
pulls code (stopping before the swap if this computer's code still doesn't include
the other's: older code must not run on newer data) and starts the backend. **While `data/HANDOFF.json` or
`data/TRANSFER.lock` exists, `getDb()` throws and the backend exits at startup**
(`guard.ts`; the desktop app shows a "Take over here" dialog instead) — so a VS
Code folder-open task can't fork the DB. Bypass for read-only inspection only:
`PCC_IGNORE_HANDOFF=1`. Divergent DBs (both computers ran) need a natural-key
merge, never History Import (it double counts cash flows whose notes differ).
The nightly backups (`src/backup/`, `.pccbak`, header `format: 'pcc-backup'`) are
not hand-offs: takeover never lists one and refuses one named or renamed `.pccx`;
a handed-off computer makes none.

**Agents:** if `data/HANDOFF.json` exists, this computer is handed off — don't
start the backend or delete the marker; tell the user to double-click
Takeover.cmd. Run transfers in a visible window so the prompts work
(`Start-Process .\Takeover.cmd` / `.\Handoff.cmd`). Never add `--yes`,
`--allow-dirty`, `--discard-local`, `--reclaim`, `--force` or `--no-pull` without the
user's explicit OK. Commit and push before a hand-off.
