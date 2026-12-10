/**
 * Bottom Watch thresholds: config/bottom-watch.json, re-read on every
 * snapshot so an edit applies on the next refresh. Every value has a default
 * here (the owner's 2026-11-21 choices); a missing file, unparseable JSON or a
 * value of the wrong type falls back to the default and is reported, so one
 * typo never takes the panel down. Keys starting with "_" are comments.
 */
import fs from 'fs';
import path from 'path';

export const CONFIG_FILE = path.resolve(__dirname, '../../config/bottom-watch.json');

export const DEFAULT_CONFIG = {
  episodeGap: 10,
  firedWindow: 5,
  horizons: [5, 20] as number[],
  minEpisodes: 10,
  edgeZ: 2,
  /** "HH:MM" ET: forex daily bars end at 5 PM ET, so FX rows settle later than the 4:30 PM equity close. */
  fxSettle: '17:15',
  blowout: { volAvg: 50, volMult: 2, closeInRangeTop: 0.4 },
  sectors: {
    symbols: ['XLK', 'XLF', 'XLE', 'XLI', 'XLV', 'XLY', 'XLP', 'XLU', 'XLB', 'XLC', 'XLRE', 'SPY', 'QQQ', 'IWM', 'DIA', 'SMH', 'SOXX', 'SOXL', 'XRT', 'MTUM', 'KRE', 'XBI'],
    stretch: -2, volAvg: 50, volMult: 2, fireCount: 5, nearCount: 3, minNames: 8,
  },
  down90: { fire: 0.9, near: 0.8 },
  up90: { fire: 0.9, near: 0.8 },
  mcclellan: { fast: 19, slow: 39, fire: -80, near: -60, zones: { washed: -80, weak: -50, strong: 50 } },
  vixCurve: { minRun: 2, near: 1.05 },
  vvixHigh: { window: 20, near: 0.97 },
  vvixRollover: { window: 10, spikeQuantile: 0.9, drop: 0.1, year: 252, nearDrop: 0.05 },
  corrFlip: { near: 2 },
  sectorCorr: { symbols: ['XLK', 'XLF', 'XLE', 'XLI', 'XLV', 'XLY', 'XLP', 'XLU', 'XLB'], window: 10, fire: 0.8, near: 0.7 },
  carry: { dropDays: 5, drop: -0.03, armedWithin: 5, volWindow: 20 },
  yen: { days: 3, fire: -0.03, near: -0.02 },
  gold: { lookback: 5 },
  gapDown: { gap: -0.01 },
  inverse: { symbols: ['SH', 'SPDN', 'SQQQ'], context: ['SOXL', 'TQQQ'], volAvg: 50, fire: 2, near: 1.5 },
  degross: { highWindow: 30, offHigh: -0.15, upDays: 2 },
  sentiment: { bearsFire: 0.5, bearsNear: 0.45 },
  zweig: { ema: 10, low: 0.4, high: 0.615, within: 10, near: 0.55 },
  lows: { lookback: 60, drawdown: 0.05 },
  retest: { within: 15, bounce: 0.02, zone: 0.02 },
  ftd: { minDay: 4, maxDay: 25, gain: 0.0125 },
  volNormal: { ratio: 0.95, rv: 0.2, rvWindow: 20, stressLookback: 20, stressRatio: 1.0, stressRv: 0.25 },
  credit: { offHighBp: 25, highWindow: 20, relDays: 5, nearBp: 10 },
  leadership: { below: 0.4, above: 0.5, near: 0.45 },
};

export type BottomWatchConfig = typeof DEFAULT_CONFIG;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Overlay `raw` on `def`, key by key: a value is taken only when it has the
 * default's shape (finite number, string, array of the same element type, or a
 * nested object merged the same way). Anything else keeps the default and adds
 * a problem naming the key.
 */
export function mergeConfig<T>(def: T, raw: unknown, at: string, problems: string[]): T {
  if (!isObj(raw)) return def;
  const out: Record<string, unknown> = { ...(def as Record<string, unknown>) };
  for (const [k, dv] of Object.entries(def as Record<string, unknown>)) {
    if (!(k in raw)) continue;
    const v = raw[k];
    const key = at ? `${at}.${k}` : k;
    if (typeof dv === 'number') {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
      else problems.push(`${key} must be a number; using ${dv}`);
    } else if (typeof dv === 'string') {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      else problems.push(`${key} must be text; using ${dv}`);
    } else if (Array.isArray(dv)) {
      const kind = typeof dv[0];
      if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === kind && (kind !== 'number' || Number.isFinite(x)))) {
        out[k] = kind === 'string' ? (v as string[]).map((s) => s.trim().toUpperCase()) : v;
      } else problems.push(`${key} must be a non-empty list of ${kind}s; using the default`);
    } else if (isObj(dv)) {
      out[k] = mergeConfig(dv, v, key, problems);
    }
  }
  return out as T;
}

/** "HH:MM" → minutes after midnight; null when malformed. */
export function parseClock(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
}

export function loadConfig(file = CONFIG_FILE): { config: BottomWatchConfig; problems: string[] } {
  const problems: string[] = [];
  let raw: unknown = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`${path.basename(file)} unreadable (${(err as Error).message}); using the defaults`);
  }
  const config = mergeConfig(DEFAULT_CONFIG, raw, '', problems);
  if (parseClock(config.fxSettle) === null) {
    problems.push(`fxSettle must be "HH:MM"; using ${DEFAULT_CONFIG.fxSettle}`);
    config.fxSettle = DEFAULT_CONFIG.fxSettle;
  }
  if (config.horizons.length !== 2) {
    problems.push('horizons must list two session counts; using [5, 20]');
    config.horizons = [...DEFAULT_CONFIG.horizons];
  }
  return { config, problems };
}
