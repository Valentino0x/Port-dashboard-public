/**
 * The AI's suggested bias (Section G), beside the trader's own: one Claude
 * call over the A–C readings only, stored apart from the trader's fields and
 * never written into them, so the two can be compared later. When nothing is
 * stored the server says why (no key, a cap, a refusal).
 */
import { useState } from 'react';
import { BTN_N, SMALL_LABEL } from '../../playbook/ui';
import * as api from './api';
import { BIAS_WORD, aiOutcomeText, etDayTime } from './format';
import type { AiOutcome, Bias, SessionView } from './types';

const BIAS_STYLE: Record<Bias, string> = {
  risk_on: 'border-emerald-600/60 text-emerald-200',
  neutral: 'border-gray-600 text-gray-200',
  risk_off: 'border-red-600/60 text-red-200',
};

/** The bias and its conviction, named: a bare '3/5' beside 'risk on' read as a score of the bias. */
export function BiasChip({ bias, conviction, muted = false }: { bias: Bias; conviction: number | null; muted?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm font-mono uppercase tracking-wider px-2 py-0.5 rounded border ${BIAS_STYLE[bias]} ${muted ? 'opacity-70' : ''}`}>
      {BIAS_WORD[bias]}
      {conviction != null && <span className="normal-case tracking-normal text-gray-400">· conviction {conviction}/5</span>}
    </span>
  );
}

interface Props {
  session: SessionView;
  /** Today's daily or this week's weekly (the server refuses a past one). */
  current: boolean;
  onSession: (v: SessionView) => void;
}

export default function AiBiasPanel({ session, current, onSession }: Props) {
  const [asking, setAsking] = useState(false);
  const [outcome, setOutcome] = useState<AiOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ai = session.ai;

  const ask = async () => {
    setAsking(true);
    setError(null);
    setOutcome(null);
    try {
      const r = await api.runAiBias(session.id);
      onSession(r.session);
      setOutcome(r.outcome);
    } catch (e) {
      setError(api.errorText(e));
    } finally {
      setAsking(false);
    }
  };

  const same = ai && session.user_bias ? ai.bias === session.user_bias : null;

  return (
    <div className="rounded-lg border border-gray-800 bg-gray-950/40 p-4 space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <span className={SMALL_LABEL}>AI suggested bias</span>
        {current && (
          <button type="button" onClick={() => void ask()} disabled={asking} className={`${BTN_N} ml-auto`}>
            {asking ? 'asking…' : ai ? 'Ask again (≈ $0.02)' : 'Suggest a bias (≈ $0.02)'}
          </button>
        )}
      </div>
      {!session.user_bias && (
        <div className="text-sm text-amber-300/90">Set yours first so the comparison stays fair.</div>
      )}
      {asking && <div className="text-sm font-mono text-gray-400">Asking Claude over this session's readings: up to a minute…</div>}
      {ai ? (
        <div className="space-y-2">
          <div className="flex items-center gap-3 flex-wrap">
            <BiasChip bias={ai.bias} conviction={ai.conviction} />
            {same != null && (
              <span className={`text-xs font-mono ${same ? 'text-gray-400' : 'text-amber-300'}`}>{same ? 'same as yours' : 'differs from yours'}</span>
            )}
          </div>
          <ul className="list-disc pl-5 space-y-1 text-sm text-gray-300">
            {ai.rationale.map((r, i) => <li key={i}>{r}</li>)}
          </ul>
          <div className="text-xs font-mono text-gray-500">
            {ai.model} · {etDayTime(ai.at)}{ai.cost_usd != null ? ` · $${ai.cost_usd.toFixed(3)}` : ''} · a suggestion from the readings only, never your answers
          </div>
        </div>
      ) : (
        !asking && <div className="text-sm text-gray-500">No suggestion for this session yet.</div>
      )}
      {outcome && !outcome.stored && (
        <div className="text-sm font-mono text-amber-300">{aiOutcomeText(outcome.reason)}</div>
      )}
      {error && <div className="text-sm font-mono text-red-300">Not asked: {error}</div>}
      {!current && <div className="text-xs font-mono text-gray-500">A past session: the suggestion stays as it was.</div>}

    </div>
  );
}
