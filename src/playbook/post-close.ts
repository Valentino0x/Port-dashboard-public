/**
 * Playbook Phase 4: the checklist's post-close review, its automatic part
 * (SPEC §2.2 H, contract §4.6). Did the A-list produce the session's P&L, and
 * were the day's rules followed (the daily stop, the giveback rule, max
 * trades), each read from the discipline monitor's own report built as of
 * the session (sessionAsOf), so a run made the next morning still describes
 * its own day. A rule with a limit but no P&L readings reads "not
 * measured", never ✓. Written to checklist_sessions.review_auto_json only:
 * never a trader's field (bias correct, AI correct, lesson), never updated_at
 * or the lock. Journaling only: nothing here places, changes or cancels an order.
 */
import { checklistDigest, sipKeyOf } from '../checklist/read';
import { broadcastChecklist } from '../checklist/sessions';
import { getDb } from '../db/schema';
import { getAllSettings } from '../db/settings';
import type { TradeOpened } from '../discipline/day-types';
import { alertFiredAt, buildDisciplineReport } from '../discipline/monitor';
import { readDayPnl, readPeak } from '../discipline/peak';
import type { Entry } from '../discipline/rules';
import type { MtmNote, PostCloseAuto } from './run-types';
import type { TradeSummary } from './trade-types';
import { listTrades } from './trades-data';

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round1 = (n: number): number => Math.round(n * 10) / 10;
const sum = (xs: number[]): number => xs.reduce((s, x) => s + x, 0);

/** a / (a + b) × 100, when the total is > 0 and a ≥ 0; else null (read the two numbers). */
function shareOf(a: number, b: number): number | null {
  const total = a + b;
  return total > 0 && a >= 0 ? round1((a / total) * 100) : null;
}

/** The key a trade matches the A-list on: a future's family ('/NQ'), else the ticker (plannedStopOf's rule). */
const keyOf = (t: Pick<TradeSummary, 'asset_type' | 'symbol' | 'ticker'>): string =>
  t.asset_type === 'future' ? sipKeyOf(t.symbol) : sipKeyOf(t.ticker);

const toOpened = (e: Entry): TradeOpened => ({ accountTag: e.accountTag, symbol: e.symbol, side: e.side, time: e.time });

/**
 * The session's trades: opened in it, closed in it, and open at its close —
 * opened in or before it and still open, or closed after it. A run for a past
 * session (a catch-up, a re-run) so still counts SLV bought 11-20 and sold
 * 11-23 as open on 11-20; its part of that day is the session's own mark
 * when the run has one, else not known, never its later realized net.
 */
function tradesOf(session: string, rows: TradeSummary[]) {
  const opened = rows.filter((t) => t.session === session);
  const closed = rows.filter((t) => t.status === 'closed' && t.close_session === session);
  const counted = closed.filter((t) => !t.flags.includes('exercised'));
  const open = rows.filter((t) => t.session <= session
    && (t.status === 'open' || (t.status === 'closed' && t.close_session != null && t.close_session > session)));
  return { opened, closed, counted, open, closedSince: open.filter((t) => t.status === 'closed').length };
}

function aListOf(session: string, counted: TradeSummary[], open: TradeSummary[], marks: MtmNote[] | null | undefined): PostCloseAuto['a_list'] {
  const d = checklistDigest(session);
  const names = d ? d.sip.filter((r) => r.a_list).map((r) => r.ticker) : [];
  const note = !d ? `no daily checklist for ${session}` : !names.length ? 'no A-list names on the checklist' : null;
  const aKeys = new Set(names.map(sipKeyOf));
  const inA = (t: TradeSummary) => aKeys.has(keyOf(t));

  const aClosed = counted.filter(inA);
  const oClosed = counted.filter((t) => !inA(t));
  const a_list_net = round2(sum(aClosed.map((t) => t.net)));
  const others_net = round2(sum(oClosed.map((t) => t.net)));

  // The open trades' part of the day: opened today, its unrealized; carried in, its change since the last mark.
  const parts = new Map<string, number | null>();
  let openSplit: PostCloseAuto['a_list']['open'] = null;
  if (marks) {
    const split = { a_list_net: 0, others_net: 0, a_list_trades: 0, other_trades: 0, unknown: 0 };
    for (const t of open) {
      const m = marks.find((n) => n.trade_key === t.key);
      const part = !m ? null : t.session === session ? m.unrealized : m.change;
      parts.set(t.key, part);
      if (part == null) { split.unknown++; continue; }
      if (inA(t)) { split.a_list_net += part; split.a_list_trades++; } else { split.others_net += part; split.other_trades++; }
    }
    openSplit = { ...split, a_list_net: round2(split.a_list_net), others_net: round2(split.others_net) };
  }

  const groups = new Map<string, { ticker: string; a_list: boolean; net: number; trades: number; open: number | null; open_trades: number }>();
  const groupOf = (t: TradeSummary) => {
    const k = keyOf(t);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { ticker: t.asset_type === 'future' ? k : t.ticker, a_list: aKeys.has(k), net: 0, trades: 0, open: null, open_trades: 0 }));
    return g;
  };
  for (const t of counted) {
    const g = groupOf(t);
    g.net += t.net;
    g.trades++;
  }
  for (const t of open) {
    const g = groupOf(t);
    g.open_trades++;
    const part = parts.get(t.key);
    if (part != null) g.open = (g.open ?? 0) + part;
  }
  const by_name = [...groups.values()]
    .map((g) => ({ ...g, net: round2(g.net), open: g.open == null ? null : round2(g.open) }))
    .sort((x, y) => Number(y.a_list) - Number(x.a_list) || Math.abs(y.net + (y.open ?? 0)) - Math.abs(x.net + (x.open ?? 0)) || x.ticker.localeCompare(y.ticker));

  return {
    names, a_list_net, others_net, a_list_trades: aClosed.length, other_trades: oClosed.length,
    share_pct: shareOf(a_list_net, others_net),
    open: openSplit,
    share_with_open_pct: openSplit ? shareOf(a_list_net + openSplit.a_list_net, others_net + openSplit.others_net) : null,
    by_name,
    note,
  };
}

/**
 * Section H's automatic part for `session`. Every check reads `o.asOf`
 * (sessionAsOf: the run's clock until 17:20 ET on the session, then 17:20 ET
 * on it); `as_of` is the run's clock. `rows` are the session's trades when the
 * inbox step read them; `marks` the run's open-trade notes (null: a caught-up
 * session that isn't the latest, so the open part isn't known).
 */
export function computePostClose(session: string, o: { asOf: Date; now?: Date; rows?: TradeSummary[]; marks?: MtmNote[] | null }): PostCloseAuto {
  const as_of = (o.now ?? new Date()).toISOString();
  const rows = o.rows ?? listTrades({ from: session, to: session, limit: 2000 }, { marks: null }).trades;
  const t = tradesOf(session, rows);
  const notes: string[] = [];

  const r = buildDisciplineReport(null, o.asOf);
  const s = getAllSettings();
  const peak = readPeak(session);
  const day = readDayPnl(session);
  const stopHit = alertFiredAt(`daily-loss-cap:${session}`);
  const g = r.day.giveback;
  // The monitor records the day's row from its first confirmed reading: none means it wasn't reading in session.
  const measured = day != null || stopHit != null || g.hitAt != null;
  // The giveback is read off that row's realized readings alone (a day recorded on the NAV basis, before
  // 2026-11-27, has none): the daily stop's alert (which fired on days before peak tracking began,
  // 2026-11-23) says the stop was measured, never that the giveback was.
  const gbMeasured = peak != null || g.hitAt != null;

  const cap = s.dailyLossCap;
  const stopAfter = r.day.entriesAfterStop.map(toOpened);
  if (cap != null && !measured) notes.push(`daily stop not measured: no P&L readings for ${session}`);
  const max_loss: PostCloseAuto['max_loss'] = {
    cap, hit_at: stopHit, day_pnl: day?.pnl ?? null, day_pnl_at: day?.at ?? null, day_basis: day?.basis ?? null, measured, entries_after: stopAfter,
    followed: cap == null || !measured ? null : stopAfter.length === 0,
  };

  const gbAfter = r.day.entriesAfterGiveback.map(toOpened);
  if (g.pct != null && !gbMeasured) notes.push(`giveback not measured: no realized P&L readings for ${session}`);
  const giveback: PostCloseAuto['giveback'] = {
    pct: g.pct, min_peak: g.minPeak, peak: g.peak, peak_at: g.peakAt, last: g.last, given_back_pct: g.givenBackPct, armed: g.armed,
    hit_at: g.hitAt, measured: gbMeasured, entries_after: gbAfter,
    followed: g.pct == null || !gbMeasured ? null : gbAfter.length === 0,
  };

  const tt = r.day.trades;
  const max_trades: PostCloseAuto['max_trades'] = {
    max: tt.max, count: tt.count, alert_at: alertFiredAt(`max-trades:${session}`), trades: tt.trades,
    followed: tt.max == null ? null : tt.count <= tt.max,
  };

  const calls = [max_loss.followed, giveback.followed, max_trades.followed];
  const rules_followed = calls.includes(false) ? false : calls.some((c) => c === true) ? true : null;

  return {
    v: 1,
    session,
    as_of,
    trades: {
      opened: t.opened.length, closed: t.closed.length, open_now: t.open.length, closed_since: t.closedSince,
      net_closed: round2(sum(t.counted.map((x) => x.net))), exercised_left_out: t.closed.length - t.counted.length,
    },
    a_list: aListOf(session, t.counted, t.open, o.marks),
    max_loss,
    giveback,
    max_trades,
    rules_followed,
    notes,
  };
}

/**
 * Store it on the session's daily checklist, locked or not: only
 * review_auto_json changes (never updated_at, the lock or a trader's column,
 * so the hand-off's checks are unaffected). An open checklist reloads on the
 * checklist's own WS message.
 */
export function writePostClose(session: string, auto: PostCloseAuto): { written: boolean; sessionId: number | null } {
  const db = getDb();
  const row = db.prepare(`SELECT id, kind, session_date FROM checklist_sessions WHERE kind = 'daily' AND session_date = ?`).get(session) as
    { id: number; kind: 'daily'; session_date: string } | undefined;
  if (!row) return { written: false, sessionId: null };
  db.prepare('UPDATE checklist_sessions SET review_auto_json = ? WHERE id = ?').run(JSON.stringify(auto), row.id);
  broadcastChecklist(row, 'refreshed');
  return { written: true, sessionId: row.id };
}
