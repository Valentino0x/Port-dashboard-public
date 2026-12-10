/**
 * "Would replacing this computer's database lose anything?"
 *
 * Takeover normally knows the answer from the handoff record (this computer's
 * database is byte-identical to what it handed off, and the incoming file
 * descends from that handoff). When it can't — first transfer on a computer,
 * or this computer ran after it handed off — it compares the two databases by
 * natural key (surrogate ids differ between computers after any merge) and
 * lists what only this computer has. Blocking groups are records a person
 * entered or that cannot be rebuilt (NAV snapshots, cash flows, journal, paid
 * memos, shadow outcomes); info groups are differences worth showing but not
 * worth stopping for (a ticker the other computer pruned, a UI setting).
 * Caches (bars, news, events) and tables rebuilt from others (closed_trades,
 * rebuilt from `fills` on every sync) are skipped. Broker fills older than a
 * week block since 2026-11-20: the sync keeps them for good, and past about a
 * year the brokers no longer serve them, so a fill only here may be the only
 * copy (fresher ones only inform: the next sync fetches them again).
 *
 * Code travels through git separately from data, so the incoming database can
 * come from older code with fewer tables or columns. Queries name columns as
 * {l.col} (this computer) and {x.col} (incoming); a column missing on a side
 * reads as NULL there, so data only this computer's newer schema can hold
 * still counts as "only here". A whole table missing from the incoming file
 * reads as empty there: every row a blocking check selects blocks.
 */
import Database from 'better-sqlite3';
import { defaultThemeRows } from '../checklist/theme-seeds';
import { retiredSeedsSql, SEED_SETUPS } from '../playbook/seeds';
import { etToday } from '../util/market-hours';

export interface DiffGroup {
  table: string;
  label: string;
  count: number;
  samples: string[];
}

export interface ContainmentReport {
  blocking: DiffGroup[];
  info: DiffGroup[];
}

interface Check {
  table: string;
  label: string;
  blocking: boolean;
  /** Rows start with a YYYY-MM-DD date: the label gets the span of dates found, so the oldest shows even when the samples don't. */
  dated?: boolean;
  /**
   * SELECT ... AS s FROM main.<table> l [LEFT JOIN b.<table> x ...] — rows only this computer has.
   * {since} is the ET date RECENT_FILL_DAYS before today, as a quoted literal. {retired} is the
   * setup names the incoming file's first start on this code retires, as an IN list.
   */
  sql: string;
}

/** Fills only here this recent are refetched by the first trade sync after a takeover. */
export const RECENT_FILL_DAYS = 7;

function daysBefore(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// Shadow Book lifecycle order. 'void' is final, above closed/expired, so a
// row voided only here is never silently replaced by its live copy.
const RANK = (a: 'l' | 'x') =>
  `CASE {${a}.status} WHEN 'armed' THEN 0 WHEN 'open' THEN 1 WHEN 'void' THEN 3 ELSE 2 END`;

/** rc_setups' fields besides its name and active flag (src/playbook/setups.ts). */
const SETUP_FIELDS = ['timeframe', 'description', 'ideal_conditions', 'rules_entry', 'rules_stop', 'rules_target', 'invalidation', 'jack_screen'];

/**
 * A jack_themes row that is one of the checklist's default baskets as seeded
 * and never edited (src/checklist/theme-seeds.ts): its name and symbols, and
 * updated_at still its created_at. Nothing is lost without it: the other
 * computer either deleted it on purpose or re-seeds it with its checklist.
 */
const UNTOUCHED_THEME_SEED = `(COALESCE({l.updated_at} = {l.created_at}, 0) AND EXISTS (
  SELECT 1 FROM json_each('${JSON.stringify(defaultThemeRows()).replace(/'/g, "''")}') j
  WHERE json_extract(j.value, '$.name') = {l.name} AND json_extract(j.value, '$.symbols') = {l.symbols}))`;

const CHECKS: Check[] = [
  {
    table: 'portfolio_snapshots', label: 'daily NAV snapshots', blocking: true,
    sql: `SELECT {l.date} || '  NAV ' || printf('%.2f', {l.total_value}) AS s FROM main.portfolio_snapshots l
          WHERE NOT EXISTS (SELECT 1 FROM b.portfolio_snapshots x WHERE {x.date} = {l.date} AND abs({x.total_value} - {l.total_value}) < 0.01)
          ORDER BY {l.date} DESC`,
  },
  {
    table: 'daily_snapshots', label: 'per-account daily snapshots', blocking: true,
    sql: `SELECT {l.date} || '  ' || {l.account_id} AS s FROM main.daily_snapshots l
          WHERE NOT EXISTS (SELECT 1 FROM b.daily_snapshots x WHERE {x.date} = {l.date} AND {x.account_id} = {l.account_id})
          ORDER BY {l.date} DESC`,
  },
  {
    table: 'cash_flows', label: 'cash flows', blocking: true,
    sql: `SELECT {l.date} || '  ' || printf('%.2f', {l.amount}) || '  ' || COALESCE({l.note}, '') AS s FROM main.cash_flows l
          WHERE NOT EXISTS (SELECT 1 FROM b.cash_flows x WHERE {x.date} = {l.date} AND abs({x.amount} - {l.amount}) < 0.005)
          ORDER BY {l.date} DESC`,
  },
  {
    table: 'idea_scans', label: 'Idea Engine scans', blocking: true,
    sql: `SELECT {l.scan_date} || '  ' || {l.trigger_source} || ' run started ' || COALESCE({l.started_at}, '?') AS s FROM main.idea_scans l
          WHERE NOT EXISTS (SELECT 1 FROM b.idea_scans x WHERE {x.scan_date} = {l.scan_date} AND {x.started_at} IS {l.started_at} AND {x.trigger_source} = {l.trigger_source})
          ORDER BY {l.scan_date} DESC`,
  },
  {
    // Direction corrections (scripts/repair-tag-direction.ts) live inside
    // stats_json; an incoming copy without the marker would revert them.
    table: 'idea_hits', label: 'idea hits, memos, workups, taken/published marks and direction corrections', blocking: true,
    sql: `SELECT {l.scan_date} || '  ' || {l.ticker} || '  ' || {l.setup_key} AS s FROM main.idea_hits l
          LEFT JOIN b.idea_hits x ON {x.scan_date} = {l.scan_date} AND {x.ticker} = {l.ticker} AND {x.setup_key} = {l.setup_key}
          WHERE x.rowid IS NULL
             OR ({l.memo_md} IS NOT NULL AND COALESCE({l.memo_model}, '') NOT LIKE 'template%' AND {x.memo_md} IS NULL)
             OR ({l.workup_md} IS NOT NULL AND {x.workup_md} IS NULL)
             OR (COALESCE({l.published}, 0) = 1 AND COALESCE({x.published}, 0) = 0)
             OR (COALESCE({l.taken}, 0) = 1 AND COALESCE({x.taken}, 0) = 0)
             OR ({l.stats_json} LIKE '%"direction corrected"%' AND COALESCE({x.stats_json}, '') NOT LIKE '%"direction corrected"%')
          ORDER BY {l.scan_date} DESC`,
  },
  {
    // Further along here blocks, unless the incoming row changed after this
    // one: a deliberate step back on the other computer, e.g. brackets the old
    // direction rule expired, restored there on 2026-10-20. Missing
    // timestamps (older schemas) still block.
    table: 'shadow_trades', label: 'Shadow Book trades (missing, or further along here)', blocking: true,
    sql: `SELECT {l.ticker} || '  ' || {l.setup_key} || '  ' || {l.period_id} || '  ' || {l.status} || COALESCE(' (there: ' || {x.status} || ')', '') AS s
          FROM main.shadow_trades l
          LEFT JOIN b.shadow_trades x ON {x.ticker} = {l.ticker} AND {x.setup_key} = {l.setup_key} AND {x.period_id} = {l.period_id}
          WHERE x.rowid IS NULL
             OR (${RANK('l')} > ${RANK('x')} AND NOT COALESCE(datetime({x.updated_at}) > datetime({l.updated_at}), 0))
          ORDER BY {l.scan_date} DESC`,
  },
  {
    table: 'trade_journal', label: 'trade journal entries', blocking: true,
    sql: `SELECT {l.trip_key} AS s FROM main.trade_journal l LEFT JOIN b.trade_journal x ON {x.trip_key} = {l.trip_key}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})`,
  },
  {
    table: 'rc_entries', label: 'Report Card days', blocking: true,
    sql: `SELECT {l.date} AS s FROM main.rc_entries l WHERE NOT EXISTS (SELECT 1 FROM b.rc_entries x WHERE {x.date} = {l.date}) ORDER BY {l.date} DESC`,
  },
  {
    table: 'position_plans', label: 'position plans (plan stops/targets)', blocking: true,
    sql: `SELECT {l.account_id} || '  ' || {l.symbol} AS s FROM main.position_plans l
          LEFT JOIN b.position_plans x ON {x.account_id} = {l.account_id} AND {x.symbol} = {l.symbol}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})`,
  },
  {
    table: 'jack_notes', label: 'JACK notes', blocking: true,
    sql: `SELECT {l.symbol} AS s FROM main.jack_notes l LEFT JOIN b.jack_notes x ON {x.symbol} = {l.symbol}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})`,
  },
  {
    table: 'jack_price_alerts', label: 'chart price alerts', blocking: true,
    sql: `SELECT {l.symbol} || '  ' || {l.direction} || ' ' || {l.price} || '  ' || {l.status} AS s FROM main.jack_price_alerts l
          LEFT JOIN b.jack_price_alerts x ON {x.symbol} = {l.symbol} AND abs({x.price} - {l.price}) < 1e-9 AND {x.direction} = {l.direction} AND {x.created_at} = {l.created_at}
          WHERE x.rowid IS NULL OR ({l.status} = 'triggered' AND {x.status} = 'active')`,
  },
  {
    table: 'jack_alert_rules', label: 'JACK formula alert rules', blocking: true,
    sql: `SELECT {l.name} AS s FROM main.jack_alert_rules l WHERE NOT EXISTS (SELECT 1 FROM b.jack_alert_rules x WHERE {x.name} = {l.name} AND {x.formula} = {l.formula})`,
  },
  {
    table: 'jack_themes', label: 'JACK theme baskets', blocking: true,
    sql: `SELECT {l.name} AS s FROM main.jack_themes l LEFT JOIN b.jack_themes x ON {x.name} = {l.name}
          WHERE (x.rowid IS NULL OR ({x.symbols} IS NOT {l.symbols} AND datetime({l.updated_at}) > datetime({x.updated_at})))
            AND NOT ${UNTOUCHED_THEME_SEED}`,
  },
  {
    table: 'jack_themes', label: "the checklist's default theme baskets only here, untouched (deleted on the other computer, or re-seeded by its checklist)", blocking: false,
    sql: `SELECT {l.name} AS s FROM main.jack_themes l LEFT JOIN b.jack_themes x ON {x.name} = {l.name}
          WHERE x.rowid IS NULL AND ${UNTOUCHED_THEME_SEED}`,
  },
  {
    table: 'regime_views', label: 'Factor Monitor agree/disagree views', blocking: true,
    sql: `SELECT {l.date} || '  ' || {l.regime} AS s FROM main.regime_views l LEFT JOIN b.regime_views x ON {x.date} = {l.date} AND {x.regime} = {l.regime}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})`,
  },
  {
    table: 'watchlist', label: 'watchlist tickers', blocking: true,
    sql: `SELECT {l.ticker} AS s FROM main.watchlist l WHERE NOT EXISTS (SELECT 1 FROM b.watchlist x WHERE {x.ticker} = {l.ticker})`,
  },
  {
    table: 'manual_futures', label: 'manual futures positions', blocking: true,
    sql: `SELECT {l.account_id} || '  ' || {l.symbol} AS s FROM main.manual_futures l
          LEFT JOIN b.manual_futures x ON {x.account_id} = {l.account_id} AND {x.symbol} = {l.symbol}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})`,
  },
  {
    table: 'statement_pnl', label: 'imported broker statements', blocking: true,
    sql: `SELECT {l.account_id} || '  ' || {l.period_start} || '..' || {l.period_end} AS s FROM main.statement_pnl l
          WHERE NOT EXISTS (SELECT 1 FROM b.statement_pnl x WHERE {x.account_id} = {l.account_id} AND {x.period_start} = {l.period_start} AND {x.period_end} = {l.period_end})`,
  },
  {
    table: 'jack_briefs', label: 'JACK AI briefs', blocking: true,
    sql: `SELECT {l.symbol} || '  ' || {l.created_at} AS s FROM main.jack_briefs l
          WHERE NOT EXISTS (SELECT 1 FROM b.jack_briefs x WHERE {x.symbol} = {l.symbol} AND {x.created_at} = {l.created_at})`,
  },
  {
    table: 'jack_layouts', label: 'saved JACK layouts', blocking: true,
    sql: `SELECT {l.name} AS s FROM main.jack_layouts l LEFT JOIN b.jack_layouts x ON {x.name} = {l.name}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})`,
  },
  {
    // What went out on X under the owner's name — a record, not a cache.
    table: 'daily_five', label: 'Daily Five lists posted to X', blocking: true,
    sql: `SELECT {l.date} AS s FROM main.daily_five l LEFT JOIN b.daily_five x ON {x.date} = {l.date}
          WHERE {l.status} = 'posted' AND (x.rowid IS NULL OR {x.status} IS NOT 'posted')
          ORDER BY {l.date} DESC`,
  },
  {
    // Drafts can be rebuilt (for a few cents), so they only inform.
    table: 'daily_five', label: 'Daily Five drafts', blocking: false,
    sql: `SELECT {l.date} || '  ' || {l.status} AS s FROM main.daily_five l LEFT JOIN b.daily_five x ON {x.date} = {l.date}
          WHERE {l.status} <> 'posted' AND (x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at}))
          ORDER BY {l.date} DESC`,
  },
  {
    // Can't be rebuilt, but a few days' readings don't justify stopping a transfer.
    table: 'jack_iv_daily', label: 'daily IV readings', blocking: false,
    sql: `SELECT {l.date} || '  ' || {l.symbol} AS s FROM main.jack_iv_daily l
          WHERE NOT EXISTS (SELECT 1 FROM b.jack_iv_daily x WHERE {x.symbol} = {l.symbol} AND {x.date} = {l.date})
          ORDER BY {l.date} DESC`,
  },
  {
    table: 'feed_sources', label: 'tweet feed accounts', blocking: true,
    sql: `SELECT '@' || {l.handle} AS s FROM main.feed_sources l WHERE NOT EXISTS (SELECT 1 FROM b.feed_sources x WHERE {x.handle} = {l.handle} COLLATE NOCASE)`,
  },
  {
    table: 'alert_rules', label: 'tweet feed alert rules', blocking: true,
    sql: `SELECT {l.name} AS s FROM main.alert_rules l
          WHERE NOT EXISTS (SELECT 1 FROM b.alert_rules x WHERE {x.kind} = {l.kind} AND {x.value} IS {l.value} AND {x.name} = {l.name})`,
  },
  {
    table: 'tweets', label: 'tweet feed posts (ingested only here)', blocking: true,
    sql: `SELECT {l.created_at} || '  ' || {l.author} || ' ' || {l.id} AS s FROM main.tweets l
          WHERE NOT EXISTS (SELECT 1 FROM b.tweets x WHERE {x.id} = {l.id}) ORDER BY {l.created_at} DESC`,
  },
  {
    // Durable trade history (src/db/fills.ts mergeBrokerFills), by the
    // broker's own fill id. closed_trades is rebuilt from these, so it isn't
    // compared. Split by age so a pile of fresh fills can never hide an old
    // one: fills only here from the last RECENT_FILL_DAYS are this computer's
    // own recent syncs, which the first sync after the takeover fetches again
    // (its window reaches about a year back), so they only inform. Older ones
    // block on their own line with their date span: the other computer synced
    // past them and still lacks them, so they may be the only copy. A bust the
    // other computer's sync removed also shows here, rarely. An undated fill
    // counts as old.
    table: 'fills', label: 'broker fills older than a week (may be the only copy; a merge keeps them)', blocking: true, dated: true,
    sql: `SELECT COALESCE({l.et_date}, '?') || '  ' || {l.account_tag} || '  ' || {l.symbol} || '  ' || {l.effect} || ' ' || {l.side}
                 || ' ' || printf('%g', {l.quantity}) || ' @ ' || printf('%g', {l.price}) AS s
          FROM main.fills l WHERE ({l.et_date} IS NULL OR {l.et_date} < {since})
            AND NOT EXISTS (SELECT 1 FROM b.fills x WHERE {x.fill_id} = {l.fill_id})
          ORDER BY {l.et_date} DESC, {l.time} DESC`,
  },
  {
    table: 'fills', label: 'broker fills from the last week (the next trade sync fetches them again)', blocking: false, dated: true,
    sql: `SELECT {l.et_date} || '  ' || {l.account_tag} || '  ' || {l.symbol} || '  ' || {l.effect} || ' ' || {l.side}
                 || ' ' || printf('%g', {l.quantity}) || ' @ ' || printf('%g', {l.price}) AS s
          FROM main.fills l WHERE {l.et_date} >= {since}
            AND NOT EXISTS (SELECT 1 FROM b.fills x WHERE {x.fill_id} = {l.fill_id})
          ORDER BY {l.et_date} DESC, {l.time} DESC`,
  },
  {
    // The tax desk's prior-year net Section 1256 figures (carryback sheet):
    // rows typed by the owner block when the incoming file lacks the year or
    // holds another figure for it. A row with no source reads as typed.
    table: 'tax_prior_1256', label: 'prior-year Section 1256 figures entered by hand', blocking: true,
    sql: `SELECT {l.year} || '  ' || printf('%.2f', {l.net}) || COALESCE('  ' || {l.note}, '')
                 || CASE WHEN {x.year} IS NULL THEN '' ELSE '  (there: ' || COALESCE(printf('%.2f', {x.net}), '?') || COALESCE(' ' || {x.source}, '') || ')' END AS s
          FROM main.tax_prior_1256 l LEFT JOIN b.tax_prior_1256 x ON {x.year} = {l.year}
          WHERE COALESCE({l.source}, 'manual') = 'manual'
            AND ({x.year} IS NULL OR {x.net} IS NULL OR abs({x.net} - {l.net}) >= 0.005 OR COALESCE({x.source}, 'manual') <> 'manual')
          ORDER BY {l.year} DESC`,
  },
  {
    // Copied from the trading-analyzer database by scripts/import-closed-accounts.ts: re-importable.
    table: 'tax_prior_1256', label: 'prior-year Section 1256 figures from the analyzer (re-import with scripts/import-closed-accounts.ts)', blocking: false,
    sql: `SELECT {l.year} || '  ' || printf('%.2f', {l.net}) AS s
          FROM main.tax_prior_1256 l LEFT JOIN b.tax_prior_1256 x ON {x.year} = {l.year}
          WHERE COALESCE({l.source}, 'manual') <> 'manual' AND ({x.year} IS NULL OR {x.net} IS NULL OR abs({x.net} - {l.net}) >= 0.005)
          ORDER BY {l.year} DESC`,
  },
  {
    // Closed accounts' tax lots, rebuilt by `npx tsx scripts/import-closed-accounts.ts --write`.
    table: 'closed_account_lots', label: 'closed-account tax lots (re-import with scripts/import-closed-accounts.ts)', blocking: false,
    sql: `SELECT COALESCE({l.sale_date}, '?') || '  ' || {l.account_tag} || '  ' || {l.symbol} AS s FROM main.closed_account_lots l
          WHERE NOT EXISTS (SELECT 1 FROM b.closed_account_lots x WHERE {x.source_key} = {l.source_key})
          ORDER BY {l.sale_date} DESC`,
  },
  {
    // Rebuilt by `npx tsx scripts/import-closed-accounts.ts --write` from the trading-analyzer database.
    table: 'closed_account_trades', label: 'closed-account history (re-import with scripts/import-closed-accounts.ts)', blocking: false,
    sql: `SELECT {l.close_date} || '  ' || {l.account_tag} || '  ' || {l.symbol} AS s FROM main.closed_account_trades l
          WHERE NOT EXISTS (SELECT 1 FROM b.closed_account_trades x WHERE {x.source_key} = {l.source_key})
          ORDER BY {l.close_date} DESC`,
  },
  {
    // Scraped weekly; the source shows only 22 weeks, so a week only here can't be fetched again.
    table: 'bottom_watch_aaii', label: 'AAII sentiment weeks logged only here (Bottom Watch)', blocking: true,
    sql: `SELECT {l.reported_date} || '  bears ' || printf('%.1f%%', 100 * {l.bearish}) AS s FROM main.bottom_watch_aaii l
          WHERE NOT EXISTS (SELECT 1 FROM b.bottom_watch_aaii x WHERE {x.reported_date} = {l.reported_date})
          ORDER BY {l.reported_date} DESC`,
  },
  {
    // Setups, the Report Card's and the Playbook's (src/playbook/setups.ts), by name: missing there, or
    // changed later here (active or any field). The incoming row's active flag is the one it will have
    // after its first start on this code: a file from older code still has the seeds unmarked, and that
    // start retires the unused ones ({retired}, src/playbook/seeds.ts), so a seed revived here blocks.
    // A seed retired here and untouched carries nothing (the other file keeps it active only where it's
    // in use there), so it never blocks.
    table: 'rc_setups', label: 'setups (missing, or changed later here)', blocking: true,
    sql: `SELECT {l.name} || CASE WHEN {l.active} = 0 THEN '  (inactive)' ELSE '' END
                 || CASE WHEN COALESCE({l.active}, 1) = 1 AND {x.name} IN {retired} THEN '  (the incoming copy retires it on first start)' ELSE '' END AS s
          FROM main.rc_setups l
          LEFT JOIN b.rc_setups x ON {x.name} = {l.name}
          WHERE NOT (COALESCE({l.origin}, '') = 'seed' AND {l.active} = 0 AND ${SETUP_FIELDS.map((f) => `{l.${f}} IS NULL`).join(' AND ')})
            AND (x.rowid IS NULL
                 OR (COALESCE(datetime({l.updated_at}) > datetime({x.updated_at}), {l.updated_at} IS NOT NULL)
                     AND (COALESCE({l.active}, 1) IS NOT CASE WHEN {x.name} IN {retired} THEN 0 ELSE COALESCE({x.active}, 1) END
                          OR ${SETUP_FIELDS.map((f) => `{l.${f}} IS NOT {x.${f}}`).join(' OR ')})))
          ORDER BY {l.name}`,
  },
  {
    // Good/bad tags; Playbook entries use them by id, so their names travel with the join below too.
    table: 'rc_tags', label: 'Report Card / Playbook tags', blocking: true,
    sql: `SELECT {l.kind} || ': ' || {l.name} AS s FROM main.rc_tags l
          WHERE NOT EXISTS (SELECT 1 FROM b.rc_tags x WHERE {x.name} = {l.name} AND {x.kind} = {l.kind})`,
  },
  {
    // Playbook write-ups, by uid. A tag or screenshot change bumps the entry's updated_at,
    // so one removed here (which no other check can see) still shows as a later edit.
    table: 'playbook_entries', label: 'Playbook entries (missing, or edited later here)', blocking: true,
    sql: `SELECT COALESCE({l.session_date}, 'no date') || '  ' || {l.title} AS s FROM main.playbook_entries l
          LEFT JOIN b.playbook_entries x ON {x.uid} = {l.uid}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})
          ORDER BY {l.updated_at} DESC`,
  },
  {
    // Keyed by the tag's name and kind (copied into the join): tag ids differ between computers.
    table: 'playbook_entry_tags', label: 'Playbook entry tags', blocking: true,
    sql: `SELECT {l.entry_uid} || '  ' || {l.tag_kind} || ': ' || {l.tag_name} AS s FROM main.playbook_entry_tags l
          WHERE NOT EXISTS (SELECT 1 FROM b.playbook_entry_tags x
                            WHERE {x.entry_uid} = {l.entry_uid} AND {x.tag_name} = {l.tag_name} AND {x.tag_kind} = {l.tag_kind})`,
  },
  {
    table: 'playbook_images', label: 'Playbook screenshots (missing, or changed later here)', blocking: true,
    sql: `SELECT COALESCE('entry ' || {l.entry_uid}, 'setup #' || {l.setup_id}, '?') || '  ' || {l.section} || '  ' || substr({l.sha256}, 1, 12) AS s
          FROM main.playbook_images l LEFT JOIN b.playbook_images x ON {x.uid} = {l.uid}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})
          ORDER BY {l.updated_at} DESC`,
  },
  {
    // The screenshots' bytes, stored once per distinct image: nothing else holds them.
    table: 'playbook_image_data', label: 'Playbook screenshot files', blocking: true,
    sql: `SELECT substr({l.sha256}, 1, 12) || '  ' || printf('%d', {l.bytes}) || ' bytes' AS s FROM main.playbook_image_data l
          WHERE NOT EXISTS (SELECT 1 FROM b.playbook_image_data x WHERE {x.sha256} = {l.sha256})
          ORDER BY {l.created_at} DESC`,
  },
  {
    // Phase 2: a trade's grade, stop, setup and note, keyed by the trade key (account, contract, side, key fill id).
    table: 'playbook_reviews', label: 'Playbook trade reviews (missing, or changed later here)', blocking: true,
    sql: `SELECT {l.trade_key} || '  ' || {l.status} || COALESCE('  ' || {l.grade}, '') AS s FROM main.playbook_reviews l
          LEFT JOIN b.playbook_reviews x ON {x.trade_key} = {l.trade_key}
          WHERE x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at})
          ORDER BY {l.updated_at} DESC`,
  },
  {
    // As the entry tags: by the tag's name and kind, never its id.
    table: 'playbook_trade_tags', label: 'Playbook trade tags', blocking: true,
    sql: `SELECT {l.trade_key} || '  ' || {l.tag_kind} || ': ' || {l.tag_name} AS s FROM main.playbook_trade_tags l
          WHERE NOT EXISTS (SELECT 1 FROM b.playbook_trade_tags x
                            WHERE {x.trade_key} = {l.trade_key} AND {x.tag_name} = {l.tag_name} AND {x.tag_kind} = {l.tag_kind})`,
  },
  {
    // Spreads merged or split by hand: the grouping can't be recomputed from the fills.
    table: 'playbook_leg_links', label: 'Playbook spread merges and splits', blocking: true,
    sql: `SELECT {l.episode_key} || '  → ' || {l.anchor_key} AS s FROM main.playbook_leg_links l
          LEFT JOIN b.playbook_leg_links x ON {x.episode_key} = {l.episode_key}
          WHERE x.rowid IS NULL OR ({x.anchor_key} IS NOT {l.anchor_key} AND datetime({l.updated_at}) > datetime({x.updated_at}))
          ORDER BY {l.updated_at} DESC`,
  },
  {
    // A cache (src/playbook/bars.ts creates it lazily): TradeStation serves the bars again when a chart is opened.
    table: 'trade_chart_bars', label: 'cached trade chart bars only here (fetched again on demand)', blocking: false,
    sql: `SELECT {l.symbol} || '  ' || {l.interval} || '  ' || {l.session_date} AS s FROM main.trade_chart_bars l
          WHERE NOT EXISTS (SELECT 1 FROM b.trade_chart_bars x
                            WHERE {x.symbol} = {l.symbol} AND {x.interval} = {l.interval} AND {x.session_date} = {l.session_date})
          ORDER BY {l.session_date} DESC`,
  },
  // ── Morning checklist (Playbook Phase 3). Single-table checks: child rows carry their parents' natural keys.
  // An untouched seed item, an untouched cron session and an untouched suggestion never block: they're re-seeded or re-read.
  {
    table: 'checklist_items', label: 'Checklist template items (added or edited here)', blocking: true,
    sql: `SELECT {l.template_kind} || '  ' || {l.item_key} || '  ' || {l.label} || CASE WHEN {l.enabled} = 0 THEN '  (disabled)' ELSE '' END AS s
          FROM main.checklist_items l
          LEFT JOIN b.checklist_items x ON {x.template_kind} = {l.template_kind} AND {x.item_key} = {l.item_key}
          WHERE (x.rowid IS NULL AND NOT ({l.origin} = 'seed' AND {l.updated_at} = {l.created_at}))
             OR (x.rowid IS NOT NULL AND datetime({l.updated_at}) > datetime({x.updated_at})
                 AND ({l.label} IS NOT {x.label} OR {l.help} IS NOT {x.help} OR {l.section} IS NOT {x.section} OR {l.enabled} IS NOT {x.enabled}
                      OR {l.sort_order} IS NOT {x.sort_order} OR {l.input_kind} IS NOT {x.input_kind} OR {l.options_json} IS NOT {x.options_json}
                      OR {l.item_type} IS NOT {x.item_type} OR {l.source_key} IS NOT {x.source_key}))
          ORDER BY {l.updated_at} DESC`,
  },
  {
    // The user columns: the trader's bias, plan, lock and review, and the paid AI suggestion.
    table: 'checklist_sessions', label: 'Checklist sessions (bias, plan, lock, AI or review only here)', blocking: true,
    sql: `SELECT {l.kind} || '  ' || {l.session_date} || COALESCE('  bias ' || {l.user_bias}, '') || CASE WHEN {l.locked_at} IS NOT NULL THEN '  locked' ELSE '' END AS s
          FROM main.checklist_sessions l
          LEFT JOIN b.checklist_sessions x ON {x.kind} = {l.kind} AND {x.session_date} = {l.session_date}
          WHERE (x.rowid IS NULL
                 AND ({l.user_bias} IS NOT NULL OR {l.user_conviction} IS NOT NULL OR {l.game_plan} IS NOT NULL OR {l.ai_bias} IS NOT NULL
                      OR {l.ai_rationale_json} IS NOT NULL OR {l.locked_at} IS NOT NULL OR {l.review_bias_correct} IS NOT NULL
                      OR {l.review_ai_correct} IS NOT NULL OR {l.review_lesson} IS NOT NULL))
             OR (x.rowid IS NOT NULL AND datetime({l.updated_at}) > datetime({x.updated_at})
                 AND ({l.user_bias} IS NOT {x.user_bias} OR {l.user_conviction} IS NOT {x.user_conviction} OR {l.game_plan} IS NOT {x.game_plan}
                      OR {l.ai_bias} IS NOT {x.ai_bias} OR {l.ai_rationale_json} IS NOT {x.ai_rationale_json} OR {l.locked_at} IS NOT {x.locked_at}
                      OR {l.review_bias_correct} IS NOT {x.review_bias_correct} OR {l.review_ai_correct} IS NOT {x.review_ai_correct}
                      OR {l.review_lesson} IS NOT {x.review_lesson}))
          ORDER BY {l.session_date} DESC, {l.kind}`,
  },
  {
    // Rows with an answer, a note or a mark. An incoming copy never edited (updated_at NULL) reads as older.
    table: 'checklist_responses', label: 'Checklist answers and notes', blocking: true,
    sql: `SELECT {l.session_kind} || '  ' || {l.session_date} || '  ' || {l.item_key} || COALESCE('  ' || substr({l.user_value}, 1, 40), '') AS s
          FROM main.checklist_responses l
          LEFT JOIN b.checklist_responses x ON {x.session_kind} = {l.session_kind} AND {x.session_date} = {l.session_date} AND {x.item_key} = {l.item_key}
          WHERE ({l.user_value} IS NOT NULL OR {l.note} IS NOT NULL OR {l.checked_at} IS NOT NULL)
            AND (x.rowid IS NULL
                 OR (COALESCE(datetime({l.updated_at}) > datetime({x.updated_at}), {l.updated_at} IS NOT NULL)
                     AND ({l.user_value} IS NOT {x.user_value} OR {l.note} IS NOT {x.note} OR {l.checked_at} IS NOT {x.checked_at})))
          ORDER BY {l.session_date} DESC, {l.item_key}`,
  },
  {
    // By uid; a suggestion nobody touched is re-suggested by the next read.
    table: 'stocks_in_play', label: 'Stocks in Play rows', blocking: true, dated: true,
    sql: `SELECT {l.session_date} || '  ' || {l.ticker} || '  ' || {l.status} AS s
          FROM main.stocks_in_play l
          LEFT JOIN b.stocks_in_play x ON {x.uid} = {l.uid}
          WHERE {l.status} <> 'suggested' AND (x.rowid IS NULL OR datetime({l.updated_at}) > datetime({x.updated_at}))
          ORDER BY {l.session_date} DESC, {l.ticker}`,
  },
  {
    // src/discipline/peak.ts creates it lazily; a computer without it skips this check.
    table: 'discipline_day_peak', label: "giveback day peaks only here (recomputed from the day's readings)", blocking: false,
    sql: `SELECT {l.et_date} || CASE WHEN {l.peak} IS NULL THEN '' ELSE '  peak ' || printf('%.2f', {l.peak}) END AS s
          FROM main.discipline_day_peak l
          WHERE NOT EXISTS (SELECT 1 FROM b.discipline_day_peak x WHERE {x.et_date} = {l.et_date})
          ORDER BY {l.et_date} DESC`,
  },
  // ── Playbook Phase 4: the nightly job's log (info: the next run recomputes it), and the first stop seen on each open leg.
  {
    table: 'playbook_runs', label: 'Playbook nightly runs logged only here (a log; marks and candidates are recomputed by the next run)', blocking: false,
    sql: `SELECT {l.run_date} || '  ' || {l.job} || '  ' || {l.step} || '  ' || {l.status} AS s
          FROM main.playbook_runs l
          WHERE NOT EXISTS (SELECT 1 FROM b.playbook_runs x WHERE {x.run_uid} = {l.run_uid} AND {x.step} = {l.step})
          ORDER BY {l.run_date} DESC, {l.job}, {l.step}`,
  },
  {
    table: 'playbook_observed_stops', label: "first stops observed only here (they feed R; a closed position's stop can't be observed again)", blocking: true,
    sql: `SELECT {l.symbol} || '  stop ' || printf('%.4f', {l.stop}) || '  ' || {l.source} || '  seen ' || {l.seen_at} AS s
          FROM main.playbook_observed_stops l
          WHERE NOT EXISTS (SELECT 1 FROM b.playbook_observed_stops x WHERE {x.leg_key} = {l.leg_key})
          ORDER BY {l.seen_at} DESC`,
  },
  {
    table: 'idea_universe', label: 'Idea Engine tickers only here (maybe removed on the other computer)', blocking: false,
    sql: `SELECT {l.ticker} AS s FROM main.idea_universe l WHERE NOT EXISTS (SELECT 1 FROM b.idea_universe x WHERE {x.ticker} = {l.ticker})`,
  },
  {
    table: 'settings', label: 'settings that differ', blocking: false,
    sql: `SELECT {l.key} AS s FROM main.settings l WHERE NOT EXISTS (SELECT 1 FROM b.settings x WHERE {x.key} = {l.key} AND {x.value} = {l.value})`,
  },
  {
    table: 'alerts', label: 'alerts only here', blocking: false,
    sql: `SELECT {l.created_at} || '  ' || {l.title} AS s FROM main.alerts l
          WHERE NOT EXISTS (SELECT 1 FROM b.alerts x WHERE {x.kind} = {l.kind} AND {x.title} = {l.title} AND {x.created_at} = {l.created_at})
          ORDER BY {l.created_at} DESC`,
  },
];

function columns(db: Database.Database, schema: string, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name));
}

/**
 * The incoming file's setups that retireSeedSetups (src/db/schema.ts) will set inactive on its first
 * start on this code, as a SQL IN list: the same rule, run on the attached copy.
 */
function retiredThere(db: Database.Database): string {
  const setups = columns(db, 'b', 'rc_setups');
  const names = setups.size === 0 ? [] : db.prepare(retiredSeedsSql('b', (t, c) => (t === 'rc_setups' ? setups : columns(db, 'b', t)).has(c)))
    .pluck().all(JSON.stringify(SEED_SETUPS)) as string[];
  return `(SELECT value FROM json_each('${JSON.stringify(names).replace(/'/g, "''")}'))`;
}

/** "2026-01-05" or "2026-01-05 to 2026-11-10" over the rows' leading dates; '' when none has one. */
function dateSpan(rows: string[]): string {
  const dates = rows.map((r) => r.slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!dates.length) return '';
  const lo = dates[0], hi = dates[dates.length - 1];
  return lo === hi ? lo : `${lo} to ${hi}`;
}

/**
 * Compare this computer's database (local) against an incoming one. Both are opened read-only.
 * `today` (ET date, default now) only sets what counts as a recent fill.
 */
export function findLocalOnly(localDb: string, incomingDb: string, opts: { sampleLimit?: number; today?: string } = {}): ContainmentReport {
  const sampleLimit = opts.sampleLimit ?? 5;
  const today = opts.today ?? etToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error(`findLocalOnly: bad date ${today}`);
  const since = `'${daysBefore(today, RECENT_FILL_DAYS)}'`;
  // A read-only connection opens attached databases read-only as well.
  const db = new Database(localDb, { readonly: true, fileMustExist: true });
  db.prepare('ATTACH DATABASE ? AS b').run(incomingDb);
  const report: ContainmentReport = { blocking: [], info: [] };
  try {
    const retired = retiredThere(db);
    for (const c of CHECKS) {
      const lc = columns(db, 'main', c.table);
      if (lc.size === 0) continue; // this computer has no such table: nothing here to lose
      const localRows = db.prepare(`SELECT COUNT(*) FROM main."${c.table}"`).pluck().get() as number;
      if (!localRows) continue;
      const bc = columns(db, 'b', c.table);
      const target = c.blocking ? report.blocking : report.info;
      // A table the incoming file lacks reads as empty there, so each check
      // still sorts its rows (old fills block, recent ones inform).
      const noTable = bc.size === 0;
      const missingThere = new Set<string>();
      let sql = c.sql.replace(/\{since\}/g, since).replace(/\{retired\}/g, retired).replace(/\{([lx])\.(\w+)\}/g, (_m, side: string, col: string) => {
        const have = side === 'l' ? lc : bc;
        if (have.has(col)) return `${side}."${col}"`;
        if (side === 'x' && lc.has(col)) missingThere.add(col);
        return 'NULL';
      });
      if (noTable) sql = sql.replace(new RegExp(`\\bb\\.${c.table}\\b`, 'g'), '(SELECT NULL AS rowid WHERE 0)');
      const rows = db.prepare(sql).pluck().all() as string[];
      if (!rows.length) continue;
      const why = noTable ? ' - the incoming file has no such table (the other computer runs older code)'
        : missingThere.size ? ` (the other computer runs older code without ${[...missingThere].join(', ')})` : '';
      const span = c.dated ? dateSpan(rows) : '';
      target.push({ table: c.table, label: c.label + (span ? `, ${span}` : '') + why, count: rows.length, samples: rows.slice(0, sampleLimit) });
    }
  } finally {
    db.close();
  }
  return report;
}
