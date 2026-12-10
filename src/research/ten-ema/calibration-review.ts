/**
 * The owner's calibration answers (2026-11-25) set beside the key's filter
 * readings, and docs/research/ten-ema/CALIBRATION.md generated from them
 * (pure: the key is read by the caller). The sample was drawn outcome-blind
 * from the development split under spec v3 (calibrate.ts); now that the owner
 * has answered, symbols and dates may be shown.
 */
import { SPEC } from '../../strategies/ten-ema/spec';
import type { CalibrationKey, CalibrationItem } from './calibrate';

export type Answer = 'T' | 'S' | 'U';

/** As the owner pasted them back (sample d015eabf107f). */
export const CALIBRATION_ANSWERS = '1T 2T 3T 4T 5S 6T 7S 8T 9T 10T 11T 12T 13T 14T 15T 16U 17T 18S 19T 20T 21T 22T 23T 24T 25T 26T 27T 28S 29T 30T';

export const CALIBRATION_NOTES: Record<number, string> = {
  1: 'likely a take but i need to see the daily trend',
  2: 'looks like a great short entry',
  5: 'need to see the daily but this one seems like it is in an uptrend on larger timeframes',
  7: 'stock trades too thin',
  14: 'depends on HTF trend but likely take',
  15: 'would only play this via lotto calls since it looks like a breakout rejection',
  22: 'especially if this is a news or earnings related gap',
};

export const CALIBRATION_SAMPLE = 'd015eabf107f';

export function parseAnswers(s: string): Map<number, Answer> {
  const out = new Map<number, Answer>();
  for (const tok of s.trim().split(/\s+/)) {
    const m = /^(\d+)([TSU])$/.exec(tok);
    if (!m) throw new Error(`calibration answer "${tok}" is not <number><T|S|U>`);
    out.set(Number(m[1]), m[2] as Answer);
  }
  return out;
}

export interface ReviewRow {
  id: number;
  symbol: string;
  tf: string;
  side: string;
  touch: string;
  ordinal: number;
  tsf: number;
  htf3: string;
  htf1: string;
  quiet: boolean | null;
  pullbackBars: number;
  rsPct: number | null;
  dv20: number | null;
  /** Would v4's liquidity gate ($50M intraday, $20M D+) have let it in? */
  v4Liquid: boolean | null;
  answer: Answer | null;
  note: string | null;
}

const intraday = (tf: string) => tf === '15m' || tf === '60m' || tf === '240m';

export function reviewRows(key: CalibrationKey, answers: Map<number, Answer>, notes: Record<number, string> = CALIBRATION_NOTES): ReviewRow[] {
  return key.items.map((i: CalibrationItem) => {
    const dv = i.eligibility.dollarVolume20;
    const min = SPEC.universe.minDollarVolumeUsd[i.timeframe];
    return {
      id: i.id, symbol: i.symbol, tf: i.timeframe, side: i.side,
      touch: i.touchBar.iso ? `${i.touchBar.iso.slice(0, 16).replace('T', ' ')} UTC` : String(i.touchBar.time),
      ordinal: i.ordinal, tsf: i.touchesSinceFlip,
      htf3: i.filters.htf.verdict, htf1: i.filters.htf.byLookback['1']?.verdict ?? 'untestable',
      quiet: i.filters.quiet.pass, pullbackBars: i.filters.quiet.pullbackBars,
      rsPct: i.filters.leader.rsPercentile, dv20: dv,
      v4Liquid: dv === null ? (i.kind === 'future' ? true : null) : dv >= min,
      answer: answers.get(i.id) ?? null, note: notes[i.id] ?? null,
    };
  });
}

export interface ReviewSummary {
  takes: number;
  skips: number;
  unsure: number;
  htf3: { takesPass: number; takesTestable: number; skipsFail: number; skipsTestable: number; skipIdsFail: number[]; skipIdsPass: number[] };
  ordinal1: { takes: number };
  tsf1: { takes: number };
  quiet: { takes: number; takesPullbackLe1: number };
  v4Liquidity: { takesOut: number[]; skipsOut: number[] };
}

export function reviewSummary(rows: ReviewRow[]): ReviewSummary {
  const T = rows.filter((r) => r.answer === 'T');
  const S = rows.filter((r) => r.answer === 'S');
  return {
    takes: T.length,
    skips: S.length,
    unsure: rows.filter((r) => r.answer === 'U').length,
    htf3: {
      takesPass: T.filter((r) => r.htf3 === 'pass').length,
      takesTestable: T.filter((r) => r.htf3 !== 'untestable').length,
      skipsFail: S.filter((r) => r.htf3 === 'fail').length,
      skipsTestable: S.filter((r) => r.htf3 !== 'untestable').length,
      skipIdsFail: S.filter((r) => r.htf3 === 'fail').map((r) => r.id),
      skipIdsPass: S.filter((r) => r.htf3 === 'pass').map((r) => r.id),
    },
    ordinal1: { takes: T.filter((r) => r.ordinal === 1).length },
    tsf1: { takes: T.filter((r) => r.tsf === 1).length },
    quiet: { takes: T.filter((r) => r.quiet === true).length, takesPullbackLe1: T.filter((r) => r.pullbackBars <= 1).length },
    v4Liquidity: { takesOut: T.filter((r) => r.v4Liquid === false).map((r) => r.id), skipsOut: S.filter((r) => r.v4Liquid === false).map((r) => r.id) },
  };
}

const money = (x: number | null) => (x === null ? '—' : `$${(x / 1e6).toFixed(0)}M`);
const yn = (b: boolean | null) => (b === null ? '—' : b ? 'pass' : 'fail');

export function calibrationMarkdown(key: CalibrationKey, answersText: string = CALIBRATION_ANSWERS, notes: Record<number, string> = CALIBRATION_NOTES): string {
  const rows = reviewRows(key, parseAnswers(answersText), notes);
  const s = reviewSummary(rows);
  const out: string[] = [];
  out.push('# 10 EMA strat: the owner\'s calibration (2026-11-25)', '');
  out.push('Generated by `npm run study:ten-ema -- --mode calibration` (src/research/ten-ema/calibration-review.ts) from the calibration key; nothing here is typed by hand except the owner\'s answers and notes.', '');
  out.push(`- Sample: \`${key.sampleId}\` (${key.sampling.drawn} charts), seed \`${key.seed}\`, drawn ${key.generatedAt.slice(0, 10)} from the development split only, outcome-blind (each chart cut at the moment of its touch).`);
  out.push(`- Spec at the time: v${key.spec.version}, specHash \`${key.spec.hash}\`, codeHash \`${key.spec.codeHash}\`.`);
  out.push('- The owner marked each chart Take / Skip / Unsure without its symbol or date. Now that the answers are in, symbols and dates are shown.', '');
  out.push('## The answers', '', `\`${answersText}\``, '');
  out.push(`${s.takes} takes, ${s.skips} skips, ${s.unsure} unsure.`, '');
  out.push('Notes:', '');
  for (const [id, n] of Object.entries(notes)) out.push(`- #${id}: "${n}"`);
  out.push('');
  out.push('## The comparison', '');
  out.push(`- **HTF agrees (3-bar slope):** ${s.htf3.takesPass} of ${s.htf3.takesTestable} testable takes pass; the skips ${s.htf3.skipIdsFail.map((i) => `#${i}`).join(' and ')} both fail it${s.htf3.skipIdsPass.length ? ` (${s.htf3.skipIdsPass.map((i) => `#${i}`).join(', ')} pass${s.htf3.skipIdsPass.length === 1 ? 'es' : ''} it)` : ''}; #16 (unsure) is untestable.`);
  out.push(`- **First touch, ordinal 1:** ${s.ordinal1.takes} of ${s.takes} takes.`);
  out.push(`- **First touch, touchesSinceFlip 1:** only ${s.tsf1.takes} of ${s.takes} takes.`);
  out.push(`- **Quiet pullback:** passes only ${s.quiet.takes} of ${s.takes} takes; ${s.quiet.takesPullbackLe1} takes had at most 1 pullback bar (the rule needs 2).`);
  out.push(`- **Liquidity:** #7, a 60m chart at about ${money(rows.find((r) => r.id === 7)?.dv20 ?? null)} a day, was skipped as "too thin". Under v4's gate ($50M a day intraday, $20M daily and up) these would be out: takes ${s.v4Liquidity.takesOut.map((i) => `#${i}`).join(', ') || 'none'}; skips ${s.v4Liquidity.skipsOut.map((i) => `#${i}`).join(', ') || 'none'}.`, '');
  out.push('| # | Symbol | TF | Side | Touch bar | Ordinal | Touches since flip | HTF 3-bar | HTF 1-bar | Quiet | Pullback bars | RS pct | $ vol / day | v4 liquidity | Answer |');
  out.push('| ---: | --- | --- | --- | --- | ---: | ---: | --- | --- | --- | ---: | ---: | ---: | --- | --- |');
  for (const r of rows) {
    out.push(`| ${r.id} | ${r.symbol} | ${r.tf} | ${r.side} | ${r.touch} | ${r.ordinal} | ${r.tsf} | ${r.htf3} | ${r.htf1} | ${yn(r.quiet)} | ${r.pullbackBars} | ${r.rsPct === null ? '—' : r.rsPct.toFixed(0)} | ${money(r.dv20)} | ${r.v4Liquid === null ? '—' : r.v4Liquid ? 'in' : intraday(r.tf) ? 'out ($50M)' : 'out ($20M)'} | ${r.answer ?? '—'}${r.note ? ` ("${r.note}")` : ''} |`);
  }
  out.push('');
  out.push('## The decisions (approved by the owner, frozen as spec v4)', '');
  out.push('- 6+ bar streak; the first touch after that run (`ordinal === 1`): every take was one.');
  out.push('- The higher timeframe agreeing on its 3-bar slope is the primary gate: almost every take passed it and both skips it could test failed it.');
  out.push('- Entry: a limit at the prior bar\'s EMA on the tick grid (trade-through by a tick); exit: X1, the first close through the EMA; hard stop k = 1 ATR14, so 1R = the owner\'s max loss for the timeframe.');
  out.push('- The quiet pullback is a reported variant, not a gate: as defined it rejected most of the charts the owner would take.');
  out.push('- Theme leader and RS leader are reported variants.');
  out.push('- Liquidity: 20-session dollar volume of at least $50M a day on 15m / 60m / 240m and $20M on D / W / M / Q; $20M intraday is reported as a sensitivity.');
  out.push("- Adjusted close of at least $1 as a data-quality floor ($5 as a sensitivity). Amended before any evidence run: TradeStation's adjusted prices turned out to be rounded to whole cents, so the floor became a quantization guard (half a cent at most 0.1% of the close, i.e. $5), with a slice without it reported.");
  out.push('- Leveraged and inverse ETFs are out.');
  out.push('- Bad prices (amended the same day, before any evidence run): a symbol whose history holds a bar with a price at or below zero (`bad-prices` in `rb_symbols`: VISN, LPG, ...) is used only after its last bad bar, on every timeframe, so no EMA or ATR spans one; a symbol left with too little history is out. Dropping such symbols whole had removed 117 stocks, ASML, AIG and BBY among them, over a few bad bars decades ago.');
  out.push('- The notes on #1, #5 and #14 ("need to see the daily", "depends on HTF trend") are what the HTF gate stands for; #15 ("only via lotto calls, a breakout rejection") and #22 ("especially on a news or earnings gap") are context the rule doesn\'t read, and are left to the owner.', '');
  return out.join('\n');
}
