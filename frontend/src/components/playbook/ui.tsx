/** Styling and small pieces shared by the Playbook views (DailyFivePanel / DailyForm idioms). */
import type { ReactNode } from 'react';
import type { Grade, PlaybookTag } from './types';
import { pnlText } from './tradeText';

export const CARD_BASE = 'bg-gray-900/60 border rounded-lg';
export const CARD = `${CARD_BASE} border-gray-800`;
export const LABEL = 'block text-sm font-mono uppercase tracking-[0.15em] text-gray-300 mb-2';
export const SMALL_LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-400';
const BTN = 'text-sm font-mono px-3 py-1.5 rounded border transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
export const BTN_N = `${BTN} border-gray-700 text-gray-200 hover:bg-gray-800`;
export const BTN_P = `${BTN} border-blue-500/50 bg-blue-500/25 text-blue-100 hover:bg-blue-500/35`;
export const BTN_D = `${BTN} border-red-500/40 text-red-300 hover:bg-red-500/15`;
export const FIELD =
  'w-full bg-gray-900 border border-gray-800 rounded px-3.5 py-2.5 text-lg text-gray-50 ' +
  'focus:outline-none focus:border-blue-600';
/**
 * A field that can't be changed (a locked checklist) reads as its answer: the
 * text stays bright, the box and a select's arrow go, so it never looks like
 * a placeholder nor like something still to fill in.
 */
export const FIELD_READONLY =
  'disabled:bg-transparent disabled:border-gray-800/50 disabled:cursor-default disabled:appearance-none disabled:resize-none';
export const FIELD_SM =
  `bg-gray-900 border border-gray-800 rounded px-3 py-2 text-base text-gray-50 focus:outline-none focus:border-blue-600 ${FIELD_READONLY}`;

const GRADE_STYLE: Record<Grade, string> = {
  A: 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50',
  B: 'bg-sky-500/20 text-sky-200 border-sky-500/50',
  C: 'bg-amber-500/20 text-amber-200 border-amber-500/50',
};

export function GradeBadge({ grade, large = false }: { grade: Grade | null; large?: boolean }) {
  if (!grade) return null;
  return (
    <span
      title="Process grade, not P&L"
      className={`inline-flex items-center justify-center rounded border font-mono font-bold ${large ? 'w-9 h-9 text-lg' : 'w-7 h-7 text-sm'} ${GRADE_STYLE[grade]}`}
    >
      {grade}
    </span>
  );
}

export function DirectionBadge({ direction }: { direction: 'long' | 'short' | null }) {
  if (!direction) return null;
  return (
    <span className={`text-xs font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border ${
      direction === 'long' ? 'border-emerald-600/50 text-emerald-300' : 'border-red-600/50 text-red-300'
    }`}>
      {direction}
    </span>
  );
}

export function TagChips({ tags, max }: { tags: PlaybookTag[]; max?: number }) {
  if (!tags.length) return null;
  const shown = max != null ? tags.slice(0, max) : tags;
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {shown.map((t) => (
        <span
          key={t.id}
          className={`px-2 py-0.5 rounded text-sm border ${
            t.kind === 'good' ? 'bg-emerald-900/40 text-emerald-100 border-emerald-800' : 'bg-rose-900/40 text-rose-100 border-rose-800'
          }`}
        >
          {t.name}
        </span>
      ))}
      {max != null && tags.length > max && <span className="text-sm text-gray-500">+{tags.length - max}</span>}
    </span>
  );
}

export function ErrorLine({ error, onDismiss }: { error: string | null; onDismiss?: () => void }) {
  if (!error) return null;
  return (
    <div className="flex items-start gap-3 bg-red-900/20 border border-red-800 rounded px-3 py-2 text-red-300 text-sm font-mono">
      <span className="flex-1">{error}</span>
      {onDismiss && <button type="button" onClick={onDismiss} className="text-red-400 hover:text-red-200">×</button>}
    </div>
  );
}

export function NoteLine({ note, onDismiss }: { note: string | null; onDismiss?: () => void }) {
  if (!note) return null;
  return (
    <div className="flex items-start gap-3 bg-blue-900/20 border border-blue-800 rounded px-3 py-2 text-blue-200 text-sm font-mono">
      <span className="flex-1">{note}</span>
      {onDismiss && <button type="button" onClick={onDismiss} className="text-blue-300 hover:text-blue-100">×</button>}
    </div>
  );
}

/**
 * Two- or three-way toggle; clicking the selected value clears it.
 * `releaseFocus`: a mouse click doesn't leave focus on the button (Chromium
 * keeps it there), so a later Enter isn't a second click that clears the
 * choice; Tab and Enter / Space still work as on any button.
 * The selected value is filled blue, so a set choice reads at a glance;
 * `disabled` dims the others and keeps the selected one readable.
 */
export function Choice<T extends string>({ value, options, onChange, labels, releaseFocus = false, disabled = false, title }: {
  value: T | '';
  options: readonly T[];
  onChange: (v: T | '') => void;
  labels?: Partial<Record<T, ReactNode>>;
  releaseFocus?: boolean;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <div className="flex rounded border border-gray-800 overflow-hidden w-fit" title={title}>
      {options.map((o) => (
        <button
          key={o}
          type="button"
          disabled={disabled}
          onClick={(e) => {
            // detail 0 = a keyboard press: that focus stays.
            if (releaseFocus && e.detail > 0) e.currentTarget.blur();
            onChange(value === o ? '' : o);
          }}
          className={`px-4 py-2.5 text-base font-mono transition-colors disabled:cursor-not-allowed ${
            value === o
              ? 'bg-blue-600/45 text-white shadow-[inset_0_0_0_1px_rgba(96,165,250,0.55)]'
              : 'bg-gray-900 text-gray-400 enabled:hover:text-gray-200 disabled:opacity-40'
          }`}
        >
          {labels?.[o] ?? o}
        </button>
      ))}
    </div>
  );
}

/** Every P&L in the Playbook: signed, to the cent (tradeText's pnlText, tested). */
export function fmtPnl(v: number | null): string {
  return pnlText(v);
}

export function fmtR(v: number | null): string {
  return v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}R`;
}

/** Today's ET calendar date, YYYY-MM-DD (en-CA formats that way). */
export function todayEt(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** A UTC ISO stamp shown in US/Eastern. */
export function etStamp(iso: string | null, withDate = true): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const opts: Intl.DateTimeFormatOptions = withDate
    ? { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
    : { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit' };
  return `${d.toLocaleString('en-US', opts)} ET`;
}
