/**
 * Section H, the post-close review: was the bias right, was the AI's, and the
 * lesson. Editable after the lock and on past sessions (the review grades how
 * the morning call played out). The automatic part comes from the Playbook's
 * nightly run (Phase 4, after 5:20 PM ET, refreshed after the evening
 * pipeline): did the A-list make the day's P&L, and were the daily stop, the
 * giveback rule and the max trades kept. It is the run's to write; the
 * trader's three fields are never touched by it.
 *
 * A weekly's section H shows its week's review (Phase 5, computed on read);
 * the trader's three fields there are the week's own. With no bias of yours
 * on the session, "Was your bias right?" says that an answer isn't scored;
 * shown away from the session's bias (the weekly's top card), the call being
 * graded is said above the buttons.
 */
import { useRef, useState } from 'react';
import { Choice, SMALL_LABEL } from '../../playbook/ui';
import type { PostCloseAuto } from '../../playbook/runTypes';
import { OPEN_PART_TITLE, OPEN_UNKNOWN_TITLE, POST_CLOSE_PENDING, postCloseView, type RuleRow } from '../../playbook/loopText';
import * as api from './api';
import { DraftTextarea, useDraftRegistry } from './drafts';
import { noBiasText, reviewCallText } from './historyText';
import { REVIEW_CALLS, type ReviewCall, type SessionView } from './types';
import WeekReviewView from './WeekReviewView';

interface Props {
  session: SessionView;
  onSession: (v: SessionView) => void;
  /**
   * Say the call being graded right above the buttons ("The week's call: you risk off · AI none"): where the review is
   * shown away from the session's own bias (the weekly's "Last week" / "Week just ended" card). Section H sits under
   * section G's bias and History's panel prints the call in its heading, so neither needs it.
   */
  showCall?: boolean;
}

const MARK_STYLE: Record<'✓' | '✗', string> = { '✓': 'text-emerald-300', '✗': 'text-red-300' };

function Rule({ r }: { r: RuleRow }) {
  return (
    <span className="contents">
      <span className="text-gray-400">{r.label}</span>
      <span className={r.muted ? 'text-gray-500' : 'text-gray-200'}>
        {r.mark && <span className={`mr-1.5 ${MARK_STYLE[r.mark]}`}>{r.mark}</span>}
        {r.text}
        {r.after.length > 0 && (
          <span className="block text-red-200/90">{r.after.join(' · ')}</span>
        )}
      </span>
    </span>
  );
}

/** Section H's automatic part, typed (also the Runs view's post-close step). */
export function PostCloseAutoView({ auto }: { auto: PostCloseAuto }) {
  const v = postCloseView(auto);
  return (
    <div className="space-y-2 text-sm font-mono">
      <div className="text-xs text-gray-500">{v.asOf}</div>
      <div className="text-gray-200">{v.trades}</div>
      <div className="space-y-0.5">
        {v.aList.note ? (
          <div className="text-gray-500">A-list: {v.aList.note}</div>
        ) : (
          <>
            <div className="text-gray-200">{v.aList.closed}</div>
            {v.aList.open && (
              <div className={v.aList.openApprox ? 'text-gray-300' : 'text-gray-500'} title={v.aList.openApprox ? OPEN_PART_TITLE : OPEN_UNKNOWN_TITLE}>
                {v.aList.open}{v.aList.openApprox && <span className="text-gray-500"> (approximate)</span>}
              </div>
            )}
          </>
        )}
        {v.chips.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {v.chips.map((c) => (
              <span
                key={c.ticker}
                className={`px-1.5 py-0.5 rounded border text-xs ${c.aList ? 'border-sky-600/60 text-sky-100' : 'border-gray-700 text-gray-300'}`}
                title={c.aList ? 'On the A-list' : undefined}
              >
                {c.text}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="grid grid-cols-[minmax(6rem,max-content)_1fr] gap-x-4 gap-y-1">
        {v.rules.map((r) => <Rule key={r.label} r={r} />)}
      </div>
      {v.overall && (
        <div className={v.overall.mark === '✓' ? 'text-emerald-300' : 'text-red-300'}>{v.overall.mark} {v.overall.text}</div>
      )}
      {v.notes.length > 0 && (
        <ul className="text-xs text-gray-500 space-y-0.5">
          {v.notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}
    </div>
  );
}

export default function PostCloseReview({ session, onSession, showCall = false }: Props) {
  const registry = useDraftRegistry();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ bias?: ReviewCall | null; ai?: ReviewCall | null }>({});
  const seq = useRef(0);

  const call = (field: 'review_bias_correct' | 'review_ai_correct', key: 'bias' | 'ai', v: ReviewCall | '') => {
    const n = ++seq.current;
    const value = v === '' ? null : v;
    setPending((p) => ({ ...p, [key]: value }));
    setError(null);
    void registry.track(api.updateSession(session.id, { [field]: value } as api.SessionPatch)).then(
      (view) => { onSession(view); if (n === seq.current) setPending({}); },
      (e) => { if (n === seq.current) setPending({}); setError(api.errorText(e)); },
    );
  };

  const biasCorrect = pending.bias !== undefined ? pending.bias : session.review.bias_correct;
  const aiCorrect = pending.ai !== undefined ? pending.ai : session.review.ai_correct;
  // Only the version this build reads; an older or unknown shape waits for the next run.
  const auto = session.review.auto?.v === 1 ? session.review.auto : null;
  const week = session.kind === 'weekly';
  // Graded only against a suggestion that exists; one saved earlier stays visible.
  const noAi = !session.ai;

  return (
    <div className="space-y-4">
      {showCall && <div className="text-sm font-mono text-gray-300">{reviewCallText(session.kind, session.user_bias, session.ai?.bias ?? null)}</div>}
      <div className="flex flex-wrap gap-8">
        <div className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Was your bias right?</span>
          <Choice value={biasCorrect ?? ''} options={REVIEW_CALLS} onChange={(v) => call('review_bias_correct', 'bias', v)} releaseFocus />
          {/* An answer without a bias is set aside ('answered without a bias (not counted)'): said here, not silently. */}
          {!session.user_bias && <div className="text-xs font-mono text-gray-500">{noBiasText(session.kind)}</div>}
        </div>
        <div className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Was the AI's?</span>
          <Choice
            value={aiCorrect ?? ''}
            options={REVIEW_CALLS}
            onChange={(v) => call('review_ai_correct', 'ai', v)}
            releaseFocus
            disabled={noAi && aiCorrect == null}
            title={noAi ? 'No AI suggestion this session: nothing to grade' : undefined}
          />
          {!session.ai && <div className="text-xs font-mono text-gray-500">no AI suggestion this session</div>}
        </div>
      </div>
      {error && <div className="text-sm font-mono text-red-300">not saved: {error}</div>}

      <label className="block space-y-1.5">
        <span className={`${SMALL_LABEL} block`}>{week ? 'Lesson of the week' : 'Lesson of the day'}</span>
        <DraftTextarea
          value={session.review.lesson}
          stamp={session.updated_at}
          rows={3}
          placeholder={week ? 'one thing the week taught' : 'one thing the day taught'}
          save={async (t) => {
            const view = await api.updateSession(session.id, { review_lesson: t });
            onSession(view);
            return view.updated_at;
          }}
        />
      </label>

      <div className="space-y-1">
        <span className={`${SMALL_LABEL} block`}>{week ? "From the week's trades" : "From the day's trades"}</span>
        {week ? (
          <WeekReviewView monday={session.session_date} />
        ) : auto ? (
          <PostCloseAutoView auto={auto} />
        ) : (
          <div className="text-sm text-gray-500">{POST_CLOSE_PENDING}</div>
        )}
      </div>
    </div>
  );
}
