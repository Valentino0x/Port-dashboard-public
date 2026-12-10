/**
 * Option repricing shared by the what-if graph (whatif.ts) and the VaR stress
 * rows (var-math.ts): Black-76 on F = S·e^{rT} (an option on a future, or a
 * VIX option on its expiry's forward, uses F = S), T to the expiry's 4 PM ET;
 * at or past expiry an option is worth its intrinsic value.
 *
 * IV per option, first that works:
 *   1. the broker greeks' impliedVolatility ÷ 100 when it's 0.01–5 (never for
 *      VIX options: brokers compute those off spot VIX, not the forward);
 *   2. implied from the option's mark (black76 impliedVol);
 *   3. the underlying's latest 30-day ATM reading (jack_iv_daily);
 *   4. none: the caller moves the option linearly by delta (flagged).
 * When the IV picked prices the option more than 25% away from its mark and
 * the mark itself implies an IV, the mark's IV is used instead (flagged with
 * the IV it replaced): on 2026-11-20 a 0DTE QQQ call's broker IV (66.5%)
 * priced it at 3.52 against a 1.32 mark, so a −10% move "lost" $3.5k on a
 * position worth $1.3k.
 *
 * A repriced change is floored at −mark per unit: an option is never worth
 * less than 0, so a long loses at most its premium and a short gains at most
 * the premium received.
 *
 * VIX options settle on the expiry's forward, not spot VIX. Without that
 * forward (the vol monitor's put-call-parity forwards, src/vol/skew.ts) a VIX
 * option is not priced at all — never by Schwab's spot-based delta.
 */
import type { UnifiedPosition } from '../brokers/types';
import { black76, impliedVol } from '../vol/black76';
import { etInstant } from '../calendar/et-time';

export const YEAR_MS = 365 * 86_400_000;

export interface OptionModel {
  S: number;
  K: number;
  isCall: boolean;
  /** On a futures contract (or a VIX forward): F = S, no carry. */
  onFuture: boolean;
  sigma: number;
  r: number;
}

export type IvSource = 'broker' | 'mark' | 'iv30' | 'delta';

/** Black-76 value at underlying `S`, time `T` (years), vol `sigma`; intrinsic at or past expiry. */
export function optionValue(m: OptionModel, S: number, T: number, sigma: number): number {
  const intrinsic = Math.max(m.isCall ? S - m.K : m.K - S, 0);
  if (!(T > 0)) return intrinsic;
  if (!(S > 0)) return m.isCall ? 0 : m.K * Math.exp(-m.r * T);
  const F = m.onFuture ? S : S * Math.exp(m.r * T);
  const v = black76(F, m.K, T, Math.max(sigma, 0.005), m.r, m.isCall);
  return Number.isFinite(v) ? v : intrinsic;
}

/** An option on VIX (any of the roots brokers report: VIX, VIXW, $VIX, $VIX.X). */
export function isVixOption(pos: UnifiedPosition): boolean {
  const root = (pos.underlyingSymbol ?? pos.symbol).trim().toUpperCase().replace(/^[$^]/, '').replace(/\.X$/, '');
  return root === 'VIX' || root === 'VIXW';
}

/** An option whose underlying is a futures contract. */
export const isFuturesOption = (pos: UnifiedPosition) => (pos.underlyingSymbol ?? '').startsWith('/');

/** The option's IV by the order in the header; null = none worked (linear by delta). */
export function pickIv(
  pos: UnifiedPosition,
  S: number | null,
  T: number,
  r: number,
  iv30: number | null | undefined,
  /** F = S (futures options, VIX on its forward); defaults to "underlying is a future". */
  onFuture: boolean = isFuturesOption(pos),
): { iv: number | null; source: IvSource } {
  const broker = pos.greeks?.impliedVolatility;
  if (!isVixOption(pos) && broker != null && Number.isFinite(broker)) {
    const v = broker / 100;
    if (v >= 0.01 && v <= 5) return { iv: v, source: 'broker' };
  }
  const mark = Math.abs(pos.currentPrice);
  const K = pos.strikePrice;
  if (S != null && S > 0 && K != null && K > 0 && T > 0 && mark > 0) {
    const F = onFuture ? S : S * Math.exp(r * T);
    const v = impliedVol(mark, F, K, T, r, pos.optionType !== 'put');
    if (v != null && v >= 0.01 && v <= 5) return { iv: v, source: 'mark' };
  }
  if (iv30 != null && Number.isFinite(iv30) && iv30 >= 0.01 && iv30 <= 5) return { iv: iv30, source: 'iv30' };
  return { iv: null, source: 'delta' };
}

export interface PricingContext {
  nowMs: number;
  r: number;
  /** Epoch ms of an expiry date's settlement; default 4 PM ET that day. */
  expiryMs?: (ymd: string) => number;
  /** The underlying's 30-day ATM IV (decimal), the third IV source. */
  iv30?: number | null;
  /** VIX options: this expiry's forward. Without it a VIX option is left unpriced. */
  vixForward?: number | null;
}

export interface ResolvedOption {
  /** Null = not priced (no IV, price, strike or expiry; or a VIX option without a forward). */
  model: OptionModel | null;
  /** Expiry instant (ms); NaN when the position carries no expiry. */
  expiry: number;
  /** Years to expiry now. */
  T0: number;
  /** The model's value now. */
  base: number | null;
  iv: number | null;
  ivSource: IvSource;
  vix: boolean;
  /** The price the model runs on: the underlying, or the VIX forward. */
  S: number | null;
  flags: string[];
}

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

/** Price one option position at its underlying price `S` (see the header). */
export function resolveOption(pos: UnifiedPosition, S: number | null, ctx: PricingContext): ResolvedOption {
  const flags: string[] = [];
  const vix = isVixOption(pos);
  const K = pos.strikePrice != null && pos.strikePrice > 0 ? pos.strikePrice : null;
  const expDate = (pos.expirationDate ?? '').slice(0, 10);
  const expiry = /^\d{4}-\d{2}-\d{2}$/.test(expDate) ? (ctx.expiryMs ?? ((d: string) => etInstant(d, '16:00')))(expDate) : NaN;
  const T0 = Number.isFinite(expiry) ? Math.max(0, (expiry - ctx.nowMs) / YEAR_MS) : 0;
  const none = (more: string[] = []): ResolvedOption => ({
    model: null, expiry, T0, base: null, iv: null, ivSource: 'delta', vix, S: vix ? null : S, flags: [...flags, ...more],
  });

  let onFuture = isFuturesOption(pos);
  // Number(): bar closes have arrived as strings (TradeStation barcharts).
  let Sm = S != null && Number.isFinite(Number(S)) ? Number(S) : null;
  if (vix) {
    const f = ctx.vixForward;
    if (f == null || !(f > 0)) return none([`VIX option without the ${expDate || '?'} forward: left out (spot VIX isn't what it settles on)`]);
    Sm = f;
    onFuture = true;
  }
  if (Sm == null || !(Sm > 0) || K == null || !Number.isFinite(expiry)) return none();

  const picked = pickIv(pos, Sm, T0, ctx.r, ctx.iv30, onFuture);
  if (picked.iv == null) return none();
  const isCall = pos.optionType !== 'put';
  let model: OptionModel = { S: Sm, K, isCall, onFuture, sigma: picked.iv, r: ctx.r };
  let base = optionValue(model, Sm, T0, model.sigma);
  let source: IvSource = picked.source;

  const mark = Math.abs(pos.currentPrice);
  if (mark > 0.05 && Math.abs(base - mark) / mark > 0.25) {
    let replaced = false;
    if (source !== 'mark' && T0 > 0) {
      const F = onFuture ? Sm : Sm * Math.exp(ctx.r * T0);
      const v = impliedVol(mark, F, K, T0, ctx.r, isCall);
      if (v != null && v >= 0.01 && v <= 5) {
        flags.push(`IV from the mark ${pct(v)}: the ${source} IV ${pct(model.sigma)} priced it at ${base.toFixed(2)} vs mark ${mark.toFixed(2)}`);
        model = { ...model, sigma: v };
        base = optionValue(model, Sm, T0, v);
        source = 'mark';
        replaced = true;
      }
    }
    if (!replaced) {
      flags.push(`model ${base.toFixed(2)} vs mark ${mark.toFixed(2)} (IV from ${source}; the mark implies no IV at ${Sm.toFixed(2)})`);
    }
  }
  return { model, expiry, T0, base, iv: model.sigma, ivSource: source, vix, S: Sm, flags };
}

/**
 * Per-unit change in a priced option's value when its underlying (or VIX
 * forward) moves to S1 by time T1 at vol `sigma`: model(S1, T1, σ) − model now,
 * floored at −mark (see the header). `mark` ≤ 0 disables the floor.
 */
export function repricedChange(model: OptionModel, base: number, mark: number, S1: number, T1: number, sigma: number): number {
  const d = optionValue(model, S1, T1, sigma) - base;
  return mark > 0 ? Math.max(d, -mark) : d;
}
