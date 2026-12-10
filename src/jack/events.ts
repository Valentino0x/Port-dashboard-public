/**
 * Event detectors over completed daily bars. Each event is one
 * (symbol, session, type) with a 0–3 severity and a one-line title. `dir`
 * in the payload (+1 bullish, −1 bearish, 0 neutral) colors it in the UI.
 *
 * Detectors are de-noised so a trend doesn't print the same event daily: a
 * 52-week high only counts as the first in 15 sessions, an SMA reclaim needs
 * the prior sessions to have actually been below it, and so on.
 */
import { DailyBar } from '../ideas/types';
import { alphaTrend, atr, highest, lowest, rsi, sma } from './indicators';
import { NewEvent } from './types';

const fmt = (v: number) => (v >= 1000 ? v.toFixed(0) : v >= 10 ? v.toFixed(2) : v.toFixed(3));
const signed = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;

interface Prepared {
  closes: number[];
  sma50: number[];
  sma200: number[];
  rsi14: number[];
  atr14: number[];
  hiClose252: number[];
  loClose252: number[];
  regime: number[];
  atLine: number[];
}

function prepare(bars: DailyBar[]): Prepared {
  const closes = bars.map((b) => b.close);
  const at = alphaTrend(bars);
  return {
    closes,
    sma50: sma(closes, 50),
    sma200: sma(closes, 200),
    rsi14: rsi(closes, 14),
    atr14: atr(bars, 14),
    hiClose252: highest(closes, 252),
    loClose252: lowest(closes, 252),
    regime: at.regime,
    atLine: at.line,
  };
}

function avgVolBefore(bars: DailyBar[], i: number, k = 20): number {
  const from = Math.max(0, i - k);
  let s = 0;
  for (let j = from; j < i; j++) s += bars[j].volume;
  return i - from > 0 ? s / (i - from) : 0;
}

/** How many of the `k` closes before i satisfied `pred`. */
function countBefore(i: number, k: number, pred: (j: number) => boolean): number {
  let c = 0;
  for (let j = Math.max(0, i - k); j < i; j++) if (pred(j)) c++;
  return c;
}

/**
 * Every type detectBarEvents emits: the rows a bar rewrite (a split heal,
 * src/jack/heal.ts) deletes and re-detects. Screen and filing events aren't here.
 */
export const BAR_EVENT_TYPES: readonly string[] = [
  'new_high_52w', 'new_low_52w', 'reclaim_sma50', 'lose_sma50', 'reclaim_sma200', 'lose_sma200',
  'golden_cross', 'death_cross', 'volume_surge', 'gap_up', 'gap_down', 'big_up', 'big_down',
  'at_flip_up', 'at_flip_down', 'rsi_overbought', 'rsi_oversold',
];

/** Detect events for bar indices in `indices` (each ≥ 1). */
export function detectBarEvents(symbol: string, bars: DailyBar[], indices: number[]): NewEvent[] {
  if (bars.length < 30 || indices.length === 0) return [];
  const p = prepare(bars);
  const out: NewEvent[] = [];
  const push = (i: number, type: string, severity: number, title: string, dir: number, extra?: Record<string, unknown>) =>
    out.push({ symbol, date: bars[i].date, type, severity: Math.round(severity * 10) / 10, title, data: { dir, close: bars[i].close, ...extra } });

  for (const i of indices) {
    if (i < 1 || i >= bars.length) continue;
    const b = bars[i];
    const prev = bars[i - 1];
    const c = p.closes;
    const chg = prev.close ? (b.close / prev.close - 1) * 100 : 0;
    const avgVol = avgVolBefore(bars, i);
    const rvol = avgVol > 0 ? b.volume / avgVol : 0;

    // 52-week closing high / low — first in 15 sessions.
    const priorHi = i >= 252 ? p.hiClose252[i - 1] : NaN;
    if (Number.isFinite(priorHi) && c[i] > priorHi && countBefore(i, 15, (j) => j >= 252 && c[j] > p.hiClose252[j - 1]) === 0) {
      push(i, 'new_high_52w', rvol >= 1.5 ? 2.5 : 2.0, `new 52-week closing high (${fmt(c[i])})${rvol >= 1.5 ? ` on ${rvol.toFixed(1)}× volume` : ''}`, 1, { rvol });
    }
    const priorLo = i >= 252 ? p.loClose252[i - 1] : NaN;
    if (Number.isFinite(priorLo) && c[i] < priorLo && countBefore(i, 15, (j) => j >= 252 && c[j] < p.loClose252[j - 1]) === 0) {
      push(i, 'new_low_52w', 1.5, `new 52-week closing low (${fmt(c[i])})`, -1);
    }

    // SMA reclaims / losses — at least half of the prior 10 sessions must
    // have closed on the other side, so chop around the line stays quiet.
    for (const [len, arr, upSev, dnSev] of [[50, p.sma50, 1.5, 1.0], [200, p.sma200, 2.0, 1.5]] as const) {
      const m = arr[i], mp = arr[i - 1];
      if (!Number.isFinite(m) || !Number.isFinite(mp)) continue;
      if (c[i] > m && c[i - 1] <= mp && countBefore(i, 10, (j) => c[j] < arr[j]) >= 5) {
        push(i, `reclaim_sma${len}`, upSev, `closed back above ${len}d SMA (${fmt(m)})`, 1, { sma: m });
      } else if (c[i] < m && c[i - 1] >= mp && countBefore(i, 10, (j) => c[j] > arr[j]) >= 5) {
        push(i, `lose_sma${len}`, dnSev, `closed below ${len}d SMA (${fmt(m)})`, -1, { sma: m });
      }
    }

    // Golden / death cross.
    const f = p.sma50, s = p.sma200;
    if (Number.isFinite(s[i]) && Number.isFinite(s[i - 1])) {
      if (f[i] > s[i] && f[i - 1] <= s[i - 1]) push(i, 'golden_cross', 2.0, `50d SMA crossed above the 200d (${fmt(s[i])})`, 1);
      else if (f[i] < s[i] && f[i - 1] >= s[i - 1]) push(i, 'death_cross', 1.5, `50d SMA crossed below the 200d (${fmt(s[i])})`, -1);
    }

    // Volume surge on a real move.
    if (rvol >= 2.5 && Math.abs(chg) >= 2) {
      push(i, 'volume_surge', Math.min(2.5, 1.5 + (rvol - 2.5) * 0.2), `volume ${rvol.toFixed(1)}× 20d avg on ${signed(chg)}`, Math.sign(chg), { rvol, chg });
    }

    // Gaps of 4%+ beyond the prior bar's range.
    if (prev.high > 0 && b.open >= prev.high * 1.04) {
      const g = (b.open / prev.high - 1) * 100;
      push(i, 'gap_up', g >= 8 ? 2.0 : 1.5, `gapped up ${g.toFixed(1)}% above the prior high${b.close < b.open ? ', faded intraday' : ''}`, 1, { gap: g });
    } else if (prev.low > 0 && b.open <= prev.low * 0.96) {
      const g = (1 - b.open / prev.low) * 100;
      push(i, 'gap_down', g >= 8 ? 2.0 : 1.5, `gapped down ${g.toFixed(1)}% below the prior low`, -1, { gap: g });
    }

    // Outsized day relative to its own volatility.
    const a = p.atr14[i - 1];
    if (Number.isFinite(a) && a > 0 && prev.close > 0) {
      const atrPct = (a / prev.close) * 100;
      const mult = Math.abs(chg) / atrPct;
      if (mult >= 2.5 && Math.abs(chg) >= 4) {
        push(i, chg > 0 ? 'big_up' : 'big_down', 2.0, `${signed(chg)} day (${mult.toFixed(1)}× ATR)`, Math.sign(chg), { chg, atrMult: mult });
      }
    }

    // AlphaTrend regime flips.
    if (p.regime[i] !== 0 && p.regime[i - 1] !== 0 && p.regime[i] !== p.regime[i - 1] && Number.isFinite(p.atLine[i])) {
      const up = p.regime[i] > 0;
      push(i, up ? 'at_flip_up' : 'at_flip_down', 1.0, `AlphaTrend turned ${up ? 'up' : 'down'} (${fmt(p.atLine[i])})`, up ? 1 : -1);
    }

    // RSI extremes (first cross).
    const r = p.rsi14[i], rp = p.rsi14[i - 1];
    if (Number.isFinite(r) && Number.isFinite(rp)) {
      if (r >= 70 && rp < 70) push(i, 'rsi_overbought', 0.5, `RSI(14) crossed above 70 (${r.toFixed(1)})`, 0);
      else if (r <= 30 && rp > 30) push(i, 'rsi_oversold', 1.0, `RSI(14) crossed below 30 (${r.toFixed(1)})`, 0);
    }
  }
  return out;
}

/** Sessions a symbol must be out of a screen before re-joining counts again. */
export const SCREEN_REENTRY_QUIET = 5;
/** Consecutive sessions in a screen before leaving it is worth an event. */
export const SCREEN_EXIT_MIN_TENURE = 3;

/**
 * screen_enter / screen_exit for one session. `history` is the screen's
 * membership on the preceding sessions, newest first. Hysteresis keeps the
 * names that hover around a top-N cutoff from flickering: re-joining within
 * SCREEN_REENTRY_QUIET sessions is silent, and so is dropping out after a
 * stay shorter than SCREEN_EXIT_MIN_TENURE.
 */
export function screenTransitionEvents(
  screen: { name: string; description: string },
  date: string,
  history: Set<string>[],
  after: { symbol: string; rank: number | null; universeSize: number | null }[],
): NewEvent[] {
  const out: NewEvent[] = [];
  const now = new Set(after.map((m) => m.symbol));
  const before = history[0] ?? new Set<string>();
  const recent = history.slice(0, SCREEN_REENTRY_QUIET);
  for (const m of after) {
    if (recent.some((h) => h.has(m.symbol))) continue;
    const rank = m.rank && m.universeSize ? ` (rank ${m.rank} of ${m.universeSize})` : '';
    out.push({
      symbol: m.symbol, date, type: 'screen_enter', severity: 2.5,
      title: `joined screen '${screen.name}': ${screen.description}${rank}`,
      data: { dir: 1, screen: screen.name, rank: m.rank, of: m.universeSize },
    });
  }
  for (const s of before) {
    if (now.has(s)) continue;
    const tenure = history.slice(0, SCREEN_EXIT_MIN_TENURE);
    if (tenure.length < SCREEN_EXIT_MIN_TENURE || !tenure.every((h) => h.has(s))) continue;
    out.push({
      symbol: s, date, type: 'screen_exit', severity: 0.5,
      title: `left screen '${screen.name}'`,
      data: { dir: -1, screen: screen.name },
    });
  }
  return out;
}
