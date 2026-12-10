/**
 * Playbook → Runs (SPEC §3.6 / §3.8, Phase 4): what the nightly job ran,
 * when (ET), what each step did and what failed. The post-close run at 5:20
 * PM ET on trading days (sync, bars, inbox and open-trade marks, setup stats,
 * section H, the summary alert), the evening run after the JACK pipeline
 * (bars, section H refreshed, tomorrow's candidates) and the catch-up of
 * sessions a stopped backend missed. "Run now" starts a manual run: it never
 * sends the phone alert and doesn't stand in for the scheduled one. Reloads
 * on the nightly's WS message after each step, and every 5 s while a run
 * runs. Journaling and research only: nothing here touches an order.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  JOB_STEPS,
  type CandidateList, type InboxStepSummary, type NightlyRun, type NightlyRunsResponse, type NightlyWsMessage, type PostCloseStepSummary,
  type RunJob, type RunStep, type StatsStepSummary, type SummaryStepSummary,
} from './runTypes';
import { fmtPrice } from './tradeTypes';
import { ApiError, getRuns, runNightly } from './api';
import {
  ORIGIN_CHIP, STEP_WORD, TONE_CLASS, decayFlagText, dowDate, durationText, inboxDetailRows, kvRows,
  manualPostCloseSession, nightlyHeader, runHeadline, runTone, scheduleText, stepLine, stepTone, type Tone,
} from './loopText';
import { PostCloseAutoView } from '../brief/checklist/PostCloseReview';
import AccountTag from '../AccountTag';
import { WS_MESSAGE_EVENT } from '../../hooks/useActionable';
import { BTN_N, BTN_P, CARD, CARD_BASE, DirectionBadge, ErrorLine, NoteLine, SMALL_LABEL, fmtPnl, fmtR, todayEt } from './ui';
import { pnlColor } from '../../utils/colors';

interface Props {
  onOpenTrade: (key: string) => void;
}

const CONFIRM = "This runs a trade sync and fetches chart bars. A manual run never sends the phone alert and doesn't replace the scheduled run.";
const POLL_MS = 5000;
/** The 409 banner: cleared once the run in progress is over (status.running turns null). */
const BUSY_ERROR = 'Not started: a run is in progress.';

const HEADER_TONE: Record<Tone, string> = {
  ok: 'text-emerald-200', warn: 'text-amber-200', bad: 'text-red-300', muted: 'text-gray-400', live: 'text-sky-200',
};

function Chip({ tone, text, title }: { tone: Tone; text: string; title?: string }) {
  return <span title={title} className={`text-xs font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border whitespace-nowrap ${TONE_CLASS[tone]}`}>{text}</span>;
}

export default function RunsView({ onOpenTrade }: Props) {
  const [data, setData] = useState<NightlyRunsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const reqId = useRef(0);

  const load = useCallback(async () => {
    const id = ++reqId.current;
    try {
      const d = await getRuns({ limit: 30 });
      if (id !== reqId.current) return;
      setData(d);
      setError(null);
      // "a run is in progress" is stale once no run is: cleared by the first load that shows none (the 409's own reload included).
      if (!d.status.running) setActionError((cur) => (cur === BUSY_ERROR ? null : cur));
    } catch (e) {
      if (id === reqId.current) setError(`Runs not loaded: ${(e as Error).message}`);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // A message after every step; a burst of them (a fast run) is one reload.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onMsg = (ev: Event) => {
      const d = (ev as CustomEvent).detail as Partial<NightlyWsMessage> | undefined;
      if (!d || d.type !== 'playbook' || d.kind !== 'nightly') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void load(); }, 300);
    };
    window.addEventListener(WS_MESSAGE_EVENT, onMsg);
    return () => {
      window.removeEventListener(WS_MESSAGE_EVENT, onMsg);
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  // The WS can be down (a pop-out reconnecting): poll while a run runs.
  const running = !!data?.status.running;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(t);
  }, [running, load]);

  const toggle = (id: string) => setOpen((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const start = async (job: RunJob, session: string | undefined, what: string) => {
    if (!window.confirm(`${what}\n\n${CONFIRM}`)) return;
    setStarting(true);
    setActionError(null);
    setNote(null);
    try {
      const r = await runNightly(session ? { job, session } : { job });
      setNote(`Started: the ${r.job} run for ${dowDate(r.run_date)} (manual, no alert).`);
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && typeof e.body.run_uid === 'string') setActionError(BUSY_ERROR);
      else setActionError(`Not started: ${(e as Error).message}`);
      // Show what is running (and poll it) at once, not after the next WS message or a Refresh.
      void load();
    } finally {
      setStarting(false);
    }
  };

  if (!data) {
    return error ? <ErrorLine error={error} onDismiss={() => setError(null)} /> : <div className="text-gray-500 text-sm font-mono">Loading…</div>;
  }

  const s = data.status;
  // The latest session the catch-up would run, else today before its 5:20 PM run; else the server's pick (it knows the holidays).
  const postCloseSession = manualPostCloseSession(s, todayEt());
  const busy = starting || !!s.running;

  return (
    <div className="space-y-4">
      <section className={`${CARD} p-4 space-y-3`}>
        <div className="flex items-start gap-6 flex-wrap">
          <div className="space-y-1 min-w-0">
            <span className={SMALL_LABEL}>Nightly job</span>
            {nightlyHeader(s).map((l) => (
              <div key={l.text} className={`text-sm font-mono ${HEADER_TONE[l.tone]}`}>{l.text}</div>
            ))}
          </div>
          <div className="space-y-1 min-w-0">
            <span className={SMALL_LABEL}>Schedule</span>
            {s.schedule.map((line) => <div key={line} className="text-xs font-mono text-gray-500" title={line}>{scheduleText(line)}</div>)}
          </div>
          <div className="ml-auto flex flex-col items-end gap-2">
            <div className="flex items-center gap-2 flex-wrap justify-end">
              <button
                type="button"
                onClick={() => void start('post-close', postCloseSession, `Post-close run for ${postCloseSession ? dowDate(postCloseSession) : 'the latest session whose 5:20 PM has passed'}.`)}
                disabled={busy}
                className={BTN_P}
                title="Sync, bars, inbox, stats, section H; never the phone alert"
              >
                Run post-close now{postCloseSession ? ` (${dowDate(postCloseSession)})` : ' (latest session)'}
              </button>
              <button
                type="button"
                onClick={() => void start('evening', undefined, `Evening run for ${s.ready_session ? dowDate(s.ready_session) : 'the newest scanned session'}: candidates for the next session.`)}
                disabled={busy || !s.ready_session}
                className={BTN_N}
                title={s.ready_session ? "Bars, section H refreshed, tomorrow's candidates" : 'No session scanned and piped yet'}
              >
                Run evening now{s.ready_session ? ` (${dowDate(s.ready_session)})` : ''}
              </button>
              <button type="button" onClick={() => void load()} className={BTN_N}>Refresh</button>
            </div>
            {s.running && <div className="text-xs font-mono text-sky-300">a run is in progress; this page follows it</div>}
          </div>
        </div>
      </section>

      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <ErrorLine error={actionError} onDismiss={() => setActionError(null)} />
      <NoteLine note={note} onDismiss={() => setNote(null)} />

      {data.runs.length === 0 && (
        <div className={`${CARD} px-6 py-10 text-center space-y-2`}>
          <p className="text-lg text-gray-100">No nightly runs yet.</p>
          <p className="text-sm text-gray-400">The first one runs at 5:20 PM ET on a trading day, for sessions from {s.floor}.</p>
        </div>
      )}

      <div className="space-y-3">
        {data.runs.map((r) => (
          <RunCard
            key={r.run_uid}
            run={r}
            open={open}
            onToggle={toggle}
            onOpenTrade={onOpenTrade}
            onRunAgain={() => void start(r.job, r.run_date, `${r.job === 'post-close' ? 'Post-close' : 'Evening'} run for ${dowDate(r.run_date)} again.`)}
            againDisabled={busy || (r.job === 'evening' && (!s.ready_session || r.run_date > s.ready_session))}
          />
        ))}
      </div>
    </div>
  );
}

function RunCard({ run, open, onToggle, onOpenTrade, onRunAgain, againDisabled }: {
  run: NightlyRun;
  open: Set<string>;
  onToggle: (id: string) => void;
  onOpenTrade: (key: string) => void;
  onRunAgain: () => void;
  againDisabled: boolean;
}) {
  const badge = runTone(run);
  const tone = badge.tone;
  const border = tone === 'bad' ? 'border-red-800/70' : tone === 'warn' ? 'border-amber-700/60' : tone === 'live' ? 'border-sky-700/60' : 'border-gray-800';
  const reached = new Set(run.steps.map((x) => x.step));
  const pending = run.status === 'running' ? (JOB_STEPS[run.job] ?? []).filter((x) => !reached.has(x)) : [];
  return (
    <section className={`${CARD_BASE} ${border} overflow-hidden`}>
      <div className="px-4 py-3 flex items-center gap-3 flex-wrap">
        <span className="text-base font-mono text-gray-100">{runHeadline(run)}</span>
        <Chip tone={tone} text={badge.text} title={badge.title} />
        <button
          type="button"
          onClick={onRunAgain}
          disabled={againDisabled}
          className={`${BTN_N} ml-auto py-1`}
          title="Run this session again by hand (no phone alert)"
        >
          Run again
        </button>
      </div>
      <table className="w-full text-left">
        <tbody>
          {run.steps.map((st) => {
            const id = `${run.run_uid}|${st.step}`;
            const line = stepLine(st, run.run_date);
            const expandable = st.summary != null;
            const isOpen = expandable && open.has(id);
            return (
              <Fragment key={st.step}>
                <tr className="border-t border-gray-800/70 align-top">
                  <td className="pl-4 pr-3 py-2 text-sm font-mono text-gray-300 whitespace-nowrap w-28">{STEP_WORD[st.step] ?? st.step}</td>
                  <td className="px-3 py-2 w-24"><Chip tone={stepTone(st)} text={st.status} title={line.warnings.length ? line.warnings.map((w) => w.full).join('\n') : undefined} /></td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-500 whitespace-nowrap w-24 text-right">{durationText(st.ms)}</td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-200">
                    <span>{line.text}</span>
                    {line.warnings.map((w) => (
                      <span key={w.full} className="text-amber-300" title={w.full}> · {w.short}</span>
                    ))}
                    {st.error && <div className="text-red-300 whitespace-pre-wrap break-words">{st.error}</div>}
                  </td>
                  <td className="pl-3 pr-4 py-2 text-right whitespace-nowrap">
                    {expandable && (
                      <button type="button" onClick={() => onToggle(id)} className="text-sm text-sky-300 hover:underline">
                        {isOpen ? 'less ▴' : 'details ▾'}
                      </button>
                    )}
                  </td>
                </tr>
                {isOpen && (
                  <tr className="bg-gray-950/40">
                    <td colSpan={5} className="px-4 py-3">
                      <StepDetail step={st} onOpenTrade={onOpenTrade} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
          {pending.map((p) => (
            <tr key={p} className="border-t border-gray-800/70">
              <td className="pl-4 pr-3 py-2 text-sm font-mono text-gray-600 whitespace-nowrap">{STEP_WORD[p] ?? p}</td>
              <td className="px-3 py-2 text-sm font-mono text-gray-600" colSpan={4}>not reached yet</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function KeyValues({ rows }: { rows: { key: string; value: string }[] }) {
  if (!rows.length) return null;
  return (
    <div className="grid grid-cols-[minmax(9rem,max-content)_1fr] gap-x-4 gap-y-0.5 text-sm font-mono">
      {rows.map((r) => (
        <span key={r.key} className="contents">
          <span className="text-gray-500">{r.key}</span>
          <span className="text-gray-200 break-words">{r.value}</span>
        </span>
      ))}
    </div>
  );
}

function StepDetail({ step, onOpenTrade }: { step: RunStep; onOpenTrade: (key: string) => void }) {
  const x = step.summary;
  if (!x) return null;
  switch (step.step) {
    case 'inbox': return <InboxDetail x={x as InboxStepSummary} onOpenTrade={onOpenTrade} />;
    case 'candidates': return <CandidatesDetail x={x as CandidateList} />;
    case 'stats': return <StatsDetail x={x as StatsStepSummary} />;
    case 'post-close': {
      const p = x as PostCloseStepSummary;
      return (
        <div className="space-y-2">
          <div className="text-xs font-mono text-gray-500">
            {p.written ? `written to the ${dowDate(p.auto.session)} checklist's section H` : 'not written: no daily checklist for the session'}
          </div>
          {p.auto ? <PostCloseAutoView auto={p.auto} /> : null}
        </div>
      );
    }
    case 'summary': {
      const m = x as SummaryStepSummary;
      return (
        <div className="space-y-2">
          <div className="text-sm text-gray-100 font-semibold">{m.title}</div>
          <pre className="text-sm font-mono text-gray-300 whitespace-pre-wrap break-words">{m.body}</pre>
          <div className="text-xs font-mono text-gray-500">alert key {m.dedupe_key}{m.alert_id != null ? ` · alert #${m.alert_id}` : ''}</div>
        </div>
      );
    }
    default: return <KeyValues rows={kvRows(x)} />;
  }
}

function InboxDetail({ x, onOpenTrade }: { x: InboxStepSummary; onOpenTrade: (key: string) => void }) {
  const { open_marks: marks, note } = x;
  return (
    <div className="space-y-3">
      {note && <div className="text-sm text-gray-400">{note}</div>}
      {marks.length > 0 ? (
        <div className="overflow-x-auto">
          <div className={`${SMALL_LABEL} mb-1`}>Open trades at the run (marks)</div>
          <table className="w-full text-left text-sm font-mono">
            <thead className="text-xs text-gray-500 border-b border-gray-800">
              <tr>
                <th className="py-1 pr-3 font-normal">Trade</th>
                <th className="py-1 px-2 font-normal">Acct</th>
                <th className="py-1 px-2 font-normal text-right" title="Trading sessions held, the entry session and the run's both counted">Sessions</th>
                <th className="py-1 px-2 font-normal text-right">Mark</th>
                <th className="py-1 px-2 font-normal text-right">Unrealized</th>
                <th className="py-1 px-2 font-normal text-right">Change</th>
                <th className="py-1 px-2 font-normal text-right">R</th>
                <th className="py-1 pl-2 font-normal">Note</th>
              </tr>
            </thead>
            <tbody>
              {marks.map((m) => (
                <tr key={m.trade_key} className="border-b border-gray-800/50 last:border-0">
                  <td className="py-1 pr-3 text-gray-100">
                    <button type="button" onClick={() => onOpenTrade(m.trade_key)} className="text-left hover:text-sky-200">{m.display}</button>{' '}
                    <DirectionBadge direction={m.direction} />
                  </td>
                  <td className="py-1 px-2"><AccountTag tag={m.account_tag} /></td>
                  <td className="py-1 px-2 text-right text-gray-400">{m.sessions_held}</td>
                  <td className="py-1 px-2 text-right text-gray-200">{m.mark_price != null ? fmtPrice(m.mark_price) : '—'}</td>
                  <td className={`py-1 px-2 text-right ${m.unrealized != null ? pnlColor(m.unrealized) : 'text-gray-500'}`}>{fmtPnl(m.unrealized)}</td>
                  <td className={`py-1 px-2 text-right ${m.change != null ? pnlColor(m.change) : 'text-gray-500'}`}>{fmtPnl(m.change)}</td>
                  <td className={`py-1 px-2 text-right ${m.r != null ? pnlColor(m.r) : 'text-gray-500'}`}>{fmtR(m.r)}</td>
                  <td className="py-1 pl-2 text-gray-500 font-sans">{m.note ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-sm text-gray-500">{x.open > 0 ? 'Open trades not marked at this run.' : 'No open trades at the run.'}</div>
      )}
      <KeyValues rows={inboxDetailRows(x)} />
    </div>
  );
}

function CandidatesDetail({ x }: { x: CandidateList }) {
  return (
    <div className="space-y-2">
      <div className="text-xs font-mono text-gray-500">
        for {dowDate(x.for_date)} from {dowDate(x.data_session)}'s close · the morning's Stocks in Play read them as "Last night: …"
      </div>
      {x.candidates.length > 0 && (
        <ul className="space-y-1">
          {x.candidates.map((c) => (
            <li key={c.ticker} className="flex items-baseline gap-2 flex-wrap text-sm">
              <span className="font-mono text-gray-100 w-20 shrink-0">{c.ticker}</span>
              <span className="inline-flex gap-1">
                {c.origins.map((o) => (
                  <span key={o} className="text-xs font-mono px-1.5 py-0.5 rounded border border-gray-700 text-gray-300">{ORIGIN_CHIP[o] ?? o}</span>
                ))}
              </span>
              {c.direction && <span className="text-xs font-mono text-gray-400">{c.direction}</span>}
              <span className="text-gray-300">{c.reason}</span>
              {(c.entry_plan || c.stop != null || c.targets.length > 0) && (
                <span className="text-xs font-mono text-gray-500">
                  {[c.entry_plan, c.stop != null ? `stop ${fmtPrice(c.stop)}` : null, c.targets.length ? `target ${c.targets.map(fmtPrice).join(' / ')}` : null]
                    .filter(Boolean).join(' · ')}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {x.notes.length > 0 && (
        <ul className="text-xs text-gray-500 space-y-0.5">{x.notes.map((n) => <li key={n}>{n}</li>)}</ul>
      )}
    </div>
  );
}

function StatsDetail({ x }: { x: StatsStepSummary }) {
  return (
    <div className="space-y-1.5 text-sm font-mono">
      {x.note && <div className="text-gray-400">{x.note}</div>}
      <div className="text-gray-300">{x.setups} active setup{x.setups === 1 ? '' : 's'}, {x.with_observations} with closed trades</div>
      {x.decay.length > 0 ? (
        <ul className="space-y-0.5">
          {x.decay.map((f) => <li key={f.setup_id} className="text-red-200">Decay: {decayFlagText(f)}</li>)}
        </ul>
      ) : (
        <div className="text-gray-500">No decay flags.</div>
      )}
      <div className="text-xs text-gray-500">context, not a test</div>
    </div>
  );
}
