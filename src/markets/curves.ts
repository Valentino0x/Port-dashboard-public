import axios from 'axios';
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { Cache } from '../engine/cache';
import { fetchFredSeries, type FredObservation } from '../macro/fred-client';

const MONTH_CODES = ['F', 'G', 'H', 'J', 'K', 'M', 'N', 'Q', 'U', 'V', 'X', 'Z'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const QUARTER_CODES = ['H', 'M', 'U', 'Z'];
const QUARTER_MONTHS = [2, 5, 8, 11]; // 0-indexed months for Mar, Jun, Sep, Dec
const QUARTER_NAMES = ['Q1', 'Q2', 'Q3', 'Q4'];

export interface CurvePoint {
  label: string;
  symbol: string;
  price: number;
  value: number;
}

export interface CurvesResponse {
  timestamp: string;
  crudeOil: CurvePoint[];
  vix: CurvePoint[];
  sofr: CurvePoint[];
  treasury: CurvePoint[];
  move: CurvePoint[];
  creditHY: CurvePoint[];
  creditIG: CurvePoint[];
}

// ── Symbol generation ──

/**
 * Advance month (and year) past the expiry day.
 * @param monthOffset – how many months ahead the contract trades vs calendar
 *   (CL = 1 because "March oil" expires in Feb; VIX = 0)
 * @param expiryDay – approximate day-of-month the front contract expires
 */
function firstActiveMonth(monthOffset: number, expiryDay: number): { month: number; year: number } {
  const now = new Date();
  let month = now.getMonth() + monthOffset;
  let year = now.getFullYear();
  if (now.getDate() > expiryDay) month++;
  while (month >= 12) { month -= 12; year++; }
  return { month, year: year % 100 };
}

function generateCLSymbols(count = 12): { symbol: string; label: string }[] {
  // CL expires ~20th of the month BEFORE delivery (CLK26 May oil expires ~Apr 20)
  let { month, year } = firstActiveMonth(1, 20);
  const results: { symbol: string; label: string }[] = [];

  for (let i = 0; i < count; i++) {
    const code = MONTH_CODES[month];
    const yr = String(year).padStart(2, '0');
    results.push({ symbol: `CL${code}${yr}`, label: `${MONTH_NAMES[month]} ${yr}` });
    month++;
    if (month >= 12) { month = 0; year++; }
  }
  return results;
}

function generateSOFRSymbols(count = 8): { symbol: string; label: string }[] {
  const now = new Date();
  const currentMonth = now.getMonth();
  let year = now.getFullYear() % 100;

  // Find the next quarterly month >= current month
  let qIdx = QUARTER_MONTHS.findIndex(m => m >= currentMonth);
  if (qIdx === -1) { qIdx = 0; year++; }

  // If we're in a quarter month but past expiry (~3rd Wednesday ≈ 20th), advance
  if (QUARTER_MONTHS[qIdx] === currentMonth && now.getDate() > 20) {
    qIdx++;
    if (qIdx >= 4) { qIdx = 0; year++; }
  }

  const results: { symbol: string; label: string }[] = [];
  for (let i = 0; i < count; i++) {
    const qi = qIdx % 4;
    const yr = String(year).padStart(2, '0');
    results.push({ symbol: `SR3${QUARTER_CODES[qi]}${yr}`, label: `${QUARTER_NAMES[qi]} ${yr}` });
    qIdx++;
    if (qIdx % 4 === 0 && i > 0) year++;
  }
  return results;
}

function generateVIXSymbols(count = 9): { symbol: string; label: string }[] {
  // VIX futures expire ~3rd Wednesday of the contract month (≈18th-21st)
  let { month, year } = firstActiveMonth(0, 20);
  const results: { symbol: string; label: string }[] = [];

  for (let i = 0; i < count; i++) {
    const code = MONTH_CODES[month];
    const yr = String(year).padStart(2, '0');
    results.push({ symbol: `VX${code}${yr}`, label: `${MONTH_NAMES[month]} ${yr}` });
    month++;
    if (month >= 12) { month = 0; year++; }
  }
  return results;
}

// ── Treasury yield curve from Treasury.gov ──

const TREASURY_CSV_COLUMNS = [
  { col: '1 Mo', label: '1M' },
  { col: '3 Mo', label: '3M' },
  { col: '6 Mo', label: '6M' },
  { col: '1 Yr', label: '1Y' },
  { col: '2 Yr', label: '2Y' },
  { col: '3 Yr', label: '3Y' },
  { col: '5 Yr', label: '5Y' },
  { col: '7 Yr', label: '7Y' },
  { col: '10 Yr', label: '10Y' },
  { col: '20 Yr', label: '20Y' },
  { col: '30 Yr', label: '30Y' },
];

const treasuryCache = new Cache<CurvePoint[]>();
const TREASURY_TTL = 300_000; // 5 min — data updates once daily

async function fetchTreasuryYields(): Promise<CurvePoint[]> {
  const cached = treasuryCache.get('yields');
  if (cached) return cached;

  try {
    const year = new Date().getFullYear();
    const url = `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${year}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${year}&page&_format=csv`;
    const { data: csv } = await axios.get<string>(url, { timeout: 10_000 });

    const lines = csv.trim().split('\n');
    if (lines.length < 2) return [];

    // Parse header to find column indices
    const header = lines[0].split(',').map(h => h.replace(/"/g, '').trim());
    const row = lines[1].split(',').map(v => v.replace(/"/g, '').trim());

    const points: CurvePoint[] = [];
    for (const { col, label } of TREASURY_CSV_COLUMNS) {
      const idx = header.indexOf(col);
      if (idx === -1) continue;
      const val = parseFloat(row[idx]);
      if (isNaN(val)) continue;
      points.push({ label, symbol: col, price: val, value: val });
    }

    treasuryCache.set('yields', points, TREASURY_TTL);
    return points;
  } catch (err) {
    console.error('[treasury] Failed to fetch yield curve:', (err as Error).message);
    return [];
  }
}

// ── MOVE Index from Yahoo Finance ──

const moveCache = new Cache<CurvePoint[]>();
const MOVE_TTL = 300_000; // 5 min

async function fetchMOVEIndex(): Promise<CurvePoint[]> {
  const cached = moveCache.get('move');
  if (cached) return cached;

  try {
    const { data } = await axios.get<{ chart: { result: Array<{
      timestamp: number[];
      indicators: { quote: Array<{ close: (number | null)[] }> };
    }> } }>(
      'https://query1.finance.yahoo.com/v8/finance/chart/%5EMOVE?range=3mo&interval=1d',
      { timeout: 10_000, headers: { 'User-Agent': 'Mozilla/5.0' } },
    );

    const result = data.chart?.result?.[0];
    if (!result) return [];

    const timestamps = result.timestamp ?? [];
    const closes = result.indicators?.quote?.[0]?.close ?? [];

    const points: CurvePoint[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const close = closes[i];
      if (close == null) continue;
      const d = new Date(timestamps[i] * 1000);
      const label = `${MONTH_ABBR[d.getMonth()]} ${d.getDate()}`;
      points.push({ label, symbol: '^MOVE', price: close, value: close });
    }

    moveCache.set('move', points, MOVE_TTL);
    return points;
  } catch (err) {
    console.error('[move] Failed to fetch MOVE index:', (err as Error).message);
    return [];
  }
}

// ── FRED time series → CurvePoint ──

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fredToPoints(obs: FredObservation[], seriesId: string): CurvePoint[] {
  return obs.map(o => {
    const [, m, d] = o.date.split('-');
    const label = `${MONTH_ABBR[parseInt(m) - 1]} ${parseInt(d)}`;
    return { label, symbol: seriesId, price: o.value, value: o.value };
  });
}

// ── Fetch and transform ──

const curvesCache = new Cache<CurvesResponse>();
const CURVES_TTL = 5_000;

export async function getMarketCurves(): Promise<CurvesResponse> {
  const cached = curvesCache.get('curves');
  if (cached) return cached;

  const clSyms = generateCLSymbols(12);
  const vixSyms = generateVIXSymbols(9);
  const sofrSyms = generateSOFRSymbols(8);

  const allSymbols = [
    ...clSyms.map(s => s.symbol),
    ...vixSyms.map(s => s.symbol),
    ...sofrSyms.map(s => s.symbol),
  ];

  const [quotes, treasury, movePoints, hyObs, igObs] = await Promise.all([
    fetchQuotes(allSymbols),
    fetchTreasuryYields(),
    fetchMOVEIndex(),
    fetchFredSeries('BAMLH0A0HYM2', 90).catch(() => [] as FredObservation[]),
    fetchFredSeries('BAMLC0A0CM', 90).catch(() => [] as FredObservation[]),
  ]);
  const quoteMap = new Map(quotes.map(q => [q.Symbol, q]));

  const crudeOil: CurvePoint[] = clSyms
    .map(s => {
      const q = quoteMap.get(s.symbol);
      const last = Number(q?.Last);
      if (!last) return null;
      return { label: s.label, symbol: s.symbol, price: last, value: last };
    })
    .filter((p): p is CurvePoint => p !== null);

  const vix: CurvePoint[] = vixSyms
    .map(s => {
      const q = quoteMap.get(s.symbol);
      const last = Number(q?.Last);
      if (!last) return null;
      return { label: s.label, symbol: s.symbol, price: last, value: last };
    })
    .filter((p): p is CurvePoint => p !== null);

  const sofr: CurvePoint[] = sofrSyms
    .map(s => {
      const q = quoteMap.get(s.symbol);
      const last = Number(q?.Last);
      if (!last) return null;
      return { label: s.label, symbol: s.symbol, price: last, value: 100 - last };
    })
    .filter((p): p is CurvePoint => p !== null);

  const result: CurvesResponse = {
    timestamp: new Date().toISOString(),
    crudeOil, vix, sofr, treasury,
    move: movePoints,
    creditHY: fredToPoints(hyObs, 'BAMLH0A0HYM2'),
    creditIG: fredToPoints(igObs, 'BAMLC0A0CM'),
  };
  curvesCache.set('curves', result, CURVES_TTL);
  return result;
}
