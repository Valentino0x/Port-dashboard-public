/**
 * A setup's decay reading (C7) as small badges: 'decay' in red with its
 * reason as the title, 'small sample' in grey beside either status (never
 * hidden), 'needs 20' muted before there is a rolling-20. Every title ends
 * "· context, not a test": the flag is a prompt to look, not a verdict.
 */
import type { DecayState } from './statsTypes';
import { decayBadges, type DecayBadgePart } from './loopText';

const STYLE: Record<DecayBadgePart['kind'], string> = {
  decay: 'border-red-600/60 bg-red-900/25 text-red-200',
  small: 'border-gray-600 text-gray-300',
  needs: 'border-transparent text-gray-500',
};

export default function DecayBadge({ decay }: { decay: DecayState }) {
  const parts = decayBadges(decay);
  if (!parts.length) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {parts.map((p) => (
        <span key={p.kind} title={p.title} className={`text-xs font-mono px-1.5 py-0.5 rounded border whitespace-nowrap ${STYLE[p.kind]}`}>
          {p.text}
        </span>
      ))}
    </span>
  );
}
