/**
 * Write the report: <out>/Ten EMA Strat Study.md and .pdf side by side (the
 * .html beside them is the PDF's source), the charts as SVG under charts/,
 * and trades.csv (the family trades: first touch, eligible, with every flag
 * and the matched random entry). The PDF comes from Electron through
 * src/util/render-pages.ts runElectronJobs, as Daily Five's does. The number
 * check (check.ts) runs before anything is written: a report with a number
 * the results don't hold is refused.
 */
import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { dailyBars, emaOf, type TenEmaBar } from '../../../strategies/ten-ema';
import { runElectronJobs } from '../../../util/render-pages';
import type { CalibrationSource } from '../calibrate';
import { barHolding } from '../owner-trades';
import type { StudyResults } from '../results';
import { truncatedSource } from '../run';
import { blocksText } from './blocks';
import { curveSvg, tradeChartSvg, type TradeMark } from './charts';
import { checkReport, reportFacts, type NumberCheck } from './check';
import { blocksToHtml } from './html';
import { blocksToMarkdown, reportBlocks, type ReportCharts } from './markdown';

export const REPORT_NAME = 'Ten EMA Strat Study';

const TF_NAME: Record<string, string> = { '15m': '15-minute', '60m': '60-minute', '240m': '4-hour', D: 'Daily', W: 'Weekly', M: 'Monthly', Q: 'Quarterly' };

/** The example trades and the owner's trades as daily charts (needs the bar source). */
export function buildCharts(r: StudyResults, db: Database.Database | null, source: CalibrationSource | null): ReportCharts {
  const curves = new Map<string, string>();
  for (const tf of ['15m', '60m', '240m', 'D', 'W', 'M', 'Q']) {
    const L = r.curves.find((c) => c.pool === 'stock' && c.tf === tf && c.side === 'long');
    const S = r.curves.find((c) => c.pool === 'stock' && c.tf === tf && c.side === 'short');
    if (!L && !S) continue;
    curves.set(`stock|${tf}`, curveSvg({
      title: `${TF_NAME[tf]}: cumulative R, primary rule`,
      lines: [{ label: 'long', color: '#16a34a', values: L?.values ?? [] }, { label: 'short', color: '#dc2626', values: S?.values ?? [] }],
    }));
  }
  const examples: ReportCharts['examples'] = [];
  const owner: ReportCharts['owner'] = [];
  if (!source) return { curves, examples, owner };
  // The example charts show nothing after the run's as-of date (a confirm or capped dev run never shows the holdout's bars).
  const asOfSource = r.run.asOf ? truncatedSource(source, r.run.asOf) : source;
  const memos = new Map<CalibrationSource, Map<string, TenEmaBar[]>>();
  const dailyOf = (src: CalibrationSource) => (sym: string) => {
    let m = memos.get(src);
    if (!m) memos.set(src, (m = new Map()));
    let d = m.get(sym);
    if (!d) { d = dailyBars(src.daily(sym)); m.set(sym, d); }
    return d;
  };
  const exampleDaily = dailyOf(asOfSource);
  // The owner's charts appear only in a holdout report, whose run reads every date.
  const daily = dailyOf(source);
  if (db) {
    for (const side of ['long', 'short'] as const) {
      const rows = db.prepare(`SELECT symbol, entry_time, exit_time, limit_px, stop_px, r_net, exit_reason FROM rt_trades
        WHERE run_id = ? AND pool = 'stock' AND tf = 'D' AND side = ? AND set_name = 'primary' AND elig = 1 AND ordinal = 1 AND htf3 = 1
        ${r.evidence ? "AND sample <> 'holdout'" : ''} ORDER BY r_net, id`).all(r.run.id, side) as { symbol: string; entry_time: string; exit_time: string; limit_px: number; stop_px: number; r_net: number; exit_reason: string }[];
      if (!rows.length) continue;
      const picks = [['worst', rows[0]], ['median', rows[Math.floor(rows.length / 2)]], ['best', rows[rows.length - 1]]] as const;
      for (const [which, t] of picks) {
        const bars = exampleDaily(t.symbol);
        const i = bars.findIndex((b) => b.time === t.entry_time);
        const j = bars.findIndex((b) => b.time === t.exit_time);
        if (i < 0 || j < 0) continue;
        const ema = emaOf(bars.map((b) => b.close));
        examples.push({
          name: `example-D-${side}-${which}`,
          svg: tradeChartSvg({
            bars, ema, from: i - 40, to: j + 8, tf: 'D', title: `${t.symbol} daily ${side}: the ${which} primary trade`,
            marks: [{ index: i, label: 'entry', kind: 'entry' }, { index: j, label: t.exit_reason, kind: 'exit' }],
            levels: [{ price: t.limit_px, label: 'limit', color: '#111827' }, { price: t.stop_px, label: 'stop', color: '#dc2626' }],
          }),
          caption: `Daily ${side}, the ${which} trade by R: ${t.symbol}, entered ${t.entry_time}, out ${t.exit_time} (${t.exit_reason})`,
        });
      }
    }
  }
  // The owner's trades are 2026 (the holdout's dates): their charts, which show the rule's exits, only in the holdout report.
  const shown = r.run.mode !== 'holdout' ? [] : (r.owner?.trades ?? []).filter((x, k, all) => x.trade.source === 'playbook' || all.filter((y) => y.trade.source === 'carried').indexOf(x) < 3);
  for (const [n, o] of shown.entries()) {
    const bars = daily(o.trade.symbol);
    if (!bars.length) continue;
    const i = barHolding(bars, Date.parse(o.trade.entryTime), o.trade.entryDate);
    if (i < 0) continue;
    const j = o.trade.exitDate ? barHolding(bars, o.trade.exitTime ? Date.parse(o.trade.exitTime) : NaN, o.trade.exitDate) : bars.length - 1;
    const d = o.byTf.find((x) => x.tf === 'D')?.closeThrough;
    const k = d ? bars.findIndex((b) => b.time === d.exitDate) : -1;
    const ema = emaOf(bars.map((b) => b.close));
    const marks: TradeMark[] = [{ index: i, label: 'your entry', kind: 'entry' }];
    if (j >= 0) marks.push({ index: j, label: 'your exit', kind: 'exit' });
    if (k >= 0 && k !== j) marks.push({ index: k, label: 'D close-through', kind: 'event' });
    owner.push({
      name: `owner-${n + 1}-${o.trade.traded.replace(/[^A-Za-z0-9]/g, '')}-${o.trade.entryDate}`,
      svg: tradeChartSvg({ bars, ema, from: i - 40, to: Math.max(i, j, k) + 10, tf: 'D', title: `${o.trade.traded} ${o.trade.side} (${o.trade.label}), daily`, marks }),
      caption: `${o.trade.traded} ${o.trade.side}, ${o.trade.label}: your entry ${o.trade.entryDate}, your exit ${o.trade.exitDate ?? 'open'}; the daily close-through ${d ? (d.stillOpen ? 'had not come yet' : `came ${d.exitDate}`) : 'could not be read'}`,
    });
  }
  return { curves, examples, owner };
}

const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The family trades (ordinal 1, eligible) with every flag and the matched random entry. Returns the row count. */
export function writeTradesCsv(db: Database.Database, runId: number, file: string): number {
  const cols = ['pool', 'symbol', 'tf', 'side', 'sample', 'decision', 'entry_date', 'entry_time', 'exit_date', 'exit_time', 'limit_px', 'entry_px', 'exit_px', 'stop_px',
    'r_net', 'r_gross', 'cost_r', 'mfe_r', 'mae_r', 'bars', 'exit_reason', 'gap', 'streak', 'ordinal', 'tsf', 'htf3', 'htf1', 'quiet', 'pullback_bars',
    'rs_pct', 'rs_leader', 'theme_leader', 'baskets', 'spy200', 'atr_decile', 'dv20', 'close_px', 'elig', 'elig20', 'elig_noguard', 'points', 'pnl_usd'];
  // The matched control: the first draw of the best tier.
  const c2Cols = ['c2_tier', 'c2_symbol', 'c2_entry_time', 'c2_r_net', 'c2_ema_dist'];
  const fd = fs.openSync(file, 'w');
  let n = 0;
  try {
    fs.writeSync(fd, `${[...cols, ...c2Cols].join(',')}\n`);
    for (const [table, tbl] of [['rt_trades', 'trades'], ['rt_futures_trades', 'futures']] as const) {
      const it = db.prepare(`SELECT ${cols.map((c) => `t.${c}`).join(', ')}, c.tier AS c2_tier, c.symbol AS c2_symbol, c.entry_time AS c2_entry_time, c.r_net AS c2_r_net, c.ema_dist AS c2_ema_dist
        FROM ${table} t LEFT JOIN rt_c2 c ON c.run_id = t.run_id AND c.tbl = ? AND c.trade_id = t.id AND c.slot = 0
          AND c.tier = (SELECT MIN(x.tier) FROM rt_c2 x WHERE x.run_id = t.run_id AND x.tbl = c.tbl AND x.trade_id = t.id)
        WHERE t.run_id = ? AND t.set_name = 'primary' AND t.ordinal = 1 AND t.elig = 1 ORDER BY t.pool, t.tf, t.side, t.entry_date, t.symbol`).iterate(tbl, runId) as Iterable<Record<string, unknown>>;
      let buf: string[] = [];
      for (const r of it) {
        buf.push([...cols, ...c2Cols].map((c) => csvCell(r[c])).join(','));
        n++;
        if (buf.length >= 5000) { fs.writeSync(fd, `${buf.join('\n')}\n`); buf = []; }
      }
      if (buf.length) fs.writeSync(fd, `${buf.join('\n')}\n`);
    }
  } finally {
    fs.closeSync(fd);
  }
  return n;
}

export interface WrittenReport { dir: string; md: string; html: string; pdf: string | null; csv: string | null; csvRows: number; check: NumberCheck; pdfError: string | null }

export async function writeReport(r: StudyResults, opts: { outDir: string; db?: Database.Database | null; source?: CalibrationSource | null; pdf?: boolean; csv?: boolean }): Promise<WrittenReport> {
  const charts = buildCharts(r, opts.db ?? null, opts.source ?? null);
  const blocks = reportBlocks(r, charts);
  const check = checkReport(blocksText(blocks), reportFacts(r));
  if (check.unsupported.length) throw new Error(`number check: the report quotes numbers the results don't hold: ${check.unsupported.slice(0, 20).map((x, i) => `${x} (in "${check.context[i]}")`).join('; ')}`);
  fs.mkdirSync(path.join(opts.outDir, 'charts'), { recursive: true });
  for (const b of blocks) if (b.kind === 'chart') fs.writeFileSync(path.join(opts.outDir, 'charts', `${b.name}.svg`), b.svg, 'utf8');
  const md = path.join(opts.outDir, `${REPORT_NAME}.md`);
  fs.writeFileSync(md, blocksToMarkdown(blocks, 'charts'), 'utf8');
  const html = path.join(opts.outDir, `${REPORT_NAME}.html`);
  fs.writeFileSync(html, blocksToHtml(blocks, REPORT_NAME), 'utf8');
  let csv: string | null = null;
  let csvRows = 0;
  if (opts.csv !== false && opts.db) {
    csv = path.join(opts.outDir, 'trades.csv');
    csvRows = writeTradesCsv(opts.db, r.run.id, csv);
  }
  let pdf: string | null = null;
  let pdfError: string | null = null;
  if (opts.pdf !== false) {
    const file = path.join(opts.outDir, `${REPORT_NAME}.pdf`);
    const footer = `<div style="width:100%;font-family:'Segoe UI',Arial,sans-serif;font-size:7.5px;color:#6b7280;padding:0 0.5in;display:flex;justify-content:space-between;"><span>${REPORT_NAME} · run ${r.run.id} (${r.run.mode}) · spec ${r.run.specHash.slice(0, 12)} · code ${r.run.codeHash.slice(0, 12)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
    try {
      const res = await runElectronJobs([{ html, pdf: { path: file, footer } }], 300_000);
      if (res[0]?.ok) pdf = file; else pdfError = res[0]?.error ?? 'the renderer failed';
    } catch (e) {
      pdfError = (e as Error).message;
    } finally {
      try { fs.rmSync(path.join(opts.outDir, 'jobs.json'), { force: true }); } catch { /* left */ }
    }
  }
  return { dir: opts.outDir, md, html, pdf, csv, csvRows, check, pdfError };
}
