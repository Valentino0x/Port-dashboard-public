/**
 * Words and small rules for the Playbook's Phase 4 views: the nightly job's
 * Runs view (a run's headline, each step in one line, the schedule header),
 * the setup stats (the decay badge, which series a sparkline draws), section
 * H's automatic part, the AI assist's insert and the round-trip tables'
 * Playbook cell. Pure (no React, no DOM), so tests/playbook-loop-ui.test.ts
 * checks the wording. Times arrive as UTC ISO and are shown in US/Eastern.
 */
import type { TradeOpened } from '../../types';
import type { PlaybookTarget } from '../../lib/handoff';
import {
  CANDIDATE_ORIGINS,
  type BarsStepSummary, type CandidateList, type CandidateOrigin, type DecayFlag, type InboxStepSummary, type NightlyRun,
  type NightlyStatus, type PostCloseAuto, type PostCloseStepSummary, type RunStatus, type RunStep, type RunStepName,
  type RunStepStatus, type RunTrigger, type StatsStepSummary, type SummaryStepSummary, type SyncStepSummary,
} from './runTypes';
import { STATS_LABEL, type DecayState, type SetupStatsSummary } from './statsTypes';

const ET = 'America/New_York';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// 24-hour parts, built into 12-hour text by hand: toLocaleTimeString puts a
// narrow no-break space before AM/PM in current ICU, which no one can type.
const PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: ET, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

interface EtParts { ymd: string; h: number; m: number }

function etParts(iso: string | null | undefined): EtParts | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p: Record<string, string> = {};
  for (const x of PARTS.formatToParts(d)) p[x.type] = x.value;
  return { ymd: `${p.year}-${p.month}-${p.day}`, h: Number(p.hour) % 24, m: Number(p.minute) };
}

const clock = (p: EtParts): string => `${p.h % 12 === 0 ? 12 : p.h % 12}:${String(p.m).padStart(2, '0')}`;
const clock12 = (p: EtParts): string => `${clock(p)} ${p.h < 12 ? 'AM' : 'PM'}`;

/** '5:20 PM' in ET; '' for no time. */
export function time12(iso: string | null | undefined): string {
  const p = etParts(iso);
  return p ? clock12(p) : '';
}

/** The ET calendar date of a moment, or null. */
export function etDateOf(iso: string | null | undefined): string | null {
  return etParts(iso)?.ymd ?? null;
}

/** 'Mon 11-23'. */
export function dowDate(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? ymd : `${DOW[d.getUTCDay()]} ${ymd.slice(5)}`;
}

/** Every 'YYYY-MM-DD' in a server text as 'Mon 11-23' (the rest of the UI's date form). */
export function withDowDates(text: string): string {
  return text.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (d) => dowDate(d));
}

/** 'Mon 11-23 5:20 PM ET'. */
export function etDayTime12(iso: string | null | undefined): string {
  const p = etParts(iso);
  return p ? `${dowDate(p.ymd)} ${clock12(p)} ET` : '';
}

// ── Numbers ──

/** Whole dollars with a sign, as the nightly alert writes them: '+$4,601', '-$664', '$0'. */
export function signedWhole(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const r = Math.round(n);
  if (r === 0) return '$0';
  return `${r > 0 ? '+' : '-'}$${Math.abs(r).toLocaleString('en-US')}`;
}

/** '$15,000'. */
export function whole(n: number): string {
  return `${n < 0 ? '-' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
}

/** '+0.62R' (sign always). */
export function signedR(n: number | null | undefined, dp = 2): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const s = Math.abs(n).toFixed(dp);
  return Number(s) === 0 ? `${s}R` : `${n > 0 ? '+' : '-'}${s}R`;
}

const count = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * '350 ms', '18.2 s', '2 min 5 s'; '' when unknown. Each unit starts where
 * the one below would round up into it, and minutes split whole seconds
 * rounded once (rounding the leftover after the minutes gave '1 min 60 s').
 */
export function durationText(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 999.5) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.round(ms / 1000);
  const min = Math.floor(total / 60);
  const rest = total % 60;
  return `${min} min${rest ? ` ${rest} s` : ''}`;
}

// ── Runs ──

export type Tone = 'ok' | 'warn' | 'bad' | 'muted' | 'live';

export const TONE_CLASS: Record<Tone, string> = {
  ok: 'border-emerald-600/60 text-emerald-200 bg-emerald-900/20',
  warn: 'border-amber-600/60 text-amber-200 bg-amber-900/20',
  bad: 'border-red-600/60 text-red-200 bg-red-900/20',
  muted: 'border-gray-700 text-gray-400',
  live: 'border-sky-500/60 text-sky-200 bg-sky-900/20',
};

export const RUN_STATUS_TONE: Record<RunStatus, Tone> = { running: 'live', ok: 'ok', partial: 'warn', failed: 'bad' };
export const STEP_STATUS_TONE: Record<RunStepStatus, Tone> = { running: 'live', ok: 'ok', skipped: 'muted', failed: 'bad' };

export const TRIGGER_WORD: Record<RunTrigger, string> = { cron: 'cron', 'catch-up': 'catch-up', pipeline: 'pipeline', manual: 'manual' };

export const STEP_WORD: Record<RunStepName, string> = {
  sync: 'Sync', bars: 'Bars', inbox: 'Inbox', stats: 'Stats', 'post-close': 'Post-close', summary: 'Summary', candidates: 'Candidates',
};

/**
 * When a run ran, in ET: '5:20–5:21 PM ET', '11:58 AM–12:01 PM ET', 'from
 * 5:20 PM ET' while it runs. A run made on another day than its session (a
 * catch-up the next morning) names the day: 'Tue 11-24 8:00–8:01 AM ET'.
 */
export function runSpanText(startedAt: string, finishedAt: string | null, runDate: string): string {
  const s = etParts(startedAt);
  if (!s) return '';
  const day = s.ymd !== runDate ? `${dowDate(s.ymd)} ` : '';
  const f = etParts(finishedAt);
  if (!f) return `${day}from ${clock12(s)} ET`;
  if (f.ymd !== s.ymd) return `${day}${clock12(s)} – ${dowDate(f.ymd)} ${clock12(f)} ET`;
  // Started and ended in the same minute: one time ('3:21 PM ET'), not '3:21–3:21 PM ET'.
  if (f.h === s.h && f.m === s.m) return `${day}${clock12(s)} ET`;
  const sameHalf = (s.h < 12) === (f.h < 12);
  return `${day}${sameHalf ? clock(s) : clock12(s)}–${clock12(f)} ET`;
}

/** 'Mon 11-23 · post-close · cron · 5:20–5:21 PM ET' (the status shows beside it). */
export function runHeadline(r: Pick<NightlyRun, 'run_date' | 'job' | 'trigger' | 'started_at' | 'finished_at'>): string {
  return [dowDate(r.run_date), r.job, TRIGGER_WORD[r.trigger] ?? r.trigger, runSpanText(r.started_at, r.finished_at, r.run_date)]
    .filter(Boolean).join(' · ');
}

export const ORIGIN_WORD: Record<CandidateOrigin, string> = {
  setup_screen: 'setup screens', daily_five: 'Daily Five', idea: 'ideas', earnings: 'earnings', flow: 'flow',
};
/** One candidate's origin chip. */
export const ORIGIN_CHIP: Record<CandidateOrigin, string> = {
  setup_screen: 'setup screen', daily_five: 'Daily Five', idea: 'idea', earnings: 'earnings', flow: 'flow',
};

/** A decay flag as the alert writes it: '"Pullback" rolling-20 -0.31R is below 0 (small sample) ($ basis) (new)'. */
export function decayFlagText(f: DecayFlag): string {
  return `"${f.name}" ${f.reason}${f.small_sample ? ' (small sample)' : ''}${f.basis === 'usd' ? ' ($ basis)' : ''}${f.new ? ' (new)' : ''}`;
}

/** A broker warning's first clause ('Schwab not connected'), the whole of it kept for a title. */
const shortWarning = (w: string): string => w.split(':')[0].trim() || w;

export interface StepLine {
  text: string;
  /** Shown in amber after the text (each one's full sentence as its title). */
  warnings: { short: string; full: string }[];
}

function syncLine(x: SyncStepSummary, session: string): StepLine {
  const ts = x.session_fills?.tradestation ?? 0;
  const sc = x.session_fills?.schwab ?? 0;
  const text = `${(x.fills_after ?? 0).toLocaleString('en-US')} fills (+${ts + sc} in the ${session.slice(5)} session: TS ${ts}, Schwab ${sc})${x.reused ? ' (sync reused)' : ''}`;
  return { text, warnings: (x.warnings ?? []).map((w) => ({ short: shortWarning(w), full: w })) };
}

function barsLine(x: BarsStepSummary): string {
  if (x.skipped) return `skipped: ${x.skipped}`;
  const failed = x.failed?.length ?? 0;
  const parts = x.targets
    ? `${count(x.targets, 'target', 'targets')}: ${x.fetched} fetched, ${x.cached} cached${failed ? `, ${failed} failed` : ''}${x.deferred ? `, ${x.deferred} left for 8:10 PM` : ''}`
    : 'no targets: nothing to fetch';
  return `${parts}${x.waited_ms >= 1000 ? ` · waited ${durationText(x.waited_ms)} for a chart capture` : ''}`;
}

function inboxLine(x: InboxStepSummary): string {
  const review = `${x.need_review} need${x.need_review === 1 ? 's' : ''} review`;
  const left = x.exercised_left_out ? ` (${x.exercised_left_out} exercised left out)` : '';
  const open = x.open > 0 ? ` · ${x.open} open (${x.open_unrealized != null ? signedWhole(x.open_unrealized) : 'not marked'})` : '';
  return `${count(x.trades, 'trade', 'trades')}, ${review}, net ${signedWhole(x.net)}${left}${open}`;
}

function statsStepLine(x: StatsStepSummary, status: RunStepStatus): string {
  if (status === 'skipped' && x.note) return x.note;
  const flags = x.decay?.length ?? 0;
  return `${count(x.setups, 'setup', 'setups')}, ${flags ? count(flags, 'decay flag', 'decay flags') : 'no decay flags'}`;
}

function postCloseLine(x: PostCloseStepSummary): string {
  const day = (x.auto?.session ?? '').slice(5);
  const rules = x.auto?.rules_followed === true ? ' · rules followed' : x.auto?.rules_followed === false ? ' · a rule broken' : '';
  return x.written ? `written to the ${day} checklist${rules}` : `no daily checklist for ${day}: nothing written${rules}`;
}

/** The summary step: 'sent (phone)' only when it reached the phone relay. */
export function summaryLine(x: Pick<SummaryStepSummary, 'sent' | 'relay' | 'relay_note' | 'reason'>): string {
  if (x.sent) {
    if (x.relay === true) return 'sent (phone)';
    return `sent in-app${x.relay_note ? ` (${x.relay_note})` : ''}`;
  }
  if (x.reason === 'manual run') return 'manual run: no alert';
  return x.reason ?? 'not sent';
}

/** '14 for Tue 11-24: Daily Five 5, ideas 8, earnings 1' (by first origin, the empty ones left out). */
export function candidatesLine(x: Pick<CandidateList, 'for_date' | 'candidates' | 'counts'>): string {
  const n = x.candidates?.length ?? 0;
  if (!n) return `none for ${dowDate(x.for_date)}`;
  const parts = CANDIDATE_ORIGINS.filter((o) => (x.counts?.[o] ?? 0) > 0).map((o) => `${ORIGIN_WORD[o]} ${x.counts[o]}`);
  return `${n} for ${dowDate(x.for_date)}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

/** The warnings a step's summary carries (the sync step's broker warnings); [] for every other step. */
function stepWarnings(s: Pick<RunStep, 'step' | 'summary'>): string[] {
  if (s.step !== 'sync' || !s.summary) return [];
  const w = (s.summary as SyncStepSummary).warnings;
  return Array.isArray(w) ? w.filter((x) => typeof x === 'string' && x) : [];
}

/**
 * A step's chip: its status's tone, except an 'ok' step with warnings (a
 * broker not connected) reads amber, never a plain green OK. The status
 * itself (the wire's) is unchanged.
 */
export function stepTone(s: Pick<RunStep, 'step' | 'status' | 'summary'>): Tone {
  if (s.status === 'ok' && stepWarnings(s).length) return 'warn';
  return STEP_STATUS_TONE[s.status] ?? 'muted';
}

/** The run card's badge: as stepTone, an 'ok' run with a step warning reads amber; `title` names the warnings. */
export function runTone(r: Pick<NightlyRun, 'status' | 'steps'>): { tone: Tone; text: string; title: string | undefined } {
  const warnings = r.steps.flatMap(stepWarnings);
  const base = RUN_STATUS_TONE[r.status] ?? 'muted';
  if (r.status === 'ok' && warnings.length) {
    return { tone: 'warn', text: 'ok, with warnings', title: warnings.join('\n') };
  }
  return { tone: base, text: r.status, title: warnings.length ? warnings.join('\n') : undefined };
}

/** One step of a run in one line. `session` is the run's run_date. */
export function stepLine(s: Pick<RunStep, 'step' | 'status' | 'summary'>, session: string): StepLine {
  if (s.status === 'running') return { text: 'running…', warnings: [] };
  const x = s.summary;
  if (!x) return { text: s.status === 'failed' ? 'failed' : s.status, warnings: [] };
  switch (s.step) {
    case 'sync': return syncLine(x as SyncStepSummary, session);
    case 'bars': return { text: barsLine(x as BarsStepSummary), warnings: [] };
    case 'inbox': return { text: inboxLine(x as InboxStepSummary), warnings: [] };
    case 'stats': return { text: statsStepLine(x as StatsStepSummary, s.status), warnings: [] };
    case 'post-close': return { text: postCloseLine(x as PostCloseStepSummary), warnings: [] };
    case 'summary': return { text: summaryLine(x as SummaryStepSummary), warnings: [] };
    case 'candidates': return { text: candidatesLine(x as CandidateList), warnings: [] };
    default: return { text: s.status, warnings: [] };
  }
}

const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function valueText(v: unknown): string {
  if (v == null) return '—';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'number') return Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(v);
  if (typeof v === 'string') return ISO_STAMP.test(v) ? etDayTime12(v) || v : v;
  if (Array.isArray(v)) return v.length ? v.map(valueText).join('; ') : 'none';
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k.replace(/_/g, ' ')} ${valueText(x)}`).join(', ');
  return String(v);
}

/** A step summary as key / value rows (the expanded view of the steps without one of their own). */
export function kvRows(summary: unknown): { key: string; value: string }[] {
  if (!summary || typeof summary !== 'object') return [];
  return Object.entries(summary as Record<string, unknown>).map(([k, v]) => ({ key: k.replace(/_/g, ' '), value: valueText(v) }));
}

/**
 * The inbox step's details beyond its one line (which has the trades, need
 * review, net, exercised and open): the session's opens and closes, R on the
 * closed ones, the whole inbox, and unpaired closes / orphan reviews when any.
 */
export function inboxDetailRows(x: InboxStepSummary): { key: string; value: string }[] {
  const rows = [
    { key: 'opened / closed', value: `${x.opened} / ${x.closed} in the session` },
    {
      key: 'R, closed trades',
      value: x.r_count > 0 && x.r_sum != null
        ? `${signedR(x.r_sum)} summed over the ${x.r_count} of ${x.closed} with a stop or risk`
        : `none of the ${x.closed} has a stop or risk`,
    },
    { key: 'inbox, every session', value: count(x.inbox_total, 'trade to review', 'trades to review') },
  ];
  if (x.unpaired > 0) rows.push({ key: 'unpaired closes', value: String(x.unpaired) });
  if (x.orphan_reviews > 0) rows.push({ key: 'orphan reviews', value: String(x.orphan_reviews) });
  return rows;
}

/**
 * The post-close run a "Run post-close now" click names: the latest session
 * the catch-up would run, else today while today's 5:20 PM run is still ahead
 * (`next_post_close` is today's: a trading day). Otherwise undefined: the
 * server picks the latest session whose 5:20 PM has passed (today's after it
 * on a trading day, else the trading day before), because only it knows the
 * holidays — a weekday holiday sent as the session was refused.
 */
export function manualPostCloseSession(s: Pick<NightlyStatus, 'due' | 'next_post_close'>, today: string): string | undefined {
  if (s.due.length) return s.due[s.due.length - 1];
  return etDateOf(s.next_post_close) === today ? today : undefined;
}

/**
 * A schedule line as words: '20 17 * * 1-5 post-close (trading days)' →
 * '5:20 PM ET, trading days: post-close'. A line that isn't a weekday cron
 * shows as sent.
 */
export function scheduleText(line: string): string {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* 1-5 (.+?)(?: \(trading days\))?$/.exec(line.trim());
  if (!m) return line;
  const min = Number(m[1]);
  const hour = Number(m[2]);
  if (min > 59 || hour > 23) return line;
  return `${clock12({ ymd: '', h: hour, m: min })} ET, trading days: ${m[3]}`;
}

/** 'next post-close 5:20 PM ET Tue 11-24'. */
export function nextPostCloseText(iso: string | null | undefined): string {
  const p = etParts(iso);
  return p ? `next post-close ${clock12(p)} ET ${dowDate(p.ymd)}` : 'next post-close: not scheduled';
}

/** The Runs view's header lines, in order. */
export function nightlyHeader(s: NightlyStatus): { text: string; tone: Tone }[] {
  const out: { text: string; tone: Tone }[] = [];
  if (!s.started) out.push({ text: 'the nightly job is not started on this backend: nothing runs on its own', tone: 'warn' });
  if (s.running) {
    out.push({ text: `running: ${s.running.job} ${dowDate(s.running.run_date)}${s.running.step ? ` · ${STEP_WORD[s.running.step] ?? s.running.step} step` : ''}`, tone: 'live' });
  }
  // A job that isn't started runs nothing on its own: no "next post-close" time.
  if (s.started) out.push({ text: nextPostCloseText(s.next_post_close), tone: 'muted' });
  out.push(s.ready_session
    ? { text: `evening run reads ${dowDate(s.ready_session)} (scanned and piped)`, tone: 'muted' }
    : { text: 'no session scanned and piped yet: the evening run waits for the Idea Engine scan and the JACK pipeline', tone: 'muted' });
  out.push(s.due.length
    ? { text: `catch-up pending: ${s.due.map((d) => d.slice(5)).join(', ')}`, tone: 'warn' }
    : { text: 'no session due', tone: 'muted' });
  out.push({ text: `automatic runs from ${s.floor}; a manual run may name any trading day since 2026-01-01`, tone: 'muted' });
  return out;
}

// ── Setup stats ──

export interface DecayBadgePart { kind: 'decay' | 'small' | 'needs'; text: string; title: string }

const LABEL_TAIL = ` · ${STATS_LABEL}`;

/**
 * The decay badge's parts: 'decay' (red) with its reason, 'small sample'
 * (grey) beside either status under 30 observations (never hidden, C7),
 * 'needs 20' (muted) below 20. Nothing for 'ok' with enough observations.
 * Every title ends "· context, not a test".
 */
export function decayBadges(d: Pick<DecayState, 'status' | 'basis' | 'count' | 'small_sample' | 'reason'>): DecayBadgePart[] {
  if (d.status === 'insufficient') {
    // Under 20 is under 30 too: 'small sample' shows beside 'needs 20', never hidden.
    return [
      { kind: 'needs', text: 'needs 20', title: `Fewer than 20 closed trades with an R or a net: no rolling-20 yet${LABEL_TAIL}` },
      { kind: 'small', text: 'small sample', title: `Fewer than 20 trades with an R or a net, under 30${LABEL_TAIL}` },
    ];
  }
  const out: DecayBadgePart[] = [];
  if (d.status === 'decay') {
    out.push({ kind: 'decay', text: 'decay', title: `${d.reason ?? 'flagged'}${d.basis === 'usd' ? ' ($ basis: fewer than 20 trades have an R)' : ''}${LABEL_TAIL}` });
  }
  if (d.small_sample) {
    out.push({ kind: 'small', text: 'small sample', title: `${d.count} trades in the basis, under 30${LABEL_TAIL}` });
  }
  return out;
}

/**
 * What a sparkline (and the setup page's curve) draws: cumulative R once at
 * least two observations have one, else cumulative $.
 */
export function sparkSeries(s: Pick<SetupStatsSummary, 'stats' | 'spark'>): { unit: 'R' | '$'; values: number[] } {
  if (s.stats.r_count >= 2) {
    return { unit: 'R', values: s.spark.map((p) => p.cum_r).filter((v): v is number => v != null && Number.isFinite(v)) };
  }
  return { unit: '$', values: s.spark.map((p) => p.cum_usd).filter((v) => Number.isFinite(v)) };
}

/**
 * The sparkline's title: the trades it covers, not the points drawn (an R
 * line starts at the first trade with an R, and a trade without one adds
 * nothing, so its flat steps are missing stops, not flat trading).
 */
export function sparkTitle(s: Pick<SetupStatsSummary, 'stats' | 'spark'>, unit: 'R' | '$'): string {
  const trades = s.spark.length;
  const over = trades < s.stats.n ? `the latest ${count(trades, 'trade', 'trades')}` : trades === 1 ? 'its 1 trade' : `its ${trades} trades`;
  const r = unit === 'R' && s.stats.r_count < s.stats.n
    ? ` (R on ${s.stats.r_count} of ${s.stats.n}: a trade without an R adds nothing)`
    : '';
  return `Cumulative ${unit} over ${over}${r} · ${STATS_LABEL}`;
}

/** The sparkline's unit beside it: 'R', '$', or 'R on 8/22' when only some trades have an R. */
export function sparkUnitText(s: Pick<SetupStatsSummary, 'stats'>, unit: 'R' | '$'): string {
  if (unit === '$') return '$';
  return s.stats.r_count < s.stats.n ? `R on ${s.stats.r_count}/${s.stats.n}` : 'R';
}

/** '(8/22)' beside an expectancy in R taken over only some of the trades; '' when all of them (or none) have an R. */
export function rCoverageText(s: { r_count: number; n: number }): string {
  return s.r_count > 0 && s.r_count < s.n ? `(${s.r_count}/${s.n})` : '';
}

/**
 * A chart's y-axis rounded out to nice values (steps of 1, 2 or 5 × 10^k)
 * with 0 always on it as a labelled tick: the domain and the ticks to draw.
 */
export function niceAxis(values: readonly (number | null | undefined)[], target = 4): { domain: [number, number]; ticks: number[] } {
  const xs = values.filter((v): v is number => v != null && Number.isFinite(v));
  const min = Math.min(0, ...xs);
  const max = Math.max(0, ...xs);
  if (max - min <= 0) return { domain: [-1, 1], ticks: [-1, 0, 1] };
  const raw = (max - min) / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const a = Math.floor(min / step + 1e-9);
  const b = Math.ceil(max / step - 1e-9);
  const ticks: number[] = [];
  for (let k = a; k <= b; k++) ticks.push(Number((k * step).toPrecision(12)) + 0);
  return { domain: [ticks[0], ticks[ticks.length - 1]], ticks };
}

/** Green / red by the last value's sign. */
export function sparkTone(values: number[]): Tone {
  const last = values[values.length - 1];
  return last == null || last === 0 ? 'muted' : last > 0 ? 'ok' : 'bad';
}

/** A decay value in its basis' units: '+0.62R' / '-$45'. */
export function basisValue(v: number | null, basis: 'r' | 'usd' | null): string {
  if (v == null) return '—';
  return basis === 'usd' ? signedWhole(v) : signedR(v);
}

/** Win rate as a whole percent; '—' with no observations. */
export const winRateText = (w: number | null): string => (w == null ? '—' : `${Math.round(w * 100)}%`);

// ── Section H: the post-close auto fields ──

export interface RuleRow {
  label: 'Max loss' | 'Giveback' | 'Max trades';
  /** ✓ followed, ✗ not, null when there was nothing to check. */
  mark: '✓' | '✗' | null;
  text: string;
  /** "no limit set", "not measured": shown muted. */
  muted: boolean;
  /** The entries after the stop (or over the max), with their times. */
  after: string[];
}

export interface PostCloseView {
  asOf: string;
  trades: string;
  /** `openApprox`: the open line carries numbers (approximate); false when it only says how many aren't known. */
  aList: { closed: string | null; open: string | null; openApprox: boolean; note: string | null };
  chips: { ticker: string; aList: boolean; text: string }[];
  rules: RuleRow[];
  overall: { mark: '✓' | '✗'; text: string } | null;
  notes: string[];
}

/** The open line's title when no open trade's part is known (openApprox false). */
export const OPEN_UNKNOWN_TITLE =
  "Not known: an open trade without a mark at the run, or carried in with no earlier post-close mark to compare with.";

/** Why the open trades' part is approximate (the line's title, only when it carries numbers). */
export const OPEN_PART_TITLE =
  "Approximate: a trade opened today counts its unrealized at the run's mark; one carried in, its change since the previous post-close run's mark (not known on the first run); an open trade's partial exits today aren't in it.";

/** 'NVDA buy 10:42 AM ET (TS-M)'. */
export function entryText(e: TradeOpened): string {
  const t = time12(e.time);
  return `${e.symbol} ${e.side}${t ? ` ${t} ET` : ''} (${e.accountTag})`;
}

/**
 * The A-list's share as a whole percent, rounded once from the two dollar
 * numbers: the stored share is already rounded to 0.1, and rounding that
 * again read 14.496% (stored 14.5) as 15%. null when the server gives none
 * (the total isn't positive, or the A-list lost).
 */
function shareText(aList: number, others: number, stored: number | null): string | null {
  if (stored == null) return null;
  const total = aList + others;
  const pct = total > 0 ? (aList / total) * 100 : NaN;
  return `${Math.round(Number.isFinite(pct) ? pct : stored)}%`;
}

const entriesAfter = (n: number): string => (n === 0 ? 'nothing opened after' : `${n} entr${n === 1 ? 'y' : 'ies'} after it`);
const NOT_MEASURED = 'not measured (no P&L readings)';

function maxLossRow(m: PostCloseAuto['max_loss']): RuleRow {
  const base = { label: 'Max loss' as const, after: [] as string[] };
  if (m.cap == null) return { ...base, mark: null, text: 'no limit set', muted: true };
  if (!m.measured) return { ...base, mark: null, text: `daily stop ${whole(m.cap)}: ${NOT_MEASURED}`, muted: true };
  // Hit with no P&L reading (a past session before the readings began): the hit comes from the stop's alert.
  const hit = !m.hit_at ? null
    : m.day_pnl == null ? `daily stop ${whole(m.cap)} hit (from the ${time12(m.hit_at)} ET daily-stop alert; no P&L readings)`
      : `daily stop ${whole(m.cap)} hit ${time12(m.hit_at)} ET`;
  if (m.followed === false) {
    return { ...base, mark: '✗', text: `${hit ?? `daily stop ${whole(m.cap)} hit`}, ${entriesAfter(m.entries_after.length)}`, muted: false, after: m.entries_after.map(entryText) };
  }
  // Since 2026-12-04 the stop reads realized P&L; an older run's reading was the NAV day P&L.
  const day = m.day_pnl != null ? ` (${m.day_basis === 'realized' ? 'realized' : 'day'} ${signedWhole(m.day_pnl)}${m.day_pnl_at ? ` at ${time12(m.day_pnl_at)} ET` : ''})` : '';
  return { ...base, mark: m.followed ? '✓' : null, text: hit ? `${hit}, nothing opened after` : `daily stop ${whole(m.cap)} not hit${day}`, muted: false };
}

function givebackRow(g: PostCloseAuto['giveback']): RuleRow {
  const base = { label: 'Giveback' as const, after: [] as string[] };
  if (g.pct == null) return { ...base, mark: null, text: 'no limit set', muted: true };
  if (!g.measured) return { ...base, mark: null, text: `${g.pct}% of realized peak: ${NOT_MEASURED}`, muted: true };
  const hit = g.hit_at ? `giveback ${g.pct}% hit ${time12(g.hit_at)} ET` : null;
  if (g.followed === false) {
    return { ...base, mark: '✗', text: `${hit ?? `giveback ${g.pct}% hit`}, ${entriesAfter(g.entries_after.length)}`, muted: false, after: g.entries_after.map(entryText) };
  }
  const mark = g.followed ? '✓' as const : null;
  if (hit) return { ...base, mark, text: `${hit}, nothing opened after`, muted: false };
  if (g.armed) {
    const back = g.given_back_pct != null ? `gave back ${Math.round(g.given_back_pct)}% of the ${g.pct}% allowed` : 'armed';
    return { ...base, mark, text: `held: ${back}${g.peak != null ? ` (realized peak ${signedWhole(g.peak)})` : ''}`, muted: false };
  }
  return { ...base, mark, text: `not armed (arms at a ${whole(g.min_peak)} realized peak${g.peak != null ? `; peak ${signedWhole(g.peak)}` : ''})`, muted: false };
}

function maxTradesRow(t: PostCloseAuto['max_trades']): RuleRow {
  const base = { label: 'Max trades' as const, after: [] as string[] };
  const n = count(t.count, 'trade', 'trades');
  if (t.max == null) return { ...base, mark: null, text: `${n} · no limit set`, muted: true };
  if (t.followed === false) {
    const alert = t.alert_at ? ` · alert ${time12(t.alert_at)} ET` : '';
    return { ...base, mark: '✗', text: `${t.count} of ${t.max} trades (over)${alert}`, muted: false, after: t.trades.slice(t.max).map(entryText) };
  }
  return { ...base, mark: t.followed ? '✓' : null, text: `${t.count} of ${t.max} trades`, muted: false };
}

/** Section H's automatic part, line by line (PostCloseReview and the Runs view's post-close step). */
export function postCloseView(a: PostCloseAuto): PostCloseView {
  const at = etParts(a.as_of);
  const asOf = at ? `As of ${at.ymd !== a.session ? `${dowDate(at.ymd)} ` : ''}${clock12(at)} ET` : '';
  const tr = a.trades;
  const trades = `Trades: ${tr.opened} opened, ${tr.closed} closed, net ${signedWhole(tr.net_closed)}`
    + `${tr.exercised_left_out ? ` (${tr.exercised_left_out} exercised left out)` : ''}${tr.open_now ? ` · ${tr.open_now} open now` : ''}`;

  const l = a.a_list;
  let closed: string | null = null;
  let open: string | null = null;
  let openApprox = false;
  if (!l.note) {
    const share = shareText(l.a_list_net, l.others_net, l.share_pct);
    closed = `A-list, closed: ${signedWhole(l.a_list_net)} (${l.a_list_trades}) · others ${signedWhole(l.others_net)} (${l.other_trades})`
      + (share ? ` · ${share} from the A-list` : '');
    const o = l.open;
    if (o && o.a_list_trades + o.other_trades > 0) {
      const withOpen = shareText(l.a_list_net + o.a_list_net, l.others_net + o.others_net, l.share_with_open_pct);
      open = `Open, today's part: A-list ${signedWhole(o.a_list_net)} (${o.a_list_trades}) · others ${signedWhole(o.others_net)} (${o.other_trades})`
        + (o.unknown ? ` · ${o.unknown} not known` : '')
        + (withOpen ? ` · ${withOpen} from the A-list with open` : '');
      openApprox = true;
    } else if (o && o.unknown > 0) {
      // No open trade's part is known: no numbers, and no "with open" share (it would only repeat the realized one).
      open = `Open: ${count(o.unknown, 'trade', 'trades')}, today's part not known (no mark, or no earlier mark to compare)`;
    }
  }
  const chips = (l.by_name ?? []).map((b) => {
    const parts: string[] = [];
    if (b.trades > 0) parts.push(signedWhole(b.net));
    if (b.open_trades > 0) parts.push(b.open != null ? `open ${signedWhole(b.open)}` : 'open, not known');
    return { ticker: b.ticker, aList: b.a_list, text: `${b.ticker} ${parts.join(' · ') || signedWhole(b.net)}` };
  });

  const rules = [maxLossRow(a.max_loss), givebackRow(a.giveback), maxTradesRow(a.max_trades)];
  const overall = a.rules_followed === true ? { mark: '✓' as const, text: 'Rules followed' }
    : a.rules_followed === false ? { mark: '✗' as const, text: 'A rule was broken' } : null;
  // The server's texts carry 'YYYY-MM-DD' dates: shown as 'Fri 11-20', like the rest.
  const note = l.note ? withDowDates(l.note) : l.note;
  return { asOf, trades, aList: { closed, open, openApprox, note }, chips, rules, overall, notes: (a.notes ?? []).map(withDowDates) };
}

/** Section H before the nightly run has written it. */
export const POST_CLOSE_PENDING = "Filled in after 5:20 PM ET by the Playbook's nightly run.";

// ── The AI assist ──

/** The draft appended after what is typed (a blank line between), never in place of it. */
export function appendBlock(current: string, addition: string): string {
  const add = addition.trim();
  if (!add) return current;
  const cur = current.replace(/\s+$/, '');
  return cur ? `${cur}\n\n${add}` : add;
}

// ── Round trips (A1): the Playbook's setup and grade, read only ──

export interface PlaybookCell {
  /** The effective setup: the journal's (legacy) when set, else the Playbook review's. */
  setup: string | null;
  setupFrom: 'journal' | 'playbook' | null;
  grade: string | null;
  gradeFrom: 'journal' | 'playbook' | null;
  mixed: boolean;
  /** What the Playbook trades disagree on (mixedOn); null when they don't. */
  mixedOn: MixedOn | null;
  /** One Playbook trade → it; several → the trip's trades; none → null (nothing to open). */
  target: PlaybookTarget | null;
}

/**
 * What a mixed trip's Playbook reviews disagree on, from the roll-up (a
 * setup or grade is given only when every reviewed trade naming one agrees):
 * a setup given → its grades differ; a grade given → its setups differ;
 * neither → setups or grades (the roll-up doesn't say which).
 */
export type MixedOn = 'grades' | 'setups' | 'either';

export const MIXED_TEXT: Record<MixedOn, string> = {
  grades: 'grades differ',
  setups: 'setups differ',
  either: 'setups or grades differ',
};

export function mixedOn(t: { playbookSetup?: string | null; playbookGrade?: string | null; playbookMixed?: boolean }): MixedOn | null {
  if (!t.playbookMixed) return null;
  if (t.playbookSetup) return 'grades';
  if (t.playbookGrade) return 'setups';
  return 'either';
}

/**
 * Amber ("no setup in the Playbook"): no setup from the journal or the
 * review, unless the reviewed trades are known to name different setups
 * (mixed with one grade: they have setups, they just disagree). Mixed with
 * neither a setup nor a grade stays amber: the roll-up can't tell setups
 * that differ from no setup at all with grades that differ.
 */
export function lacksSetup(t: { journal: { setup: string | null } | null; playbookSetup?: string | null; playbookGrade?: string | null; playbookMixed?: boolean }): boolean {
  if (t.journal?.setup || t.playbookSetup) return false;
  return mixedOn(t) !== 'setups';
}

interface TripLabels {
  key: string;
  journal: { setup: string | null; grade: string | null } | null;
  playbookSetup?: string | null;
  playbookGrade?: string | null;
  playbookMixed?: boolean;
  playbookKeys?: string[];
}

export function playbookCellOf(t: TripLabels): PlaybookCell {
  const jSetup = t.journal?.setup || null;
  const jGrade = t.journal?.grade || null;
  const pSetup = t.playbookSetup ?? null;
  const pGrade = t.playbookGrade ?? null;
  const keys = t.playbookKeys ?? [];
  return {
    setup: jSetup ?? pSetup,
    setupFrom: jSetup ? 'journal' : pSetup ? 'playbook' : null,
    grade: jGrade ?? pGrade,
    gradeFrom: jGrade ? 'journal' : pGrade ? 'playbook' : null,
    mixed: !!t.playbookMixed,
    mixedOn: mixedOn(t),
    target: keys.length === 1 ? { trade: keys[0] } : keys.length > 1 ? { trip: t.key } : null,
  };
}

/**
 * The Playbook's own reading of a trip: 'Playbook: Pullback A', 'Playbook:
 * no setup · A', 'no setup in the Playbook', and for a mixed one what
 * differs: 'Playbook: Pullback (grades differ)', 'Playbook: setups differ · C',
 * 'Playbook: setups or grades differ'.
 */
export function playbookLabel(t: Pick<TripLabels, 'playbookSetup' | 'playbookGrade' | 'playbookMixed'>): string {
  const setup = t.playbookSetup ?? null;
  const grade = t.playbookGrade ?? null;
  const on = mixedOn(t);
  if (on === 'grades') return `Playbook: ${setup} (${MIXED_TEXT.grades})`;
  if (on === 'setups') return `Playbook: ${MIXED_TEXT.setups} · ${grade}`;
  if (on === 'either') return `Playbook: ${MIXED_TEXT.either}`;
  if (setup) return `Playbook: ${setup}${grade ? ` ${grade}` : ''}`;
  if (grade) return `Playbook: no setup · ${grade}`;
  return 'no setup in the Playbook';
}

/**
 * JACK's trip row label: the effective setup and grade; 'setups differ' for a
 * trip whose reviews name different setups (MIXED_TEXT, as the Playbook says
 * it); 'mixed' (amber, lacksSetup) when they differ on setups or grades and
 * none is given; 'untagged · A' graded without a setup; else 'untagged'.
 */
export function tripRowLabel(t: TripLabels): { text: string; tagged: boolean } {
  const c = playbookCellOf(t);
  if (c.setup) return { text: `${c.setup}${c.grade ? ` ${c.grade}` : ''}`, tagged: true };
  if (c.mixedOn === 'setups') return { text: `${MIXED_TEXT.setups}${c.grade ? ` · ${c.grade}` : ''}`, tagged: true };
  if (c.mixedOn === 'either') return { text: 'mixed', tagged: false };
  return { text: `untagged${c.grade ? ` · ${c.grade}` : ''}`, tagged: false };
}

/** Why a trip has no Playbook trade to open. */
export const NOT_IN_PLAYBOOK_TITLE = 'no stored opening fill (before 2026-01-01) or no lots';
