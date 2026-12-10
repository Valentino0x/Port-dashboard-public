/**
 * Playbook Phase 3 (amendment C2): an entry's first draft from what was known
 * that morning. Big Picture from the session's daily checklist, Intraday
 * Fundamentals from its Stocks in Play row for the ticker, and the two TA
 * sections from the daily chart facts trip-context computes at the prior
 * close (chartAt, the same reading the Edge view slices). Deterministic text,
 * so a test pins it; the trader edits it from there. Reads only: the
 * checklist tables (src/checklist/read.ts) and idea_bars. Journaling only.
 */
import { checklistDigest, sipKeyOf } from '../checklist/read';
import { asOfText } from '../checklist/readings';
import { REGIME_ITEM_KEY, type Bias, type ChecklistDigest, type SipDigestRow } from '../checklist/types';
import { getBars } from '../db/ideas';
import { biasOf, chartAt, prepSeries, type TripChart } from '../db/trip-context';
import { barsSymbolFor, optionTerms } from '../tax/instruments';
import { etClock, etDateOf } from '../util/market-hours';
import { fmtPrice, type Trade } from './trade-types';

export interface EntryPrefill { big_picture?: string; intraday_fundamentals?: string; ta_long?: string; ta_short?: string }

const MINUS = '−';
const signed = (n: number, dp = 1) => {
  const r = Number(n.toFixed(dp));
  return `${r > 0 ? '+' : r < 0 ? MINUS : ''}${Math.abs(r).toFixed(dp)}`;
};
const BIAS_TEXT: Record<Bias, string> = { risk_on: 'risk on', neutral: 'neutral', risk_off: 'risk off' };
/** A typed answer kept on one bullet line. */
const oneLine = (s: string) => s.trim().replace(/\s*\n+\s*/g, ' ');

/**
 * A digest line ('label: value') that only says a value is missing. Readings
 * stored before 2026-11-23 carried these as lines ('/ES: TradeStation not
 * signed in'); the sources now put them in notes or fail as an AutoError, but
 * a locked session keeps what it had, and they are never Big Picture text.
 */
const NO_DATA = /^(?:TradeStation not signed in|no quote|no stored bars|no settle|no last price or settle|no overnight bars or session range|no tracked stocks with bars|NYSE advance\/decline not stored|not stored yet|futures quotes failed: .*)$/;
const isData = (line: string) => {
  const at = line.indexOf(': ');
  return !NO_DATA.test(at < 0 ? line : line.slice(at + 2));
};

/**
 * `*From the morning checklist, 2026-11-23* · regime **range** · bias **risk off** 3/5`,
 * then a bullet per section-A item with a reading or an answer (in template
 * order; the regime is in the header), then the game plan. Null when the
 * session holds none of it. A reading's notes and errors never appear: the
 * digest carries only a reading's lines (an AutoError has none). Each
 * reading keeps its as-of after its lines, '(11-20 close)', '(08:48 ET)' or
 * '(11-20 16:59 ET, stale)', so Friday's closes never read as that morning's.
 */
export function bigPictureMarkdown(d: ChecklistDigest): string | null {
  const head = [`*From the morning checklist, ${d.session_date}*`];
  if (d.regime) head.push(`regime **${d.regime}**`);
  if (d.user_bias) head.push(`bias **${BIAS_TEXT[d.user_bias]}**${d.user_conviction != null ? ` ${d.user_conviction}/5` : ''}`);
  const bullets: string[] = [];
  for (const i of d.items) {
    if (i.section !== 'A' || i.item_key === REGIME_ITEM_KEY) continue;
    const data = i.lines.filter(isData);
    const when = data.length && i.as_of ? ` (${asOfText(i.as_of, d.session_date)}${i.stale ? ', stale' : ''})` : '';
    const text = [data.length ? `${data.join('; ')}${when}` : '', i.user_value ? oneLine(i.user_value) : ''].filter(Boolean).join(' · ');
    if (text) bullets.push(`- **${i.label}:** ${text}`);
  }
  const plan = d.game_plan?.trim() ? d.game_plan.trim() : null;
  if (!bullets.length && !plan && !d.regime && !d.user_bias) return null;
  const out = [head.join(' · ')];
  if (bullets.length) out.push('', ...bullets);
  if (plan) out.push('', `**Game plan:** ${plan}`);
  return out.join('\n');
}

/** `*In play on the 2026-11-23 checklist* · **NVDA** long · A-list`, then one bullet per part that is filled in. */
export function inPlayMarkdown(d: ChecklistDigest, row: SipDigestRow): string {
  const head = [`*In play on the ${d.session_date} checklist*`, `**${row.ticker}**${row.direction ? ` ${row.direction}` : ''}`];
  if (row.a_list) head.push('A-list');
  const bullets: string[] = [];
  if (row.catalyst) bullets.push(`- Catalyst: ${row.catalyst}${row.catalyst_kind ? ` (${row.catalyst_kind})` : ''}`);
  const tape = [row.gap_pct != null ? `Gap ${signed(row.gap_pct)}%` : null, row.rvol != null ? `RVOL ${row.rvol.toFixed(1)}` : null].filter(Boolean);
  if (tape.length) bullets.push(`- ${tape.join(' · ')}`);
  if (row.levels) {
    const lv = ([['PDH', row.levels.pdh], ['PDL', row.levels.pdl], ['PDC', row.levels.pdc], ['PMH', row.levels.pmh], ['PML', row.levels.pml]] as const)
      .filter(([, v]) => v != null).map(([k, v]) => `${k} ${fmtPrice(v!)}`);
    if (lv.length) bullets.push(`- Levels: ${lv.join(' · ')}`);
  }
  const plan = [
    row.entry_plan ? `Plan: ${row.entry_plan}` : null,
    row.stop != null ? `stop ${fmtPrice(row.stop)}` : null,
    row.targets.length ? `targets ${row.targets.map(fmtPrice).join(', ')}` : null,
    row.size ? `size ${row.size}` : null,
  ].filter(Boolean);
  if (plan.length) bullets.push(`- ${plan.join(' · ')}`);
  if (row.invalidation) bullets.push(`- Invalidation: ${row.invalidation}`);
  if (row.resembles) bullets.push(`- Resembles: ${row.resembles}`);
  return [head.join(' · '), ...(bullets.length ? ['', ...bullets] : [])].join('\n');
}

/** The daily chart facts as two sections: the trend, then the entry-day readings (each left out when null). */
export function taMarkdown(chart: TripChart): { ta_long: string; ta_short: string | null } {
  const rel = chart.withTrend === 'with' ? ', with the trade' : chart.withTrend === 'against' ? ', against the trade' : '';
  const ta_long = `*Computed from the daily chart at the ${chart.session} close*\n\nTrend **${chart.trend}** (close vs the 50- and 200-day)${rel}.`;
  const parts = [
    chart.extensionAtr != null ? `10 EMA distance ${signed(chart.extensionAtr)} ATR` : null,
    chart.gapPct != null ? `gap ${signed(chart.gapPct)}%` : null,
    chart.rsVsSpy != null ? `20-day RS vs SPY ${signed(chart.rsVsSpy)} pts` : null,
    chart.nearExtreme ? 'at the 20-day extreme' : null,
    chart.pattern ? `pattern: ${chart.pattern}` : null,
  ].filter(Boolean);
  return { ta_long, ta_short: parts.length ? parts.join(' · ') : null };
}

/** TradeStation option roots that drop the share-class dot the stock keeps (as src/playbook/chart.ts charts them). */
const SHARE_CLASS: Record<string, string> = { BRKB: 'BRK.B', BRKA: 'BRK.A', BFB: 'BF.B', BFA: 'BF.A' };

/** The daily bars a trade is read on: the stock, or an option's underlying; null for futures (as trip-context). */
function barsSymbolOf(t: Pick<Trade, 'asset_type' | 'symbol'>): string | null {
  if (t.asset_type === 'equity') return t.symbol;
  if (t.asset_type !== 'option') return null;
  const terms = optionTerms(t.symbol);
  if (!terms) return null;
  const sym = barsSymbolFor(terms.underlying).symbol;
  return SHARE_CLASS[sym] ?? sym;
}

/** The chart at the last close before the trade opened, as trip-context reads it; null for futures or fewer than 50 bars. */
export function chartForTrade(t: Pick<Trade, 'asset_type' | 'symbol' | 'direction' | 'opened_at'>): TripChart | null {
  const u = barsSymbolOf(t);
  if (!u) return null;
  const bars = getBars(u, 450);
  if (bars.length < 50) return null;
  const spy = getBars('SPY', 450);
  const timed = t.opened_at.includes('T');
  const openDate = (timed ? etDateOf(t.opened_at) : null) ?? t.opened_at.slice(0, 10);
  const minutes = timed ? etClock(new Date(t.opened_at)).minutes : null;
  return chartAt(prepSeries(bars), spy.length >= 50 ? prepSeries(spy) : null, openDate, minutes, biasOf(t.symbol, t.asset_type, t.direction));
}

/** The session's checklist row for a ticker (futures by family), as the planned stop matches it, whatever its direction. */
const rowFor = (d: ChecklistDigest, key: string) => d.sip.find((r) => sipKeyOf(r.ticker) === key) ?? null;

/** Promote, link: Big Picture, Intraday Fundamentals and TA for a trade; a section with nothing to say is left out. */
export function prefillForTrade(t: Trade): EntryPrefill {
  const out: EntryPrefill = {};
  const d = checklistDigest(t.session);
  if (d) {
    const big = bigPictureMarkdown(d);
    if (big) out.big_picture = big;
    const row = rowFor(d, t.asset_type === 'future' ? sipKeyOf(t.symbol) : sipKeyOf(t.ticker));
    if (row) out.intraday_fundamentals = inPlayMarkdown(d, row);
  }
  const chart = chartForTrade(t);
  if (chart) {
    const ta = taMarkdown(chart);
    out.ta_long = ta.ta_long;
    if (ta.ta_short) out.ta_short = ta.ta_short;
  }
  return out;
}

/** A new entry with a session date: Big Picture from that session, Intraday Fundamentals when `symbol` is in play. */
export function prefillForEntry(sessionDate: string | null, symbol: string | null): EntryPrefill {
  if (!sessionDate) return {};
  const d = checklistDigest(sessionDate);
  if (!d) return {};
  const out: EntryPrefill = {};
  const big = bigPictureMarkdown(d);
  if (big) out.big_picture = big;
  const row = symbol ? rowFor(d, sipKeyOf(symbol)) : null;
  if (row) out.intraday_fundamentals = inPlayMarkdown(d, row);
  return out;
}
