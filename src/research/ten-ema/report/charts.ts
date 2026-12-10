/**
 * The report's charts, as standalone SVG strings:
 *  - tradeChartSvg: a trade on its own timeframe with the 10 EMA, drawn with
 *    src/daily-five/chart.ts renderChartSvg and its bar markers (entry,
 *    exit), the limit and stop as levels;
 *  - curveSvg: cumulative R of a cell's trades in exit order, long and short
 *    on one chart (a small line chart of its own; renderChartSvg draws
 *    candles).
 */
import { LIGHT, renderChartSvg, type BarMarker, type ChartSpec, type LevelLine } from '../../../daily-five/chart';
import type { TenEmaBar, Timeframe } from '../../../strategies/ten-ema';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c));

const dateOf = (b: TenEmaBar): string => (typeof b.time === 'number' ? new Date(b.time).toISOString().slice(0, 10) : (b.last ?? String(b.time)));

export interface TradeMark { index: number; label: string; kind: 'entry' | 'exit' | 'event' }

/** A window of a series with the EMA, markers and levels. */
export function tradeChartSvg(p: {
  bars: TenEmaBar[];
  ema: number[];
  from: number;
  to: number;
  tf: Timeframe;
  title: string;
  marks: TradeMark[];
  levels?: LevelLine[];
  width?: number;
  height?: number;
}): string {
  const from = Math.max(0, p.from);
  const to = Math.min(p.bars.length - 1, p.to);
  const slice = p.bars.slice(from, to + 1);
  const markers: BarMarker[] = p.marks
    .filter((m) => m.index >= from && m.index <= to)
    .map((m) => ({
      index: m.index - from,
      position: m.kind === 'exit' ? 'above' : 'below',
      color: m.kind === 'entry' ? LIGHT.target : m.kind === 'exit' ? LIGHT.stop : '#d97706',
      label: m.label,
    }));
  const spec: ChartSpec = {
    bars: slice.map((b) => ({ date: dateOf(b), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume })),
    timeframe: p.tf === 'W' ? 'weekly' : p.tf === 'M' || p.tf === 'Q' ? 'monthly' : 'daily',
    lines: [{ values: p.ema.slice(from, to + 1), color: LIGHT.ema, width: 1.6, label: '10 EMA' }],
    levels: p.levels ?? [],
    legend: [{ label: '10 EMA', color: LIGHT.ema }],
    markers,
  };
  return renderChartSvg(spec, { width: p.width ?? 760, height: p.height ?? 340, theme: LIGHT, volume: true, title: p.title, timeAxis: p.tf !== '15m' && p.tf !== '60m' && p.tf !== '240m' });
}

/** Thin a series to at most `max` points (keeping the last). */
export function thin(values: number[], max = 400): number[] {
  if (values.length <= max) return values;
  const out: number[] = [];
  const step = (values.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(values[Math.round(i * step)]);
  return out;
}

/** Cumulative R lines (x = trade number, scaled to each line's own count). */
export function curveSvg(p: { title: string; lines: { label: string; color: string; values: number[] }[]; width?: number; height?: number }): string {
  const W = p.width ?? 760;
  const H = p.height ?? 260;
  const padL = 56; const padR = 16; const padT = 30; const padB = 26;
  const all = p.lines.flatMap((l) => l.values);
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Segoe UI, Arial, sans-serif">`, `<rect width="${W}" height="${H}" fill="#ffffff"/>`];
  parts.push(`<text x="${padL}" y="18" font-size="13" font-weight="600" fill="#111827">${esc(p.title)}</text>`);
  if (!all.length) {
    parts.push(`<text x="${W / 2}" y="${H / 2}" font-size="12" fill="#6b7280" text-anchor="middle">no trades</text></svg>`);
    return parts.join('');
  }
  let lo = Math.min(0, ...all);
  let hi = Math.max(0, ...all);
  if (hi === lo) { hi += 1; lo -= 1; }
  const y = (v: number) => padT + ((hi - v) / (hi - lo)) * (H - padT - padB);
  // Zero line and a few gridlines.
  const ticks = 4;
  for (let k = 0; k <= ticks; k++) {
    const v = lo + ((hi - lo) * k) / ticks;
    parts.push(`<line x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#e5e7eb"/>`);
    parts.push(`<text x="${padL - 6}" y="${(y(v) + 4).toFixed(1)}" font-size="10" fill="#4b5563" text-anchor="end">${v.toFixed(0)}R</text>`);
  }
  parts.push(`<line x1="${padL}" x2="${W - padR}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="#9ca3af"/>`);
  let lx = padL;
  for (const l of p.lines) {
    if (l.values.length) {
      const n = l.values.length;
      const pts = l.values.map((v, i) => `${(padL + (n === 1 ? 0 : (i / (n - 1)) * (W - padL - padR))).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
      parts.push(`<polyline fill="none" stroke="${l.color}" stroke-width="1.6" points="${pts}"/>`);
    }
    parts.push(`<rect x="${lx}" y="${H - 14}" width="10" height="3" fill="${l.color}"/><text x="${lx + 14}" y="${H - 9}" font-size="10" fill="#374151">${esc(l.label)}</text>`);
    lx += 14 + l.label.length * 6 + 18;
  }
  parts.push('</svg>');
  return parts.join('');
}
