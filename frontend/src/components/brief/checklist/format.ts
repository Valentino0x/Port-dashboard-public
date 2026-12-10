/**
 * Words and small rules shared by the checklist, the Today's plan card and
 * the discipline strip. Pure (no React, no DOM), so tests/checklist-ui.test.ts
 * checks them. Times arrive as UTC ISO and are shown in US/Eastern.
 */
import { fmtPrice } from '../../playbook/tradeTypes';
import { time12 } from '../../playbook/loopText';
import {
  SIP_SOURCES, isAutoError, type AutoLine, type AutoReading, type Bias, type ChecklistKind, type ChecklistLimits, type ChecklistSection, type GivebackState,
  type Regime, type ReviewCall, type SessionSummary, type SipRow, type SipSource, type TodayResponse, type TradesToday,
} from './types';

const ET = 'America/New_York';

const CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: ET, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** The ET wall clock of a moment: its date, minutes since midnight and weekday (0 = Sunday). */
export function etClock(now: Date): { ymd: string; minutes: number; weekday: number } {
  const p: Record<string, string> = {};
  for (const part of CLOCK.formatToParts(now)) p[part.type] = part.value;
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const hour = Number(p.hour) % 24;
  return { ymd, minutes: hour * 60 + Number(p.minute), weekday: new Date(`${ymd}T12:00:00Z`).getUTCDay() };
}

/** A calendar date n days on (n may be negative). */
export function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * "This week's weekly" (contract §4.2, the backend's weekOf): Sunday from
 * 18:00 the coming Monday; Sunday before 18:00 the week just ended; Monday to
 * Friday that week's Monday; Saturday the week just ended (not due).
 */
export function weekOf(now: Date): { monday: string; due: boolean } {
  const { ymd, minutes, weekday } = etClock(now);
  if (weekday === 0) return minutes >= 18 * 60 ? { monday: addDays(ymd, 1), due: true } : { monday: addDays(ymd, -6), due: false };
  if (weekday === 6) return { monday: addDays(ymd, -5), due: false };
  return { monday: addDays(ymd, 1 - weekday), due: true };
}

/** Today's daily or this week's weekly, locked or not: the AI and unlock take only these. */
export function isCurrentSession(s: { kind: ChecklistKind; session_date: string }, now: Date): boolean {
  return s.kind === 'daily' ? s.session_date === etClock(now).ymd : s.session_date === weekOf(now).monday;
}

const valid = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** '09:31' (ET, 24-hour); '' for no time. */
export function hm(iso: string | null | undefined): string {
  const d = valid(iso);
  if (!d) return '';
  const { minutes } = etClock(d);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** '09:31 ET'; '' for no time. */
export const etTime = (iso: string | null | undefined): string => (valid(iso) ? `${hm(iso)} ET` : '');

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** 'Mon 11-23 07:30 ET'. */
export function etDayTime(iso: string | null | undefined): string {
  const d = valid(iso);
  if (!d) return '';
  const { ymd, weekday } = etClock(d);
  return `${WEEKDAY[weekday]} ${ymd.slice(5)} ${hm(iso)} ET`;
}

/** 'Mon 2026-11-23'. */
export function dayLabel(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? ymd : `${WEEKDAY[d.getUTCDay()]} ${ymd}`;
}

type ReviewCalls = Pick<SessionSummary, 'user_bias' | 'ai_bias' | 'review_bias_correct' | 'review_ai_correct'>;

/**
 * A bias was called and its post-close grade is still missing (the trader's,
 * or the AI's when there was one): the two calls the accuracy record reads.
 * A day with no bias at all has nothing to grade.
 */
export function reviewPending(s: ReviewCalls): boolean {
  return (s.user_bias != null && s.review_bias_correct == null) || (s.ai_bias != null && s.review_ai_correct == null);
}

/**
 * The link to the newest daily before today. Its post-close review stays
 * editable on the server after midnight, so this is how the next morning's
 * review reaches it; amber while a grade is missing.
 */
export function previousDayLink(s: Pick<SessionSummary, 'session_date'> & ReviewCalls): { text: string; pending: boolean } {
  const pending = reviewPending(s);
  return pending
    ? { text: `${dayLabel(s.session_date)}: post-close review not finished`, pending }
    : { text: `previous day: ${dayLabel(s.session_date)}`, pending };
}

export const BIAS_WORD: Record<Bias, string> = { risk_on: 'risk on', neutral: 'neutral', risk_off: 'risk off' };
export const REGIME_WORD: Record<Regime, string> = { uptrend: 'Uptrend', downtrend: 'Downtrend', range: 'Range', volatile: 'Volatile' };
export const REVIEW_WORD: Record<ReviewCall, string> = { yes: 'yes', partly: 'partly', no: 'no' };

/** '$15,000' (whole dollars). */
export const usd = (n: number): string => `${n < 0 ? '−' : ''}$${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
/** '+$1,100' / '−$4,000' / '$0'. */
export const signedUsd = (n: number): string => (Math.round(n) === 0 ? '$0' : `${n > 0 ? '+' : '−'}$${Math.round(Math.abs(n)).toLocaleString('en-US')}`);

/** 7.5 → '7.5', 5 → '5'. */
const oneDp = (x: number): string => x.toFixed(1).replace(/\.0$/, '');

/**
 * The daily stop in $ and R: 'daily stop $15,000 (≈ 7.5R)', or 'daily stop
 * $15,000 · R —' without one R set. "daily" because the plan card shows the
 * names' own stops on the same line.
 */
export function stopText(cap: number | null | undefined, riskUnit: number | null | undefined): string {
  if (cap == null) return 'no daily stop set';
  if (riskUnit == null || !(riskUnit > 0)) return `daily stop ${usd(cap)} · R —`;
  return `daily stop ${usd(cap)} (≈ ${oneDp(cap / riskUnit)}R)`;
}

/** 'trades 2 / 4', 'trades 2 (no max)': the discipline strip's words for no max. */
export function tradesText(t: TradesToday | null | undefined): string {
  if (!t) return 'trades —';
  return t.max == null ? `trades ${t.count} (no max)` : `trades ${t.count} / ${t.max}`;
}

export type Level = 'ok' | 'warn' | 'over' | 'muted';

/** '11:07 AM ET' (12-hour, ET); '' for no time. */
const at12 = (iso: string | null | undefined): string => { const t = time12(iso); return t ? `${t} ET` : ''; };

/**
 * The giveback rule in a few words, as the card and the discipline strip show
 * it: off; HIT (red); paused while an account isn't reporting (amber, so a
 * stale peak never reads as watched); not armed below the minimum peak; armed
 * with how much of the peak is given back (amber from two thirds of the limit).
 * Times read '11:07 AM ET'.
 */

export function givebackText(g: GivebackState | null | undefined): { text: string; level: Level } {
  if (!g) return { text: 'giveback —', level: 'muted' };
  if (g.pct == null) return { text: 'off', level: 'muted' };
  if (g.hitAt) { const t = at12(g.hitAt); return { text: `HIT${t ? ` ${t}` : ''}: done for the day`, level: 'over' }; }
  if (g.paused) return { text: `paused: ${g.paused.replace(/:\s*giveback readings paused\.?$/i, '')}`, level: 'warn' };
  if (!g.armed) {
    return g.peak == null
      ? { text: `not armed: no realized peak yet (arms at ${usd(g.minPeak)})`, level: 'ok' }
      : { text: `not armed: realized peak ${signedUsd(g.peak)} < ${usd(g.minPeak)}`, level: 'ok' };
  }
  const peakAt = at12(g.peakAt);
  const at = peakAt ? ` at ${peakAt}` : '';
  const given = g.givenBackPct == null ? '—' : `${Math.round(g.givenBackPct)}%`;
  const warn = g.givenBackPct != null && g.givenBackPct >= (2 / 3) * g.pct;
  return { text: `armed: realized peak ${signedUsd(g.peak ?? 0)}${at}, given back ${given} of ${g.pct}%`, level: warn ? 'warn' : 'ok' };
}

/** The giveback rule as set: '30% of realized peak once it reaches $2,000', or 'off'. The peak is closed-trade P&L, never open marks. */
export function givebackRuleText(pct: number | null | undefined, minPeak: number | null | undefined): string {
  if (pct == null) return 'off';
  return minPeak != null && minPeak > 0 ? `${oneDp(pct)}% of realized peak once it reaches ${usd(minPeak)}` : `${oneDp(pct)}% of realized peak`;
}

/**
 * The giveback line where the day's plan is read (the Today's plan card,
 * section F): the rule itself from the settings until it arms, so both
 * numbers show before the first peak ('30% of peak once it reaches $2,000 ·
 * no peak yet'); once armed, hit or paused, the state (givebackText).
 */
export function givebackPlanText(
  g: GivebackState | null | undefined,
  limits: Pick<ChecklistLimits, 'givebackPct' | 'givebackMinPeak'> | null | undefined,
): { text: string; level: Level } {
  if (g && (g.hitAt || g.paused || g.armed)) return givebackText(g);
  const pct = limits ? limits.givebackPct : g?.pct;
  const minPeak = limits ? limits.givebackMinPeak : g?.minPeak;
  if (pct == null) return { text: 'off', level: 'muted' };
  const rule = givebackRuleText(pct, minPeak);
  if (!g) return { text: rule, level: 'ok' };
  return { text: `${rule} · ${g.peak == null ? 'no peak yet' : `peak ${signedUsd(g.peak)}`}`, level: 'ok' };
}

/** The giveback cell's colour: over once hit; warn while paused or at two thirds of the limit; else ok. */
export function givebackLevel(g: GivebackState | null | undefined): 'ok' | 'warn' | 'over' {
  if (!g || g.pct == null) return 'ok';
  if (g.hitAt) return 'over';
  if (g.paused) return 'warn';
  return g.givenBackPct != null && g.givenBackPct >= (2 / 3) * g.pct ? 'warn' : 'ok';
}

/** '+4.2%' / '−1.0%'; '—' for none. */
export function signedPct(x: number | null | undefined, dp = 1): string {
  if (x == null || !Number.isFinite(x)) return '—';
  const s = Math.abs(x).toFixed(dp);
  return `${x > 0 ? '+' : x < 0 ? '−' : ''}${s}%`;
}

/** A price typed into a field: '' = cleared (null); '$1,234.5' reads as 1234.5. Throws on anything else. */
export function parsePrice(text: string): number | null {
  const s = text.trim().replace(/[$,\s]/g, '');
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`"${text.trim()}" is not a number`);
  return n;
}

/** Targets typed as a list ('150, 155.5' or '150 155.5'): at most 5 numbers. */
export function parseTargets(text: string): number[] {
  const parts = text.split(/[,;\s]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 5) throw new Error('at most 5 targets');
  return parts.map((p) => {
    const n = parsePrice(p);
    if (n == null) throw new Error(`"${p}" is not a number`);
    return n;
  });
}

/** Targets as the field shows them, each as prices show elsewhere (126.40, never 126.4); no thousands commas, which would split the list. */
export const targetsText = (t: number[]): string => t.map(fmtPrice).join(', ');

/** A stop in its field: '42.04', '' for none. */
export const priceField = (p: number | null): string => (p == null ? '' : fmtPrice(p));

type DayMeta = Pick<TodayResponse, 'today' | 'trading_day' | 'next_daily' | 'daily_due'>;

/**
 * What the checklist says when the session isn't there yet, and the date
 * "Create now" makes (null: no button). The next daily's time shows only
 * when today's isn't due: beside "due now" it would be tomorrow's 07:30
 * reading as if it were today's.
 */
export function noSessionText(kind: ChecklistKind, meta: DayMeta, now: Date): { text: string; next: string | null; create: string | null } {
  if (kind === 'weekly') {
    const week = weekOf(now);
    // Due means Sunday 18:00 has passed: it opened then, it doesn't "open" later.
    return week.due
      ? { text: "This week's checklist is due (it opened Sunday 18:00 ET): the scheduler makes it within 5 minutes, or create it now.", next: null, create: week.monday }
      : { text: "The coming week's checklist opens Sunday at 18:00 ET.", next: null, create: null };
  }
  const next = etDayTime(meta.next_daily) || null;
  if (!meta.trading_day) {
    return { text: "Market closed today; the week's checklist is under Weekly.", next: next ?? 'the next trading day at 07:30 ET', create: null };
  }
  const clock = etClock(now);
  if (clock.ymd === meta.today && clock.minutes < 450) return { text: "Today's checklist opens at 7:30 ET.", next, create: meta.today };
  if (meta.daily_due) return { text: "Today's checklist is due: the scheduler makes it within 5 minutes, or create it now.", next: null, create: meta.today };
  return { text: 'No daily checklist was made today.', next: next ?? 'the next trading day at 07:30 ET', create: null };
}

/** The Today's plan card with no session: due (it opened at 07:30), not open yet, or none made today. */
export function noPlanText(meta: Pick<TodayResponse, 'today' | 'daily_due'>, now: Date): string {
  if (meta.daily_due) return "No plan yet: today's checklist is due (it opened 07:30 ET)";
  const clock = etClock(now);
  if (clock.ymd === meta.today && clock.minutes < 450) return 'No plan yet: the checklist opens at 07:30 ET';
  return 'No plan made today';
}

// ── Section titles by kind ──

/** A weekly's sections are the week's, not the day's (the server sends the daily titles for both). */
const WEEKLY_TITLES: Partial<Record<ChecklistSection, string>> = { F: 'Risk for the week' };

export function sectionTitle(kind: ChecklistKind, section: ChecklistSection, title: string): string {
  return kind === 'weekly' ? WEEKLY_TITLES[section] ?? title : title;
}

// ── Readings ──

export interface ToneSpan { text: string; tone: AutoLine['tone'] | null }

const SIGNED_NUMBER = /(^|[\s(])([+\-−]\d[\d,]*(?:\.\d+)?%?)/g;

/**
 * A reading's value in coloured pieces. The server tones a whole line by one
 * number (a theme by its 5-day spread), so a line whose signed numbers
 * disagree ('1D +0.3 · 5D −0.8 · leader BILL +12.8%') would paint gains in
 * the loss colour: there each signed number takes its own sign's colour and
 * the rest stays plain. A line whose numbers agree, or that has one signed
 * number, keeps the server's tone (an HY OAS '+15 bp' is down-toned on
 * purpose: wider spreads are the bad side).
 */
export function toneSpans(value: string, tone: AutoLine['tone'] | undefined): ToneSpan[] {
  const whole: ToneSpan[] = [{ text: value, tone: tone ?? null }];
  if (tone !== 'up' && tone !== 'down') return whole;
  const found = [...value.matchAll(SIGNED_NUMBER)];
  const signs = new Set(found.map((m) => (m[2][0] === '+' ? '+' : '-')));
  if (signs.size < 2) return whole;
  const out: ToneSpan[] = [];
  let at = 0;
  for (const m of found) {
    const start = (m.index ?? 0) + m[1].length;
    if (start > at) out.push({ text: value.slice(at, start), tone: null });
    out.push({ text: m[2], tone: m[2][0] === '+' ? 'up' : 'down' });
    at = start + m[2].length;
  }
  if (at < value.length) out.push({ text: value.slice(at), tone: null });
  return out;
}

/** The limits a risk-limits reading and the live settings both carry. */
const LIMIT_KEYS = ['dailyLossCap', 'riskUnitUsd', 'maxTradesPerDay', 'givebackPct', 'givebackMinPeak', 'daytradeLossCap'] as const;
type LiveLimits = Partial<Record<(typeof LIMIT_KEYS)[number], number | null>>;

/**
 * A stored risk-limits reading (section F) that no longer matches the
 * settings in force: the reading is the morning's copy (and stays so on a
 * locked session), while the discipline rules read the live settings. Only
 * keys both sides carry count, so a missing key never reads as a change.
 */
export function limitsChanged(reading: AutoReading | null, live: LiveLimits | null | undefined): boolean {
  if (!reading || isAutoError(reading) || !live) return false;
  const d = (reading.data ?? {}) as Record<string, unknown>;
  return LIMIT_KEYS.some((k) => k in d && k in live && (d[k] ?? null) !== (live[k] ?? null));
}

/** Why an AI request stored nothing, in a trader's words: the missing key is a set-up gap, not an error. */
export function aiOutcomeText(reason: string | null): string {
  if (!reason) return 'Nothing stored (no reason given).';
  if (/ANTHROPIC_API_KEY/.test(reason)) return "AI bias isn't set up on this computer (no API key): nothing was sent.";
  return `Nothing stored: ${reason}`;
}

// ── Stocks in Play suggestions ──

export const SOURCE_WORD: Record<SipSource, string> = {
  user: 'you', daily_five: 'Daily Five', idea: 'Idea Engine', earnings: 'earnings', flow: 'flow', gap: 'gap',
  watchlist: 'watchlist', candidate: 'candidate', setup_screen: 'setup screen',
};

/** 'Suggested (8: candidate 5 · gap 2 · flow 1)': each first source by its SOURCE_WORD with its count, most first, ties in SIP_SOURCES order; 'Suggested (0)' for none. */
export function suggestedHeaderText(rows: Pick<SipRow, 'source'>[]): string {
  if (!rows.length) return 'Suggested (0)';
  const counts = new Map<SipSource, number>();
  for (const r of rows) counts.set(r.source, (counts.get(r.source) ?? 0) + 1);
  const order = (s: SipSource) => {
    const i = SIP_SOURCES.indexOf(s);
    return i < 0 ? SIP_SOURCES.length : i;
  };
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || order(a[0]) - order(b[0]))
    .map(([s, n]) => `${SOURCE_WORD[s] ?? s} ${n}`);
  return `Suggested (${rows.length}: ${parts.join(' · ')})`;
}

/**
 * What a suggestion's reasons add to its catalyst line. A source's reason
 * often starts with the catalyst itself ('Daily Five #1: 10 EMA tag · Weekly
 * · Long; 10 EMA Tag (Weekly), score 95.4') or repeats it behind the source's
 * name (catalyst 'Idea Engine: 10 EMA Tag (Monthly)', reason '10 EMA Tag
 * (Monthly), score 92.4'), or behind a name of its own (last night's
 * candidate list: reason 'Last night: Daily Five #2: 10 EMA tag · Daily ·
 * Long', catalyst 'Daily Five #2: 10 EMA tag · Daily · Long'), so only the
 * rest shows. The first source is the one the catalyst names, so it shows
 * without its name; any other keeps it. A merged Daily Five + idea reason
 * also loses a leading 'X (TF), ' label ('10 EMA Tag (Weekly), score 95.4')
 * when the catalyst already names that setup and timeframe.
 */
export function suggestionReasons(row: Pick<SipRow, 'catalyst' | 'source' | 'sources'>): { source: string | null; text: string }[] {
  const list = row.sources.length ? row.sources : [{ source: row.source, reason: '' }];
  const cat = (row.catalyst ?? '').trim();
  // A leading 'Idea Engine: ' / 'Earnings: ' / 'Last night: ' style name.
  const NAME = /^[A-Za-z][A-Za-z ]{0,24}:\s+/;
  const core = cat.replace(NAME, '');
  const rest = (reason: string): string => {
    const r = reason.trim();
    for (const rr of [r, r.replace(NAME, '')]) {
      for (const c of [cat, core]) {
        if (c && rr.toLowerCase().startsWith(c.toLowerCase())) return rr.slice(c.length).replace(/^\s*[;,·]\s*/, '').trim();
      }
    }
    return r;
  };
  const LABEL = /^([^(),;]+?)\s*\(([^)]+)\),\s*/;
  const lowerCat = cat.toLowerCase();
  const dropLabel = (t: string): string => {
    const m = LABEL.exec(t);
    if (!m || !lowerCat) return t;
    const named = lowerCat.includes(m[1].trim().toLowerCase()) && lowerCat.includes(m[2].trim().toLowerCase());
    return named ? t.slice(m[0].length).trim() : t;
  };
  const out: { source: string | null; text: string }[] = [];
  list.forEach((s, i) => {
    const text = dropLabel(rest(s.reason));
    if (!text) return;
    out.push({ source: i === 0 && cat ? null : SOURCE_WORD[s.source] ?? s.source, text });
  });
  return out;
}

// ── Settings ──

/**
 * A settings refusal names the setting by its key ('givebackPct must be a
 * number from 1 to 100'): it reads with the row's label, and says which row
 * to outline.
 */
export function settingsErrorText(message: string, labels: Record<string, string>): { text: string; key: string | null } {
  const m = /^([A-Za-z]\w*)\b/.exec(message);
  const key = m && m[1] in labels ? m[1] : null;
  return key ? { text: `${labels[key]}${message.slice(key.length)}`, key } : { text: message, key: null };
}

/**
 * A settings refusal once a field is typed in: one outlining that field, or
 * naming none (it was about the whole save), goes, since what it refused is
 * no longer what the box holds; one naming another row stays on that row.
 */
export function settingsErrorAfterEdit<E extends { key: string | null }>(err: E | null, edited: string): E | null {
  return err && err.key != null && err.key !== edited ? err : null;
}

/** A dollar setting as its field shows it: 15,000; anything else as typed. */
export function settingFieldText(v: unknown, dollars: boolean): string {
  if (v == null) return '';
  if (dollars && typeof v === 'number' && Number.isFinite(v)) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return String(v);
}
