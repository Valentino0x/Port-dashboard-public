/**
 * Orchestrates one Doji & Coil scan: fetch bars, compute every column for
 * every symbol, rank the candidates. Pure apart from the injected bar and
 * metadata providers, so tests run it over the synthetic fixture.
 */
import { DailyBar } from '../../ideas/types';
import { DEFAULT_CONFIG, DojiCoilConfig, Timeframe } from './config';
import { highest, last, lastFinite, sma } from './indicators';
import { RESAMPLERS } from './resample';
import { coilSignal, dojiSignal, emaCross, rsSign, SignalState } from './signals';

export interface BarSpec {
  unit: 'Daily' | 'Minute';
  interval: number;
  barsback: number;
}
export type GetBars = (symbol: string, spec: BarSpec) => Promise<DailyBar[]>;
export type GetMeta = (symbols: string[]) => Promise<Record<string, string>>;

export interface Signal {
  tf: Timeframe;
  state: SignalState;
  /** Pattern-bar high/low: trigger level and invalidation level. */
  hi: number;
  lo: number;
}

export interface RsInfo {
  wk: '+' | '-' | null;
  d2: '+' | '-' | null;
  aligned: boolean;
}

export interface DojiCoilRow {
  symbol: string;
  last: number;
  asOf: string;
  pullbackPct: number | null;
  sma50: number | null;
  sma200: number | null;
  doji: Signal[];
  coil: Signal[];
  emaNotes: string[];
  rs: RsInfo;
  nextEarnings: string | null;
  optionsNote: string | null;
  /** Sort key: strongest state x highest timeframe. */
  rank: number;
}

export interface DojiCoilResult {
  asOf: string | null;
  rows: DojiCoilRow[];
  errors: { symbol: string; error: string }[];
  /** Symbols examined (after dedupe). */
  scanned: number;
  config: DojiCoilConfig;
}

export interface ScanOptions {
  symbols: string[];
  getBars: GetBars;
  /**
   * Optional bulk warm-up before per-symbol fetches (the TradeStation source
   * uses it to bring the daily cache current in a worker pool).
   */
  prepare?: (symbols: string[], onProgress: (done: number, total: number, symbol: string) => void) => Promise<void>;
  getEarnings?: GetMeta;
  getOptionsNotes?: GetMeta;
  config?: Partial<DojiCoilConfig>;
  log?: (msg: string) => void;
  onProgress?: (done: number, total: number, symbol: string, phase: 'bars' | 'scanning') => void;
}

const STATE_RANK: Record<SignalState, number> = { Trigger: 3, Pullback: 2, Watch: 1 };

export async function scan(opts: ScanOptions): Promise<DojiCoilResult> {
  const cfg: DojiCoilConfig = { ...DEFAULT_CONFIG, ...(opts.config ?? {}) };
  const log = opts.log ?? (() => {});
  const progress = opts.onProgress ?? (() => {});
  const symbols = [...new Set(opts.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];

  if (opts.prepare) {
    await opts.prepare([cfg.benchmark, ...symbols], (done, total, symbol) => progress(done, total, symbol, 'bars'));
  }

  // Benchmark first — RS needs it for every row.
  const benchDaily = await opts.getBars(cfg.benchmark, { unit: 'Daily', interval: 1, barsback: cfg.dailyBarsBack });
  const benchClose = new Map(benchDaily.map((b) => [b.date, b.close]));

  const none: Record<string, string> = {};
  const [earnings, optionsNotes] = await Promise.all([
    opts.getEarnings ? opts.getEarnings(symbols).catch((e: Error) => { log(`earnings: ${e.message}`); return none; }) : none,
    opts.getOptionsNotes ? opts.getOptionsNotes(symbols).catch((e: Error) => { log(`options notes: ${e.message}`); return none; }) : none,
  ]);

  const rows: DojiCoilRow[] = [];
  const errors: DojiCoilResult['errors'] = [];

  let done = 0;
  for (const symbol of symbols) {
    try {
      const daily = await opts.getBars(symbol, { unit: 'Daily', interval: 1, barsback: cfg.dailyBarsBack });
      if (!daily || daily.length < cfg.sma2 + 10) {
        errors.push({ symbol, error: `only ${daily?.length ?? 0} daily bars` });
        continue;
      }
      let h4: DailyBar[] = [];
      try {
        h4 = await opts.getBars(symbol, { unit: 'Minute', interval: 240, barsback: cfg.intradayBarsBack });
      } catch (e) {
        log(`${symbol}: no 240-min bars (${(e as Error).message})`);
      }

      const row = analyze({ symbol, daily, h4, benchClose, cfg });
      if (!row) continue; // no signals — not a candidate

      row.nextEarnings = earnings[symbol] ?? null;
      row.optionsNote = optionsNotes[symbol] ?? null;
      rows.push(row);
    } catch (e) {
      errors.push({ symbol, error: (e as Error).message });
      log(`${symbol}: ${(e as Error).message}`);
    } finally {
      done++;
      progress(done, symbols.length, symbol, 'scanning');
    }
  }

  rows.sort((a, b) => (b.rank - a.rank) || ((a.pullbackPct ?? 99) - (b.pullbackPct ?? 99)));
  const asOf = rows.reduce<string | null>((m, r) => (m === null || r.asOf > m ? r.asOf : m), null)
    ?? last(benchDaily)?.date ?? null;
  return { asOf, rows, errors, scanned: symbols.length, config: cfg };
}

export interface AnalyzeInput {
  symbol: string;
  daily: DailyBar[];
  h4: DailyBar[];
  benchClose: Map<string, number>;
  cfg: DojiCoilConfig;
}

/** Every column for one symbol, or null when it has no doji/coil signal. */
export function analyze({ symbol, daily, h4, benchClose, cfg }: AnalyzeInput): DojiCoilRow | null {
  const closes = daily.map((b) => b.close);
  const highs = daily.map((b) => b.high);
  const lastBar = daily[daily.length - 1];

  const s50 = lastFinite(sma(closes, cfg.sma1));
  const s200 = lastFinite(sma(closes, cfg.sma2));
  const hh = lastFinite(highest(highs, cfg.highLookback));
  const pullbackPct = hh ? ((hh - lastBar.close) / hh) * 100 : null;

  const tfBars: Partial<Record<Timeframe, DailyBar[]>> = {};
  for (const tf of cfg.timeframes) {
    tfBars[tf] = tf === '4H' ? h4 : RESAMPLERS[tf](daily);
  }

  const doji: Signal[] = [];
  const coil: Signal[] = [];
  for (const tf of cfg.timeframes) {
    const bars = tfBars[tf];
    // A pattern bar plus the bars that resolve it. The ATR range filter only
    // kicks in once atrLength bars exist on that timeframe (quarterly bars
    // reach it with ~5 years of dailies; shorter histories scan without it).
    if (!bars || bars.length < cfg.lookbackBars + 2) continue;
    const d = dojiSignal(bars, cfg);
    if (d.state) doji.push({ tf, state: d.state, hi: d.hi!, lo: d.lo! });
    const c = coilSignal(bars, cfg);
    if (c.state) coil.push({ tf, state: c.state, hi: c.hi!, lo: c.lo! });
  }

  if (!doji.length && !coil.length) return null;

  const emaNotes: string[] = [];
  const wk = emaCross(tfBars['WK'] ?? [], cfg.weeklyEmaLength);
  if (wk) emaNotes.push(`WK ${cfg.weeklyEmaLength}EMA ${wk}`);
  const dy = emaCross(daily, cfg.dailyEmaLength);
  if (dy) emaNotes.push(`DAY ${cfg.dailyEmaLength}EMA ${dy}`);

  // RS vs benchmark: build a daily RS series, then resample it like price.
  const rsDaily: DailyBar[] = daily
    .filter((b) => benchClose.has(b.date))
    .map((b) => {
      const r = b.close / benchClose.get(b.date)!;
      return { date: b.date, open: r, high: r, low: r, close: r, volume: 0 };
    });
  const rsWk = rsSign(RESAMPLERS['WK'](rsDaily), cfg.rsEmaLength);
  const rs2d = rsSign(RESAMPLERS['2D'](rsDaily), cfg.rsEmaLength);
  const rs: RsInfo = { wk: rsWk, d2: rs2d, aligned: rsWk != null && rsWk === rs2d };

  return {
    symbol,
    last: lastBar.close,
    asOf: lastBar.date,
    pullbackPct,
    sma50: s50,
    sma200: s200,
    doji,
    coil,
    emaNotes,
    rs,
    nextEarnings: null,
    optionsNote: null,
    rank: bestRank(doji, coil, cfg),
  };
}

function bestRank(doji: Signal[], coil: Signal[], cfg: DojiCoilConfig): number {
  let best = 0;
  for (const s of [...doji, ...coil]) {
    const tfRank = cfg.timeframes.length - cfg.timeframes.indexOf(s.tf);
    best = Math.max(best, STATE_RANK[s.state] * 10 + tfRank);
  }
  return best;
}

/** The single strongest signal on a row (for handoffs like "Send to Sizer"). */
export function strongestSignal(row: DojiCoilRow, cfg: DojiCoilConfig = DEFAULT_CONFIG): Signal | null {
  let best: Signal | null = null;
  let bestRankValue = 0;
  for (const s of [...row.doji, ...row.coil]) {
    const v = STATE_RANK[s.state] * 10 + (cfg.timeframes.length - cfg.timeframes.indexOf(s.tf));
    if (v > bestRankValue) { bestRankValue = v; best = s; }
  }
  return best;
}
