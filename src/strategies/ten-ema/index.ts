/**
 * The 10 EMA strat (pure): src/strategies/ten-ema/. The study harness
 * (src/research/ten-ema/) and Phase 2's live engine both import it, so paper
 * trading runs exactly the tested code. spec.ts holds every parameter and its
 * hash; ema.ts the series math; detector.ts the streak / tag pass;
 * simulate.ts one trade; filters.ts the quality checks; multi-tf.ts the
 * timeframes and their alignment; fingerprint.ts the code hash beside
 * spec.ts's specHash.
 */
import { detect, DetectResult } from './detector';
import { simulate, Instrument, SimResult, STOCK_INSTRUMENT, CostSpec } from './simulate';
import { PRIMARY, Timeframe, Variant } from './spec';
import type { TenEmaBar, TenEmaEvent } from './types';

export * from './types';
export * from './spec';
export * from './ema';
export * from './detector';
export * from './simulate';
export * from './filters';
export * from './multi-tf';
export * from './fingerprint';

export interface SeriesTrade {
  event: TenEmaEvent;
  result: SimResult;
}

export interface SeriesRun extends DetectResult {
  trades: SeriesTrade[];
}

/**
 * Detect and simulate one timeframe of one instrument: every fill opens a
 * trade (unless one is open), simulated to its exit, and the tags while it is
 * open come back as add-candidates.
 */
export function runSeries(bars: TenEmaBar[], opts: {
  timeframe: Timeframe;
  variant?: Partial<Variant>;
  instrument?: Instrument;
  finer?: (barIndex: number) => TenEmaBar[] | null | undefined;
  maxLossUsd?: number;
  costs?: CostSpec;
}): SeriesRun {
  const variant: Variant = { ...PRIMARY, ...opts.variant };
  const instrument = opts.instrument ?? STOCK_INSTRUMENT;
  const trades: SeriesTrade[] = [];
  const det = detect(bars, {
    variant,
    tick: instrument.tick,
    tickBps: instrument.tickBps,
    openUntil: (event, ctx) => {
      const result = simulate({
        bars, ema: ctx.ema, fill: event, timeframe: opts.timeframe, variant, instrument,
        finer: opts.finer, maxLossUsd: opts.maxLossUsd, costs: opts.costs, completed: ctx.ema.length,
      });
      if (!result) return null;
      trades.push({ event, result });
      return result.exitBar;
    },
  });
  return { ...det, trades };
}
