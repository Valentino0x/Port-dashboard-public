/**
 * Doji & Coil scan — every tunable in one place. Override per run by passing
 * `config` into scan(); the dashboard router passes none, so these are live.
 */
export interface DojiCoilConfig {
  benchmark: string;

  // Doji: body / range must be <= dojiBodyPct, and the bar's range must be
  // >= dojiMinRangeATR x ATR(atrLength) on that timeframe (when ATR exists).
  dojiBodyPct: number;
  dojiMinRangeATR: number;
  atrLength: number;

  // Coil: inside bar that is also the narrowest of the last coilNR bars
  // (an "NR4 inside"); two consecutive inside bars qualify outright.
  coilNR: number;

  // Signal state machine.
  lookbackBars: number;    // how far back to look for a pattern bar
  watchMaxBars: number;    // Watch expires after this many bars without resolution
  pullbackMaxBars: number; // Pullback valid this many bars after the trigger

  // EMA column.
  weeklyEmaLength: number;
  dailyEmaLength: number;

  // RS column.
  rsEmaLength: number;

  // Price context.
  sma1: number;
  sma2: number;
  highLookback: number;

  // Data depth. Daily bars come from the Idea Engine cache (~5 years), which
  // is what lets the quarterly timeframe carry an ATR filter at all.
  dailyBarsBack: number;
  intradayBarsBack: number;

  // Timeframe display order (highest first).
  timeframes: Timeframe[];
}

export type Timeframe = 'QTR' | 'MO' | 'WK' | '2D' | '4H';

export const DEFAULT_CONFIG: DojiCoilConfig = {
  benchmark: 'QQQ',

  dojiBodyPct: 0.10,
  dojiMinRangeATR: 0.5,
  atrLength: 14,

  coilNR: 4,

  lookbackBars: 6,
  watchMaxBars: 3,
  pullbackMaxBars: 5,

  weeklyEmaLength: 10,
  dailyEmaLength: 21,

  rsEmaLength: 10,

  sma1: 50,
  sma2: 200,
  highLookback: 50,

  dailyBarsBack: 1300,
  intradayBarsBack: 80,

  timeframes: ['QTR', 'MO', 'WK', '2D', '4H'],
};
