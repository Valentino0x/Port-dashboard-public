/**
 * Server-rendered "Doji & Coil Candidates" table — the printable/shareable
 * light-theme report served at GET /doji-coil. Self-contained: inline CSS,
 * no external assets. The React tab renders the same JSON in the dashboard's
 * dark theme; this exists for a clean page you can print or paste.
 */
import { DojiCoilResult, DojiCoilRow, RsInfo, Signal } from './scan';

const STATE_BG: Record<Signal['state'], string> = { Trigger: '#e3f1dd', Pullback: '#dde8f5', Watch: '#fbf1cf' };
const COIL_BG = '#ece3f5';

const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c));
const money = (n: number | null) => (n == null ? '—' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const pct = (n: number | null) => (n == null ? '—' : n.toFixed(1) + '%');
const dateLong = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso + 'T00:00:00Z');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};

function bestState(list: Signal[]): Signal['state'] {
  const rank = { Trigger: 3, Pullback: 2, Watch: 1 };
  return list.reduce<Signal['state']>((b, s) => (rank[s.state] > rank[b] ? s.state : b), 'Watch');
}

function signalCell(list: Signal[], isCoil: boolean): string {
  if (!list.length) return '<td class="dash">—</td>';
  const text = list.map((s) => `${s.tf} ${s.state}`).join('; ');
  const bg = isCoil ? COIL_BG : STATE_BG[bestState(list)];
  return `<td class="sig" style="background:${bg}">${esc(text)}</td>`;
}

function rsCell(rs: RsInfo): string {
  if (!rs || rs.wk == null || rs.d2 == null) return '<td class="dash">—</td>';
  const sign = (s: '+' | '-') => (s === '+' ? '+' : '−');
  const text = `WK ${sign(rs.wk)} / 2D ${sign(rs.d2)}${rs.aligned ? ' aligned' : ''}`;
  let bg: string;
  if (rs.aligned && rs.wk === '+') bg = '#e3f1dd';
  else if (rs.aligned) bg = '#e8ecf2';
  else if (rs.d2 === '+') bg = '#fbf1cf';
  else bg = '#e8ecf2';
  return `<td class="rs" style="background:${bg}">${esc(text)}</td>`;
}

function smaCell(lastPx: number, smaVal: number | null): string {
  if (smaVal == null) return '<td class="num dash">—</td>';
  const bg = lastPx > smaVal ? '#e3f1dd' : '#f7e1d8';
  return `<td class="num" style="background:${bg}">${money(smaVal)}</td>`;
}

export function renderRow(r: DojiCoilRow): string {
  const emaText = r.emaNotes.length ? esc(r.emaNotes.join('; ')) : '—';
  const opt = r.optionsNote ? `<td class="opt" style="background:#e3f1dd">${esc(r.optionsNote)}</td>` : '<td class="dash">—</td>';
  return `<tr>
  <td class="sym">${esc(r.symbol)}</td>
  <td class="num">${pct(r.pullbackPct)}</td>
  ${signalCell(r.doji, false)}
  ${signalCell(r.coil, true)}
  <td class="ema${r.emaNotes.length ? '' : ' dash'}">${emaText}</td>
  ${rsCell(r.rs)}
  <td class="num">${dateLong(r.nextEarnings)}</td>
  <td class="num">${money(r.last)}</td>
  ${smaCell(r.last, r.sma50)}
  ${smaCell(r.last, r.sma200)}
  ${opt}
</tr>`;
}

export function renderTable(result: DojiCoilResult, { title = 'Doji & Coil Candidates' }: { title?: string } = {}): string {
  const rows = result.rows.map(renderRow).join('\n');
  return `<div class="dc-wrap">
<h2 class="dc-title">${esc(title)}</h2>
<div class="dc-asof">As of ${dateLong(result.asOf)} · ${result.rows.length} of ${result.scanned} symbols</div>
<table class="dc">
<thead><tr>
  <th>Symbol</th><th>Pullback %<br>~ 50D high</th><th>Doji signals</th><th>Coil signals</th>
  <th>WK / DAY EMA</th><th>Longer-term RS</th><th>Next earnings<br>(est.)</th>
  <th>LAST</th><th>50D SMA</th><th>200D SMA</th><th>Options note</th>
</tr></thead>
<tbody>
${rows || '<tr><td colspan="11" class="dash" style="text-align:center;padding:24px">No candidates</td></tr>'}
</tbody>
</table>
${result.errors.length ? `<div class="dc-err">Skipped: ${result.errors.map((e) => `${esc(e.symbol)} (${esc(e.error)})`).join(', ')}</div>` : ''}
</div>`;
}

export const CSS = `
.dc-wrap { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #1b2a41; }
.dc-title { font-size: 16px; font-weight: 700; margin: 0 0 4px; }
.dc-asof { font-style: italic; color: #4a5568; font-size: 14px; margin-bottom: 12px; }
table.dc { border-collapse: separate; border-spacing: 0; width: 100%; font-size: 14px; }
table.dc th { background: #1c2f57; color: #fff; font-weight: 700; padding: 10px 8px; text-align: center; border-right: 1px solid #2f4a7a; line-height: 1.25; }
table.dc th:first-child { border-radius: 4px 0 0 0; }
table.dc th:last-child { border-right: 0; border-radius: 0 4px 0 0; }
table.dc td { padding: 10px 8px; border-bottom: 1px solid #e4e8ef; vertical-align: middle; }
table.dc tbody tr:nth-child(even) td { background-color: #f6f8fb; }
table.dc td.sym { font-weight: 700; color: #1c2f57; }
table.dc td.num { text-align: right; white-space: nowrap; }
table.dc td.dash { text-align: center; color: #6b7280; }
table.dc td.sig, table.dc td.rs { min-width: 150px; }
table.dc td.ema { max-width: 170px; }
table.dc td.opt { text-align: center; }
.dc-err { margin-top: 10px; font-size: 12px; color: #9b2c2c; }
`;

export function renderPage(result: DojiCoilResult, opts: { title?: string } = {}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title ?? 'Doji & Coil Candidates')}</title>
<style>body{margin:24px;background:#fff}${CSS}</style>
</head><body>
${renderTable(result, opts)}
</body></html>`;
}
