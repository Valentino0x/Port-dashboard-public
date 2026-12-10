import { UnifiedPosition } from '../brokers/types';
import { etToday } from '../util/market-hours';
import { fetchAlignedHistory } from './price-history';
import { BENCH, DailyBar, emptyVarResult, extractUnderlyings, grossValue, positionKey, varFromHistory, VarResult } from './var-math';
import { isVixOption } from './option-model';
import { latestIv30, riskFreeRate, vixForwards } from './whatif-live';

export type { StressScenario, VarResult } from './var-math';

/**
 * Value at Risk and stress scenarios for the Risk tab. The math lives in
 * var-math.ts (pure, tested in tests/risk-var.test.ts): options count at their
 * dollar delta on the underlying, VaR is the percentile of the dollar P&L
 * Σ exposure × return over the aligned history, and the SPX rows move stocks,
 * options and index futures by their beta vs SPY — options fully repriced
 * with the what-if graph's model and IV chain (r, 30-day IVs, VIX forwards
 * gathered here the way whatif-live.ts does).
 */
export async function computeVaR(
  positions: UnifiedPosition[],
  days = 90,
  /** Account NAV for the percent fields; falls back to gross market value. */
  nav?: number | null,
): Promise<VarResult> {
  // Crypto has no usable TradeStation history — TS returns sparse/garbage daily
  // bars for some tickers (e.g. USDC: ~monthly bars over a decade), which
  // collapses date alignment and zeroes out VaR. VaR models the traditional
  // book (equities/options/futures); exclude crypto here.
  positions = positions.filter((p) => p.assetType !== 'crypto');
  const symbols = extractUnderlyings(positions);
  if (symbols.length === 0 || grossValue(positions) === 0) return emptyVarResult();

  // SPY rides along for the SPX rows' betas; it only enters the VaR if held.
  const all = symbols.includes(BENCH) ? symbols : [...symbols, BENCH];
  const history = await fetchAlignedHistory(all, days);

  // Betas read each symbol's own bars, not the aligned ones: the aligned dates
  // are the intersection over every holding, so one recent listing would cut
  // every series below betaOf's minimum and set every beta to 1. A one-symbol
  // fetch returns that symbol's bars from the per-symbol cache the call above
  // just filled; symbols that came back empty are skipped, so no new requests.
  const bars = new Map<string, DailyBar[]>();
  await Promise.all(
    all
      .filter((s) => (history.closes.get(s)?.length ?? 0) > 0)
      .map(async (s) => {
        const own = await fetchAlignedHistory([s], days);
        const c = own.closes.get(s) ?? [];
        if (c.length === own.dates.length) bars.set(s, own.dates.map((date, i) => ({ date, close: c[i] })));
      }),
  );

  // Option repricing inputs for the stress rows.
  const options = positions.filter((p) => p.assetType === 'option');
  const now = new Date();
  const optionKeys = [...new Set(options.map(positionKey))];
  const pricing = {
    r: riskFreeRate(etToday(now)).r,
    iv30: latestIv30(optionKeys.filter((k) => !k.startsWith('/') && !k.startsWith('$'))),
    vixForwards: options.some(isVixOption) ? await vixForwards() : new Map<string, number>(),
  };
  return varFromHistory(positions, { ...history, bars }, now, nav, pricing);
}
