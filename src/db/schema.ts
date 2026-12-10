import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { env } from '../config/env';
import { assertDbAvailable } from '../transfer/guard';
import { ensureTweetFeedSchema } from '../tweet-feed/schema';
import { ensurePlaybookSchema } from '../playbook/schema';
import { ensureChecklistSchema } from '../checklist/schema';
import { retiredSeedsSql, SEED_SETUPS } from '../playbook/seeds';

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!db) {
    const dbPath = path.resolve(env.DB_PATH);
    // Refuse while this computer is handed off or mid-transfer (src/transfer/guard.ts).
    assertDbAvailable(dbPath);
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 15000');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    initSchema(db);
  }
  return db;
}

function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      account_id TEXT NOT NULL,
      account_tag TEXT NOT NULL,
      total_value REAL NOT NULL,
      cash_balance REAL NOT NULL,
      equity_value REAL NOT NULL,
      option_value REAL NOT NULL,
      futures_value REAL NOT NULL,
      day_pnl REAL NOT NULL,
      open_pnl REAL NOT NULL,
      UNIQUE(date, account_id)
    );

    CREATE TABLE IF NOT EXISTS portfolio_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      total_value REAL NOT NULL,
      equity_value REAL NOT NULL,
      option_value REAL NOT NULL,
      futures_value REAL NOT NULL,
      cash_value REAL NOT NULL,
      day_pnl REAL NOT NULL,
      open_pnl REAL NOT NULL,
      ytd_realized_pnl REAL NOT NULL,
      ytd_unrealized_pnl REAL NOT NULL
    );

    -- External cash flows (deposits / withdrawals / wires). NAV moves with these
    -- but they aren't trading P&L, so the History tab subtracts them from NAV
    -- deltas. Signed: deposit (money in) > 0, withdrawal (money out) < 0.
    CREATE TABLE IF NOT EXISTS cash_flows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      amount REAL NOT NULL,
      note TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS closed_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trade_id TEXT UNIQUE,
      account_id TEXT NOT NULL,
      account_tag TEXT NOT NULL,
      broker TEXT NOT NULL,
      symbol TEXT NOT NULL,
      description TEXT,
      asset_type TEXT NOT NULL,
      quantity REAL NOT NULL,
      open_date TEXT,
      close_date TEXT NOT NULL,
      proceeds REAL NOT NULL,
      cost_basis REAL NOT NULL,
      realized_pnl REAL NOT NULL,
      is_short_term INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS statement_pnl (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      account_tag TEXT NOT NULL,
      broker TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      st_gain REAL DEFAULT 0,
      st_loss REAL DEFAULT 0,
      lt_gain REAL DEFAULT 0,
      lt_loss REAL DEFAULT 0,
      realized_total REAL DEFAULT 0,
      ytd_realized REAL DEFAULT 0,
      unrealized REAL DEFAULT 0,
      source_file TEXT,
      imported_at TEXT DEFAULT (datetime('now')),
      UNIQUE(account_id, period_end)
    );

    CREATE TABLE IF NOT EXISTS manual_futures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      quantity REAL NOT NULL,
      average_cost REAL NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(account_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS futures_config (
      account_id TEXT PRIMARY KEY,
      cash_allocation REAL NOT NULL,
      calibrated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS futures_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      account_id TEXT,
      symbol TEXT,
      details TEXT,
      timestamp TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS plaid_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      access_token TEXT NOT NULL UNIQUE,
      item_id TEXT NOT NULL,
      institution_name TEXT,
      enrolled_at TEXT DEFAULT (datetime('now')),
      last_synced TEXT,
      active INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticker TEXT NOT NULL UNIQUE,
      note TEXT,
      added_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- morning_briefs (the AI Morning Brief) was dropped from the schema 2026-11-25 when the feature was removed;
    -- a database that has the table keeps it and its rows, and nothing reads it.

    CREATE TABLE IF NOT EXISTS hedge_fund_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cache_key TEXT UNIQUE NOT NULL,
      tickers TEXT NOT NULL,
      start_date TEXT,
      end_date TEXT,
      analysts TEXT NOT NULL,
      model_name TEXT,
      model_provider TEXT,
      result_json TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_hedge_fund_runs_created ON hedge_fund_runs(created_at DESC);

    -- ── Report Card: daily trading self-assessment ─────────────────────
    CREATE TABLE IF NOT EXISTS rc_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT UNIQUE NOT NULL,
      discipline_plan INTEGER,
      discipline_risk INTEGER,
      discipline_emotion INTEGER,
      discipline_patience INTEGER,
      discipline_process INTEGER,
      discipline_notes TEXT,
      gross_pnl REAL,
      num_trades INTEGER,
      wins INTEGER,
      losses INTEGER,
      largest_winner REAL,
      largest_loser REAL,
      avg_r REAL,
      setup_type TEXT,
      setup_grade TEXT,
      in_edge TEXT,
      market_regime TEXT,
      spy_direction TEXT,
      qqq_direction TEXT,
      vix_level REAL,
      macro_notes TEXT,
      reflection TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS rc_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('good','bad')),
      UNIQUE(name, kind)
    );

    CREATE TABLE IF NOT EXISTS rc_entry_tags (
      entry_id INTEGER NOT NULL REFERENCES rc_entries(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES rc_tags(id) ON DELETE CASCADE,
      PRIMARY KEY (entry_id, tag_id)
    );

    CREATE TABLE IF NOT EXISTS rc_setups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      active INTEGER DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_rc_entries_date ON rc_entries(date);
    CREATE INDEX IF NOT EXISTS idx_rc_entry_tags_entry ON rc_entry_tags(entry_id);
    CREATE INDEX IF NOT EXISTS idx_rc_entry_tags_tag ON rc_entry_tags(tag_id);

    -- ── Idea Engine: nightly setup scans over a user-managed universe ──
    CREATE TABLE IF NOT EXISTS idea_universe (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticker TEXT NOT NULL UNIQUE,
      note TEXT,
      active INTEGER DEFAULT 1,
      added_at TEXT DEFAULT (datetime('now'))
    );

    -- Daily OHLCV cache so nightly scans only fetch the incremental bars.
    CREATE TABLE IF NOT EXISTS idea_bars (
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      PRIMARY KEY (symbol, date)
    );

    -- Every rewrite of a symbol's idea_bars by the split heal (src/ideas/bars.ts):
    -- what differed from TradeStation and when it was fixed. Read by
    -- scripts/repair-split-hits.ts (to bound the hits fired on unadjusted bars),
    -- src/jack/heal.ts (to redo JACK's bar-derived rows) and, as MAX(id), by the
    -- caches over idea_bars.
    CREATE TABLE IF NOT EXISTS idea_bar_heals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      healed_at TEXT NOT NULL,
      source TEXT NOT NULL,
      kind TEXT NOT NULL,
      ratio REAL,
      label TEXT NOT NULL,
      first_ratio REAL,
      first_diff TEXT,
      last_diff TEXT,
      frames_from TEXT,
      stored_close REAL,
      fetched_close REAL,
      changed INTEGER NOT NULL DEFAULT 0,
      missing INTEGER NOT NULL DEFAULT 0,
      extra INTEGER NOT NULL DEFAULT 0,
      bars_before INTEGER NOT NULL DEFAULT 0,
      bars_after INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_idea_bar_heals_symbol ON idea_bar_heals(symbol, healed_at);

    -- The Idea Engine's own markers (the rolling bar verify's bucket, the heals
    -- JACK has applied). Not settings, and outside hand-off containment.
    CREATE TABLE IF NOT EXISTS idea_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS idea_scans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_date TEXT NOT NULL,
      trigger_source TEXT NOT NULL DEFAULT 'manual',
      started_at TEXT DEFAULT (datetime('now')),
      finished_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      universe_count INTEGER DEFAULT 0,
      hit_count INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0,
      error TEXT
    );

    -- One row per (night, ticker, setup). Re-scans the same night refresh the
    -- stats but keep any memo already generated (memos cost API tokens).
    CREATE TABLE IF NOT EXISTS idea_hits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_id INTEGER NOT NULL REFERENCES idea_scans(id) ON DELETE CASCADE,
      scan_date TEXT NOT NULL,
      ticker TEXT NOT NULL,
      setup_key TEXT NOT NULL,
      setup_name TEXT NOT NULL,
      score REAL NOT NULL,
      stats_json TEXT NOT NULL,
      memo_md TEXT,
      thread_md TEXT,
      memo_model TEXT,
      workup_md TEXT,
      workup_json TEXT,
      workup_at TEXT,
      published INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(scan_date, ticker, setup_key)
    );
    CREATE INDEX IF NOT EXISTS idx_idea_hits_scan ON idea_hits(scan_id);
    CREATE INDEX IF NOT EXISTS idx_idea_hits_date ON idea_hits(scan_date DESC, score DESC);
    CREATE INDEX IF NOT EXISTS idx_idea_scans_date ON idea_scans(scan_date DESC);

    -- ── Shadow Trade Engine: simulated brackets from nightly scan hits ──
    -- One hypothetical bracket per (ticker, setup, period): daily setups use
    -- the scan date as the period, weekly/monthly the ISO week / calendar
    -- month, so re-firing HTF hits refresh the armed row instead of stacking.
    -- Lifecycle: armed → open → closed, or armed → expired; any of them can
    -- be voided (see shadowTradesDdl). Event columns (armed_at/filled_at/
    -- exited_at) are UTC datetimes; scan_date/expires_on are ET calendar
    -- dates. hit_id is SET NULL so trade history outlives a purged scan
    -- (identity is denormalized alongside).
    ${shadowTradesDdl('shadow_trades')}
    ${SHADOW_TRADES_INDEXES}

    CREATE INDEX IF NOT EXISTS idx_closed_trades_date ON closed_trades(close_date);
    CREATE INDEX IF NOT EXISTS idx_closed_trades_account ON closed_trades(account_id, close_date);
    CREATE INDEX IF NOT EXISTS idx_daily_snapshots_date ON daily_snapshots(date);
    CREATE INDEX IF NOT EXISTS idx_cash_flows_date ON cash_flows(date);
    CREATE INDEX IF NOT EXISTS idx_statement_pnl_account ON statement_pnl(account_id, period_end);
    CREATE INDEX IF NOT EXISTS idx_futures_audit_timestamp ON futures_audit_log(timestamp);

    -- ── Generic key/value settings (risk limits, loss caps, UI prefs) ──
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ── Alerts: every threshold breach / trigger the engine has raised ──
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      dedupe_key TEXT UNIQUE,
      severity TEXT NOT NULL DEFAULT 'warn' CHECK(severity IN ('info','warn','critical')),
      title TEXT NOT NULL,
      body TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      acknowledged_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at DESC);

    -- ── Position plans: the trader's stop / target / thesis per open position.
    -- Keyed by (account, symbol) so it survives quote-to-quote position ids.
    -- Broker resting stops override these when present; this is the fallback
    -- for Schwab (no resting-order feed yet) and for mental stops.
    CREATE TABLE IF NOT EXISTS position_plans (
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      stop_price REAL,
      target_price REAL,
      note TEXT,
      setup TEXT,
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (account_id, symbol)
    );

    -- ── Trade journal: setup / grade / note / initial risk per real round
    -- trip. closed_trades is wiped and rebuilt on every sync, so the journal
    -- lives beside it keyed by a trip key (account|symbol|first open date)
    -- that the deterministic LIFO matcher reproduces.
    CREATE TABLE IF NOT EXISTS trade_journal (
      trip_key TEXT PRIMARY KEY,
      setup TEXT,
      grade TEXT CHECK(grade IN ('A','B','C','D') OR grade IS NULL),
      note TEXT,
      tags TEXT,
      risk_usd REAL,
      idea_hit_id INTEGER,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- ── First-seen ledger for open positions: brokers don't report an open
    -- date, so "days held" is measured from when the dashboard first saw it.
    CREATE TABLE IF NOT EXISTS position_first_seen (
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      PRIMARY KEY (account_id, symbol)
    );

    -- ── JACK research terminal (src/jack/) ──
    -- Name / sector / industry / market cap per symbol, refreshed from
    -- Nasdaq's public screener (stocks) and ETF list. kind: stock | etf.
    CREATE TABLE IF NOT EXISTS jack_symbols (
      symbol TEXT PRIMARY KEY,
      name TEXT,
      sector TEXT,
      industry TEXT,
      market_cap REAL,
      country TEXT,
      ipo_year INTEGER,
      kind TEXT NOT NULL DEFAULT 'stock',
      updated_at TEXT NOT NULL
    );

    -- Static membership lists shown as tags (ndx100, …).
    CREATE TABLE IF NOT EXISTS jack_lists (
      list TEXT NOT NULL,
      symbol TEXT NOT NULL,
      PRIMARY KEY (list, symbol)
    );

    -- Named screens: a filter formula plus a ranking; membership is recorded
    -- per completed session so entering a screen becomes an event.
    CREATE TABLE IF NOT EXISTS jack_screens (
      name TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      formula TEXT NOT NULL,
      rank_by TEXT,
      rank_desc INTEGER NOT NULL DEFAULT 1,
      top_n INTEGER,
      builtin INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS jack_screen_members (
      screen TEXT NOT NULL,
      date TEXT NOT NULL,
      symbol TEXT NOT NULL,
      rank INTEGER,
      universe_size INTEGER,
      PRIMARY KEY (screen, date, symbol)
    );
    CREATE INDEX IF NOT EXISTS idx_jack_members_date ON jack_screen_members(date, screen);

    -- Detected events, one per (symbol, session, type, key) — key separates
    -- same-type events on one day (e.g. joining two screens). severity 0–3.
    CREATE TABLE IF NOT EXISTS jack_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      type TEXT NOT NULL,
      key TEXT NOT NULL DEFAULT '',
      severity REAL NOT NULL,
      title TEXT NOT NULL,
      data_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (symbol, date, type, key)
    );
    CREATE INDEX IF NOT EXISTS idx_jack_events_date ON jack_events(date DESC, severity DESC);
    CREATE INDEX IF NOT EXISTS idx_jack_events_symbol ON jack_events(symbol, date DESC);

    -- News headlines (Massive / Polygon reference news), one row per article,
    -- with the tickers it tags in jack_news_tickers.
    CREATE TABLE IF NOT EXISTS jack_news (
      id TEXT PRIMARY KEY,
      published_at TEXT NOT NULL,
      publisher TEXT,
      title TEXT NOT NULL,
      url TEXT,
      description TEXT,
      insights_json TEXT,
      fetched_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jack_news_published ON jack_news(published_at DESC);
    CREATE TABLE IF NOT EXISTS jack_news_tickers (
      news_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      PRIMARY KEY (news_id, symbol)
    );
    CREATE INDEX IF NOT EXISTS idx_jack_news_tickers_symbol ON jack_news_tickers(symbol);

    -- Ticker → SEC CIK (from SEC's company_tickers.json or Massive ticker details).
    CREATE TABLE IF NOT EXISTS jack_ciks (
      symbol TEXT PRIMARY KEY,
      cik INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- JACK theme baskets (src/jack/factors.ts): a named, equal-weighted list of
    -- symbols measured against SPY. symbols is space-separated.
    CREATE TABLE IF NOT EXISTS jack_themes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      symbols TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- JACK price alerts set from the chart (src/jack/price-alerts.ts): one level
    -- per row, direction fixed at creation from the price then; fires once.
    CREATE TABLE IF NOT EXISTS jack_price_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      price REAL NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('above','below')),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','triggered')),
      created_price REAL NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      triggered_at TEXT,
      trigger_price REAL
    );
    CREATE INDEX IF NOT EXISTS idx_jack_price_alerts_status ON jack_price_alerts(status, symbol);

    -- JACK formula alert rules (src/jack/alert-rules.ts): a screener formula
    -- over a list, edge-triggered — a symbol alerts when it newly matches.
    CREATE TABLE IF NOT EXISTS jack_alert_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      formula TEXT NOT NULL,
      list TEXT NOT NULL DEFAULT 'tracked',
      severity TEXT NOT NULL DEFAULT 'warn' CHECK(severity IN ('info','warn','critical')),
      enabled INTEGER NOT NULL DEFAULT 1,
      fire_count INTEGER NOT NULL DEFAULT 0,
      last_fired_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Filings watcher (src/jack/filing-watch.ts). A held symbol is baselined on
    -- first sight — its existing filings recorded as seen without alerting — so
    -- only filings that appear afterwards raise an alert, across restarts.
    CREATE TABLE IF NOT EXISTS jack_filing_watch (
      symbol TEXT PRIMARY KEY,
      cik INTEGER NOT NULL,
      baselined_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jack_filings_seen (
      accession TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      form TEXT NOT NULL,
      filing_date TEXT NOT NULL,
      first_seen_at TEXT NOT NULL
    );

    -- AI briefs per symbol (structured JSON from the model) and the trader's
    -- standing note per symbol, which every brief prompt includes.
    CREATE TABLE IF NOT EXISTS jack_briefs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      created_at TEXT NOT NULL,
      model TEXT NOT NULL,
      verdict TEXT,
      score INTEGER,
      brief_json TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cost_usd REAL NOT NULL DEFAULT 0,
      trigger TEXT NOT NULL DEFAULT 'manual',
      md_path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_jack_briefs_symbol ON jack_briefs(symbol, created_at DESC);
    CREATE TABLE IF NOT EXISTS jack_notes (
      symbol TEXT PRIMARY KEY,
      note TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- Earnings dates from Nasdaq's public calendar (src/jack/earnings.ts), one
    -- row per symbol per report date, every symbol Nasdaq lists (not only the
    -- tracked universe, so a ticker added later has its history). time: 'bmo'
    -- (before the open) | 'amc' (after the close) | NULL (not supplied). Past
    -- dates carry the actual EPS and surprise.
    CREATE TABLE IF NOT EXISTS jack_earnings (
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      time TEXT,
      fiscal_quarter TEXT,
      eps_forecast REAL,
      eps_actual REAL,
      surprise_pct REAL,
      PRIMARY KEY (symbol, date)
    );
    CREATE INDEX IF NOT EXISTS idx_jack_earnings_date ON jack_earnings(date);
    -- Calendar days fetched: the forward window is refetched daily (dates
    -- move), a past day once more after it's final (actual EPS arrives late).
    CREATE TABLE IF NOT EXISTS jack_earnings_days (
      date TEXT PRIMARY KEY,
      rows INTEGER NOT NULL,
      fetched_at TEXT NOT NULL
    );
    -- Event study result (src/jack/event-study.ts), a cache: one row, rebuilt
    -- from bars weekly.
    CREATE TABLE IF NOT EXISTS jack_event_study (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      as_of TEXT NOT NULL,
      computed_at TEXT NOT NULL,
      result_json TEXT NOT NULL
    );
    -- Named JACK layouts (src/jack/layouts.ts), saved here so they move with the
    -- hand-off. layout_json is the frontend's layout tree.
    CREATE TABLE IF NOT EXISTS jack_layouts (
      name TEXT PRIMARY KEY,
      layout_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    -- One 30-day IV reading per name per session (src/jack/iv-recorder.ts), behind
    -- IV rank. Not a cache: Schwab keeps no history, so these can't be refetched.
    -- All-NULL readings mean no usable chain that day. IVs are annualized decimals.
    CREATE TABLE IF NOT EXISTS jack_iv_daily (
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      spot REAL,
      atm_iv_30d REAL,
      put25_iv_30d REAL,
      call25_iv_30d REAL,
      rr25_30d REAL,
      PRIMARY KEY (symbol, date)
    );
    CREATE INDEX IF NOT EXISTS idx_jack_iv_daily_date ON jack_iv_daily(date);
    -- Sector ETF holdings from the issuers' daily files (src/jack/holdings.ts),
    -- a cache: holdings_json is [{symbol, name, weight}] by weight.
    CREATE TABLE IF NOT EXISTS jack_etf_holdings (
      etf TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      as_of TEXT,
      holdings_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
    -- Every paid LLM call JACK makes, for the daily / monthly spend caps.
    CREATE TABLE IF NOT EXISTS jack_llm_spend (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      et_date TEXT NOT NULL,
      purpose TEXT NOT NULL,
      symbol TEXT,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_jack_spend_date ON jack_llm_spend(et_date);

    -- Factor Monitor: the trader's agree/disagree on a regime reading, one per
    -- (session, regime), with the probability the model gave it at the time.
    CREATE TABLE IF NOT EXISTS regime_views (
      date TEXT NOT NULL,
      regime TEXT NOT NULL,
      probability REAL NOT NULL,
      my_view TEXT NOT NULL CHECK (my_view IN ('agree', 'disagree')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (date, regime)
    );

    -- Daily Five (src/daily-five/): one watchlist post per session — 3 Idea
    -- Engine setups + 2 JACK digest movers — drafted nightly, posted to X
    -- only when the owner approves. facts_json is the deterministic input,
    -- content_json what Claude wrote around it, posts_json the (editable)
    -- thread; posted_ids_json lines up with posts_json so a failed post
    -- resumes where it stopped instead of posting twice.
    CREATE TABLE IF NOT EXISTS daily_five (
      date TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('draft', 'posting', 'posted', 'failed', 'skipped')),
      trigger_source TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      facts_json TEXT NOT NULL,
      content_json TEXT NOT NULL,
      posts_json TEXT NOT NULL,
      checks_json TEXT,
      model TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      rendered_at TEXT,
      render_error TEXT,
      posted_ids_json TEXT,
      posted_at TEXT,
      post_error TEXT,
      skip_reason TEXT
    );
    -- The names on each list, for the private scorecard and the no-repeat rule.
    CREATE TABLE IF NOT EXISTS daily_five_items (
      date TEXT NOT NULL,
      rank INTEGER NOT NULL,
      symbol TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('setup', 'mover')),
      label TEXT NOT NULL,
      direction INTEGER NOT NULL DEFAULT 0,
      ref_close REAL,
      hit_id INTEGER,
      held INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, rank)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_five_items_symbol ON daily_five_items(symbol, date);

    -- Stretch & correlation strip (Macro tab, src/stretch/): full daily history
    -- (QQQ from 1999) for the few index/sector ETFs its track records need. Kept
    -- apart from idea_bars, whose SPY calendar the event study and filing
    -- events read as "the" calendar.
    CREATE TABLE IF NOT EXISTS stretch_bars (
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      PRIMARY KEY (symbol, date)
    );

    -- Bottom Watch (src/bottom-watch/aaii.ts): AAII sentiment weeks scraped from
    -- the public results page, which shows only the last 22 weeks, so this log
    -- is the history (from 2026-06). Shares 0-1. A week AAII revises is
    -- rewritten in place; nothing is deleted.
    CREATE TABLE IF NOT EXISTS bottom_watch_aaii (
      reported_date TEXT PRIMARY KEY,
      bullish REAL NOT NULL,
      neutral REAL NOT NULL,
      bearish REAL NOT NULL,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL
    );

    -- Vol regime (Macro → Vol): each session's last reading of the vol indices
    -- and VIX option skew (30-day constant maturity), rewritten while the
    -- session runs. Skew has no free history, so this table is its only record.
    CREATE TABLE IF NOT EXISTS vol_regime_daily (
      date TEXT PRIMARY KEY,
      recorded_at TEXT NOT NULL,
      vix REAL,
      vix9d REAL,
      vix3m REAL,
      vix6m REAL,
      vvix REAL,
      skew_index REAL,
      rr25_30d REAL,
      atm_iv_30d REAL,
      put25_iv_30d REAL,
      call25_iv_30d REAL,
      front_forward REAL,
      front_expiry TEXT,
      expiries_json TEXT
    );

    -- Every broker fill the trade sync has seen, opens included (closed_trades
    -- only holds matched lots). Kept across syncs and years: each sync replaces
    -- only the part of an account's history the broker just reported in full,
    -- and closed_trades is rebuilt from all of it (src/history/trade-sync.ts).
    -- Feeds the discipline rules (src/discipline/): first-fill size, entries after
    -- the daily stop, entries on mixed-trend charts.
    CREATE TABLE IF NOT EXISTS fills (
      fill_id TEXT PRIMARY KEY,
      broker TEXT NOT NULL,
      account_id TEXT NOT NULL,
      account_tag TEXT NOT NULL,
      symbol TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      effect TEXT NOT NULL,          -- open | close
      side TEXT NOT NULL,            -- buy | sell
      quantity REAL NOT NULL,        -- unsigned
      price REAL NOT NULL,
      multiplier REAL NOT NULL,
      time TEXT,                     -- UTC ISO
      et_date TEXT,
      fees REAL,                     -- NULL on rows stored before 2026-11-20
      description TEXT,
      seq INTEGER                    -- fetch order: breaks ties in fill time
    );
    CREATE INDEX IF NOT EXISTS idx_fills_date ON fills(et_date);

    -- Realized P&L of accounts that are closed, so the dashboard's brokers no
    -- longer report them (old TS 10000000, old Schwab ...000 and its futures,
    -- IBKR). Imported from the trading-analyzer database by
    -- scripts/import-closed-accounts.ts; each import replaces its source's rows.
    -- YTD adds these to the live accounts' closed_trades.
    CREATE TABLE IF NOT EXISTS closed_account_trades (
      source_key TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      account_id TEXT NOT NULL,
      account_tag TEXT NOT NULL,
      symbol TEXT NOT NULL,
      asset_type TEXT NOT NULL,      -- equity | option | future
      open_date TEXT,
      close_date TEXT NOT NULL,
      date_approx INTEGER NOT NULL DEFAULT 0,
      proceeds REAL,
      cost_basis REAL,
      realized_pnl REAL NOT NULL,
      wash_sale_adj REAL,
      note TEXT,
      imported_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_closed_account_trades_date ON closed_account_trades(close_date);

    -- The same accounts lot by lot, for the tax desk (src/tax/): each sale on the
    -- brokers' gain/loss statements as the trading-analyzer parsed it (its legs),
    -- plus TS-M's and SC-M's broker wash-sale legs (rec_type 'WS_Adj') to
    -- reconcile against. Imported by scripts/import-closed-accounts.ts.
    CREATE TABLE IF NOT EXISTS closed_account_lots (
      source_key TEXT PRIMARY KEY,
      account_tag TEXT NOT NULL,
      symbol TEXT NOT NULL,
      asset_type TEXT NOT NULL,      -- equity | option | future
      open_date TEXT,                -- acquired (WS_Adj: the replacement's purchase)
      sale_date TEXT NOT NULL,
      quantity REAL,                 -- shares or contracts; NULL when the statement gave none (IBKR)
      proceeds REAL,
      cost REAL,
      pnl REAL NOT NULL,
      rec_type TEXT NOT NULL,        -- Long | Short | WS_Adj | Fee (the analyzer's)
      date_approx INTEGER NOT NULL DEFAULT 0,
      imported_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_closed_account_lots_sale ON closed_account_lots(sale_date);

    -- Net Section 1256 gain or loss of earlier years, for the §1212(c) carryback
    -- sheet: 2025 imported from the analyzer, 2023/2024 typed in on the Tax panel.
    CREATE TABLE IF NOT EXISTS tax_prior_1256 (
      year INTEGER PRIMARY KEY,
      net REAL NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('analyzer', 'manual')),
      note TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- One row per pipeline run (status bar: "last detect", bars updated).
    CREATE TABLE IF NOT EXISTS jack_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      bar_date TEXT,
      bars_updated INTEGER DEFAULT 0,
      events_added INTEGER DEFAULT 0,
      detail TEXT
    );
  `);

  // Tweet feed (src/tweet-feed/schema.ts): the module owns its DDL; run here
  // so getDb() always has its tables.
  ensureTweetFeedSchema(db);
  // Playbook (src/playbook/schema.ts): entries, screenshots, entry tags.
  ensurePlaybookSchema(db);
  // Morning checklist (src/checklist/schema.ts): templates, sessions, answers, Stocks in Play.
  ensureChecklistSchema(db);

  // CREATE TABLE IF NOT EXISTS never extends existing tables — add columns
  // introduced after a table first shipped here.
  addColumnIfMissing(db, 'idea_scans', 'cost_usd', 'REAL DEFAULT 0');
  addColumnIfMissing(db, 'shadow_trades', 'mfe_price', 'REAL');
  addColumnIfMissing(db, 'shadow_trades', 'mae_price', 'REAL');
  addColumnIfMissing(db, 'cash_flows', 'account_tag', 'TEXT');
  // "I took this idea" — links real round trips back to the scan hit.
  addColumnIfMissing(db, 'idea_hits', 'taken', 'INTEGER DEFAULT 0');
  addColumnIfMissing(db, 'idea_hits', 'taken_at', 'TEXT');
  // Fill times and direction per matched lot (the LIFO matcher knows both) —
  // lets charts plot your actual entries / exits and the review rebuild a day.
  addColumnIfMissing(db, 'closed_trades', 'open_time', 'TEXT');
  addColumnIfMissing(db, 'closed_trades', 'close_time', 'TEXT');
  addColumnIfMissing(db, 'closed_trades', 'side', 'TEXT');
  // Tweet feed Phase 7: a round trip taken because of a flow line, keyed to
  // the post + line (stable across a reparse, unlike flow_alerts.id).
  addColumnIfMissing(db, 'trade_journal', 'flow_tweet_id', 'TEXT');
  addColumnIfMissing(db, 'trade_journal', 'flow_line_no', 'INTEGER');
  // Fills became the durable record on 2026-11-20 (the trade sync merges into
  // them and rebuilds closed_trades from them), so they carry everything the
  // LIFO match needs: fees, the description, and the order they were fetched
  // in (ties in fill time are matched in that order).
  addColumnIfMissing(db, 'fills', 'fees', 'REAL');
  addColumnIfMissing(db, 'fills', 'description', 'TEXT');
  addColumnIfMissing(db, 'fills', 'seq', 'INTEGER');
  // The broker's order id (2026-11-22, Playbook Phase 2): a spread's legs share
  // one, so they group into one trade. Rows stored earlier get it from the next
  // sync, which upserts every fill in its window.
  addColumnIfMissing(db, 'fills', 'order_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fills_order ON fills(account_id, order_id)');
  // A prior year's capital gain net income (Schedule D line 16), the second cap on a §1212(c) carryback into it.
  addColumnIfMissing(db, 'tax_prior_1256', 'capital_gain_net', 'REAL');
  // The Report Card's setups became the Playbook's (2026-11-22): rules,
  // conditions and timeframe in markdown, plus where a row came from and
  // when it last changed (UTC ISO, written by src/playbook/setups.ts). Plain
  // TEXT: ADD COLUMN can't take a non-constant default.
  for (const col of [
    'timeframe', 'description', 'ideal_conditions', 'rules_entry', 'rules_stop', 'rules_target', 'invalidation',
    'origin', 'created_at', 'updated_at',
    // Phase 4: jack_screen links a setup to a JACK named screen (its members are the setup's candidates).
    'jack_screen',
  ]) addColumnIfMissing(db, 'rc_setups', col, 'TEXT');
  retireSeedSetups(db);
  // Rows written before seq existed were inserted in fetch order: rowid is it.
  db.exec('UPDATE fills SET seq = rowid WHERE seq IS NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fills_account ON fills(broker, account_id, et_date)');
  migrateShadowTradesVoid(db);

  seedReportCardDefaults(db);
}

/** shadow_trades, created under `name` (the void migration rebuilds into a scratch name). */
function shadowTradesDdl(name: string): string {
  return `
    CREATE TABLE IF NOT EXISTS ${name} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hit_id INTEGER REFERENCES idea_hits(id) ON DELETE SET NULL,
      scan_date TEXT NOT NULL,
      period_id TEXT NOT NULL,
      ticker TEXT NOT NULL,
      setup_key TEXT NOT NULL,
      setup_name TEXT NOT NULL,
      score REAL NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('long','short')),
      entry_kind TEXT NOT NULL CHECK(entry_kind IN ('stop','limit')),
      status TEXT NOT NULL DEFAULT 'armed' CHECK(status IN ('armed','open','closed','expired','void')),
      entry_price REAL NOT NULL,
      stop_price REAL NOT NULL,
      target_price REAL NOT NULL,
      quantity INTEGER NOT NULL,
      risk_usd REAL NOT NULL,
      expires_on TEXT NOT NULL,
      armed_at TEXT DEFAULT (datetime('now')),
      filled_at TEXT,
      fill_price REAL,
      exited_at TEXT,
      exit_price REAL,
      exit_reason TEXT CHECK(exit_reason IN ('stop','target','manual') OR exit_reason IS NULL),
      resolved_by TEXT CHECK(resolved_by IN ('quote','bar') OR resolved_by IS NULL),
      pnl_usd REAL,
      r_multiple REAL,
      -- Best/worst prices seen while open (quote prints + reconciled bar
      -- extremes; fill/exit-bar ambiguity excluded). Feeds MFE/MAE analysis:
      -- were targets too far, would a partial/trail have paid?
      mfe_price REAL,
      mae_price REAL,
      -- 'void': a row that should never have existed (armed on the wrong side
      -- by a scanner defect). Kept for the record with the status it had
      -- (voided_from); every reader filters on status, so it never counts in
      -- a stat and is never watched or reconciled again.
      void_reason TEXT,
      voided_from TEXT,
      voided_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(ticker, setup_key, period_id)
    );`;
}

const SHADOW_TRADES_INDEXES = `
    CREATE INDEX IF NOT EXISTS idx_shadow_trades_status ON shadow_trades(status, ticker);
    CREATE INDEX IF NOT EXISTS idx_shadow_trades_exited ON shadow_trades(exited_at DESC);
    CREATE INDEX IF NOT EXISTS idx_shadow_trades_scan ON shadow_trades(scan_date DESC);`;

/**
 * Give an older shadow_trades the 'void' status and its columns (2026-10-19).
 * SQLite can't alter a CHECK constraint, so the table is rebuilt once:
 * columns copied by name (ALTER-added ones sit at the end of older tables),
 * ids and the AUTOINCREMENT high-water mark kept, indexes recreated.
 * Exported for tests.
 */
export function migrateShadowTradesVoid(db: Database.Database): void {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'shadow_trades'")
    .get() as { sql: string } | undefined;
  if (!table || table.sql.includes("'void'")) return;
  const cols = (db.prepare('PRAGMA table_info(shadow_trades)').all() as { name: string }[])
    .map((c) => c.name)
    .join(', ');
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'shadow_trades'").get() as
    | { seq: number }
    | undefined;
  // The copy keeps every row exactly as it was, so constraint enforcement adds
  // nothing; it must be switched off outside the transaction.
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS shadow_trades_rebuild');
      db.exec(shadowTradesDdl('shadow_trades_rebuild'));
      db.exec(`INSERT INTO shadow_trades_rebuild (${cols}) SELECT ${cols} FROM shadow_trades`);
      db.exec('DROP TABLE shadow_trades');
      db.exec('ALTER TABLE shadow_trades_rebuild RENAME TO shadow_trades');
      if (seq) {
        const bumped = db
          .prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'shadow_trades'")
          .run(seq.seq).changes;
        if (bumped === 0) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('shadow_trades', ?)").run(seq.seq);
      }
      db.exec(SHADOW_TRADES_INDEXES);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  decl: string,
): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }
}

/**
 * One-time (2026-11-22): the Playbook starts empty, so the five seeded setup
 * names are retired. Runs only while rows have no origin, i.e. once per
 * database, so a seed revived later (created again under its name) stays
 * active. A seed already used by the journal, a Report Card day or a
 * position plan stays active. The rule is src/playbook/seeds.ts's, which the
 * hand-off comparison also runs on an incoming file.
 */
function retireSeedSetups(db: Database.Database): void {
  const unmarked = db.prepare('SELECT COUNT(*) FROM rc_setups WHERE origin IS NULL').pluck().get() as number;
  if (!unmarked) return;
  const seeds = JSON.stringify(SEED_SETUPS);
  const now = new Date().toISOString();
  const has = (table: string, column: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  db.transaction(() => {
    db.prepare(`UPDATE rc_setups SET active = 0 WHERE name IN (${retiredSeedsSql('main', has)})`).run(seeds);
    db.prepare(`
      UPDATE rc_setups SET origin = CASE WHEN name IN (SELECT value FROM json_each(?)) THEN 'seed' ELSE 'user' END,
                           created_at = COALESCE(created_at, ?), updated_at = COALESCE(updated_at, ?)
      WHERE origin IS NULL
    `).run(seeds, now, now);
  })();
}

function seedReportCardDefaults(db: Database.Database): void {
  // Setups are no longer seeded (the Playbook starts empty); tags still are.
  const tagCount = (db.prepare('SELECT COUNT(*) AS c FROM rc_tags').get() as { c: number }).c;
  if (tagCount === 0) {
    const insert = db.prepare('INSERT INTO rc_tags (name, kind) VALUES (?, ?)');
    for (const t of [
      'respected stop', 'took A+ setup', 'scaled out properly',
      'followed plan', 'waited for confirmation',
    ]) insert.run(t, 'good');
    for (const t of [
      'moved stop', 'averaged down', 'chased entry',
      'revenge trade', 'skipped journal', 'overtraded', 'traded tilted',
    ]) insert.run(t, 'bad');
  }
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
