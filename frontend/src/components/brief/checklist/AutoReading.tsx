/**
 * One source's reading, shown as the server wrote it: its lines in order
 * (tone-coloured; a line whose signed numbers disagree colours each number
 * by its own sign, format.ts toneSpans), what they describe (`basis`) and
 * when (`asOf`, in ET),
 * notes muted, a stale chip, or the error in red. `data` is never read here:
 * the lines are display-ready (contract §8).
 */
import { Fragment } from 'react';
import { isAutoError, type AutoLine, type AutoReading } from './types';
import { etDayTime, toneSpans } from './format';

const TONE: Record<NonNullable<AutoLine['tone']> | 'none', string> = {
  up: 'text-emerald-300',
  down: 'text-red-300',
  warn: 'text-amber-300',
  muted: 'text-gray-500',
  none: 'text-gray-100',
};

export default function AutoReadingView({ reading, refreshing }: { reading: AutoReading | null; refreshing: boolean }) {
  if (!reading) {
    return (
      <div className="text-sm font-mono text-gray-500">
        {refreshing ? 'reading…' : 'no reading yet (Refresh reads it)'}
      </div>
    );
  }
  if (isAutoError(reading)) {
    return (
      <div className="text-sm font-mono">
        <span className="text-red-300">couldn't read: {reading.error || 'no reason given'}</span>
        {reading.asOf && <span className="text-gray-500"> · {etDayTime(reading.asOf)}</span>}
        {refreshing && <span className="text-gray-500"> · reading again…</span>}
      </div>
    );
  }
  const lines = Array.isArray(reading.lines) ? reading.lines : [];
  const notes = Array.isArray(reading.notes) ? reading.notes : [];
  return (
    <div className="space-y-1">
      {lines.length > 0 ? (
        <div className="grid grid-cols-[minmax(7rem,max-content)_1fr] gap-x-4 gap-y-0.5 text-sm font-mono">
          {lines.map((l, i) => (
            <Fragment key={i}>
              <span className="text-gray-400 break-words">{l.label}</span>
              <span className={`${TONE[l.tone ?? 'none'] ?? TONE.none} break-words`}>
                {toneSpans(l.value, l.tone).map((s, j) => (
                  s.tone === (l.tone ?? null) ? <Fragment key={j}>{s.text}</Fragment> : <span key={j} className={TONE[s.tone ?? 'none']}>{s.text}</span>
                ))}
              </span>
            </Fragment>
          ))}
        </div>
      ) : (
        <div className="text-sm font-mono text-gray-500">no lines in this reading</div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs font-mono text-gray-500">
        {reading.basis && <span>{reading.basis}</span>}
        {reading.asOf && <span>as of {etDayTime(reading.asOf)}</span>}
        {reading.stale && (
          <span className="px-1.5 rounded border border-amber-500/60 text-amber-300" title="The newest data is older than this source should have by now">stale</span>
        )}
        {refreshing && <span>reading again…</span>}
      </div>
      {notes.length > 0 && (
        <ul className="text-xs text-gray-500 space-y-0.5">
          {notes.map((n, i) => <li key={i}>{n}</li>)}
        </ul>
      )}
    </div>
  );
}
