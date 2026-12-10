/**
 * Memo viewer for a selected idea: stats grid, trade levels, and copyable
 * Memo / X Thread / Workup panes. The workup button runs the deep dive
 * (web-search catalysts + ai-hedge-fund agents + synthesis, 1–3 min).
 */
import { useEffect, useState } from 'react';
import { IdeaHit, TradeLevels } from '../../hooks/useIdeas';
import { sendToSizer } from '../../lib/handoff';
import { hitDirection } from './shared';

const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const BTN_SM = 'text-xs font-mono px-3 py-1.5 bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 rounded disabled:opacity-40 disabled:cursor-not-allowed';

type Pane = 'memo' | 'thread' | 'workup';

interface Props {
  hit: IdeaHit;
  busy: 'memo' | 'workup' | null;
  onGenerateMemo: () => void;
  onRunWorkup: () => void;
  onTogglePublished: () => void;
  onToggleTaken: () => void;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={BTN_SM}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'Copied ✓' : 'Copy'}
    </button>
  );
}

function LevelsRow({ levels, label, title }: { levels: TradeLevels; label?: string; title?: string }) {
  return (
    <div className="flex gap-6 text-sm font-mono border-t border-gray-800 pt-3 flex-wrap" title={title}>
      {label && <span className="text-[10px] uppercase tracking-wider text-gray-500 self-center">{label}</span>}
      <span className="text-gray-400">entry <span className="text-gray-100">{levels.entry ?? '—'}</span></span>
      <span className="text-gray-400">stop <span className="text-red-300">{levels.stop ?? '—'}</span></span>
      <span className="text-gray-400">target <span className="text-emerald-300">{levels.target ?? '—'}</span></span>
      <span className="text-gray-400">R:R <span className="text-gray-100">{levels.riskReward != null ? `${levels.riskReward}R` : '—'}</span></span>
    </div>
  );
}

export default function IdeaMemoView({ hit, busy, onGenerateMemo, onRunWorkup, onTogglePublished, onToggleTaken }: Props) {
  const [pane, setPane] = useState<Pane>('memo');
  // The band-edge plan, or the confirmation entry when that's all the tag has.
  const sizerPlan = hit.levels?.entry ? hit.levels : hit.levelsConfirm ?? null;

  // Reset to the memo pane when a different hit is selected.
  useEffect(() => setPane('memo'), [hit.id]);

  const workupCost = hit.workup?.usage?.estimated_cost_usd;
  const paneText: Record<Pane, string | null> = {
    memo: hit.memo_md,
    thread: hit.thread_md,
    workup: hit.workup_md,
  };
  const current = paneText[pane];

  return (
    <div className={`${CARD} p-4 space-y-4`}>
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-baseline gap-3">
          <span className="text-lg font-mono font-semibold text-gray-100">${hit.ticker}</span>
          <span className="text-sm font-mono text-gray-400">{hit.setup_name}</span>
          <span className="text-sm font-mono text-gray-500">score {hit.score}/100 · {hit.scan_date}</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="text-xs font-mono px-3 py-1.5 rounded bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30 disabled:opacity-40"
            disabled={!sizerPlan?.entry}
            onClick={() => sendToSizer({
              symbol: hit.ticker,
              entry: sizerPlan?.entry ?? null,
              stop: sizerPlan?.stop ?? null,
              target: sizerPlan?.target ?? null,
              direction: hitDirection(hit),
              instrument: 'equity',
              source: `idea #${hit.id} · ${hit.setup_name} · ${hit.scan_date}`,
            })}
            title="Open the Position Sizer with this idea's entry, stop and direction"
          >
            Send to Sizer →
          </button>
          <button
            className={`text-xs font-mono px-3 py-1.5 rounded ${
              hit.taken
                ? 'bg-amber-500/30 text-amber-100 hover:bg-amber-500/20'
                : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
            }`}
            onClick={onToggleTaken}
            title="Mark that you traded this idea for real — closed round trips on the ticker in the next week link back to it"
          >
            {hit.taken ? 'Took this ✓' : 'I took this'}
          </button>
          <button
            className={`text-xs font-mono px-3 py-1.5 rounded ${
              hit.published
                ? 'bg-blue-500/30 text-blue-200 hover:bg-blue-500/20'
                : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
            }`}
            onClick={onTogglePublished}
            title="Track which ideas you've posted"
          >
            {hit.published ? 'Published ✓' : 'Mark published'}
          </button>
          <button className={BTN_SM} disabled={busy !== null} onClick={onRunWorkup} title="Web-search catalysts + AI analyst signals + synthesis">
            {busy === 'workup' ? 'Working up… (1–3 min)' : hit.workup_md ? 'Re-run full workup' : 'Run full workup'}
          </button>
        </div>
      </div>

      {/* Stats grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-x-6 gap-y-2">
        {Object.entries(hit.stats).map(([k, v]) => (
          <div key={k}>
            <div className="text-[10px] font-mono uppercase tracking-wider text-gray-500">{k}</div>
            <div className="text-sm font-mono text-gray-200">{v === null || v === undefined ? 'n/a' : String(v)}</div>
          </div>
        ))}
      </div>

      {/* Levels */}
      {hit.levels && <LevelsRow levels={hit.levels} />}
      {hit.levelsConfirm && <LevelsRow levels={hit.levelsConfirm} label="confirm" title="Stop-entry past the daily retest bar" />}

      {/* Pane tabs */}
      <div className="flex items-center justify-between border-t border-gray-800 pt-3">
        <div className="flex gap-1">
          {(['memo', 'thread', 'workup'] as Pane[]).map((p) => (
            <button
              key={p}
              onClick={() => setPane(p)}
              className={`text-xs font-mono uppercase tracking-wider px-3 py-1.5 rounded ${
                pane === p ? 'bg-gray-800 text-gray-100' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {p === 'memo' ? 'Memo' : p === 'thread' ? 'X Thread' : `Workup${hit.workup_md ? ' ✓' : ''}`}
            </button>
          ))}
        </div>
        {current && <CopyButton text={current} />}
      </div>

      {/* Pane content */}
      {current ? (
        <div>
          <pre className="whitespace-pre-wrap font-mono text-sm text-gray-200 leading-relaxed bg-gray-950/60 border border-gray-800 rounded p-4 max-h-[32rem] overflow-y-auto">
            {current}
          </pre>
          {pane === 'memo' && hit.memo_model && (
            <div className="text-[10px] font-mono text-gray-600 mt-1">written by {hit.memo_model}</div>
          )}
          {pane === 'workup' && hit.workup_at && (
            <div className="text-[10px] font-mono text-gray-600 mt-1">
              workup {hit.workup_at}{typeof workupCost === 'number' ? ` · ~$${workupCost.toFixed(2)} API` : ''}
            </div>
          )}
        </div>
      ) : (
        <div className="text-sm font-mono text-gray-500 py-6 text-center">
          {pane === 'workup' ? (
            <>No workup yet — run one to add catalysts, news, and AI analyst signals.</>
          ) : hit.memo_md === null ? (
            <div className="space-y-3">
              <div>No memo for this hit (ranked below the nightly top-N).</div>
              <button className={BTN_SM} disabled={busy !== null} onClick={onGenerateMemo}>
                {busy === 'memo' ? 'Writing…' : 'Generate memo'}
              </button>
            </div>
          ) : (
            <>Nothing here.</>
          )}
        </div>
      )}
    </div>
  );
}
