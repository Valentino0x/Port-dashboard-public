/**
 * C6: under an entry's Trade Management, for an entry linked to a trade.
 * Similar past entries load first, free (no AI). "Draft with AI" asks Claude
 * for a Trade Management draft written from the trade's fills (a paid call,
 * up to about a minute); nothing is stored on the entry by it. "Insert at the
 * end" appends the draft after what is typed, through the form's draft hook,
 * so the normal autosave stores it as the trader's own edit. It never touches
 * Trade Review or Intuition. Journaling only.
 */
import { useEffect, useRef, useState } from 'react';
import type { AssistResponse, SimilarEntry } from './statsTypes';
import { assistEntry, getSimilar } from './api';
import Markdown from './Markdown';
import { BTN_N, BTN_P, ErrorLine, GradeBadge, SMALL_LABEL, fmtPnl, fmtR } from './ui';
import { pnlColor } from '../../utils/colors';

interface Props {
  uid: string;
  /** Appends to Trade Management (never replaces it). */
  onInsert: (markdown: string) => void;
  onOpenEntry?: (uid: string) => void;
}

export default function AssistPanel({ uid, onInsert, onOpenEntry }: Props) {
  const [similar, setSimilar] = useState<SimilarEntry[] | null>(null);
  const [similarError, setSimilarError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<AssistResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inserted, setInserted] = useState(false);
  // An answer that lands after the form closed is dropped.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    getSimilar(uid)
      .then((s) => { if (!cancelled) setSimilar(s); })
      .catch((e) => { if (!cancelled) setSimilarError((e as Error).message); });
    return () => { cancelled = true; };
  }, [uid]);

  const ask = async () => {
    if (asking) return;
    setAsking(true);
    setError(null);
    setResult(null);
    setInserted(false);
    try {
      const r = await assistEntry(uid);
      if (!alive.current) return;
      setResult(r);
      if (r.similar) { setSimilar(r.similar); setSimilarError(null); }
    } catch (e) {
      if (alive.current) setError(`No draft: ${(e as Error).message}`);
    } finally {
      if (alive.current) setAsking(false);
    }
  };

  const draft = result?.draft?.trade_management ?? null;
  const outcome = result?.outcome ?? null;

  return (
    <div className="border border-gray-800 rounded p-3 space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <span className={SMALL_LABEL}>AI assist</span>
        <button
          type="button"
          onClick={() => void ask()}
          disabled={asking}
          className={BTN_N}
          title="Claude drafts this section from the trade's fills and facts. Nothing is saved until you insert it."
        >
          {asking ? 'asking…' : 'Draft with AI (≈ $0.02)'}
        </button>
        <span className="text-xs text-gray-500">
          {asking ? 'this can take about a minute' : 'drafts Trade Management only, from the fills; never Trade Review or Intuition'}
        </span>
      </div>

      <ErrorLine error={error} onDismiss={() => setError(null)} />
      {result && !draft && (
        <div className="text-sm font-mono text-amber-200/90">{outcome?.reason ?? 'No draft came back.'}</div>
      )}
      {draft && (
        <div className="space-y-2">
          <div className="border border-gray-800 rounded bg-gray-950/60 p-3">
            <Markdown text={draft} />
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => { onInsert(draft); setInserted(true); }}
              disabled={inserted}
              className={BTN_P}
              title="Appends the draft after what you've written; the entry saves as usual"
            >
              {inserted ? 'Inserted' : 'Insert at the end'}
            </button>
            <button type="button" onClick={() => { setResult(null); setInserted(false); }} className={BTN_N}>Discard</button>
            {outcome && (
              <span className="text-xs font-mono text-gray-500">
                {outcome.model ?? ''}{outcome.cost_usd != null ? ` · $${outcome.cost_usd.toFixed(3)}` : ''}
              </span>
            )}
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-baseline gap-3">
          <span className={SMALL_LABEL}>Similar entries</span>
          <span className="text-xs text-gray-500">by setup, ticker, tags, timeframe, direction and regime; no AI</span>
        </div>
        {similarError && <div className="text-sm font-mono text-gray-500">not loaded: {similarError}</div>}
        {similar === null && !similarError && <div className="text-sm font-mono text-gray-500">Loading…</div>}
        {similar && similar.length === 0 && <div className="text-sm text-gray-500">None yet.</div>}
        {similar && similar.length > 0 && (
          <ul className="space-y-1">
            {similar.map((s) => (
              <li key={s.uid}>
                <button
                  type="button"
                  onClick={() => onOpenEntry?.(s.uid)}
                  disabled={!onOpenEntry}
                  className="w-full text-left flex items-center gap-3 flex-wrap px-2 py-1.5 rounded hover:bg-gray-800/50 disabled:hover:bg-transparent disabled:cursor-default"
                >
                  <span className="text-base text-gray-100">{s.title}</span>
                  <span className="text-sm font-mono text-gray-400">{s.session_date ?? '—'}{s.symbol ? ` · ${s.symbol}` : ''}</span>
                  {s.setup_name && <span className="text-sm text-sky-300">{s.setup_name}</span>}
                  <GradeBadge grade={s.grade} />
                  <span
                    className={`text-sm font-mono ${s.net_pnl != null ? pnlColor(s.net_pnl) : 'text-gray-500'}`}
                    title="Realized net as the entry shows it (an exercised option's exercise is not counted in it)"
                  >
                    {fmtPnl(s.net_pnl)}
                  </span>
                  <span className={`text-sm font-mono ${s.r != null ? pnlColor(s.r) : 'text-gray-500'}`}>{fmtR(s.r)}</span>
                  <span className="inline-flex flex-wrap gap-1">
                    {s.why.map((w) => (
                      <span key={w} className="text-xs font-mono px-1.5 py-0.5 rounded border border-gray-700 text-gray-300">{w}</span>
                    ))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
