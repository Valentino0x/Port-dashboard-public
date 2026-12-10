/**
 * C3: a setup the server suggests for a trade whose review names none (the
 * session's Stocks in Play row, else the setup most used with the trade's
 * tags), with where it came from. Nothing is written until "use", which saves
 * the review's setup like picking it by hand: the trader's own write.
 */
import { useState } from 'react';
import type { SetupSuggestion } from './tradeTypes';
import { withDowDates } from './loopText';
import { BTN_N } from './ui';

const FROM: Record<SetupSuggestion['source'], string> = {
  sip: "the session's Stocks in Play",
  tags: "the trade's tags",
};

export default function SetupSuggestionChip({ suggestion, onUse }: {
  suggestion: SetupSuggestion;
  /** Saves the review's setup_id (putReview). */
  onUse: (setupId: number) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const use = async () => {
    setBusy(true);
    setError(null);
    try { await onUse(suggestion.setup_id); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="flex items-center gap-2 flex-wrap text-sm">
      <span
        className="px-2 py-0.5 rounded border border-sky-700/60 bg-sky-900/20 text-sky-100"
        title={`Suggested from ${FROM[suggestion.source] ?? suggestion.source}; nothing is saved until you use it`}
      >
        Setup? <span className="font-semibold">{suggestion.setup_name}</span>
        <span className="text-sky-200/80"> · {withDowDates(suggestion.detail)}</span>
      </span>
      <button type="button" onClick={() => void use()} disabled={busy} className={`${BTN_N} py-0.5`}>{busy ? 'saving…' : 'use'}</button>
      {error && <span className="text-sm font-mono text-red-300">not saved: {error}</span>}
    </div>
  );
}
