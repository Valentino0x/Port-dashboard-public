/**
 * What a trade's planned stop is and where it came from (Playbook Phase 3,
 * C2 / C4): the session's Stocks in Play stop when it was planned before the
 * entry, else the stop typed at review, else (Phase 4, D15) the first stop
 * seen while it was open in its entry session. Pure (no React, no DOM), so
 * tests/checklist-ui.test.ts checks the wording.
 */
import type { Regime } from '../brief/checklist/types';
import { fmtPrice, type TradeSummary } from './tradeTypes';
import { dowDate, etDayTime12, time12 } from './loopText';

const ET_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function etParts(iso: string): { ymd: string; hm: string } | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p: Record<string, string> = {};
  for (const x of ET_PARTS.formatToParts(d)) p[x.type] = x.value;
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${String(Number(p.hour) % 24).padStart(2, '0')}:${p.minute}` };
}

export const REGIME_LABEL: Record<Regime, string> = { uptrend: 'Uptrend', downtrend: 'Downtrend', range: 'Range', volatile: 'Volatile' };

type PlanFields = Pick<TradeSummary, 'stop_source' | 'planned_stop' | 'sip' | 'asset_type' | 'leg_count' | 'opened_at' | 'direction' | 'session' | 'observed_stop'>;

const OBSERVED_FROM: Record<'broker' | 'plan', string> = { broker: 'resting broker order', plan: 'position plan stop' };

/** "this morning's Stocks in Play" for today's session, else the session's by date. */
function planName(session: string, today: string): string {
  return session === today ? "this morning's Stocks in Play" : `the ${session} Stocks in Play`;
}

/**
 * The line under a trade's stop, or null when there is nothing to say: where
 * the planned stop came from, or why the morning's plan stop isn't used for
 * R (an option or multi-leg trade, a stop set after the entry, the other
 * direction). `today` is the ET date (YYYY-MM-DD).
 */
export function plannedStopNote(t: PlanFields, today: string): { text: string; warn: boolean } | null {
  const where = planName(t.session, today);
  const Where = where[0].toUpperCase() + where.slice(1);
  if (t.stop_source === 'sip' && t.planned_stop != null) {
    return { text: `Planned stop ${fmtPrice(t.planned_stop)} from ${where} (type a risk $ to override)`, warn: false };
  }
  if (t.stop_source === 'observed' && t.planned_stop != null) {
    // A pre-Phase 4 backend sends no observed_stop.
    const o = t.observed_stop ?? null;
    const at = o ? time12(o.seen_at) : '';
    return {
      text: `Stop ${fmtPrice(t.planned_stop)} observed${at ? ` ${at} ET` : ''} (${OBSERVED_FROM[o?.source ?? 'broker']}); type a stop or a risk $ to override`,
      warn: false,
    };
  }
  const sip = t.sip;
  if (!sip) return null;
  if (t.asset_type === 'option') {
    if (sip.stop != null) return { text: `underlying plan stop ${fmtPrice(sip.stop)} (not used for R)`, warn: false };
    if (sip.targets.length) return { text: `underlying plan target ${sip.targets.map(fmtPrice).join(' / ')} (not used for R)`, warn: false };
    return null;
  }
  if (sip.stop == null) return null;
  if (t.leg_count > 1) {
    return { text: `${Where} stop (${fmtPrice(sip.stop)}) isn't used for R: a multi-leg trade takes a typed risk $`, warn: false };
  }
  if (sip.direction && sip.direction !== 'either' && sip.direction !== t.direction) {
    return { text: `${Where} row is ${sip.direction}: its stop (${fmtPrice(sip.stop)}) isn't used for this ${t.direction} trade`, warn: true };
  }
  const opened = t.opened_at.includes('T') ? Date.parse(t.opened_at) : NaN;
  const setAt = sip.stop_set_at ? Date.parse(sip.stop_set_at) : NaN;
  if (sip.stop_set_at == null) {
    return { text: `${Where} stop (${fmtPrice(sip.stop)}) has no planned time: not used for R`, warn: true };
  }
  if (Number.isFinite(opened) && Number.isFinite(setAt) && setAt > opened) {
    const p = etParts(sip.stop_set_at);
    const at = p ? (p.ymd === sip.session_date ? `${p.hm} ET` : `${p.ymd} ${p.hm} ET`) : sip.stop_set_at;
    return { text: `${Where} stop (${fmtPrice(sip.stop)}) was set at ${at}, after the entry: not used for R`, warn: true };
  }
  return null;
}

/** The review's own stop input: for a stock or future it's the fallback behind Stocks in Play. */
export function reviewStopLabel(t: Pick<TradeSummary, 'asset_type' | 'leg_count'>): string {
  if (t.leg_count > 1) return 'typed risk $';
  if (t.asset_type === 'option') return 'premium stop';
  return 'stop entered at review (used when Stocks in Play has none)';
}

/**
 * The server's why_unused without repeating the time the line already gives:
 * 'first seen 2026-11-23, after the entry session' → 'after the entry session
 * (Fri 11-20)'; 'first seen after the trade closed' → 'after the trade closed'.
 */
function whyUnusedText(why: string, session: string): string {
  if (/^first seen \S+, after the entry session$/.test(why)) return `after the entry session (${dowDate(session)})`;
  if (why.startsWith('first seen after ')) return why.slice('first seen '.length);
  return why;
}

/**
 * An observed first stop R doesn't use, and why (D15): 'Observed stop 140.00
 * (resting broker order, first seen Mon 11-23 10:42 AM ET) not used: the
 * review's stop comes first'. Null when none was seen, or it is the one used.
 */
export function observedUnusedNote(t: Pick<TradeSummary, 'observed_stop' | 'session'>): string | null {
  const o = t.observed_stop ?? null;
  if (!o || o.used) return null;
  const seen = etDayTime12(o.seen_at);
  return `Observed stop ${fmtPrice(o.stop)} (${OBSERVED_FROM[o.source] ?? o.source}${seen ? `, first seen ${seen}` : ''}) not used${o.why_unused ? `: ${whyUnusedText(o.why_unused, t.session)}` : ''}`;
}
