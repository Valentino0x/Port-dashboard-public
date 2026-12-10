import { fetchQuotes } from '../brokers/tradestation/quotes';
import { fetchFredSeries } from './fred-client';
import { FOMC_MEETINGS, daysInMonth, meetingDayOfMonth, getUpcomingMeetings } from './fomc-dates';
import type { FomcMeeting } from './fomc-dates';

const MONTH_CODES = ['F', 'G', 'H', 'J', 'K', 'M', 'N', 'Q', 'U', 'V', 'X', 'Z'];

export interface ImpliedPathPoint {
  label: string;     // "Apr 26", "May 26", etc.
  date: string;      // YYYY-MM-DD (first of month)
  impliedRate: number;
  isMeeting: boolean;
}

/** Probability of the target range sitting at a given level after a meeting. */
export interface RangeProb {
  /** Lower bound of the 25bp target range, in bps (e.g. 350 = 3.50–3.75%). */
  lowerBps: number;
  label: string; // "350-375"
  prob: number;  // 0–100
}

export interface MeetingProbs {
  date: string;
  label: string;
  impliedRate: number;
  preRate: number;
  postRate: number;
  change: number;     // bps change vs the previous meeting's post rate (chained)
  cumChange: number;  // cumulative bps change from current FFR
  /** FedWatch-style distribution over target ranges after this meeting. */
  rangeDist: RangeProb[];
}

export interface StirData {
  currentFFR: number;
  /** Lower bound of the current target range in bps (upper = +25). */
  currentRangeBps: number;
  terminalRate: number;
  spreads: {
    frontToTerminal: number;
    terminalTo6M: number;
    terminalTo12M: number;
  };
  impliedPath: ImpliedPathPoint[];
  meetings: MeetingProbs[];
  asOf: string;
}

/** Generate FF (Fed Funds futures) symbol for a given month/year — e.g. FFJ26 for Apr 2026.
 *  TradeStation uses "FF" as the root for 30-Day Federal Funds futures. */
function ffSymbol(month: number, year: number): string {
  const code = MONTH_CODES[month - 1];
  const yr = String(year % 100).padStart(2, '0');
  return `FF${code}${yr}`;
}

/** Build the list of FF symbols covering upcoming FOMC meetings + a buffer. */
function getFfSymbolRange(): { symbol: string; month: number; year: number; label: string }[] {
  const now = new Date();
  const startMonth = now.getMonth() + 1; // 1-based
  const startYear = now.getFullYear();
  const symbols: { symbol: string; month: number; year: number; label: string }[] = [];
  const MONTHS_AHEAD = 18;

  let m = startMonth;
  let y = startYear;
  for (let i = 0; i < MONTHS_AHEAD; i++) {
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    symbols.push({
      symbol: ffSymbol(m, y),
      month: m,
      year: y,
      label: `${monthNames[m - 1]} ${String(y % 100).padStart(2, '0')}`,
    });
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return symbols;
}

export async function computeStir(): Promise<StirData> {
  // Fetch FF quotes and current FFR in parallel
  const ffRange = getFfSymbolRange();
  const [quotes, ffrData] = await Promise.all([
    fetchQuotes(ffRange.map((z) => z.symbol)).catch((err) => {
      console.error('[stir] fetchQuotes failed:', String(err));
      return [];
    }),
    fetchFredSeries('DFF', 5, 'desc'),
  ]);

  // Build quote map. TS returns prices as STRINGS, and never-traded back
  // months quote Last "0" — coerce, fall back Last → Close → PreviousClose,
  // and accept only prices in a sane FF band (80–100.5 ⇒ implied −0.5%…20%).
  // A "0" that slips through reads as a 100% implied rate and wrecks the
  // chart scale and the meeting chain.
  const quoteMap = new Map<string, number>();
  for (const q of quotes) {
    const px = [q.Last, (q as { Close?: unknown }).Close, (q as { PreviousClose?: unknown }).PreviousClose]
      .map(Number)
      .find((x) => Number.isFinite(x) && x > 80 && x < 100.5);
    if (px != null) quoteMap.set(q.Symbol, px);
  }

  // Current month's FF contract is a good proxy for actual FFR when FRED is unavailable
  const frontMonthPrice = quoteMap.get(ffRange[0]?.symbol ?? '') ?? 0;
  const frontMonthRate = frontMonthPrice > 0 ? +(100 - frontMonthPrice).toFixed(4) : 4.33;
  const currentFFR = ffrData.length > 0 ? ffrData[ffrData.length - 1].value : frontMonthRate;

  // Build implied path — implied rate = 100 - FF price
  const impliedPath: ImpliedPathPoint[] = [];
  const rateByMonthKey = new Map<string, number>();

  for (const z of ffRange) {
    const price = quoteMap.get(z.symbol);
    if (price == null) continue;
    const impliedRate = +(100 - price).toFixed(4);
    const dateKey = `${z.year}-${String(z.month).padStart(2, '0')}`;
    rateByMonthKey.set(dateKey, impliedRate);

    const meetings = FOMC_MEETINGS.filter(
      (m) => m.settlementMonth === z.month && m.settlementYear === z.year,
    );
    impliedPath.push({
      label: z.label,
      date: `${z.year}-${String(z.month).padStart(2, '0')}-01`,
      impliedRate,
      isMeeting: meetings.length > 0,
    });
  }

  // Meeting-by-meeting probabilities, CME FedWatch style. Each meeting's
  // chained expected move (post-rate vs the previous meeting's post-rate) is
  // split across the two adjacent 25bp outcomes by linear interpolation —
  // symmetric, so hikes price the same way cuts do. Convolving those move
  // distributions meeting over meeting yields the FedWatch matrix: a
  // probability distribution over TARGET RANGES after every meeting.
  const currentRangeBps = Math.floor(currentFFR / 0.25) * 25;
  const upcomingMeetings = getUpcomingMeetings(10);
  const meetings: MeetingProbs[] = [];
  let previousPostRate = currentFFR;
  // Distribution over cumulative moves (bps, multiples of 25) → probability 0–1.
  let cumDist = new Map<number, number>([[0, 1]]);

  for (let i = 0; i < upcomingMeetings.length; i++) {
    const mtg = upcomingMeetings[i];
    const monthKey = `${mtg.settlementYear}-${String(mtg.settlementMonth).padStart(2, '0')}`;
    const impliedMonthRate = rateByMonthKey.get(monthKey);

    if (impliedMonthRate == null) continue;

    // Pre-meeting rate: use the prior month's FF implied rate if available,
    // otherwise use the previous meeting's post rate.
    const prevMonth = mtg.settlementMonth === 1 ? 12 : mtg.settlementMonth - 1;
    const prevYear = mtg.settlementMonth === 1 ? mtg.settlementYear - 1 : mtg.settlementYear;
    const prevMonthKey = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
    const prevMonthRate = rateByMonthKey.get(prevMonthKey);

    // Post-meeting rate isolation:
    // R_implied = (R_pre * d + R_post * (D - d)) / D
    // R_post = (R_implied * D - R_pre * d) / (D - d)
    const D = daysInMonth(mtg.settlementYear, mtg.settlementMonth);
    const d = meetingDayOfMonth(mtg.date); // day of meeting
    const preRate = prevMonthRate ?? previousPostRate;

    // Late-month meetings leave the isolation formula dividing by a tiny
    // (D − d), amplifying quote noise in illiquid back months ~10×. CME's
    // method: when the FOLLOWING month is meeting-free, its contract trades
    // entirely at the post-meeting rate — use it directly for second-half
    // meetings instead of isolating.
    const nMonth = mtg.settlementMonth === 12 ? 1 : mtg.settlementMonth + 1;
    const nYear = mtg.settlementMonth === 12 ? mtg.settlementYear + 1 : mtg.settlementYear;
    const nextMonthRate = rateByMonthKey.get(`${nYear}-${String(nMonth).padStart(2, '0')}`);
    const nextMonthHasMeeting = FOMC_MEETINGS.some(
      (m) => m.settlementMonth === nMonth && m.settlementYear === nYear,
    );

    let postRate: number;
    if (d > D / 2 && !nextMonthHasMeeting && nextMonthRate != null) {
      postRate = nextMonthRate;
    } else if (D - d === 0) {
      // Meeting on last day of month — implied rate IS the pre-meeting rate effectively
      postRate = impliedMonthRate;
    } else {
      postRate = +((impliedMonthRate * D - preRate * d) / (D - d)).toFixed(4);
    }

    // Clamp to reasonable range
    postRate = Math.max(0, Math.min(postRate, 10));

    // Chained move: vs the previous meeting's post rate, so per-meeting moves
    // sum exactly to the cumulative change and the convolution stays honest.
    const chainChangeBps = (postRate - previousPostRate) * 100;
    const cumChangeBps = +((postRate - currentFFR) * 100).toFixed(1);

    // Two-point move distribution across the adjacent 25bp outcomes.
    const steps = chainChangeBps / 25;
    const low = Math.floor(steps + 1e-9);
    const frac = Math.min(Math.max(steps - low, 0), 1);
    const moveDist: [number, number][] = frac < 1e-6
      ? [[low * 25, 1]]
      : [[low * 25, 1 - frac], [(low + 1) * 25, frac]];

    // Convolve into the cumulative distribution; prune dust.
    const next = new Map<number, number>();
    for (const [cum, p] of cumDist) {
      for (const [move, q] of moveDist) {
        const key = cum + move;
        next.set(key, (next.get(key) ?? 0) + p * q);
      }
    }
    cumDist = new Map([...next].filter(([, p]) => p >= 0.0005));

    const rangeDist: RangeProb[] = [...cumDist]
      .map(([cum, p]) => {
        const lowerBps = currentRangeBps + cum;
        return { lowerBps, label: `${lowerBps}-${lowerBps + 25}`, prob: +(p * 100).toFixed(1) };
      })
      .filter((r) => r.prob >= 0.1)
      .sort((a, b) => a.lowerBps - b.lowerBps);

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    meetings.push({
      date: mtg.date,
      label: `${monthNames[mtg.settlementMonth - 1]} ${mtg.settlementYear}`,
      impliedRate: impliedMonthRate,
      preRate,
      postRate,
      change: +chainChangeBps.toFixed(1),
      cumChange: cumChangeBps,
      rangeDist,
    });

    previousPostRate = postRate;
  }

  // Terminal rate = minimum implied rate in the path
  const allRates = impliedPath.map((p) => p.impliedRate);
  const terminalRate = allRates.length > 0 ? Math.min(...allRates) : currentFFR;

  // Find terminal rate index and compute spreads
  const frontRate = allRates[0] ?? currentFFR;
  const termIdx = allRates.indexOf(terminalRate);
  const rate6m = allRates[Math.min(termIdx + 6, allRates.length - 1)] ?? terminalRate;
  const rate12m = allRates[Math.min(termIdx + 12, allRates.length - 1)] ?? terminalRate;

  return {
    currentFFR,
    currentRangeBps,
    terminalRate,
    spreads: {
      frontToTerminal: +((frontRate - terminalRate) * 100).toFixed(1),
      terminalTo6M: +((rate6m - terminalRate) * 100).toFixed(1),
      terminalTo12M: +((rate12m - terminalRate) * 100).toFixed(1),
    },
    impliedPath,
    meetings,
    asOf: new Date().toISOString(),
  };
}

