import { fetchMultipleFredSeries, type FredObservation } from './fred-client';

export interface InflationDataPoint {
  date: string;
  index: number;
  mom: number | null;    // Month-over-month % change
  yoy: number | null;    // Year-over-year % change
  ann1m: number | null;  // 1-month annualized
  ann2m: number | null;  // 2-month annualized
  ann3m: number | null;  // 3-month annualized
}

export interface InflationSeries {
  name: string;
  seriesId: string;
  latest: InflationDataPoint | null;
  history: InflationDataPoint[];
}

export interface ExpectationPoint {
  date: string;
  value: number;
}

export interface InflationExpectations {
  breakeven5y: ExpectationPoint[];
  breakeven10y: ExpectationPoint[];
  forward5y5y: ExpectationPoint[];
  michigan1y: ExpectationPoint[];
  clevelandFed1y: ExpectationPoint[];
  clevelandFed10y: ExpectationPoint[];
}

export interface InflationResponse {
  cpi: InflationSeries;
  coreCpi: InflationSeries;
  pce: InflationSeries;
  corePce: InflationSeries;
  ppi: InflationSeries;
  corePpi: InflationSeries;
  expectations: InflationExpectations;
  asOf: string;
}

const SERIES_MAP = {
  cpi: { id: 'CPIAUCSL', name: 'CPI' },
  coreCpi: { id: 'CPILFESL', name: 'Core CPI' },
  pce: { id: 'PCEPI', name: 'PCE' },
  corePce: { id: 'PCEPILFE', name: 'Core PCE' },
  ppi: { id: 'PPIFIS', name: 'PPI' },
  corePpi: { id: 'PPIFES', name: 'Core PPI' },
} as const;

/** Return the "YYYY-MM" key `back` calendar months before the given FRED date. */
function monthKeyBack(date: string, back: number): string {
  const [y, m] = date.split('-').map(Number); // m is 1-12
  const total = y * 12 + (m - 1) - back;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

const round3 = (x: number | null): number | null => (x == null ? null : +x.toFixed(3));

function computeInflationPoints(observations: FredObservation[]): InflationDataPoint[] {
  if (observations.length < 13) return [];

  // Index values by calendar month so lookbacks reference the correct month by
  // DATE, not by array position. FRED occasionally has a missing print (value
  // '.') which the client strips — e.g. Oct 2025 CPI. Positional i-12 indexing
  // would then silently pair the wrong months (a 13-month YoY). Absent months
  // yield undefined here, so the dependent rate is emitted as null (chart gap).
  const byMonth = new Map<string, number>();
  for (const o of observations) byMonth.set(o.date.slice(0, 7), o.value);

  const points: InflationDataPoint[] = [];

  for (let i = 12; i < observations.length; i++) {
    const curr = observations[i];
    const prev1 = byMonth.get(monthKeyBack(curr.date, 1));
    const prev2 = byMonth.get(monthKeyBack(curr.date, 2));
    const prev3 = byMonth.get(monthKeyBack(curr.date, 3));
    const prev12 = byMonth.get(monthKeyBack(curr.date, 12));

    const mom = prev1 != null ? ((curr.value / prev1) - 1) * 100 : null;
    const yoy = prev12 != null ? ((curr.value / prev12) - 1) * 100 : null;

    // Annualized rates from 1/2/3 month windows
    const ann1m = prev1 != null ? (Math.pow(curr.value / prev1, 12) - 1) * 100 : null;
    const ann2m = prev2 != null ? (Math.pow(curr.value / prev2, 6) - 1) * 100 : null;
    const ann3m = prev3 != null ? (Math.pow(curr.value / prev3, 4) - 1) * 100 : null;

    points.push({
      date: curr.date,
      index: curr.value,
      mom: round3(mom),
      yoy: round3(yoy),
      ann1m: round3(ann1m),
      ann2m: round3(ann2m),
      ann3m: round3(ann3m),
    });
  }

  return points;
}

function buildSeries(
  name: string,
  seriesId: string,
  observations: FredObservation[],
): InflationSeries {
  const history = computeInflationPoints(observations);
  return {
    name,
    seriesId,
    latest: history.length > 0 ? history[history.length - 1] : null,
    history,
  };
}

const EXPECTATIONS_SERIES = {
  breakeven5y: 'T5YIE',
  breakeven10y: 'T10YIE',
  forward5y5y: 'T5YIFR',
  michigan1y: 'MICH',
  clevelandFed1y: 'EXPINF1YR',
  clevelandFed10y: 'EXPINF10YR',
} as const;

function toExpPoints(obs: FredObservation[]): ExpectationPoint[] {
  return obs.map((o) => ({ date: o.date, value: o.value }));
}

export async function computeInflation(): Promise<InflationResponse> {
  const inflationIds = Object.values(SERIES_MAP).map((s) => s.id);
  const expectationIds = Object.values(EXPECTATIONS_SERIES);
  const allIds = [...inflationIds, ...expectationIds];
  const data = await fetchMultipleFredSeries(allIds, 120);

  const result: Record<string, InflationSeries> = {};
  for (const [key, meta] of Object.entries(SERIES_MAP)) {
    const obs = data.get(meta.id) ?? [];
    result[key] = buildSeries(meta.name, meta.id, obs);
  }

  const expectations: InflationExpectations = {
    breakeven5y: toExpPoints(data.get(EXPECTATIONS_SERIES.breakeven5y) ?? []),
    breakeven10y: toExpPoints(data.get(EXPECTATIONS_SERIES.breakeven10y) ?? []),
    forward5y5y: toExpPoints(data.get(EXPECTATIONS_SERIES.forward5y5y) ?? []),
    michigan1y: toExpPoints(data.get(EXPECTATIONS_SERIES.michigan1y) ?? []),
    clevelandFed1y: toExpPoints(data.get(EXPECTATIONS_SERIES.clevelandFed1y) ?? []),
    clevelandFed10y: toExpPoints(data.get(EXPECTATIONS_SERIES.clevelandFed10y) ?? []),
  };

  return {
    cpi: result.cpi,
    coreCpi: result.coreCpi,
    pce: result.pce,
    corePce: result.corePce,
    ppi: result.ppi,
    corePpi: result.corePpi,
    expectations,
    asOf: new Date().toISOString(),
  };
}
