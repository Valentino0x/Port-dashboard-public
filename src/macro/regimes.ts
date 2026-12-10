import { tsGet } from '../brokers/tradestation/client';
import { fetchQuotes } from '../brokers/tradestation/quotes';

export type RegimeLabel =
  | 'S↑ R↑ D↑' | 'S↑ R↑ D↓' | 'S↑ R↓ D↑' | 'S↑ R↓ D↓'
  | 'S↓ R↑ D↑' | 'S↓ R↑ D↓' | 'S↓ R↓ D↑' | 'S↓ R↓ D↓';

export interface RegimeTimelinePoint {
  date: string;
  regime: RegimeLabel;
  spxZ: number;
  tnxZ: number;
  dxyZ: number;
  linkage: number;
}

export interface RegimeFrequency {
  regime: RegimeLabel;
  count: number;
  avgDuration: number;   // in trading days
  medianSpxReturn: number;
  medianTnxReturn: number;
  medianDxyReturn: number;
}

export interface RegimeData {
  currentRegime: RegimeLabel;
  zScores: {
    spx: number;
    tnx: number;
    dxy: number;
  };
  linkage: number;
  timeline: RegimeTimelinePoint[];
  frequencies: RegimeFrequency[];
  liveQuotes: {
    spx: { price: number; change: number; changePct: number };
    tnx: { price: number; change: number; changePct: number };
    dxy: { price: number; change: number; changePct: number };
  };
  asOf: string;
}

interface TSBar {
  TimeStamp: string;
  Open: number;
  High: number;
  Low: number;
  Close: number;
  TotalVolume: number;
}

interface TSBarchartResponse {
  Bars: TSBar[];
}

async function fetchDailyBars(symbol: string, count: number): Promise<TSBar[]> {
  try {
    const data = await tsGet<TSBarchartResponse>(
      `/marketdata/barcharts/${encodeURIComponent(symbol)}`,
      { params: { interval: '1', unit: 'Daily', barsback: count } },
    );
    return data.Bars ?? [];
  } catch (err: unknown) {
    const axErr = err as { response?: { status?: number; data?: unknown } };
    console.error(`[regimes] fetchDailyBars(${symbol}) failed:`, axErr.response?.status, JSON.stringify(axErr.response?.data));
    throw err;
  }
}

/** Compute rolling standard deviation of returns. */
function rollingVol(closes: number[], window: number): number[] {
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    returns.push(Math.log(closes[i] / closes[i - 1]));
  }

  const vols: number[] = [0]; // pad first element
  for (let i = 0; i < returns.length; i++) {
    if (i < window - 1) {
      vols.push(0);
      continue;
    }
    const slice = returns.slice(i - window + 1, i + 1);
    const mean = slice.reduce((s, v) => s + v, 0) / slice.length;
    const variance = slice.reduce((s, v) => s + (v - mean) ** 2, 0) / (slice.length - 1);
    vols.push(Math.sqrt(variance));
  }
  return vols;
}

/** Compute vol-scaled z-score: cumReturn / (rollingVol * sqrt(lookback)). */
function volScaledZScores(
  closes: number[],
  lookback: number,
  volWindow: number,
): number[] {
  const vols = rollingVol(closes, volWindow);
  const zScores: number[] = new Array(closes.length).fill(0);

  for (let i = lookback; i < closes.length; i++) {
    const cumReturn = Math.log(closes[i] / closes[i - lookback]);
    const vol = vols[i];
    if (vol > 0) {
      zScores[i] = cumReturn / (vol * Math.sqrt(lookback));
    }
  }
  return zScores;
}

/** Classify regime from z-scores. */
function classifyRegime(spxZ: number, tnxZ: number, dxyZ: number): RegimeLabel {
  const s = spxZ >= 0 ? '↑' : '↓';
  const r = tnxZ >= 0 ? '↑' : '↓';
  const d = dxyZ >= 0 ? '↑' : '↓';
  return `S${s} R${r} D${d}` as RegimeLabel;
}

/** Rolling average absolute correlation across 3 pairs. */
function computeLinkage(
  spxZ: number[],
  tnxZ: number[],
  dxyZ: number[],
  window: number,
): number[] {
  const linkage: number[] = new Array(spxZ.length).fill(0);

  for (let i = window; i < spxZ.length; i++) {
    const sSlice = spxZ.slice(i - window, i);
    const rSlice = tnxZ.slice(i - window, i);
    const dSlice = dxyZ.slice(i - window, i);

    const corSR = Math.abs(pearsonCorr(sSlice, rSlice));
    const corSD = Math.abs(pearsonCorr(sSlice, dSlice));
    const corRD = Math.abs(pearsonCorr(rSlice, dSlice));

    linkage[i] = (corSR + corSD + corRD) / 3;
  }
  return linkage;
}

function pearsonCorr(a: number[], b: number[]): number {
  const n = a.length;
  if (n < 2) return 0;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let num = 0, denA = 0, denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den === 0 ? 0 : num / den;
}

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export async function computeRegimes(
  lookback = 20,
  volWindow = 21,
): Promise<RegimeData> {
  // Fetch daily bars and live quotes in parallel
  const barCount = 600;
  // TradeStation index symbols: $SPX.X, $TNX.X are valid.
  // $DXY.X is not valid; use UUP (Dollar Bull ETF) as proxy for USD direction.
  const [spxBars, tnxBars, dxyBars, liveQuotes] = await Promise.all([
    fetchDailyBars('$SPX.X', barCount),
    fetchDailyBars('$TNX.X', barCount),
    fetchDailyBars('UUP', barCount),
    fetchQuotes(['$SPX.X', '$TNX.X', 'UUP']),
  ]);

  // Align dates — use SPX dates as reference
  const spxDates = spxBars.map((b) => b.TimeStamp.slice(0, 10));
  const tnxMap = new Map(tnxBars.map((b) => [b.TimeStamp.slice(0, 10), b]));
  const dxyMap = new Map(dxyBars.map((b) => [b.TimeStamp.slice(0, 10), b]));

  const alignedDates: string[] = [];
  const spxCloses: number[] = [];
  const tnxCloses: number[] = [];
  const dxyCloses: number[] = [];

  for (let i = 0; i < spxBars.length; i++) {
    const date = spxDates[i];
    const tnxBar = tnxMap.get(date);
    const dxyBar = dxyMap.get(date);
    if (tnxBar && dxyBar) {
      alignedDates.push(date);
      spxCloses.push(spxBars[i].Close);
      tnxCloses.push(tnxBar.Close);
      dxyCloses.push(dxyBar.Close);
    }
  }

  // Compute z-scores
  const spxZ = volScaledZScores(spxCloses, lookback, volWindow);
  const tnxZ = volScaledZScores(tnxCloses, lookback, volWindow);
  const dxyZ = volScaledZScores(dxyCloses, lookback, volWindow);

  // Compute linkage
  const linkageArr = computeLinkage(spxZ, tnxZ, dxyZ, 60);

  // Build timeline (skip the warmup period)
  const startIdx = Math.max(lookback, volWindow) + 10;
  const timeline: RegimeTimelinePoint[] = [];
  for (let i = startIdx; i < alignedDates.length; i++) {
    timeline.push({
      date: alignedDates[i],
      regime: classifyRegime(spxZ[i], tnxZ[i], dxyZ[i]),
      spxZ: +spxZ[i].toFixed(3),
      tnxZ: +tnxZ[i].toFixed(3),
      dxyZ: +dxyZ[i].toFixed(3),
      linkage: +linkageArr[i].toFixed(3),
    });
  }

  // Compute frequency table — track regime runs and their returns
  const regimeRuns: Map<RegimeLabel, { durations: number[]; spxRets: number[]; tnxRets: number[]; dxyRets: number[] }> = new Map();

  function recordRun(regime: RegimeLabel, runStart: number, runEnd: number) {
    const entry = regimeRuns.get(regime) ?? { durations: [], spxRets: [], tnxRets: [], dxyRets: [] };
    const duration = runEnd - runStart;
    entry.durations.push(duration);
    // Map timeline indices back to closes array indices
    const si = startIdx + runStart;
    const ei = startIdx + runEnd; // day after run ends = entry into next regime
    if (si < spxCloses.length && ei < spxCloses.length && duration > 0) {
      // Store daily average return (total return / duration) for cross-regime comparability
      entry.spxRets.push(((spxCloses[ei] / spxCloses[si]) - 1) * 100 / duration);
      entry.tnxRets.push(((tnxCloses[ei] / tnxCloses[si]) - 1) * 100 / duration);
      entry.dxyRets.push(((dxyCloses[ei] / dxyCloses[si]) - 1) * 100 / duration);
    }
    regimeRuns.set(regime, entry);
  }

  let currentRunRegime: RegimeLabel | null = null;
  let currentRunStart = 0;

  for (let i = 0; i < timeline.length; i++) {
    const r = timeline[i].regime;
    if (r !== currentRunRegime) {
      if (currentRunRegime !== null) {
        recordRun(currentRunRegime, currentRunStart, i);
      }
      currentRunRegime = r;
      currentRunStart = i;
    }
  }
  // Close final run (use last available close for return calc)
  if (currentRunRegime !== null) {
    recordRun(currentRunRegime, currentRunStart, timeline.length - 1);
  }

  const ALL_REGIMES: RegimeLabel[] = [
    'S↑ R↑ D↑', 'S↑ R↑ D↓', 'S↑ R↓ D↑', 'S↑ R↓ D↓',
    'S↓ R↑ D↑', 'S↓ R↑ D↓', 'S↓ R↓ D↑', 'S↓ R↓ D↓',
  ];

  const frequencies: RegimeFrequency[] = ALL_REGIMES.map((regime) => {
    const entry = regimeRuns.get(regime);
    if (!entry || entry.durations.length === 0) {
      return { regime, count: 0, avgDuration: 0, medianSpxReturn: 0, medianTnxReturn: 0, medianDxyReturn: 0 };
    }
    return {
      regime,
      count: entry.durations.length,
      avgDuration: +(entry.durations.reduce((s, v) => s + v, 0) / entry.durations.length).toFixed(1),
      medianSpxReturn: +median(entry.spxRets).toFixed(3),
      medianTnxReturn: +median(entry.tnxRets).toFixed(3),
      medianDxyReturn: +median(entry.dxyRets).toFixed(3),
    };
  });

  // Current values
  const lastIdx = alignedDates.length - 1;
  const currentRegime = classifyRegime(spxZ[lastIdx], tnxZ[lastIdx], dxyZ[lastIdx]);

  // Live quotes
  const quoteMap = new Map(liveQuotes.map((q) => [q.Symbol, q]));
  const spxQ = quoteMap.get('$SPX.X');
  const tnxQ = quoteMap.get('$TNX.X');
  const dxyQ = quoteMap.get('UUP');

  return {
    currentRegime,
    zScores: {
      spx: +spxZ[lastIdx].toFixed(3),
      tnx: +tnxZ[lastIdx].toFixed(3),
      dxy: +dxyZ[lastIdx].toFixed(3),
    },
    linkage: +linkageArr[lastIdx].toFixed(3),
    timeline,
    frequencies,
    liveQuotes: {
      spx: { price: Number(spxQ?.Last) || 0, change: Number(spxQ?.NetChange) || 0, changePct: Number(spxQ?.NetChangePct) || 0 },
      tnx: { price: Number(tnxQ?.Last) || 0, change: Number(tnxQ?.NetChange) || 0, changePct: Number(tnxQ?.NetChangePct) || 0 },
      dxy: { price: Number(dxyQ?.Last) || 0, change: Number(dxyQ?.NetChange) || 0, changePct: Number(dxyQ?.NetChangePct) || 0 },
    },
    asOf: new Date().toISOString(),
  };
}
