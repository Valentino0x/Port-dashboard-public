/**
 * Candlestick charts as standalone SVG strings — no browser, no chart
 * library — so the same chart lands in the image card, the per-post images
 * and the PDF. A setup is drawn on its own timeframe with that timeframe's
 * 10 EMA and ±0.5% band (computed over the full history, XAverage-seeded like
 * the scanner, then cropped) and the plan's entry / stop / target. A mover is
 * a daily chart with the 50- and 200-day SMAs.
 */
import { sma, toMonthlyBars, toWeeklyBars, xAverage } from '../ideas/indicators';
import { DailyBar } from '../ideas/types';
import { orderType } from './select';
import { Pick } from './types';

export interface ChartTheme {
  bg: string;
  grid: string;
  axis: string;
  up: string;
  down: string;
  ema: string;
  band: string;
  sma50: string;
  sma200: string;
  entry: string;
  stop: string;
  target: string;
  font: string;
}

export const DARK: ChartTheme = {
  bg: '#0b1220',
  grid: '#1c2638',
  axis: '#8391a7',
  up: '#22c55e',
  down: '#ef4444',
  ema: '#60a5fa',
  band: 'rgba(96,165,250,0.18)',
  sma50: '#f59e0b',
  sma200: '#a78bfa',
  entry: '#e5e7eb',
  stop: '#f87171',
  target: '#4ade80',
  font: "'Segoe UI', 'Inter', system-ui, sans-serif",
};

export const LIGHT: ChartTheme = {
  ...DARK,
  bg: '#ffffff',
  grid: '#e5e7eb',
  axis: '#4b5563',
  up: '#16a34a',
  down: '#dc2626',
  ema: '#2563eb',
  band: 'rgba(37,99,235,0.12)',
  sma50: '#d97706',
  sma200: '#7c3aed',
  entry: '#111827',
  stop: '#dc2626',
  target: '#16a34a',
};

export interface Series {
  values: (number | null)[];
  color: string;
  width?: number;
  label?: string;
}

export interface LevelLine {
  price: number;
  label: string;
  color: string;
}

/** A triangle beside one bar (e.g. the 10 EMA calibration page's touch bar). */
export interface BarMarker {
  /** Index into spec.bars. */
  index: number;
  /** 'below' points up under the bar's low; 'above' points down over its high. */
  position: 'above' | 'below';
  color: string;
  /** Drawn beside the triangle when axes are on. */
  label?: string;
}

export interface ChartSpec {
  bars: DailyBar[];
  timeframe: 'daily' | 'weekly' | 'monthly';
  lines: Series[];
  band?: { upper: (number | null)[]; lower: (number | null)[]; color: string };
  levels: LevelLine[];
  legend: { label: string; color: string }[];
  /** Optional; the Daily Five's own charts have none. */
  markers?: BarMarker[];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BAND_PCT = 0.5;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c));

/** A plan level or close, exactly as an order would carry it (two decimals). */
export function fmtLevel(p: number): string {
  return p.toFixed(2);
}

/** 4–6 round tick values covering [lo, hi]. */
export function niceTicks(lo: number, hi: number, target = 5): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  // The round step whose tick count lands closest to the target.
  const step = [0.5, 1, 2, 2.5, 5, 10].map((m) => m * mag)
    .reduce((best, s) => (Math.abs((hi - lo) / s - target) < Math.abs((hi - lo) / best - target) ? s : best));
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1e6) / 1e6);
  return out;
}

const VISIBLE: Record<ChartSpec['timeframe'], number> = { daily: 110, weekly: 70, monthly: 54 };

/**
 * Label centers at least `gap` apart, as close to `ys` as possible, inside
 * [min, max]: sort, push down past collisions, then pull back up from the
 * bottom edge. Returned in the input order.
 */
export function spreadLabels(ys: number[], gap: number, min: number, max: number): number[] {
  const order = ys.map((v, i) => ({ v: Math.min(max, Math.max(min, v)), i })).sort((a, b) => a.v - b.v);
  for (let k = 1; k < order.length; k++) order[k].v = Math.max(order[k].v, order[k - 1].v + gap);
  if (order.length && order[order.length - 1].v > max) {
    order[order.length - 1].v = max;
    for (let k = order.length - 2; k >= 0; k--) order[k].v = Math.min(order[k].v, order[k + 1].v - gap);
  }
  const out = new Array<number>(ys.length);
  for (const o of order) out[o.i] = o.v;
  return out;
}

/** The chart to draw for a pick, from its full daily history (ending on the list's session). */
export function chartSpecFor(pick: Pick, daily: DailyBar[], theme: ChartTheme = DARK): ChartSpec {
  if (pick.kind === 'setup' && pick.setup) {
    const tf = pick.setup.timeframe;
    const bars = tf === 'monthly' ? toMonthlyBars(daily) : tf === 'weekly' ? toWeeklyBars(daily) : daily;
    const ema = xAverage(bars.map((b) => b.close), 10);
    const n = Math.min(VISIBLE[tf], bars.length);
    const from = bars.length - n;
    const crop = <T,>(a: T[]) => a.slice(from);
    const e = crop(ema);
    const { entry, stop, target } = pick.setup.plan;
    const tfName = tf === 'daily' ? 'Daily' : tf === 'weekly' ? 'Weekly' : 'Monthly';
    return {
      bars: crop(bars),
      timeframe: tf,
      lines: [{ values: e, color: theme.ema, width: 1.6 }],
      band: { upper: e.map((v) => v * (1 + BAND_PCT / 100)), lower: e.map((v) => v * (1 - BAND_PCT / 100)), color: theme.band },
      levels: [
        { price: target, label: `Target ${fmtLevel(target)}`, color: theme.target },
        { price: entry, label: `${orderType(pick.setup.direction, pick.setup.planKind)} ${fmtLevel(entry)}`, color: theme.entry },
        { price: stop, label: `Stop ${fmtLevel(stop)}`, color: theme.stop },
      ],
      legend: [{ label: `${tfName} 10 EMA ±${BAND_PCT}%`, color: theme.ema }],
    };
  }
  const closes = daily.map((b) => b.close);
  const s50 = sma(closes, 50);
  const s200 = sma(closes, 200);
  const n = Math.min(VISIBLE.daily, daily.length);
  const from = daily.length - n;
  const clean = (a: number[]) => a.slice(from).map((v) => (Number.isFinite(v) ? v : null));
  return {
    bars: daily.slice(from),
    timeframe: 'daily',
    lines: [
      { values: clean(s200), color: theme.sma200, width: 1.4 },
      { values: clean(s50), color: theme.sma50, width: 1.4 },
    ],
    levels: [],
    legend: [{ label: '50-day', color: theme.sma50 }, { label: '200-day', color: theme.sma200 }],
  };
}

export interface RenderOpts {
  width: number;
  height: number;
  theme?: ChartTheme;
  /** Axis labels, legend and level tags; off for the card's small charts. */
  axes?: boolean;
  /** Volume histogram under the price pane. */
  volume?: boolean;
  /** Title drawn top-left (e.g. "$MTRN · Monthly"). */
  title?: string;
  fontScale?: number;
  /**
   * Month / year labels and their gridlines under the chart (default on, with
   * axes). Off for a chart that must not show its dates (the 10 EMA
   * calibration page, src/research/ten-ema/calibrate.ts).
   */
  timeAxis?: boolean;
}

/** Render a chart spec to an SVG string. */
export function renderChartSvg(spec: ChartSpec, opts: RenderOpts): string {
  const t = opts.theme ?? DARK;
  const fs = opts.fontScale ?? 1;
  const axes = opts.axes !== false;
  const W = opts.width;
  const H = opts.height;
  const padL = axes ? 10 : 4;
  const padR = axes ? Math.round(64 * fs) : 4;
  const padT = opts.title ? Math.round(34 * fs) : axes ? 10 : 4;
  const padB = axes ? Math.round(22 * fs) : 4;
  const volH = opts.volume ? Math.round((H - padT - padB) * 0.16) : 0;
  const plotW = W - padL - padR;
  const priceH = H - padT - padB - volH - (volH ? 6 : 0);
  const bars = spec.bars;
  const n = bars.length;
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${esc(t.font)}">`);
  parts.push(`<rect width="${W}" height="${H}" fill="${t.bg}"/>`);
  if (n === 0) {
    parts.push(`<text x="${W / 2}" y="${H / 2}" fill="${t.axis}" font-size="${14 * fs}" text-anchor="middle">no bars</text></svg>`);
    return parts.join('');
  }

  // Price range: bars, plus levels within reach (a far level would flatten the candles).
  let lo = Infinity, hi = -Infinity;
  for (const b of bars) { lo = Math.min(lo, b.low); hi = Math.max(hi, b.high); }
  const span0 = hi - lo || hi * 0.02 || 1;
  for (const l of spec.levels) {
    if (l.price < lo && l.price > lo - span0) lo = l.price;
    if (l.price > hi && l.price < hi + span0) hi = l.price;
  }
  // Moving averages within reach too (a 200-day just under the candles).
  for (const s of spec.lines) {
    for (const v of s.values) {
      if (v === null || !Number.isFinite(v)) continue;
      if (v < lo && v > lo - span0 * 0.5) lo = v;
      if (v > hi && v < hi + span0 * 0.5) hi = v;
    }
  }
  const pad = (hi - lo) * 0.06 || 1;
  lo -= pad; hi += pad;
  const y = (p: number) => padT + ((hi - p) / (hi - lo)) * priceH;
  const slot = plotW / n;
  const x = (i: number) => padL + slot * (i + 0.5);
  const bodyW = Math.max(1, Math.min(slot * 0.68, 14));

  // Grid + right axis
  const ticks = niceTicks(lo, hi, axes ? 5 : 3);
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
  const dp = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  for (const v of ticks) {
    const yy = y(v).toFixed(1);
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${yy}" y2="${yy}" stroke="${t.grid}" stroke-width="1"/>`);
    if (axes) parts.push(`<text x="${padL + plotW + 6}" y="${(+yy + 4 * fs).toFixed(1)}" fill="${t.axis}" font-size="${11 * fs}">${v.toFixed(dp)}</text>`);
  }

  // Time labels at period changes
  if (axes && opts.timeAxis !== false) {
    let lastKey = '';
    let lastX = -Infinity;
    bars.forEach((b, i) => {
      const key = spec.timeframe === 'monthly' ? b.date.slice(0, 4) : b.date.slice(0, 7);
      if (key === lastKey) return;
      const first = lastKey === '';
      lastKey = key;
      if (first) return; // the first visible period is usually partial
      const xx = x(i);
      if (xx - lastX < 48 * fs) return;
      lastX = xx;
      const label = spec.timeframe === 'monthly' ? key : `${MONTHS[+b.date.slice(5, 7) - 1]}${b.date.slice(5, 7) === '01' ? ` ${b.date.slice(2, 4)}` : ''}`;
      parts.push(`<line x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${padT}" y2="${padT + priceH + (volH ? volH + 6 : 0)}" stroke="${t.grid}" stroke-width="1" stroke-dasharray="2 4"/>`);
      parts.push(`<text x="${xx.toFixed(1)}" y="${H - 6 * fs}" fill="${t.axis}" font-size="${11 * fs}" text-anchor="middle">${label}</text>`);
    });
  }

  // Band
  if (spec.band) {
    const up: string[] = [], dn: string[] = [];
    spec.band.upper.forEach((v, i) => { if (v !== null && Number.isFinite(v)) up.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`); });
    spec.band.lower.forEach((v, i) => { if (v !== null && Number.isFinite(v)) dn.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`); });
    if (up.length > 1) parts.push(`<polygon points="${[...up, ...dn.reverse()].join(' ')}" fill="${spec.band.color}" stroke="none"/>`);
  }

  // Volume
  if (volH) {
    const maxV = Math.max(...bars.map((b) => b.volume)) || 1;
    const base = padT + priceH + 6 + volH;
    bars.forEach((b, i) => {
      const h = (b.volume / maxV) * volH;
      const c = b.close >= b.open ? t.up : t.down;
      parts.push(`<rect x="${(x(i) - bodyW / 2).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${bodyW.toFixed(1)}" height="${h.toFixed(1)}" fill="${c}" opacity="0.35"/>`);
    });
  }

  // Candles
  bars.forEach((b, i) => {
    const c = b.close >= b.open ? t.up : t.down;
    const xx = x(i).toFixed(1);
    parts.push(`<line x1="${xx}" x2="${xx}" y1="${y(b.high).toFixed(1)}" y2="${y(b.low).toFixed(1)}" stroke="${c}" stroke-width="${Math.max(1, Math.min(1.4, slot / 6)).toFixed(1)}"/>`);
    const top = y(Math.max(b.open, b.close));
    const h = Math.max(1, Math.abs(y(b.open) - y(b.close)));
    parts.push(`<rect x="${(x(i) - bodyW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${h.toFixed(1)}" fill="${c}"/>`);
  });

  // Overlay lines
  for (const s of spec.lines) {
    let d = '';
    let pen = false;
    s.values.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
      pen = true;
    });
    if (d) parts.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 1.5}" stroke-linejoin="round"/>`);
  }

  // Levels (clamped into the pane when off-range, marked with an arrow); tags
  // that would overlap are spread apart, each keeping a leader to its line.
  const lineYs = spec.levels.map((l) => Math.min(padT + priceH - 2, Math.max(padT + 2, y(l.price))));
  const tagYs = spreadLabels(lineYs, 20 * fs, padT + 9 * fs, padT + priceH - 9 * fs);
  spec.levels.forEach((l, k) => {
    const off = l.price > hi ? '▲ ' : l.price < lo ? '▼ ' : '';
    const yy = lineYs[k];
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="${l.color}" stroke-width="${axes ? 1.3 : 1}" stroke-dasharray="6 4"/>`);
    if (axes) {
      const ty = tagYs[k];
      const label = `${off}${l.label}`;
      const tw = label.length * 6.4 * fs + 10;
      const lx = padL + plotW - tw - 4;
      if (Math.abs(ty - yy) > 1) parts.push(`<line x1="${(lx - 10).toFixed(1)}" x2="${lx.toFixed(1)}" y1="${yy.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="${l.color}" stroke-width="1"/>`);
      parts.push(`<rect x="${lx.toFixed(1)}" y="${(ty - 9 * fs).toFixed(1)}" width="${tw.toFixed(1)}" height="${(18 * fs).toFixed(1)}" rx="3" fill="${t.bg}" stroke="${l.color}" stroke-width="1"/>`);
      parts.push(`<text x="${(lx + 5).toFixed(1)}" y="${(ty + 4 * fs).toFixed(1)}" fill="${l.color}" font-size="${11 * fs}" font-weight="600">${esc(label)}</text>`);
    }
  });

  // Markers
  for (const m of spec.markers ?? []) {
    if (!(m.index >= 0 && m.index < n)) continue;
    const b = bars[m.index];
    const xx = x(m.index);
    const s = Math.max(4, Math.min(8, slot * 0.45)) * fs;
    const below = m.position === 'below';
    const tip = below ? y(b.low) + 4 * fs : y(b.high) - 4 * fs;
    const base = below ? tip + s * 1.4 : tip - s * 1.4;
    parts.push(`<polygon points="${xx.toFixed(1)},${tip.toFixed(1)} ${(xx - s).toFixed(1)},${base.toFixed(1)} ${(xx + s).toFixed(1)},${base.toFixed(1)}" fill="${m.color}"/>`);
    if (axes && m.label) {
      const ty = below ? base + 12 * fs : base - 5 * fs;
      parts.push(`<text x="${xx.toFixed(1)}" y="${ty.toFixed(1)}" fill="${m.color}" font-size="${11 * fs}" font-weight="600" text-anchor="middle">${esc(m.label)}</text>`);
    }
  }

  // Title + legend
  if (opts.title) {
    parts.push(`<text x="${padL + 2}" y="${(22 * fs).toFixed(1)}" fill="${t.entry}" font-size="${16 * fs}" font-weight="700">${esc(opts.title)}</text>`);
  }
  if (axes && spec.legend.length) {
    let lx = padL + (opts.title ? Math.min(plotW * 0.55, (opts.title.length * 9.5 + 18) * fs) : 4);
    const ly = opts.title ? 21 * fs : padT + 14 * fs;
    for (const g of spec.legend) {
      parts.push(`<line x1="${lx.toFixed(1)}" x2="${(lx + 16 * fs).toFixed(1)}" y1="${(ly - 4 * fs).toFixed(1)}" y2="${(ly - 4 * fs).toFixed(1)}" stroke="${g.color}" stroke-width="2.5"/>`);
      parts.push(`<text x="${(lx + 21 * fs).toFixed(1)}" y="${ly.toFixed(1)}" fill="${t.axis}" font-size="${11 * fs}">${esc(g.label)}</text>`);
      lx += (g.label.length * 6.2 + 38) * fs;
    }
  }
  parts.push('</svg>');
  return parts.join('');
}
