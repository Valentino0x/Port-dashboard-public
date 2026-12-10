/**
 * The screener's filter language. Small, safe (no eval), and type-checked at
 * compile time so a typo is reported with its column instead of silently
 * matching nothing.
 *
 *   rsi(close, 14) > 60 and close > sma(close, 50)
 *   at.regime == 1 and mcap > 10b and sector == "Technology"
 *   cross_above(close, sma(close, 50)) and rvol > 1.5
 *
 * Values are numbers, series (number[] aligned to the symbol's daily bars,
 * newest last) or strings. Arithmetic and comparisons broadcast scalars over
 * series; a series result is judged on its newest value. Booleans are 1/0;
 * missing data is NaN and makes a comparison unknown, which never passes.
 */
import { DailyBar } from '../ideas/types';
import { ScreenerRow } from './types';
import { atr, ema, highest, lowest, mfi, rollingSum, rsi, sma, stdev } from './indicators';

export type Val = number | number[] | string;
type Ty = 'num' | 'ser' | 'str';

export interface FormulaContext {
  bars: DailyBar[];
  row: ScreenerRow;
  screens?: ReadonlySet<string>;
  lists?: ReadonlySet<string>;
}

// ── Vocabulary ───────────────────────────────────────────────────────────────

const SERIES: Record<string, (b: DailyBar[]) => number[]> = {
  open: (b) => b.map((x) => x.open),
  high: (b) => b.map((x) => x.high),
  low: (b) => b.map((x) => x.low),
  close: (b) => b.map((x) => x.close),
  volume: (b) => b.map((x) => x.volume),
  hl2: (b) => b.map((x) => (x.high + x.low) / 2),
  hlc3: (b) => b.map((x) => (x.high + x.low + x.close) / 3),
  ohlc4: (b) => b.map((x) => (x.open + x.high + x.low + x.close) / 4),
};

type NumField = (r: ScreenerRow) => number | null;
type StrField = (r: ScreenerRow) => string | null;

const NUM_FIELDS: Record<string, NumField> = {
  last: (r) => r.last,
  price: (r) => r.last,
  chg1d: (r) => r.chg1d,
  chg1w: (r) => r.chg1w,
  chg1m: (r) => r.chg1m,
  chg3m: (r) => r.chg3m,
  chg6m: (r) => r.chg6m,
  ytd: (r) => r.ytd,
  rsi14: (r) => r.rsi14,
  atr_pct: (r) => r.atrPct,
  adr_pct: (r) => r.adrPct,
  rvol: (r) => r.rvol,
  avg_vol: (r) => r.avgVol,
  dollar_vol: (r) => r.dollarVol,
  mcap: (r) => r.mcap,
  dist_sma20: (r) => r.distSma20,
  dist_sma50: (r) => r.distSma50,
  dist_sma200: (r) => r.distSma200,
  dist_high52: (r) => r.distHigh52,
  dist_low52: (r) => r.distLow52,
  rs1m: (r) => r.rs1m,
  rs3m: (r) => r.rs3m,
  rs6m: (r) => r.rs6m,
  rs_rank: (r) => r.rsRank,
  rs_rank_1m: (r) => r.rsRank1m,
  rs_rank_3m: (r) => r.rsRank3m,
  heat: (r) => r.heat,
  ai: (r) => r.ai,
  bars: (r) => r.bars,
  'at.regime': (r) => r.atRegime,
  'at.line': (r) => r.atLine,
  // Calendar days to the next report; unknown (no date) never passes a comparison.
  days_to_er: (r) => r.daysToEr,
  // Options flow lines and net premium ($, bullish − bearish), hedges excluded.
  flow_2d: (r) => r.flow2d,
  flow_net_2d: (r) => r.flowNet2d,
  flow_7d: (r) => r.flow7d,
  flow_net_7d: (r) => r.flowNet7d,
};

const STR_FIELDS: Record<string, StrField> = {
  symbol: (r) => r.symbol,
  name: (r) => r.name,
  sector: (r) => r.sector,
  industry: (r) => r.industry,
  kind: (r) => r.kind,
};

/** Help text for the UI: identifiers and functions the language accepts. */
export const FORMULA_VOCABULARY = {
  series: Object.keys(SERIES),
  fields: Object.keys(NUM_FIELDS),
  text: Object.keys(STR_FIELDS),
  functions: [
    'sma(x,n)', 'ema(x,n)', 'rsi(x,n=14)', 'highest(x,n)', 'lowest(x,n)', 'sum(x,n)', 'stdev(x,n)',
    'roc(x,n)', 'change(x,n=1)', 'ref(x,n)', 'atr(n=14)', 'mfi(n=14)', 'abs(x)', 'round(x)',
    'min(a,b,…)', 'max(a,b,…)', 'cross_above(a,b)', 'cross_below(a,b)', 'count(cond,n)',
    'bars_since(cond)', 'between(x,lo,hi)', 'in_screen("name")', 'in_list("name")',
    'setup("ten-ema-tag" | "doji" | "doji:trigger" | "shadow:open" | …)',
    'contains(text,"sub")', 'starts_with(text,"sub")',
  ],
};

/**
 * setup("…") semantics: an exact tag, or a namespace — "doji" matches every
 * doji:* state and "shadow" every live bracket. Deliberately no prefix
 * matching on hyphens: "ten-ema-tag" must not also match "ten-ema-tag-weekly".
 */
export function matchesSetup(tag: string, query: string): boolean {
  const t = tag.toLowerCase();
  const q = query.toLowerCase();
  return t === q || t.startsWith(`${q}:`);
}

// ── Lexer ────────────────────────────────────────────────────────────────────

type TokKind = 'num' | 'str' | 'id' | 'op' | 'lp' | 'rp' | 'comma' | 'eof';
interface Tok { kind: TokKind; text: string; pos: number; num?: number }

export class FormulaError extends Error {
  constructor(message: string, public pos: number) {
    super(message);
  }
}

const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const isIdStart = (c: string) => /[A-Za-z_]/.test(c);
  const isId = (c: string) => /[A-Za-z0-9_]/.test(c);
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const start = i;
    if (/[0-9.]/.test(c) && (c !== '.' || /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
      if (!m) throw new FormulaError('bad number', i);
      i += m[0].length;
      let num = Number(m[0]);
      const s = (src[i] ?? '').toLowerCase();
      if (SUFFIX[s] && !isId(src[i + 1] ?? '')) { num *= SUFFIX[s]; i++; }
      if (isId(src[i] ?? '')) throw new FormulaError(`unexpected "${src[i]}" after number`, i);
      out.push({ kind: 'num', text: src.slice(start, i), pos: start, num });
      continue;
    }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new FormulaError('unterminated string', i);
      out.push({ kind: 'str', text: src.slice(i + 1, end), pos: start });
      i = end + 1;
      continue;
    }
    if (isIdStart(c)) {
      while (i < src.length && (isId(src[i]) || (src[i] === '.' && isIdStart(src[i + 1] ?? '')))) i++;
      out.push({ kind: 'id', text: src.slice(start, i), pos: start });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||', '<>'].includes(two)) {
      out.push({ kind: 'op', text: two === '<>' ? '!=' : two, pos: start });
      i += 2;
      continue;
    }
    if ('+-*/%<>!='.includes(c)) {
      out.push({ kind: 'op', text: c === '=' ? '==' : c, pos: start });
      i++;
      continue;
    }
    if (c === '(') { out.push({ kind: 'lp', text: c, pos: start }); i++; continue; }
    if (c === ')') { out.push({ kind: 'rp', text: c, pos: start }); i++; continue; }
    if (c === ',') { out.push({ kind: 'comma', text: c, pos: start }); i++; continue; }
    throw new FormulaError(`unexpected character "${c}"`, i);
  }
  out.push({ kind: 'eof', text: '', pos: src.length });
  return out;
}

// ── Parser (precedence climbing) ─────────────────────────────────────────────

type Node =
  | { t: 'num'; v: number; pos: number }
  | { t: 'str'; v: string; pos: number }
  | { t: 'id'; name: string; pos: number }
  | { t: 'call'; name: string; args: Node[]; pos: number }
  | { t: 'un'; op: string; e: Node; pos: number }
  | { t: 'bin'; op: string; l: Node; r: Node; pos: number };

function parse(src: string): Node {
  const toks = lex(src);
  let k = 0;
  const peek = () => toks[k];
  const next = () => toks[k++];
  const isWord = (t: Tok, w: string) => t.kind === 'id' && t.text.toLowerCase() === w;

  function expect(kind: TokKind, what: string): Tok {
    const t = next();
    if (t.kind !== kind) throw new FormulaError(`expected ${what}`, t.pos);
    return t;
  }

  function orExpr(): Node {
    let l = andExpr();
    for (;;) {
      const t = peek();
      if (isWord(t, 'or') || (t.kind === 'op' && t.text === '||')) {
        next();
        l = { t: 'bin', op: 'or', l, r: andExpr(), pos: t.pos };
      } else return l;
    }
  }
  function andExpr(): Node {
    let l = notExpr();
    for (;;) {
      const t = peek();
      if (isWord(t, 'and') || (t.kind === 'op' && t.text === '&&')) {
        next();
        l = { t: 'bin', op: 'and', l, r: notExpr(), pos: t.pos };
      } else return l;
    }
  }
  function notExpr(): Node {
    const t = peek();
    if (isWord(t, 'not') || (t.kind === 'op' && t.text === '!')) {
      next();
      return { t: 'un', op: 'not', e: notExpr(), pos: t.pos };
    }
    return cmpExpr();
  }
  function cmpExpr(): Node {
    const l = addExpr();
    const t = peek();
    if (t.kind === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.text)) {
      next();
      const r = addExpr();
      const n2 = peek();
      if (n2.kind === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(n2.text)) {
        throw new FormulaError('chain comparisons with "and" (or use between(x, lo, hi))', n2.pos);
      }
      return { t: 'bin', op: t.text, l, r, pos: t.pos };
    }
    return l;
  }
  function addExpr(): Node {
    let l = mulExpr();
    for (;;) {
      const t = peek();
      if (t.kind === 'op' && (t.text === '+' || t.text === '-')) {
        next();
        l = { t: 'bin', op: t.text, l, r: mulExpr(), pos: t.pos };
      } else return l;
    }
  }
  function mulExpr(): Node {
    let l = unary();
    for (;;) {
      const t = peek();
      if (t.kind === 'op' && (t.text === '*' || t.text === '/' || t.text === '%')) {
        next();
        l = { t: 'bin', op: t.text, l, r: unary(), pos: t.pos };
      } else return l;
    }
  }
  function unary(): Node {
    const t = peek();
    if (t.kind === 'op' && (t.text === '-' || t.text === '+')) {
      next();
      const e = unary();
      return t.text === '-' ? { t: 'un', op: 'neg', e, pos: t.pos } : e;
    }
    return primary();
  }
  function primary(): Node {
    const t = next();
    if (t.kind === 'num') return { t: 'num', v: t.num ?? Number(t.text), pos: t.pos };
    if (t.kind === 'str') return { t: 'str', v: t.text, pos: t.pos };
    if (t.kind === 'lp') {
      const e = orExpr();
      expect('rp', '")"');
      return e;
    }
    if (t.kind === 'id') {
      const low = t.text.toLowerCase();
      if (low === 'true') return { t: 'num', v: 1, pos: t.pos };
      if (low === 'false') return { t: 'num', v: 0, pos: t.pos };
      if (peek().kind === 'lp') {
        next();
        const args: Node[] = [];
        if (peek().kind !== 'rp') {
          for (;;) {
            args.push(orExpr());
            if (peek().kind === 'comma') { next(); continue; }
            break;
          }
        }
        expect('rp', '")" to close ' + t.text + '(');
        return { t: 'call', name: low, args, pos: t.pos };
      }
      return { t: 'id', name: low, pos: t.pos };
    }
    if (t.kind === 'eof') throw new FormulaError('formula ends early', t.pos);
    throw new FormulaError(`unexpected "${t.text}"`, t.pos);
  }

  const root = orExpr();
  const t = peek();
  if (t.kind !== 'eof') throw new FormulaError(`unexpected "${t.text}"`, t.pos);
  return root;
}

// ── Type check ───────────────────────────────────────────────────────────────

interface FnSig {
  min: number;
  max: number;
  /** Returns the result type or throws on bad argument types. */
  type: (args: Ty[], node: Extract<Node, { t: 'call' }>) => Ty;
}

function need(cond: boolean, msg: string, pos: number): void {
  if (!cond) throw new FormulaError(msg, pos);
}

const seriesN = (name: string): FnSig => ({
  min: 2, max: 2,
  type: (a, n) => {
    need(a[0] === 'ser', `${name}() needs a series first, e.g. ${name}(close, 20)`, n.pos);
    need(a[1] === 'num', `${name}() length must be a number`, n.pos);
    return 'ser';
  },
});

const FUNCS: Record<string, FnSig> = {
  sma: seriesN('sma'),
  ema: seriesN('ema'),
  highest: seriesN('highest'),
  lowest: seriesN('lowest'),
  sum: seriesN('sum'),
  stdev: seriesN('stdev'),
  roc: seriesN('roc'),
  ref: seriesN('ref'),
  rsi: {
    min: 1, max: 2,
    type: (a, n) => {
      need(a[0] === 'ser', 'rsi() needs a series, e.g. rsi(close, 14)', n.pos);
      need(a[1] === undefined || a[1] === 'num', 'rsi() length must be a number', n.pos);
      return 'ser';
    },
  },
  change: {
    min: 1, max: 2,
    type: (a, n) => {
      need(a[0] === 'ser', 'change() needs a series', n.pos);
      need(a[1] === undefined || a[1] === 'num', 'change() length must be a number', n.pos);
      return 'ser';
    },
  },
  atr: { min: 0, max: 1, type: (a, n) => { need(a[0] === undefined || a[0] === 'num', 'atr(n) takes a length', n.pos); return 'ser'; } },
  mfi: { min: 0, max: 1, type: (a, n) => { need(a[0] === undefined || a[0] === 'num', 'mfi(n) takes a length', n.pos); return 'ser'; } },
  abs: { min: 1, max: 1, type: (a, n) => { need(a[0] !== 'str', 'abs() needs a number', n.pos); return a[0]; } },
  round: { min: 1, max: 2, type: (a, n) => { need(a[0] !== 'str', 'round() needs a number', n.pos); return a[0]; } },
  min: { min: 2, max: 8, type: (a, n) => { need(a.every((t) => t !== 'str'), 'min() needs numbers', n.pos); return a.includes('ser') ? 'ser' : 'num'; } },
  max: { min: 2, max: 8, type: (a, n) => { need(a.every((t) => t !== 'str'), 'max() needs numbers', n.pos); return a.includes('ser') ? 'ser' : 'num'; } },
  cross_above: {
    min: 2, max: 2,
    type: (a, n) => { need(a.every((t) => t !== 'str') && a.includes('ser'), 'cross_above() needs a series', n.pos); return 'ser'; },
  },
  cross_below: {
    min: 2, max: 2,
    type: (a, n) => { need(a.every((t) => t !== 'str') && a.includes('ser'), 'cross_below() needs a series', n.pos); return 'ser'; },
  },
  count: {
    min: 2, max: 2,
    type: (a, n) => { need(a[0] === 'ser' && a[1] === 'num', 'count(condition, n) — condition must use a series', n.pos); return 'ser'; },
  },
  bars_since: {
    min: 1, max: 1,
    type: (a, n) => { need(a[0] === 'ser', 'bars_since(condition) — condition must use a series', n.pos); return 'num'; },
  },
  between: {
    min: 3, max: 3,
    type: (a, n) => { need(a.every((t) => t !== 'str'), 'between() needs numbers', n.pos); return a[0]; },
  },
  in_screen: { min: 1, max: 1, type: (a, n) => { need(a[0] === 'str', 'in_screen("name")', n.pos); return 'num'; } },
  in_list: { min: 1, max: 1, type: (a, n) => { need(a[0] === 'str', 'in_list("name")', n.pos); return 'num'; } },
  setup: { min: 1, max: 1, type: (a, n) => { need(a[0] === 'str', 'setup("ten-ema-tag"), setup("doji"), …', n.pos); return 'num'; } },
  contains: { min: 2, max: 2, type: (a, n) => { need(a[0] === 'str' && a[1] === 'str', 'contains(text, "sub")', n.pos); return 'num'; } },
  starts_with: { min: 2, max: 2, type: (a, n) => { need(a[0] === 'str' && a[1] === 'str', 'starts_with(text, "sub")', n.pos); return 'num'; } },
};
FUNCS.crossover = FUNCS.cross_above;
FUNCS.crossunder = FUNCS.cross_below;

function typeOf(n: Node): Ty {
  switch (n.t) {
    case 'num': return 'num';
    case 'str': return 'str';
    case 'id':
      if (SERIES[n.name]) return 'ser';
      if (NUM_FIELDS[n.name]) return 'num';
      if (STR_FIELDS[n.name]) return 'str';
      if (FUNCS[n.name]) throw new FormulaError(`${n.name} is a function — call it like ${n.name}(…)`, n.pos);
      throw new FormulaError(`unknown name "${n.name}"`, n.pos);
    case 'call': {
      const f = FUNCS[n.name];
      if (!f) throw new FormulaError(`unknown function "${n.name}"`, n.pos);
      if (n.args.length < f.min || n.args.length > f.max) {
        const want = f.min === f.max ? `${f.min}` : `${f.min}–${f.max}`;
        throw new FormulaError(`${n.name}() takes ${want} argument${f.max === 1 ? '' : 's'}`, n.pos);
      }
      return f.type(n.args.map(typeOf), n);
    }
    case 'un': {
      const e = typeOf(n.e);
      need(e !== 'str', `"${n.op === 'neg' ? '-' : 'not'}" needs a number`, n.pos);
      return e;
    }
    case 'bin': {
      const l = typeOf(n.l);
      const r = typeOf(n.r);
      if (l === 'str' || r === 'str') {
        need(l === 'str' && r === 'str' && (n.op === '==' || n.op === '!='),
          'text can only be compared with == or != against "quoted text"', n.pos);
        return 'num';
      }
      return l === 'ser' || r === 'ser' ? 'ser' : 'num';
    }
  }
}

// ── Evaluation ───────────────────────────────────────────────────────────────

const truthy = (x: number) => Number.isFinite(x) && x !== 0;

function map1(a: Val, f: (x: number) => number): Val {
  return Array.isArray(a) ? a.map(f) : f(a as number);
}

function map2(a: Val, b: Val, f: (x: number, y: number) => number): Val {
  if (Array.isArray(a) || Array.isArray(b)) {
    const n = Array.isArray(a) ? a.length : (b as number[]).length;
    const out = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      out[i] = f(Array.isArray(a) ? a[i] : (a as number), Array.isArray(b) ? b[i] : (b as number));
    }
    return out;
  }
  return f(a as number, b as number);
}

const cmp = (f: (x: number, y: number) => boolean) => (x: number, y: number) =>
  Number.isNaN(x) || Number.isNaN(y) ? NaN : f(x, y) ? 1 : 0;

const BIN: Record<string, (x: number, y: number) => number> = {
  '+': (x, y) => x + y,
  '-': (x, y) => x - y,
  '*': (x, y) => x * y,
  '/': (x, y) => (y === 0 ? NaN : x / y),
  '%': (x, y) => (y === 0 ? NaN : x % y),
  '==': cmp((x, y) => x === y),
  '!=': cmp((x, y) => x !== y),
  '<': cmp((x, y) => x < y),
  '<=': cmp((x, y) => x <= y),
  '>': cmp((x, y) => x > y),
  '>=': cmp((x, y) => x >= y),
  and: (x, y) => (x === 0 || y === 0 ? 0 : Number.isNaN(x) || Number.isNaN(y) ? NaN : 1),
  or: (x, y) => (truthy(x) || truthy(y) ? 1 : Number.isNaN(x) || Number.isNaN(y) ? NaN : 0),
};

function intArg(v: Val, name: string, pos: number): number {
  const n = Math.round(Array.isArray(v) ? v[v.length - 1] : (v as number));
  if (!Number.isFinite(n) || n < 1 || n > 5000) throw new FormulaError(`${name}() length must be 1–5000`, pos);
  return n;
}

function asSeries(v: Val, len: number): number[] {
  return Array.isArray(v) ? v : new Array<number>(len).fill(v as number);
}

function shift(x: number[], n: number): number[] {
  return x.map((_, i) => (i - n >= 0 ? x[i - n] : NaN));
}

function evalNode(n: Node, ctx: FormulaContext, cache: Map<string, number[]>): Val {
  switch (n.t) {
    case 'num': return n.v;
    case 'str': return n.v;
    case 'id': {
      const s = SERIES[n.name];
      if (s) {
        let v = cache.get(n.name);
        if (!v) { v = s(ctx.bars); cache.set(n.name, v); }
        return v;
      }
      const nf = NUM_FIELDS[n.name];
      if (nf) { const v = nf(ctx.row); return v === null || v === undefined ? NaN : v; }
      const sf = STR_FIELDS[n.name];
      return sf ? (sf(ctx.row) ?? '\u0000') : NaN;
    }
    case 'un': {
      const e = evalNode(n.e, ctx, cache);
      return n.op === 'neg' ? map1(e, (x) => -x) : map1(e, (x) => (Number.isNaN(x) ? NaN : x === 0 ? 1 : 0));
    }
    case 'bin': {
      const l = evalNode(n.l, ctx, cache);
      const r = evalNode(n.r, ctx, cache);
      if (typeof l === 'string' || typeof r === 'string') {
        if (l === '\u0000' || r === '\u0000') return NaN;
        const eq = String(l).toLowerCase() === String(r).toLowerCase();
        return n.op === '==' ? (eq ? 1 : 0) : (eq ? 0 : 1);
      }
      return map2(l, r, BIN[n.op]);
    }
    case 'call': return callFn(n, ctx, cache);
  }
}

function callFn(n: Extract<Node, { t: 'call' }>, ctx: FormulaContext, cache: Map<string, number[]>): Val {
  const len = ctx.bars.length;
  const a = n.args.map((x) => evalNode(x, ctx, cache));
  const ser = (i: number) => asSeries(a[i], len);
  const len1 = (i: number, dflt?: number) => (a[i] === undefined && dflt !== undefined ? dflt : intArg(a[i], n.name, n.pos));
  switch (n.name) {
    case 'sma': return sma(ser(0), len1(1));
    case 'ema': return ema(ser(0), len1(1));
    case 'rsi': return rsi(ser(0), len1(1, 14));
    case 'highest': return highest(ser(0), len1(1));
    case 'lowest': return lowest(ser(0), len1(1));
    case 'sum': return rollingSum(ser(0), len1(1));
    case 'stdev': return stdev(ser(0), len1(1));
    case 'roc': { const x = ser(0); const p = shift(x, len1(1)); return x.map((v, i) => (p[i] ? (v / p[i] - 1) * 100 : NaN)); }
    case 'change': { const x = ser(0); const p = shift(x, len1(1, 1)); return x.map((v, i) => v - p[i]); }
    case 'ref': return shift(ser(0), len1(1));
    case 'atr': return atr(ctx.bars, len1(0, 14));
    case 'mfi': return mfi(ctx.bars.map((b) => (b.high + b.low + b.close) / 3), ctx.bars.map((b) => b.volume), len1(0, 14));
    case 'abs': return map1(a[0], Math.abs);
    case 'round': {
      const dp = a[1] === undefined ? 0 : Math.max(0, Math.min(8, Math.round(a[1] as number)));
      const f = 10 ** dp;
      return map1(a[0], (x) => Math.round(x * f) / f);
    }
    case 'min': return a.slice(1).reduce((acc, v) => map2(acc, v, (x, y) => (Number.isNaN(x) || Number.isNaN(y) ? NaN : Math.min(x, y))), a[0]);
    case 'max': return a.slice(1).reduce((acc, v) => map2(acc, v, (x, y) => (Number.isNaN(x) || Number.isNaN(y) ? NaN : Math.max(x, y))), a[0]);
    case 'cross_above':
    case 'crossover': {
      const x = ser(0), y = ser(1);
      return x.map((v, i) => (i === 0 ? NaN : cmp((p, q) => p > q)(v, y[i]) === 1 && x[i - 1] <= y[i - 1] ? 1 : 0));
    }
    case 'cross_below':
    case 'crossunder': {
      const x = ser(0), y = ser(1);
      return x.map((v, i) => (i === 0 ? NaN : cmp((p, q) => p < q)(v, y[i]) === 1 && x[i - 1] >= y[i - 1] ? 1 : 0));
    }
    case 'count': {
      const c = ser(0).map((v) => (truthy(v) ? 1 : 0));
      return rollingSum(c, len1(1));
    }
    case 'bars_since': {
      const c = ser(0);
      for (let i = c.length - 1; i >= 0; i--) if (truthy(c[i])) return c.length - 1 - i;
      return NaN;
    }
    case 'between': {
      const lo = map2(a[0], a[1], BIN['>=']);
      const hi = map2(a[0], a[2], BIN['<=']);
      return map2(lo, hi, BIN.and);
    }
    case 'in_screen': return ctx.screens?.has(String(a[0]).toLowerCase()) ? 1 : 0;
    case 'in_list': return ctx.lists?.has(String(a[0]).toLowerCase()) ? 1 : 0;
    case 'setup': return (ctx.row.setups ?? []).some((t) => matchesSetup(t, String(a[0]))) ? 1 : 0;
    case 'contains': return String(a[0]).toLowerCase().includes(String(a[1]).toLowerCase()) ? 1 : 0;
    case 'starts_with': return String(a[0]).toLowerCase().startsWith(String(a[1]).toLowerCase()) ? 1 : 0;
  }
  throw new FormulaError(`unknown function "${n.name}"`, n.pos);
}

// ── Public API ───────────────────────────────────────────────────────────────

export interface CompiledFormula {
  source: string;
  /** True when the newest value is truthy (finite and non-zero). */
  test(ctx: FormulaContext): boolean;
  /** The newest numeric value (NaN when missing) — used for screen ranking. */
  value(ctx: FormulaContext): number;
}

export type CompileResult =
  | { ok: true; formula: CompiledFormula }
  | { ok: false; error: string; pos: number };

function newest(v: Val): number {
  if (Array.isArray(v)) return v.length ? v[v.length - 1] : NaN;
  return typeof v === 'number' ? v : NaN;
}

export function compileFormula(source: string): CompileResult {
  try {
    const root = parse(source);
    typeOf(root);
    const run = (ctx: FormulaContext) => evalNode(root, ctx, new Map());
    return {
      ok: true,
      formula: {
        source,
        test: (ctx) => truthy(newest(run(ctx))),
        value: (ctx) => newest(run(ctx)),
      },
    };
  } catch (e) {
    if (e instanceof FormulaError) return { ok: false, error: e.message, pos: e.pos };
    return { ok: false, error: (e as Error).message, pos: 0 };
  }
}
