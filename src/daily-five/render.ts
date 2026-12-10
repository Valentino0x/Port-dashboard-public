/**
 * Files for a Daily Five list, in memos/<date>/daily-five/:
 *   card.png               1080×1350 summary card (the thread's first image; fits Instagram/LinkedIn too)
 *   chart-<n>-<SYM>.png    1200×675 chart per name (one per thread post)
 *   <date> Daily Five.pdf  Letter one-pager
 *   substack.md / .html    newsletter text (Substack has no posting API — paste it)
 *   thread.md              the thread as it stands
 * HTML is built here; Electron (electron/render-pages.cjs, a separate process
 * under the system's Electron binary — the backend itself is plain Node;
 * src/util/render-pages.ts runs it) turns it into PNG / PDF. Everything is
 * rebuilt from the DB record, so a missing folder (another computer, a
 * cleanup) just means "render again".
 */
import fs from 'fs';
import path from 'path';
import { MEMO_DIR } from '../ideas/scanner';
import { runElectronJobs, type RenderJob } from '../util/render-pages';
import { barsAsOf } from './facts';
import { chartSpecFor, DARK, fmtLevel, LIGHT, renderChartSvg } from './chart';
import { orderType } from './select';
import { CARD_FILE, chartFile, DISCLAIMER, eventsLine, longDate, pickLabel, planLine } from './write';
import { DailyFiveContent, DailyFiveFacts, Pick, ThreadPost } from './types';

/** Card chart height by row count, so five rows fit 1350px with the header and footer. */
const CARD_CHART_H: Record<number, number> = { 3: 240, 4: 186, 5: 148 };

export function listDir(date: string): string {
  return path.join(MEMO_DIR, date, 'daily-five');
}
export const pdfName = (date: string) => `${date} Daily Five.pdf`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c));
const signed = (v: number | null, unit = '%') => (v === null ? '—' : `${v > 0 ? '+' : ''}${v}${unit}`);
const tone = (v: number | null) => (v === null || v === 0 ? 'flat' : v > 0 ? 'up' : 'down');

function dirClass(p: Pick): 'long' | 'short' | 'mover' {
  if (p.setup) return p.setup.direction;
  return 'mover';
}

const FONT = "'Segoe UI', 'Inter', system-ui, sans-serif";
const MONO = "'Cascadia Mono', 'Consolas', ui-monospace, monospace";

// ── Image card ───────────────────────────────────────────────────────────────

function cardRight(p: Pick): string {
  if (p.setup) {
    const s = p.setup.plan;
    return `<div class="lv"><span>${orderType(p.setup.direction, p.setup.planKind)}</span><b>${fmtLevel(s.entry)}</b></div>
      <div class="lv stop"><span>Stop</span><b>${fmtLevel(s.stop)}</b></div>
      <div class="lv tgt"><span>Target</span><b>${fmtLevel(s.target)}</b></div>
      <div class="sub">${s.riskReward !== null ? `${s.riskReward}R · ` : ''}close ${fmtLevel(p.stats.close)}</div>`;
  }
  const ev = (eventsLine(p, 3) ?? '').split(' · ').filter(Boolean).map((t) => `<div class="ev">${esc(t)}</div>`).join('');
  return `<div class="day ${tone(p.stats.chg1d)}">${signed(p.stats.chg1d)} <span>day</span></div>
    <div class="sub">vol ${p.stats.volVsAvg ?? '—'}× avg · 20d ${signed(p.stats.chg20d)}</div>${ev}`;
}

export function cardHtml(f: DailyFiveFacts, c: DailyFiveContent, charts: Map<string, string>, handle: string | null): string {
  const rows = f.picks.map((p) => `
    <div class="row">
      <div class="left">
        <div class="sym"><span class="rk">${p.rank}</span>$${esc(p.symbol)}</div>
        ${p.name ? `<div class="nm">${esc(p.name)}</div>` : ''}
        <div class="tag ${dirClass(p)}">${esc(pickLabel(p))}</div>
        ${p.held ? '<div class="held">I hold a position</div>' : ''}
      </div>
      <div class="chart">${charts.get(p.symbol) ?? ''}</div>
      <div class="right">${cardRight(p)}</div>
    </div>`).join('');
  const mkt = f.market.map((m) => `${m.symbol} <b class="${tone(m.chg1d)}">${signed(m.chg1d)}</b>`).join('&nbsp;&nbsp;·&nbsp;&nbsp;');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1080px;height:1350px;background:#0b1220;color:#e5e7eb;font-family:${FONT};overflow:hidden}
.wrap{padding:48px 56px 34px;height:1350px;display:flex;flex-direction:column}
.top{display:flex;justify-content:space-between;align-items:baseline}
.brand{font-size:24px;letter-spacing:.34em;font-weight:800;color:#60a5fa}
.date{font-size:22px;color:#8391a7;letter-spacing:.06em;font-weight:600}
h1{font-size:38px;line-height:1.16;font-weight:750;margin-top:14px;color:#f3f4f6;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.mkt{margin-top:12px;font-size:19px;color:#8391a7;font-family:${MONO}}
.mkt b{font-weight:600}
.up{color:#4ade80}.down{color:#f87171}.flat{color:#9ca3af}
.rows{margin-top:22px;flex:1;min-height:0;display:grid;grid-template-rows:repeat(${f.picks.length},minmax(0,1fr));gap:12px}
.row{min-height:0;overflow:hidden;display:grid;grid-template-columns:250px 1fr 236px;gap:18px;align-items:center;background:#111a2b;border:1px solid #1c2638;border-radius:16px;padding:12px 20px}
.sym{font-size:40px;font-weight:800;letter-spacing:.01em;white-space:nowrap}
.rk{font-size:18px;color:#60a5fa;font-weight:700;margin-right:10px;vertical-align:8px}
.nm{font-size:15px;color:#8391a7;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag{display:inline-block;font-size:14px;font-weight:650;padding:5px 11px;border-radius:999px;margin-top:9px;white-space:nowrap}
.tag.long{background:rgba(34,197,94,.14);color:#4ade80}
.tag.short{background:rgba(239,68,68,.14);color:#f87171}
.tag.mover{background:rgba(96,165,250,.14);color:#93c5fd}
.held{font-size:13px;color:#fbbf24;margin-top:7px;font-weight:600}
.chart{height:100%;display:flex;align-items:center;min-width:0}
.chart svg{display:block;border-radius:8px}
.right{font-family:${MONO};font-size:17px}
.lv{display:flex;justify-content:space-between;padding:2px 0;color:#e5e7eb}
.lv span{color:#8391a7}.lv.stop b{color:#f87171}.lv.tgt b{color:#4ade80}
.sub{color:#8391a7;font-size:14px;margin-top:6px}
.day{font-size:26px;font-weight:700}.day span{font-size:15px;color:#8391a7;font-weight:500}
.ev{font-family:${FONT};font-size:15px;color:#d1d5db;margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ev:before{content:'• ';color:#60a5fa}
.foot{display:flex;justify-content:space-between;font-size:16px;color:#6b7280;margin-top:18px}
</style></head><body><div class="wrap">
  <div class="top"><div class="brand">DAILY FIVE</div><div class="date">${esc(longDate(f.forDate).toUpperCase())} · ${f.forDate.slice(0, 4)}</div></div>
  <h1>${esc(c.headline)}</h1>
  <div class="mkt">${mkt}</div>
  <div class="rows">${rows}</div>
  <div class="foot"><span>${esc(DISCLAIMER)}</span><span>${handle ? `@${esc(handle)}` : ''}</span></div>
</div></body></html>`;
}

// ── Per-post chart image ─────────────────────────────────────────────────────

export function chartPageHtml(svg: string, w: number, h: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>*{margin:0;padding:0}html,body{width:${w}px;height:${h}px;overflow:hidden;background:#0b1220}svg{display:block}</style></head><body>${svg}</body></html>`;
}

function chartTitle(p: Pick, f: DailyFiveFacts): string {
  const tf = p.setup ? { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' }[p.setup.timeframe] : 'Daily';
  return `$${p.symbol} · ${tf} · ${pickLabel(p).replace(/^10 EMA tag · (Daily|Weekly|Monthly) · /, '10 EMA tag · ')} · ${longDate(f.date)} close`;
}

// ── PDF ──────────────────────────────────────────────────────────────────────

export function pdfHtml(f: DailyFiveFacts, c: DailyFiveContent, charts: Map<string, string>): string {
  const sections = f.picks.map((p, i) => {
    const line = p.setup ? planLine(p) : eventsLine(p);
    const st = p.stats;
    return `<section>
      <div class="ch">${charts.get(p.symbol) ?? ''}</div>
      <div class="tx">
        <div class="hd"><span class="rk">${p.rank}</span><b>$${esc(p.symbol)}</b>${p.name ? `<span class="nm">${esc(p.name)}</span>` : ''}</div>
        <div class="tag ${dirClass(p)}">${esc(pickLabel(p))}</div>
        ${line ? `<div class="pl">${esc(line)}</div>` : ''}
        <div class="st">Close ${fmtLevel(st.close)} · day ${signed(st.chg1d)} · 20d ${signed(st.chg20d)} · vs 50d ${signed(st.vsSma50)} · vol ${st.volVsAvg ?? '—'}×${p.earnings ? ` · reports ${esc(p.earnings.date)}` : ''}</div>
        <p>${esc(c.picks[i]?.paragraph ?? '')}</p>
        ${p.held ? '<div class="held">Disclosure: I hold a position.</div>' : ''}
      </div>
    </section>`;
  }).join('');
  const mkt = f.market.map((m) => `${m.symbol} ${fmtLevel(m.close)} (${signed(m.chg1d)})`).join(' · ');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:${FONT};color:#111827;font-size:9.4pt;line-height:1.38;-webkit-print-color-adjust:exact;print-color-adjust:exact}
header{border-bottom:2px solid #111827;padding-bottom:7px;margin-bottom:9px}
.top{display:flex;justify-content:space-between;align-items:baseline}
.brand{font-size:10pt;letter-spacing:.32em;font-weight:800;color:#2563eb}
.date{font-size:9.5pt;color:#4b5563;font-weight:600}
h1{font-size:17pt;line-height:1.2;margin-top:4px}
.intro{margin-top:4px;color:#374151}
.mkt{margin-top:3px;color:#6b7280;font-family:${MONO};font-size:8.4pt}
section{display:grid;grid-template-columns:3.15in 1fr;gap:12px;padding:7px 0;border-bottom:1px solid #e5e7eb;break-inside:avoid}
section:last-child{border-bottom:none}
.ch svg{display:block;width:3.15in;height:auto;border:1px solid #e5e7eb;border-radius:4px}
.hd{font-size:12pt}.hd b{font-weight:800}
.rk{color:#2563eb;font-weight:700;font-size:9pt;margin-right:6px}
.nm{color:#6b7280;font-size:8.6pt;margin-left:7px}
.tag{display:inline-block;font-size:7.6pt;font-weight:650;padding:1px 7px;border-radius:999px;margin-top:2px}
.tag.long{background:#dcfce7;color:#166534}.tag.short{background:#fee2e2;color:#991b1b}.tag.mover{background:#dbeafe;color:#1e40af}
.pl{font-family:${MONO};font-size:8.6pt;font-weight:600;margin-top:3px}
.st{font-family:${MONO};font-size:7.8pt;color:#4b5563;margin-top:2px}
p{margin-top:4px}
.held{margin-top:3px;font-size:8pt;color:#92400e;font-weight:600}
</style></head><body>
<header>
  <div class="top"><div class="brand">DAILY FIVE</div><div class="date">${esc(longDate(f.forDate))}, ${f.forDate.slice(0, 4)} · data through the ${esc(longDate(f.date))} close</div></div>
  <h1>${esc(c.headline)}</h1>
  <div class="intro">${esc(c.intro)}</div>
  ${mkt ? `<div class="mkt">${esc(mkt)}</div>` : ''}
</header>
${sections}
</body></html>`;
}

export function pdfFooter(f: DailyFiveFacts): string {
  return `<div style="width:100%;font-family:'Segoe UI',Arial,sans-serif;font-size:7.5px;color:#6b7280;padding:0 0.5in;display:flex;justify-content:space-between;">
    <span>Daily Five · ${esc(f.forDate)} · ${esc(DISCLAIMER)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

// ── Substack + thread text ───────────────────────────────────────────────────

export function substackMarkdown(f: DailyFiveFacts, c: DailyFiveContent): string {
  const out = [`# Daily Five — ${longDate(f.forDate)}, ${f.forDate.slice(0, 4)}: ${c.headline}`, '', c.intro, ''];
  if (f.market.length) out.push(`*Market: ${f.market.map((m) => `${m.symbol} ${fmtLevel(m.close)} (${signed(m.chg1d)})`).join(' · ')}*`, '');
  f.picks.forEach((p, i) => {
    out.push(`## ${p.rank}. $${p.symbol}${p.name ? ` — ${p.name}` : ''}`, '', `*${pickLabel(p)}*`, '');
    out.push(`![${p.symbol} chart](${chartFile(p)})`, '');
    const line = p.setup ? planLine(p) : eventsLine(p);
    if (line) out.push(`**${line}**`, '');
    out.push(c.picks[i]?.paragraph ?? '', '');
    if (p.held) out.push('*Disclosure: I hold a position.*', '');
  });
  out.push('---', '', `*${DISCLAIMER} Data through the ${longDate(f.date)} close.*`, '');
  return out.join('\n');
}

/** The same post as simple HTML for "copy formatted" (charts are uploaded by hand). */
export function substackHtml(f: DailyFiveFacts, c: DailyFiveContent): string {
  const parts = [`<h1>Daily Five — ${esc(longDate(f.forDate))}, ${f.forDate.slice(0, 4)}: ${esc(c.headline)}</h1>`, `<p>${esc(c.intro)}</p>`];
  if (f.market.length) parts.push(`<p><em>Market: ${esc(f.market.map((m) => `${m.symbol} ${fmtLevel(m.close)} (${signed(m.chg1d)})`).join(' · '))}</em></p>`);
  f.picks.forEach((p, i) => {
    parts.push(`<h2>${p.rank}. $${esc(p.symbol)}${p.name ? ` — ${esc(p.name)}` : ''}</h2>`, `<p><em>${esc(pickLabel(p))}</em></p>`);
    parts.push(`<p>[chart: ${esc(chartFile(p))}]</p>`);
    const line = p.setup ? planLine(p) : eventsLine(p);
    if (line) parts.push(`<p><strong>${esc(line)}</strong></p>`);
    parts.push(`<p>${esc(c.picks[i]?.paragraph ?? '')}</p>`);
    if (p.held) parts.push('<p><em>Disclosure: I hold a position.</em></p>');
  });
  parts.push('<hr>', `<p><em>${esc(DISCLAIMER)} Data through the ${esc(longDate(f.date))} close.</em></p>`);
  return parts.join('\n');
}

export function threadMarkdown(f: DailyFiveFacts, posts: ThreadPost[]): string {
  return [`# Daily Five thread — ${f.forDate}`, '', ...posts.flatMap((p, i) => [`### Post ${i + 1}${p.media ? ` · image: ${p.media}` : ''}`, '', p.text, ''])].join('\n');
}

// ── Electron ─────────────────────────────────────────────────────────────────

// RenderJob and runElectronJobs live in src/util/render-pages.ts (shared with the 10 EMA study's report); re-exported here.
export { runElectronJobs };
export type { RenderJob };

export interface RenderOutcome {
  dir: string;
  files: string[];
  error: string | null;
}

/** Write every file for a list; PNG/PDF failures are reported, the text files are always written. */
export async function renderList(f: DailyFiveFacts, c: DailyFiveContent, posts: ThreadPost[], handle: string | null): Promise<RenderOutcome> {
  const dir = listDir(f.date);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'substack.md'), substackMarkdown(f, c), 'utf8');
  fs.writeFileSync(path.join(dir, 'substack.html'), substackHtml(f, c), 'utf8');
  fs.writeFileSync(path.join(dir, 'thread.md'), threadMarkdown(f, posts), 'utf8');

  const work = fs.mkdtempSync(path.join(dir, '_render-'));
  const cardCharts = new Map<string, string>();
  const pdfCharts = new Map<string, string>();
  const jobs: RenderJob[] = [];
  for (const p of f.picks) {
    const daily = barsAsOf(p.symbol, f.date);
    const dark = chartSpecFor(p, daily, DARK);
    cardCharts.set(p.symbol, renderChartSvg(dark, { width: 372, height: CARD_CHART_H[Math.min(5, Math.max(3, f.picks.length))], axes: false }));
    pdfCharts.set(p.symbol, renderChartSvg(chartSpecFor(p, daily, LIGHT), { width: 600, height: 270, theme: LIGHT, volume: dark.timeframe === 'daily', fontScale: 1.25 }));
    const big = renderChartSvg(dark, { width: 1200, height: 675, volume: dark.timeframe === 'daily', title: chartTitle(p, f), fontScale: 1.35 });
    const html = path.join(work, `chart-${p.rank}.html`);
    fs.writeFileSync(html, chartPageHtml(big, 1200, 675), 'utf8');
    jobs.push({ html, png: { path: path.join(dir, chartFile(p)), width: 1200, height: 675 } });
  }
  const cardPath = path.join(work, 'card.html');
  fs.writeFileSync(cardPath, cardHtml(f, c, cardCharts, handle), 'utf8');
  jobs.unshift({ html: cardPath, png: { path: path.join(dir, CARD_FILE), width: 1080, height: 1350 } });
  const pdfPath = path.join(work, 'pdf.html');
  fs.writeFileSync(pdfPath, pdfHtml(f, c, pdfCharts), 'utf8');
  jobs.push({ html: pdfPath, pdf: { path: path.join(dir, pdfName(f.date)), footer: pdfFooter(f) } });

  let error: string | null = null;
  try {
    const results = await runElectronJobs(jobs);
    const failed = results.map((r, i) => (r.ok ? null : `${path.basename('png' in jobs[i] ? (jobs[i] as { png: { path: string } }).png.path : pdfName(f.date))}: ${r.error}`)).filter(Boolean);
    if (failed.length) error = failed.join('; ');
  } catch (e) {
    error = (e as Error).message;
  } finally {
    if (!error) fs.rmSync(work, { recursive: true, force: true });
  }
  return { dir, files: fs.readdirSync(dir).filter((n) => !n.startsWith('_render')), error };
}
