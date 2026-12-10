/**
 * Named screens: a filter formula + an optional ranking + an optional top-N
 * cut. Membership is recorded per completed session (jack_screen_members),
 * and a symbol that joins a screen it wasn't in the session before raises a
 * screen_enter event. Builtins are seeded once and can be edited or disabled.
 */
import { compileFormula, CompiledFormula, FormulaContext } from './formula';
import { MemberRow } from './db';
import { ScreenDef, ScreenerRow } from './types';
import { DailyBar } from '../ideas/types';

export const BUILTIN_SCREENS: ScreenDef[] = [
  {
    name: 'large_cap_leaders',
    description: 'large caps (>$10B) leading on 6-month relative strength',
    formula: 'mcap > 10b and kind == "stock" and rs6m > 0',
    rankBy: 'rs6m',
    rankDesc: true,
    topN: 25,
    builtin: true,
    enabled: true,
  },
  {
    name: 'emerging_rs',
    description: '1m relative strength surging while 3m is still middling: early rotation candidates',
    formula: 'rs_rank_1m >= 85 and between(rs_rank_3m, 25, 70) and dollar_vol > 20m',
    rankBy: 'rs1m',
    rankDesc: true,
    topN: 25,
    builtin: true,
    enabled: true,
  },
  {
    name: 'new_highs',
    description: 'closing at a fresh 52-week high on above-average volume',
    formula: 'close >= highest(close, 252) and rvol >= 1.2',
    rankBy: 'rvol',
    rankDesc: true,
    topN: null,
    builtin: true,
    enabled: true,
  },
  {
    name: 'pullback_leaders',
    description: 'RS leaders (top 20%) pulled back to within 3% of the 50-day, still above the 200-day',
    formula: 'rs_rank >= 80 and between(dist_sma50, -3, 3) and close > sma(close, 200)',
    rankBy: 'rs_rank',
    rankDesc: true,
    topN: null,
    builtin: true,
    enabled: true,
  },
  {
    name: 'volume_thrust',
    description: 'up 4%+ on at least twice normal volume',
    formula: 'chg1d >= 4 and rvol >= 2',
    rankBy: 'rvol',
    rankDesc: true,
    topN: null,
    builtin: true,
    enabled: true,
  },
  {
    name: 'oversold_uptrend',
    description: 'RSI(14) under 35 while still above the 200-day',
    formula: 'rsi14 < 35 and close > sma(close, 200)',
    rankBy: 'rsi14',
    rankDesc: false,
    topN: null,
    builtin: true,
    enabled: true,
  },
];

export interface CompiledScreen {
  def: ScreenDef;
  filter: CompiledFormula;
  rank: CompiledFormula | null;
}

export function compileScreen(def: ScreenDef): CompiledScreen | { error: string } {
  const f = compileFormula(def.formula);
  if (!f.ok) return { error: `formula: ${f.error} (col ${f.pos + 1})` };
  let rank: CompiledFormula | null = null;
  if (def.rankBy && def.rankBy.trim()) {
    const r = compileFormula(def.rankBy);
    if (!r.ok) return { error: `rank: ${r.error} (col ${r.pos + 1})` };
    rank = r.formula;
  }
  return { def, filter: f.formula, rank };
}

export interface ScreenInput {
  row: ScreenerRow;
  bars: DailyBar[];
}

/**
 * Members of one screen over a cross-section. Rank is the position among
 * symbols that pass the filter (1 = best); universeSize is how many passed.
 */
export function evaluateScreen(screen: CompiledScreen, inputs: ScreenInput[], lists?: Map<string, string[]>): MemberRow[] {
  const passed: { symbol: string; score: number }[] = [];
  for (const inp of inputs) {
    const ctx: FormulaContext = {
      bars: inp.bars,
      row: inp.row,
      lists: new Set((lists?.get(inp.row.symbol) ?? []).map((l) => l.toLowerCase())),
    };
    try {
      if (!screen.filter.test(ctx)) continue;
      const score = screen.rank ? screen.rank.value(ctx) : 0;
      passed.push({ symbol: inp.row.symbol, score: Number.isFinite(score) ? score : NaN });
    } catch {
      // A runtime error for one symbol (e.g. too little history) skips it.
    }
  }
  const dir = screen.def.rankDesc ? -1 : 1;
  passed.sort((a, b) => {
    const an = Number.isNaN(a.score), bn = Number.isNaN(b.score);
    if (an || bn) return an === bn ? a.symbol.localeCompare(b.symbol) : an ? 1 : -1;
    return dir * (a.score - b.score) || a.symbol.localeCompare(b.symbol);
  });
  const total = passed.length;
  const cut = screen.def.topN && screen.def.topN > 0 ? passed.slice(0, screen.def.topN) : passed;
  return cut.map((p, i) => ({ symbol: p.symbol, rank: i + 1, universeSize: total }));
}
