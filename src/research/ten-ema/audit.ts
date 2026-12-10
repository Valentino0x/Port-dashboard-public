/**
 * --mode audit: a hand check of the harness against real charts. 20 family
 * trades (first touch, eligible) drawn at random from a DEVELOPMENT-split
 * run (seeded; spread over the timeframes it has), each drawn on its own
 * timeframe from before its streak to its exit, with the entry, the exit and
 * the close-through bar marked and the limit, stop, entry and exit prices as
 * lines, and a table of every number to compare with TradingView or
 * TradeStation: the bar times in ET, E(t−1) and the limit on the tick grid,
 * ATR14(t−1) and the stop, the close-through bar's close against the EMA it
 * crossed, R gross / costs / net. One self-contained HTML page. Read-only;
 * never run on the evaluation split (it refuses any run but dev).
 */
import type Database from 'better-sqlite3';
import { contractOf, emaOf, isIntraday, roundToGrid, SPEC, tickAt, TIMEFRAMES, timeframeBars, wilderAtr, type Timeframe } from '../../strategies/ten-ema';
import { etWallOf } from '../../util/et-wall';
import type { CalibrationSource } from './calibrate';
import { barTimeStr, fnv1a32 } from './controls';
import { tradeChartSvg, type TradeMark } from './report/charts';
import { truncatedSource } from './run';

export interface AuditTrade {
  id: number;
  table: 'rt_trades' | 'rt_futures_trades';
  pool: string;
  symbol: string;
  tf: Timeframe;
  side: 'long' | 'short';
  sample: string;
  decision: string | null;
  entryTime: string;
  exitTime: string | null;
  limit: number;
  entryPx: number;
  stopPx: number;
  exitPx: number;
  risk: number;
  exitReason: string;
  rGross: number;
  costR: number;
  rNet: number;
  mfeR: number;
  maeR: number;
  bars: number;
  streak: number;
  ordinal: number;
  tsf: number;
  htf3: number | null;
  quiet: number | null;
  rsPct: number | null;
  themeLeader: number | null;
  dv20: number | null;
}

/** 20 family trades of a dev run, seeded, spread over its timeframes, preferring different symbols. */
export function drawAudit(db: Database.Database, runId: number, n = 20, seed = 'ten-ema-audit-1'): AuditTrade[] {
  const run = db.prepare('SELECT mode FROM rt_runs WHERE id = ?').get(runId) as { mode: string } | undefined;
  if (!run) throw new Error(`no run ${runId}`);
  if (run.mode !== 'dev') throw new Error(`the audit draws from the development split only: run ${runId} is ${run.mode}`);
  const all: AuditTrade[] = [];
  for (const table of ['rt_trades', 'rt_futures_trades'] as const) {
    for (const r of db.prepare(`SELECT * FROM ${table} WHERE run_id = ? AND set_name = 'primary' AND ordinal = 1 AND elig = 1`).all(runId) as Record<string, unknown>[]) {
      all.push({
        id: r.id as number, table, pool: String(r.pool), symbol: String(r.symbol), tf: r.tf as Timeframe, side: r.side as 'long' | 'short',
        sample: String(r.sample), decision: (r.decision as string | null) ?? null, entryTime: String(r.entry_time), exitTime: (r.exit_time as string | null) ?? null,
        limit: r.limit_px as number, entryPx: r.entry_px as number, stopPx: r.stop_px as number, exitPx: r.exit_px as number, risk: r.risk as number,
        exitReason: String(r.exit_reason), rGross: r.r_gross as number, costR: r.cost_r as number, rNet: r.r_net as number,
        mfeR: r.mfe_r as number, maeR: r.mae_r as number, bars: r.bars as number, streak: r.streak as number, ordinal: r.ordinal as number,
        tsf: r.tsf as number, htf3: (r.htf3 as number | null) ?? null, quiet: (r.quiet as number | null) ?? null,
        rsPct: (r.rs_pct as number | null) ?? null, themeLeader: (r.theme_leader as number | null) ?? null, dv20: (r.dv20 as number | null) ?? null,
      });
    }
  }
  const prio = (t: AuditTrade) => fnv1a32(`${seed}|${t.table}|${t.id}`);
  const byTf = new Map<Timeframe, AuditTrade[]>();
  for (const tf of TIMEFRAMES) byTf.set(tf, all.filter((t) => t.tf === tf).sort((a, b) => prio(a) - prio(b) || a.id - b.id));
  const out: AuditTrade[] = [];
  const used = new Set<string>();
  // Round robin over the timeframes that have trades, a new symbol where one is left.
  while (out.length < n) {
    let took = false;
    for (const tf of TIMEFRAMES) {
      if (out.length >= n) break;
      const list = byTf.get(tf)!;
      if (!list.length) continue;
      const i = Math.max(0, list.findIndex((t) => !used.has(t.symbol)));
      const [t] = list.splice(i, 1);
      used.add(t.symbol);
      out.push(t);
      took = true;
    }
    if (!took) break;
  }
  return out;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const px = (x: number | null | undefined, d = 4) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(d).replace(/0+$/, '').replace(/\.$/, ''));
const r2 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(2));
/** An instant as ET wall time (intraday), a date or period as stored (D and up). */
const et = (time: string | null) => (time && /T\d\d:\d\d/.test(time) ? `${etWallOf(Date.parse(time)).replace('T', ' ')} ET` : time ?? '—');

export interface AuditCard { trade: AuditTrade; svg: string | null; checks: Record<string, string>; note: string | null }

/**
 * Rebuild each trade's series from the (cleaned, read-only) source and draw
 * it, through the run's as-of date only (`asOf`, rt_runs.as_of): a capped dev
 * run's charts never show a bar after its cap.
 */
export function auditCards(trades: AuditTrade[], full: CalibrationSource, asOf: string | null = null): AuditCard[] {
  const source = asOf ? truncatedSource(full, asOf) : full;
  const kinds = new Map(source.symbols().map((s) => [s.symbol, s]));
  return trades.map((t) => {
    const s = kinds.get(t.symbol);
    if (!s) return { trade: t, svg: null, checks: {}, note: 'the symbol is not in the source any more' };
    const bars = timeframeBars(t.tf, { daily: source.daily(t.symbol), m15: isIntraday(t.tf) || t.tf === 'D' ? source.m15(t.symbol) : [], kind: s.kind });
    const i = bars.findIndex((b) => barTimeStr(b) === t.entryTime);
    const j = t.exitTime ? bars.findIndex((b) => barTimeStr(b) === t.exitTime) : -1;
    if (i < 1) return { trade: t, svg: null, checks: {}, note: 'the entry bar is not in the rebuilt series (the store changed since the run?)' };
    const ema = emaOf(bars.map((b) => b.close));
    const atr = wilderAtr(bars);
    const ins = s.kind === 'future' ? { tick: contractOf(t.symbol, s.kind)?.tick ?? SPEC.ticks.stock, tickBps: undefined } : { tick: SPEC.ticks.stock, tickBps: SPEC.priceModes.research.stockTickBps };
    const tick = tickAt(ins.tick, ins.tickBps, ema[i - 1]);
    const ct = t.exitReason === 'close-through' && j >= 0 ? (isIntraday(t.tf) ? j - 1 : j) : -1;
    const checks: Record<string, string> = {
      'entry bar (ET)': et(t.entryTime),
      'E(t−1), the limit before rounding': px(ema[i - 1], 6),
      [`limit on the ${ins.tickBps ? `${ins.tickBps} bp` : tick} grid`]: `${px(t.limit, 6)} (rebuilt ${px(roundToGrid(ema[i - 1], tick, ins.tickBps, t.side), 6)})`,
      'ATR14(t−1)': px(atr[i - 1], 6),
      'stop (limit ∓ 1 ATR on the grid)': px(t.stopPx, 6),
      '1R a unit': px(t.risk, 6),
      'fill': `${px(t.entryPx, 6)}${t.entryPx !== t.limit ? ' (at the open: it opened through the limit)' : ''}`,
      'exit bar (ET)': et(t.exitTime),
      'exit': `${px(t.exitPx, 6)} (${t.exitReason})`,
    };
    if (ct >= 1) checks['close-through bar: close vs E(j−1)'] = `${px(bars[ct].close, 6)} vs ${px(ema[ct - 1], 6)} (${et(barTimeStr(bars[ct]))})`;
    const marks: TradeMark[] = [{ index: i, label: 'entry', kind: 'entry' }];
    if (j >= 0) marks.push({ index: j, label: 'exit', kind: 'exit' });
    if (ct >= 0 && ct !== j) marks.push({ index: ct, label: 'close-through', kind: 'event' });
    const from = Math.max(0, i - t.streak - 15);
    const end = j >= 0 ? j : i + t.bars;
    const to = Math.min(bars.length - 1, Math.min(end, from + 220) + 5);
    const svg = tradeChartSvg({
      bars, ema, from, to, tf: t.tf, width: 1000, height: 430,
      title: `${t.symbol} ${t.tf} ${t.side}, ${et(t.entryTime)} to ${et(t.exitTime)}`,
      marks,
      levels: [
        { price: t.limit, label: 'limit', color: '#111827' },
        { price: t.stopPx, label: 'stop', color: '#dc2626' },
        { price: t.exitPx, label: 'exit', color: '#2563eb' },
      ],
    });
    return { trade: t, svg, checks, note: end > from + 220 ? 'a long hold: the chart stops 220 bars after its start' : null };
  });
}

export function auditHtml(cards: AuditCard[], meta: { runId: number; seed: string; specHash: string; codeHash: string }): string {
  const head = ['#', 'Symbol', 'TF', 'Side', 'Entry (ET)', 'Limit', 'Fill', 'Stop', 'Exit (ET)', 'Exit', 'Reason', 'Bars', 'R gross', 'Costs R', 'R net', 'MFE R', 'MAE R', 'Streak', 'Ordinal', 'Touches', 'HTF 3', 'Quiet', 'RS pct', 'Theme', '$ vol/day'];
  const rows = cards.map((c, k) => {
    const t = c.trade;
    return [String(k + 1), t.symbol, t.tf, t.side, et(t.entryTime), px(t.limit), px(t.entryPx), px(t.stopPx), et(t.exitTime), px(t.exitPx), t.exitReason, String(t.bars),
      r2(t.rGross), r2(t.costR), r2(t.rNet), r2(t.mfeR), r2(t.maeR), String(t.streak), String(t.ordinal), String(t.tsf),
      t.htf3 === null ? '—' : t.htf3 ? 'pass' : 'fail', t.quiet === null ? '—' : t.quiet ? 'pass' : 'fail', t.rsPct === null ? '—' : t.rsPct.toFixed(0),
      t.themeLeader === null ? '—' : t.themeLeader ? 'yes' : 'no', t.dv20 === null ? '—' : `$${(t.dv20 / 1e6).toFixed(0)}M`];
  });
  const table = `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  const sections = cards.map((c, k) => `<section><h2>#${k + 1} ${esc(c.trade.symbol)} ${esc(c.trade.tf)} ${esc(c.trade.side)}</h2>
${c.svg ?? `<p class="warn">${esc(c.note ?? 'no chart')}</p>`}
${c.svg && c.note ? `<p class="warn">${esc(c.note)}</p>` : ''}
<dl>${Object.entries(c.checks).map(([k2, v]) => `<dt>${esc(k2)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></section>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>10 EMA audit</title><style>
body { font-family: 'Segoe UI', Arial, sans-serif; color: #111827; background: #fff; margin: 16px; font-size: 13px; }
table { border-collapse: collapse; font-size: 11px; margin: 8px 0 20px; } th, td { border-bottom: 1px solid #e5e7eb; padding: 2px 5px; text-align: left; white-space: nowrap; } th { background: #f3f4f6; }
section { margin: 18px 0 28px; } svg { max-width: 100%; height: auto; } dl { display: grid; grid-template-columns: max-content auto; gap: 2px 14px; } dt { color: #4b5563; } .warn { color: #b45309; }
.wrap { overflow-x: auto; }
</style></head><body>
<h1>10 EMA strat: audit of ${cards.length} trades (development split)</h1>
<p>Run ${meta.runId}, seed <code>${esc(meta.seed)}</code>, specHash <code>${esc(meta.specHash)}</code>, codeHash <code>${esc(meta.codeHash)}</code>. Drawn at random from the development split's first-touch, eligible trades, spread over the timeframes; never from the evaluation split. Compare each with TradingView or TradeStation: the 10 EMA is an XAverage seeded with the first close of the series as the store holds it (so the earliest bars of a long history can differ by a hair from a chart that starts elsewhere); intraday bars are the regular session, 60m and 4-hour anchored at 9:30 ET; times are ET.</p>
<div class="wrap">${table}</div>
${sections}
</body></html>`;
}
