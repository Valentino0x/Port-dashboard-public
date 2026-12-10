/**
 * The report's content (reportBlocks) and its Markdown (blocksToMarkdown).
 * Written for the owner, a trader, not a statistician: it leads with what
 * holds up and what doesn't, per timeframe and side, says plainly when
 * there's no edge, and keeps the method and the exploratory slices after
 * that. Every number printed comes from StudyResults (check.ts verifies it).
 */
import { SPEC, type Timeframe } from '../../../strategies/ten-ema';
import type { StudyResults } from '../results';
import { explainCell, type CellStats, type GroupResult } from '../stats';
import { type Block } from './blocks';

const TF_NAME: Record<string, string> = { '15m': '15-minute', '60m': '60-minute', '240m': '4-hour', D: 'Daily', W: 'Weekly', M: 'Monthly', Q: 'Quarterly' };
const SET_NAME: Record<string, string> = {
  primary: 'primary (streak 6+, first touch, HTF agrees)',
  'primary+quiet': '+ quiet pullback',
  'primary+themeLeader': '+ theme leader',
  'primary+rsLeader': '+ RS leader',
  'primary-noHtf': 'without the HTF gate',
};
const VERDICT_WORDS: Record<string, string> = {
  'holds up': 'HOLDS UP',
  'no edge': 'no edge',
  'too few to judge': 'too few to judge',
  'worse than random': 'worse than random',
  'discovery only': 'held up before 2021 only (not a verdict)',
  'confirm only': 'held up 2021-25 only (not a verdict)',
  'not tested': 'not tested',
  'keeps its verdict': 'KEEPS ITS VERDICT in the holdout',
  'loses it': 'loses its verdict in the holdout',
  'too few to judge in the holdout': 'too few to judge in the holdout',
  'not judged': 'not judged (no verdict to keep)',
  'not recorded': 'not in VERDICTS.md',
};

const ok = (x: number | null | undefined): x is number => x !== null && x !== undefined && Number.isFinite(x);
export const fInt = (x: number | null | undefined): string => (ok(x) ? Math.round(x).toLocaleString('en-US') : '—');
export const fR = (x: number | null | undefined): string => (ok(x) ? `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}` : '—');
export const f2 = (x: number | null | undefined): string => (ok(x) ? `${x < 0 ? '−' : ''}${Math.abs(x).toFixed(2)}` : '—');
export const fPct = (x: number | null | undefined): string => (ok(x) ? `${x.toFixed(1)}%` : '—');
export const fSignedPct = (x: number | null | undefined): string => (ok(x) ? `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(1)}%` : '—');
const fQ = (x: number | null | undefined): string => (ok(x) ? x.toFixed(2) : '—');
const fCi = (ci: [number, number] | null | undefined): string => (ci ? `${fR(ci[0])} to ${fR(ci[1])}` : '—');
const words = (v: string) => VERDICT_WORDS[v] ?? v;

/**
 * The samples a run's tables show: discovery and confirm for a confirm run,
 * the holdout alone for a holdout run (its discovery and confirm verdicts are
 * VERDICTS.md's, and their numbers are the confirm run's report), everything
 * (pooled) for dev.
 */
function cellsShown(r: StudyResults): ('discovery' | 'confirm' | 'holdout' | 'pooled')[] {
  if (!r.evidence) return ['pooled'];
  return r.run.mode === 'holdout' ? ['holdout'] : ['discovery', 'confirm'];
}
const SAMPLE_NAME: Record<string, string> = { discovery: 'discovery (to 2020)', confirm: 'confirm (2021 to mid-2025)', holdout: 'holdout (mid-2025 on)', pooled: 'development split, every sample it reads' };

/** One sentence on a primary cell. */
function cellSentence(c: CellStats): string {
  if (!c.n) return 'no trades.';
  const base = `${fInt(c.n)} trades, average ${fR(c.meanR)}R net, ${fPct(c.winPct)} winners, profit factor ${f2(c.pf)}`;
  const vs = c.c2.paired
    ? `; against matched random entries ${fR(c.c2.meanExcess)}R a trade (t ${f2(c.c2.t)}, 95% interval ${fCi(c.c2.ci)}); it beat its match on ${fPct(c.c2.beatPct)} of trades (descriptive)`
    : '; no matched random entries to compare with';
  return `${base}${vs}.`;
}

/** "It beat random at t 3.6 but lost money after costs (−0.19R)": the reading and the criterion that decided it. */
const reason = (c: CellStats, tf: Timeframe) => { const e = explainCell(c, tf); return `${e.reading}: ${e.why}`; };

function groupBullet(r: StudyResults, g: GroupResult): string {
  const name = `**${TF_NAME[g.tf]} ${g.side}**`;
  const v = words(g.combined.primary);
  if (r.run.mode === 'holdout') {
    return `${name}: verdict recorded by confirm run ${r.recorded?.runId ?? '?'}: ${v}. In the holdout, ${cellSentence(g.family.primary.holdout)} Holdout: ${words(g.holdout?.primary ?? 'not judged')}.`;
  }
  if (!r.evidence) return `${name}: ${cellSentence(g.family.primary.pooled)} Reading: ${reason(g.family.primary.pooled, g.tf)}. Would-be verdict: ${v}.`;
  return `${name}: before 2021, ${cellSentence(g.family.primary.discovery)} Reading: ${reason(g.family.primary.discovery, g.tf)}. 2021 to mid-2025, ${cellSentence(g.family.primary.confirm)} Reading: ${reason(g.family.primary.confirm, g.tf)}. Verdict: ${v}.`;
}

/** The plain-words summary of a sample's 70 cells, from their readings. */
function readingSummary(r: StudyResults, key: string, label: string): string {
  const n = (k: string) => r.facts[`${key}:${k}`] ?? 0;
  const parts = [
    `${n('holds up')} hold up`,
    `${n('beats random but net loss')} beat their random twins but lost money after costs`,
    `${n('net profit but no better than random')} made money but no more than their random twins (that money came from being in the trend, not from the touch)`,
    `${n('beats random and profits, but fails a check')} beat random and made money but failed another check (years or the correction for 70 cells)`,
    `${n('no edge')} lost money and did no better than random`,
    `${n('worse than random')} did worse than random`,
    `${n('too few to judge')} were too few to judge`,
  ];
  return `${label}: of the ${r.stats.summary.familyCells} cells, ${parts.join('; ')}.`;
}

function perfTable(r: StudyResults, g: GroupResult, sample: 'discovery' | 'confirm' | 'holdout' | 'pooled'): Block {
  return {
    kind: 'table',
    caption: `${TF_NAME[g.tf]} ${g.side}, ${SAMPLE_NAME[sample]}: how the trades did`,
    head: ['Rule set', 'Trades', 'Months', 'Mean R', 'Median R', 'Win %', 'PF', 'Reached +1R', 'Avg MFE', 'Avg MAE', 'Median bars', 'Max DD (R)'],
    align: ['l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
    rows: SPEC.study.family.sets.map((set) => {
      const c = g.family[set][sample];
      return [SET_NAME[set], fInt(c.n), fInt(c.months), fR(c.meanR), fR(c.medianR), fPct(c.winPct), f2(c.pf), fPct(c.plus1RPct), f2(c.mfeMean), f2(c.maeMean), fInt(c.holdMedian), f2(c.drawdownR)];
    }),
  };
}

function testTable(r: StudyResults, g: GroupResult, sample: 'discovery' | 'confirm' | 'holdout' | 'pooled'): Block {
  return {
    kind: 'table',
    caption: `${TF_NAME[g.tf]} ${g.side}, ${SAMPLE_NAME[sample]}: against the controls`,
    head: ['Rule set', 'Matched (tiers 1/2/3)', 'Match rate', 'vs random R', 't', '95% interval', 'Tier 1 only: R, t', 'Beat % (desc.)', 'vs short runs R', 't', 'Years +', 'q', r.evidence ? 'This sample' : 'Would-be'],
    align: ['l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'l'],
    rows: SPEC.study.family.sets.map((set) => {
      const c = g.family[set][sample];
      return [SET_NAME[set], `${fInt(c.c2.paired)} (${c.c2.byTier[1]}/${c.c2.byTier[2]}/${c.c2.byTier[3]})`, fPct(c.c2.matchRatePct), fR(c.c2.meanExcess),
        `${f2(c.c2.t)}${c.fewClusters && c.c2.t !== null ? ' (few months)' : ''}`, fCi(c.c2.ci), `${fR(c.c2.tier1.meanExcess)}, ${f2(c.c2.tier1.t)}`, fPct(c.c2.beatPct),
        fR(c.c1.excess), f2(c.c1.t), `${c.years.agree}/${c.years.counted}`, fQ(c.q), words(c.verdict)];
    }),
  };
}

export interface ReportCharts {
  curves: Map<string, string>;
  examples: { name: string; svg: string; caption: string }[];
  owner: { name: string; svg: string; caption: string }[];
}

export function reportBlocks(r: StudyResults, charts: ReportCharts = { curves: new Map(), examples: [], owner: [] }): Block[] {
  const b: Block[] = [];
  const st = r.stats;
  const stockGroups = st.groups.filter((g) => g.pool === 'stock');
  const otherGroups = st.groups.filter((g) => g.pool !== 'stock');
  const s = r.samples;

  b.push({ kind: 'h1', text: r.title });
  b.push({
    kind: 'table', head: ['', ''], align: ['l', 'l'],
    rows: [
      ['Run', `${r.run.id} (${r.run.mode}, ${r.run.status}), started ${r.run.startedAt.slice(0, 16).replace('T', ' ')} UTC`],
      ['Report written', `${r.generatedAt.slice(0, 16).replace('T', ' ')} UTC`],
      ['Git commit', r.run.gitCommit ?? 'unknown'],
      ['Spec', `v${r.run.specVersion}, specHash ${r.run.specHash}`],
      ['Code', `codeHash ${r.run.codeHash}`],
      ['Harness', `harnessHash ${r.run.harnessHash ?? 'unknown'}`],
      ['Samples', `discovery to ${s.discovery.to}; confirm ${s.confirm.from} to ${s.confirm.to}; holdout from ${s.holdout.from}`],
    ],
  });
  if (r.now.specHash !== r.run.specHash || r.now.codeHash !== r.run.codeHash) {
    b.push({ kind: 'banner', text: `The strategy's code or spec has changed since this run (now specHash ${r.now.specHash}, codeHash ${r.now.codeHash}). These results are the run's, not today's code's.` });
  }
  if (!r.evidence) {
    b.push({
      kind: 'banner',
      text: r.run.mode === 'dev'
        ? `DEVELOPMENT SPLIT: for debugging only, not evidence. This run reads only the development split (one symbol in five, held back from the study for building and debugging), ${r.run.params.lastDate ? `through ${String(r.run.params.lastDate)} (dev runs read nothing later until the confirm verdicts exist, so the holdout stays unseen)` : 'over every date (the confirm verdicts exist)'}. Nothing here is a verdict: the would-be verdicts show what the machinery says, not what the strategy is worth.`
        : 'SYNTHETIC DATA: a test of the machinery, not evidence.',
    });
  }

  // ── The short answer ──
  b.push({ kind: 'h2', text: 'The short answer' });
  const sm = st.summary;
  const prefix = r.run.mode === 'holdout' ? `As recorded in VERDICTS.md by confirm run ${r.recorded?.runId ?? '?'} (the holdout recomputes none of these): ` : r.evidence ? '' : 'Would-be, on the development split: ';
  b.push({
    kind: 'p',
    text: `${prefix}of the ${sm.familyCells} pre-registered cells (${r.facts.timeframes} timeframes × ${r.facts.sides} sides × ${r.facts.familySets} rule sets, stocks), ${sm.holdsUp.length} hold up${r.evidence ? ` (in both samples), ${sm.oneSampleOnly.length} held up in one sample only (not a verdict)` : ''}, ${sm.tooFew} were too few to judge, ${sm.worse.length} did worse than random, and ${sm.noEdge} show no edge. ${sm.cells < sm.familyCells ? `${r.facts.cellsWithoutTrades} cells had no trades in this run at all.` : ''}`.trim(),
  });
  b.push({ kind: 'p', text: 'How to read "beat %": it is how often a trade did better than its matched random entry, shown for description only and never part of a verdict. The close-through exit makes many small losses and a few large wins, and its random twin\'s exit is shaped differently, so that share sits well away from 50% even when the two make the same money on average. The verdict reads the average instead: the extra R a trade made over its match, its t, and a bootstrap interval that resamples whole months.' });
  if (sm.holdsUp.length) b.push({ kind: 'ul', items: sm.holdsUp.map((x) => `Holds up: ${x}`) });
  else b.push({ kind: 'p', text: `**No cell holds up${r.evidence ? '' : ' (would-be)'}.** Here is what each cell did instead, read from its numbers.` });
  if (r.run.mode !== 'holdout') {
    b.push({
      kind: 'ul',
      items: r.evidence
        ? [readingSummary(r, 'discovery', 'Before 2021'), readingSummary(r, 'confirm', '2021 to mid-2025')]
        : [readingSummary(r, 'pooled', r.run.params.lastDate ? `The development split, through ${String(r.run.params.lastDate)}` : 'The development split, every date')],
    });
  }
  if (sm.oneSampleOnly.length) b.push({ kind: 'ul', items: sm.oneSampleOnly.map((x) => `One sample only: ${x}`) });
  if (r.run.mode === 'holdout') {
    b.push({ kind: 'h3', text: `The holdout (from ${s.holdout.from})` });
    // The cells the confirm run recorded in VERDICTS.md, judged by the pre-registered holdout rule (stats.ts holdoutJudgement).
    const recorded = new Set((r.recorded?.cells ?? []).filter((c) => c.verdict === 'holds up').map((c) => `${c.pool}|${c.tf}|${c.side}|${c.set}`));
    const held = st.groups.flatMap((g) => SPEC.study.family.sets.filter((set) => recorded.has(`${g.pool}|${g.tf}|${g.side}|${set}`)).map((set) => ({ g, set })));
    const hr = SPEC.study.verdict.holdout;
    b.push({ kind: 'p', text: r.recorded ? `The cells confirm run ${r.recorded.runId} recorded as holding up in VERDICTS.md, each checked on the holdout alone. A cell keeps its verdict with at least ${hr.minN} trades matched to a random entry (${hr.minNWeeklyUp} on weekly and up), a net mean R above 0 and a positive mean excess over its random entries; with fewer trades it is too few to judge in the holdout:` : 'No VERDICTS.md record was found: nothing is judged here.' });
    b.push({
      kind: 'ul',
      items: held.length
        ? held.map(({ g, set }) => {
          const h = g.family[set].holdout;
          return `${TF_NAME[g.tf]} ${g.side}, ${SET_NAME[set]}: holdout ${fInt(h.n)} trades (${fInt(h.c2.paired)} matched), ${fR(h.meanR)}R net, ${fR(h.c2.meanExcess)}R vs random: ${words(g.holdout?.[set] ?? 'not judged')}.`;
        })
        : ['No cell held up before the holdout, so the holdout has nothing to confirm.'],
    });
  }
  b.push({ kind: 'h3', text: 'Each timeframe and side, the primary rule' });
  b.push({ kind: 'ul', items: stockGroups.map((g) => groupBullet(r, g)) });

  // ── How it was tested ──
  b.push({ kind: 'h2', text: 'How it was tested' });
  b.push({
    kind: 'ul',
    items: [
      `The rule (spec v${r.run.specVersion}): ${SPEC.primaryRule.minStreak}+ completed bars that never touch the 10 EMA, then the first touch after that run (ordinal 1), taken only when the higher timeframe agrees (its close on the trade's side of its EMA and its EMA moving that way over 3 bars). Entry: a resting limit at the last bar's EMA, filled only when price trades a tick through it (or opens through it). Exit: the first close through the EMA on the same timeframe (at that close for daily and up, at the next bar's open intraday), or the hard stop 1 ATR14 from the limit, whichever comes first. No target.`,
      'R: the stop distance is 1R and is your max loss for the timeframe, so every result is in R after costs. Stocks are priced in the research mode, because their split-adjusted history is rounded to cents and early prices can be pennies: a tick of 1 basis point of the limit, 2 to 5 basis points of slippage on exits and a commission of half a basis point of notional each way. Futures keep their real tick, a tick of slippage and $2.50 a side.',
      'Universe: stocks and plain ETFs with 20-session dollar volume of at least $50M a day (15-minute, 60-minute, 4-hour) or $20M (daily and up) at the session before the touch, and an adjusted close of at least $5, where half a cent of rounding is at most 0.1% (the quantization guard: it leaves out the early years of later winners, and a slice without it is in the exploratory tables). Leveraged and inverse funds are out; a symbol with bad prices is used only after its last bad bar. ETFs and futures are reported apart.',
      'Random entries (C2): for every trade, other stocks on the same day (intraday: the same hour), in the same trend on the same side, entered with a limit the same distance under the prior close (in ATR) and run through the very same exit and stop. They are matched on volatility in tiers: first from stocks in the same decile of daily ATR% (tier 1), else an adjacent decile (tier 2), else any decile that day (tier 3). "vs random" is the trade minus its match; "beat %" is how often it did better.',
      'Short runs (C1): touches after a run of only 1 to 5 bars, with the same HTF gate and the same mechanics. It shows what the 6-bar streak itself adds.',
      `A cell holds up only if, on a sample: its average extra R over its matched random entries is positive with a t of at least ${SPEC.study.verdict.minT}; the 95% bootstrap interval of that average (whole months resampled) stays above 0; at least two thirds of its years show a positive average; it nets more than 0R; it has at least ${SPEC.study.verdict.minN} matched trades (${SPEC.study.verdict.minNMonthlyQuarterly} for monthly and quarterly); and it survives the false-discovery correction across all ${sm.familyCells} cells (q at most ${SPEC.study.verdict.bhQ}). For a verdict it must do all of this before 2021 AND again in 2021 to mid-2025, each judged on its own. The holdout (from ${s.holdout.from}) is opened only after the verdicts are written, and judges only the cells that hold up: one keeps its verdict with at least ${SPEC.study.verdict.holdout.minN} matched trades there (${SPEC.study.verdict.holdout.minNWeeklyUp} on weekly and up), a net mean R above 0 and a positive mean excess over random.`,
      't is clustered by month (trades that pile up in the same month count as one piece of evidence, not hundreds), with the small-sample correction G/(G−1) on its variance (G the months), and its p reads Student\'s t with one degree of freedom fewer than the months; under 30 months it is marked "few months".',
      'Matching: a trade\'s random twin comes first from stocks in the same volatility decile (tier 1), else an adjacent decile (tier 2), else any decile on the same day and side and in the same trend (tier 3). The test covers the trades that found one (tiers 1 to 3); tier 1 alone is shown beside it, and so are the trades that found none.',
    ],
  });

  // ── Results, stocks ──
  b.push({ kind: 'h2', text: 'Results, stocks' });
  for (const tf of SPEC.timeframes as readonly Timeframe[]) {
    const gs = stockGroups.filter((g) => g.tf === tf);
    if (!gs.length) continue;
    b.push({ kind: 'h3', text: TF_NAME[tf] });
    const curve = charts.curves.get(`stock|${tf}`);
    if (curve) b.push({ kind: 'chart', name: `curve-${tf}`, svg: curve, caption: `${TF_NAME[tf]}: cumulative R of the primary rule's trades in exit order, long and short` });
    for (const g of gs) {
      for (const sample of cellsShown(r)) {
        b.push(perfTable(r, g, sample));
        b.push(testTable(r, g, sample));
        const c = g.family.primary[sample];
        b.push({
          kind: 'p',
          text: `${TF_NAME[g.tf]} ${g.side}, ${SAMPLE_NAME[sample]}, the primary rule: trades with a matched random entry made ${fR(c.c2.matchedOwnMeanR)}R a trade (${fInt(c.c2.paired)} trades), those without one ${fR(c.c2.unmatchedOwnMeanR)}R (${fInt(c.c2.unmatched)}): the test covers the matched trades only. Their random twins whose limit sat at or through their own EMA made ${fR(c.c2.byEmaSide.atOrThrough.meanR)}R (${fInt(c.c2.byEmaSide.atOrThrough.n)}), those whose limit sat beyond it ${fR(c.c2.byEmaSide.extended.meanR)}R (${fInt(c.c2.byEmaSide.extended.n)}).`,
        });
      }
      if (r.evidence) b.push({ kind: 'p', text: `${TF_NAME[g.tf]} ${g.side}, the verdicts: ${SPEC.study.family.sets.map((set) => `${SET_NAME[set]}: ${words(g.combined[set])}`).join('; ')}.` });
    }
  }

  // ── Regime, filters, walk-forward ──
  b.push({ kind: 'h2', text: 'When SPY was above or below its 200-day' });
  b.push({
    kind: 'table',
    caption: 'The primary rule, split by SPY at the session before the touch',
    head: ['Timeframe', 'Side', 'Above: trades', 'Mean R', 'vs random', 'Below: trades', 'Mean R', 'vs random'],
    align: ['l', 'l', 'r', 'r', 'r', 'r', 'r', 'r'],
    rows: stockGroups.map((g) => {
      const c = g.family.primary.pooled;
      return [TF_NAME[g.tf], g.side, fInt(c.regime.above.n), fR(c.regime.above.meanR), fR(c.regime.above.excess), fInt(c.regime.below.n), fR(c.regime.below.meanR), fR(c.regime.below.excess)];
    }),
  });
  b.push({ kind: 'h2', text: 'What each filter adds' });
  b.push({ kind: 'p', text: 'Each row compares the trades that pass all four checks (HTF, first touch, quiet pullback, theme leader) with the trades that pass every check but that one. A positive effect means the filter helped. Descriptive, not a test.' });
  b.push({
    kind: 'table',
    head: ['Timeframe', 'Side', 'Filter', 'All four: trades', 'Mean R', 'Without it: trades', 'Mean R', 'Effect R'],
    align: ['l', 'l', 'l', 'r', 'r', 'r', 'r', 'r'],
    rows: stockGroups.flatMap((g) => g.marginal.map((m) => [TF_NAME[g.tf], g.side, m.filter, fInt(m.nAll), fR(m.meanAll), fInt(m.nWithout), fR(m.meanWithout), fR(m.effect)])),
  });
  b.push({ kind: 'h2', text: 'Walk-forward: choosing the filters as you would have at the time' });
  b.push({ kind: 'p', text: 'Each year, the filter combination with the best record against random entries in the years before it is picked, and only its trades in that year are kept. This concatenated record is the honest version of "what holds up": no filter is chosen with hindsight.' });
  b.push({
    kind: 'table',
    head: ['Timeframe', 'Side', 'Trades', 'Mean R', 'vs random R', 't', 'Last pick'],
    align: ['l', 'l', 'r', 'r', 'r', 'r', 'l'],
    rows: r.walkforward.filter((w) => w.pool === 'stock').map((w) => {
      const last = w.picks[w.picks.length - 1];
      return [TF_NAME[w.tf], w.side, fInt(w.series.n), fR(w.series.meanR), fR(w.series.meanExcess), f2(w.series.t), last ? `${last.year}: ${last.set}` : '—'];
    }),
  });

  // ── ETFs and futures ──
  if (otherGroups.length) {
    b.push({ kind: 'h2', text: 'ETFs and futures (reported apart; not part of the pre-registered family)' });
    b.push({ kind: 'p', text: 'Futures are continuous, back-adjusted series: results are in R, which is ATR units, not percent. Their random entries come from the other futures roots on the same day.' });
    b.push({
      kind: 'table',
      head: ['Pool', 'Timeframe', 'Side', 'Trades', 'Mean R', 'Win %', 'Matched', 'vs random R', 't', '95% interval', 'Reading'],
      align: ['l', 'l', 'l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'l'],
      rows: otherGroups.map((g) => {
        const c = g.family.primary.pooled;
        return [g.pool === 'etf' ? 'ETF' : 'futures', TF_NAME[g.tf], g.side, fInt(c.n), fR(c.meanR), fPct(c.winPct), fInt(c.c2.paired), fR(c.c2.meanExcess), f2(c.c2.t), fCi(c.c2.ci), words(g.combined.primary)];
      }),
    });
  }

  // ── The owner's trades ──
  b.push({ kind: 'h2', text: 'Your own trades through the rules' });
  const ownerOutcomes = r.run.mode === 'holdout';
  if (r.owner && r.owner.trades.length && !ownerOutcomes) {
    b.push({ kind: 'p', text: `Your ${r.facts.ownerTrades} trades are 2026 trades, inside the holdout, so before the holdout opens this report shows only which setups and timeframes they matched, never how the rule would have done on them.` });
    const tfs = SPEC.timeframes as readonly Timeframe[];
    b.push({
      kind: 'table',
      caption: 'The nearest 10 EMA setup to your entry on each timeframe (within 10 bars, same side; no outcomes)',
      head: ['Trade', ...tfs.map((tf) => tf)],
      align: ['l', ...tfs.map(() => 'l' as const)],
      rows: r.owner.trades.map((o) => [
        `${o.trade.traded} (${o.trade.label})`,
        ...tfs.map((tf) => {
          const x = o.byTf.find((y) => y.tf === tf);
          if (!x || x.missing) return '—';
          if (!x.nearest) return 'none';
          const n = x.nearest;
          return n.kind === 'fill' ? (n.primary ? 'primary setup' : `setup, ordinal ${n.ordinal}, HTF ${n.htf3}`) : n.kind;
        }),
      ]),
    });
    if (r.owner.notes.length) b.push({ kind: 'ul', items: r.owner.notes.map((x) => `Note: ${x}`) });
  } else if (!r.owner || !r.owner.trades.length) {
    b.push({ kind: 'p', text: 'No trades of yours could be read for this report.' });
  } else {
    b.push({ kind: 'p', text: `${r.facts.playbookTrades} Playbook trades you filed under a strat setup, and your ${r.facts.carriedWinners} biggest carried winners. For each timeframe: where its close-through would have taken you out, counted from your own entry. These trades enter no statistic above.` });
    const tfs = SPEC.timeframes as readonly Timeframe[];
    b.push({
      kind: 'table',
      caption: 'Your exit vs each timeframe\'s close-through exit (move from your entry)',
      head: ['Trade', 'Side', 'Entry', 'Your exit', 'Your move', ...tfs.map((tf) => tf)],
      align: ['l', 'l', 'l', 'l', 'r', ...tfs.map(() => 'r' as const)],
      rows: r.owner.trades.map((o) => [
        `${o.trade.traded} (${o.trade.label})`, o.trade.side, o.trade.entryDate, o.trade.exitDate ?? 'open', fSignedPct(o.ownerMovePct),
        ...tfs.map((tf) => {
          const x = o.byTf.find((y) => y.tf === tf);
          if (!x || x.missing || !x.closeThrough) return '—';
          return `${x.closeThrough.stillOpen ? 'still in' : x.closeThrough.exitDate.slice(5)} ${x.closeThrough.approx ? '≈' : ''}${fSignedPct(x.closeThrough.movePct)}`;
        }),
      ]),
    });
    b.push({
      kind: 'table',
      caption: 'The nearest 10 EMA setup to your entry on each timeframe (within 10 bars, same side)',
      head: ['Trade', ...tfs.map((tf) => tf)],
      align: ['l', ...tfs.map(() => 'l' as const)],
      rows: r.owner.trades.map((o) => [
        `${o.trade.traded} ${o.trade.entryDate}`,
        ...tfs.map((tf) => {
          const x = o.byTf.find((y) => y.tf === tf);
          if (!x || x.missing) return '—';
          if (!x.nearest) return 'none';
          const n = x.nearest;
          const when = n.barsFromEntry === 0 ? 'same bar' : `${n.barsFromEntry > 0 ? '+' : '−'}${Math.abs(n.barsFromEntry)} bars`;
          const what = n.kind === 'fill' ? (n.primary ? 'primary fill' : `fill, ordinal ${n.ordinal}, HTF ${n.htf3}`) : n.kind;
          return `${what} (${when})${n.trade ? ` ${fR(n.trade.rNet)}R` : ''}`;
        }),
      ]),
    });
    const carried = r.owner.trades.filter((o) => o.trade.source === 'carried');
    const kept = carried.map((o) => {
      const read = o.byTf.filter((x) => !x.missing && x.closeThrough);
      const more = read.filter((x) => ok(o.ownerMovePct) && x.closeThrough!.movePct > (o.ownerMovePct as number)).map((x) => `${x.tf} ${x.closeThrough!.stillOpen ? 'still in' : `out ${x.closeThrough!.exitDate}`} at ${fSignedPct(x.closeThrough!.movePct)}`);
      const less = read.filter((x) => !(ok(o.ownerMovePct) && x.closeThrough!.movePct > (o.ownerMovePct as number))).map((x) => `${x.tf} ${fSignedPct(x.closeThrough!.movePct)}`);
      return `${o.trade.traded} (${o.trade.entryDate} to ${o.trade.exitDate}, you made ${fSignedPct(o.ownerMovePct)}): ${more.length ? `more than you on ${more.join('; ')}` : 'no timeframe\'s close-through made more than your exit'}${less.length ? `; less on ${less.join(', ')}` : ''}.`;
    });
    if (kept.length) {
      b.push({ kind: 'h3', text: 'Which timeframe would have kept the big winners in' });
      b.push({ kind: 'ul', items: kept });
    }
    for (const c of charts.owner) b.push({ kind: 'chart', name: c.name, svg: c.svg, caption: c.caption });
    if (r.owner.notes.length) b.push({ kind: 'ul', items: r.owner.notes.map((n) => `Note: ${n}`) });
  }

  // ── Coverage and caveats ──
  b.push({ kind: 'h2', text: 'Coverage and caveats' });
  const cov = r.coverage;
  b.push({
    kind: 'table',
    caption: 'What this run read',
    head: ['Timeframe', 'Symbols with bars', 'Primary trades (stocks)'],
    align: ['l', 'r', 'r'],
    rows: cov.byTf.map((x) => [TF_NAME[x.tf], fInt(x.symbols), fInt(x.primaryTrades)]),
  });
  b.push({
    kind: 'ul',
    items: [
      `Intraday coverage: ${fInt(cov.m15Symbols)} of the run's ${fInt(cov.symbols)} symbols had 15-minute bars when the run started${cov.m15Earliest ? ` (the earliest from ${cov.m15Earliest}, half of them from ${cov.m15MedianFirst} or earlier)` : ''}. The rest have none in the store: daily-only by their tier, refused by TradeStation, or, on a run made while the download was going, not fetched yet. The intraday results cover only those symbols and only their dates.`,
      `Random-entry matches: ${fPct(cov.c2MatchedPct)} of the family trades found at least one matched random entry that filled. Trades without one count in "how the trades did" but not in the tests.`,
      cov.badBars && cov.badBars.affected
        ? `Bad prices: ${fInt(cov.badBars.affected)} symbols in this run's split hold bars TradeStation sent with a price at or below zero. Each is used only after its last bad bar (every EMA and ATR starts after it), which dropped a median of ${f2(cov.badBars.medianYearsDropped)} years of history; ${cov.badBars.excluded.length ? `${fInt(cov.badBars.excluded.length)} had nothing usable left and are out entirely: ${cov.badBars.excluded.join(', ')}` : 'none was left with nothing usable'}. The list is at the end.`
        : 'Bad prices: no symbol in this run\'s split holds a bad bar.',
      'Survivorship: the universe is today\'s tracked names, so companies that went to zero are missing. Comparing with random entries inside the same universe cancels most of that, but not all.',
      'Bars are split-adjusted, not dividend-adjusted. Futures are back-adjusted continuous series (results in ATR units). Costs are estimates; shorting assumes borrow was free and available, and the Roth can\'t short.',
      'Fills are conservative: a limit fills only when price trades a tick through it, never better than the limit except at a gapped open; a bar that reaches both the fill and the stop is a stop.',
    ],
  });

  // ── Exploratory ──
  b.push({ kind: 'h2', text: 'Exploratory: variants and other slices (labelled, never verdicts)' });
  b.push({ kind: 'p', text: 'Each row changes one thing from the primary rule: the band, the fill, the exit, the stop distance, the minimum slope, the first-touch reading, the price floor, the intraday liquidity bar, later touches, adding on the 2nd touch, and the short-run control. These were not pre-registered as tests; they show which way each choice leans. With another stop distance (k), 1R is that distance, so its R does not compare one for one with the primary\'s: a wider stop makes each R bigger in dollars.' });
  for (const g of stockGroups) {
    b.push({
      kind: 'table',
      caption: `${TF_NAME[g.tf]} ${g.side}`,
      head: ['Slice', 'Trades', 'Mean R', 'Median R', 'Win %', 'PF', 'vs random R', 't', 'vs primary R'],
      align: ['l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
      rows: g.exploratory.map((x) => [x.name, fInt(x.n), fR(x.meanR), fR(x.medianR), fPct(x.winPct), f2(x.pf), fR(x.excessC2), f2(x.tC2), fR(x.deltaVsPrimary)]),
    });
  }

  // ── Year by year ──
  b.push({ kind: 'h2', text: 'Year by year, the primary rule' });
  for (const tf of SPEC.timeframes as readonly Timeframe[]) {
    const L = stockGroups.find((g) => g.tf === tf && g.side === 'long');
    const S = stockGroups.find((g) => g.tf === tf && g.side === 'short');
    if (!L && !S) continue;
    const years = [...new Set([...(L?.family.primary.pooled.byYear ?? []), ...(S?.family.primary.pooled.byYear ?? [])].map((y) => y.year))].sort((a, z) => a - z);
    const at = (g: GroupResult | undefined, y: number) => g?.family.primary.pooled.byYear.find((x) => x.year === y);
    b.push({
      kind: 'table',
      caption: TF_NAME[tf],
      head: ['Year', 'Long trades', 'Mean R', 'vs random', 'Short trades', 'Mean R', 'vs random'],
      align: ['l', 'r', 'r', 'r', 'r', 'r', 'r'],
      rows: years.map((y) => {
        const l = at(L, y);
        const sh = at(S, y);
        return [String(y), fInt(l?.n ?? 0), fR(l?.meanR ?? null), fR(l?.excess ?? null), fInt(sh?.n ?? 0), fR(sh?.meanR ?? null), fR(sh?.excess ?? null)];
      }),
    });
  }
  for (const c of charts.examples) b.push({ kind: 'chart', name: c.name, svg: c.svg, caption: c.caption });

  if (cov.badBars && cov.badBars.perSymbol.length) {
    b.push({ kind: 'h2', text: 'Bad-price windows' });
    b.push({
      kind: 'table',
      caption: 'Symbols used only after their last bad bar (daily or 15-minute)',
      head: ['Symbol', 'Last bad bar', 'Used from', 'Years dropped', 'Daily bars dropped', 'Status'],
      align: ['l', 'l', 'l', 'r', 'r', 'l'],
      rows: cov.badBars.perSymbol.map((x) => [x.symbol, x.cut, x.usableFrom ?? '—', f2(x.yearsDropped), fInt(x.dailyDropped), x.excluded ? 'out: nothing usable left' : 'used after the cut']),
    });
  }
  b.push({ kind: 'h2', text: 'About the numbers' });
  b.push({ kind: 'p', text: 'Every number in the text and tables above was checked against the study\'s results before this report was written; the check refuses to publish a report with a number the results don\'t hold. trades.csv beside this file lists the family trades (first touch, eligible) with every flag and the matched random entry.' });
  return b;
}

// ── Markdown ──

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Markdown with charts as image links into `chartDir` (relative to the .md). */
export function blocksToMarkdown(blocks: Block[], chartDir = 'charts'): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case 'h1': out.push(`# ${b.text}`, ''); break;
      case 'h2': out.push(`## ${b.text}`, ''); break;
      case 'h3': out.push(`### ${b.text}`, ''); break;
      case 'p': out.push(b.text, ''); break;
      case 'banner': out.push(`> **${b.text}**`, ''); break;
      case 'ul': out.push(...b.items.map((i) => `- ${i}`), ''); break;
      case 'table': {
        if (b.caption) out.push(`*${b.caption}*`, '');
        const align = b.head.map((_, i) => (b.align?.[i] === 'r' ? '---:' : '---'));
        out.push(`| ${b.head.map(mdCell).join(' | ')} |`, `| ${align.join(' | ')} |`, ...b.rows.map((r) => `| ${r.map(mdCell).join(' | ')} |`), '');
        break;
      }
      case 'chart': out.push(`![${b.caption}](${chartDir}/${b.name}.svg)`, '', `*${b.caption}*`, ''); break;
    }
  }
  return out.join('\n');
}
