/**
 * AI brief for the linked symbol: the newest structured brief (verdict,
 * cause, narrative, risks, catalysts, peers, next check), the trader's note
 * that every brief prompt includes, a dry run that shows the exact prompt and
 * cost estimate, and a paid run gated by the daily / monthly caps. On top,
 * "This morning": the briefs JACK wrote before the open (morning-briefs.ts);
 * clicking one shows it here (and moves the panel's link group to it).
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { jackApi, jackPost, type BriefRecord, type BriefState, type DryRun } from '../api';
import { refreshJack, usePoll } from '../hooks';
import type { PanelProps } from './types';

const VERDICT_CLS: Record<string, string> = {
  bullish: 'bg-emerald-500 text-black',
  mixed: 'bg-amber-400 text-black',
  bearish: 'bg-red-500 text-black',
};

function ago(iso: string): string {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

const usd = (v: number) => `$${v.toFixed(v < 1 ? 4 : 2)}`;
const BTN = 'h-[22px] px-2 text-[11px] rounded-sm border whitespace-nowrap disabled:opacity-40';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-2.5">
      <div className="text-[11px] text-zinc-500">{title}</div>
      <div className="text-[13px] text-zinc-200 leading-[1.4]">{children}</div>
    </div>
  );
}

interface MorningEntry { id: number; symbol: string; createdAt: string; verdict: string | null; score: number | null; headline: string | null }

function MorningStrip({ symbol, publish }: { symbol: string | null; publish: (s: string) => void }) {
  const morning = usePoll<{ briefs: MorningEntry[] }>('morning-briefs', () => jackApi<{ briefs: MorningEntry[] }>('/morning-briefs'), 5 * 60_000);
  const list = morning.data?.briefs ?? [];
  if (list.length === 0) return null;
  return (
    <div className="flex items-center gap-1.5 flex-wrap pb-2 mb-1 border-b border-zinc-800">
      <span className="text-[11px] text-zinc-500 mr-0.5">This morning</span>
      {list.map((m) => (
        <button
          key={m.id}
          onClick={() => publish(m.symbol)}
          title={m.headline ?? undefined}
          className={`h-[20px] px-1.5 text-[11px] rounded-sm border font-mono ${m.symbol === symbol ? 'border-zinc-400 text-zinc-50' : 'border-zinc-800 text-zinc-300 hover:text-zinc-50'}`}
        >
          {m.symbol} <span className={m.verdict === 'bullish' ? 'text-emerald-400' : m.verdict === 'bearish' ? 'text-red-400' : 'text-amber-300'}>{m.score ?? ''}</span>
        </button>
      ))}
    </div>
  );
}

export default function BriefPanel({ symbol, setState, node, toolbarEl, publish }: PanelProps) {
  const state = usePoll<BriefState>(symbol ? `brief:${symbol}` : null, () => jackApi<BriefState>(`/brief/${encodeURIComponent(symbol!)}`), 60_000);
  const [pickedId, setPickedId] = useState<number | null>(null);
  const [picked, setPicked] = useState<BriefRecord | null>(null);
  const [dry, setDry] = useState<DryRun | null>(null);
  const [confirm, setConfirm] = useState<DryRun | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const showPrompt = (node.state.showPrompt as boolean) ?? false;

  const s = state.data && state.data.symbol === symbol ? state.data : null;

  useEffect(() => { setPickedId(null); setPicked(null); setDry(null); setConfirm(null); setError(null); setEditing(false); }, [symbol]);
  useEffect(() => {
    if (pickedId === null || !symbol) { setPicked(null); return; }
    jackApi<BriefRecord>(`/brief-by-id/${pickedId}?symbol=${encodeURIComponent(symbol)}`).then(setPicked).catch(() => setPicked(null));
  }, [pickedId, symbol]);

  const runDry = async () => {
    if (!symbol) return;
    setBusy('dry'); setError(null);
    try { setDry(await jackPost<DryRun>(`/brief/${encodeURIComponent(symbol)}`, { dry: true })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const askPaid = async () => {
    if (!symbol) return;
    setBusy('estimate'); setError(null);
    try { setConfirm(await jackPost<DryRun>(`/brief/${encodeURIComponent(symbol)}`, { dry: true })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const runPaid = async () => {
    if (!symbol) return;
    setConfirm(null); setBusy('brief'); setError(null);
    try {
      await jackPost<BriefRecord>(`/brief/${encodeURIComponent(symbol)}`, {});
      setPickedId(null); setDry(null);
      refreshJack();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const saveNote = async () => {
    if (!symbol) return;
    try {
      await fetch(`/api/jack/notes/${encodeURIComponent(symbol)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: noteDraft }),
      });
      setEditing(false);
      state.refresh();
    } catch (e) { setError((e as Error).message); }
  };

  const controls = symbol ? (
    <>
      <button className={`${BTN} border-zinc-800 text-zinc-300 hover:text-zinc-100`} disabled={!!busy} onClick={() => void runDry()} title="Build the prompt and estimate the cost — no API call">
        {busy === 'dry' ? 'building…' : 'dry run'}
      </button>
      <button className={`${BTN} border-amber-500/40 text-amber-300 hover:bg-amber-500/10`} disabled={!!busy || !s?.spend.apiKey} onClick={() => void askPaid()} title="Run a paid brief (capped)">
        {busy === 'brief' ? 'briefing…' : busy === 'estimate' ? 'estimating…' : 'brief (paid)…'}
      </button>
      {s && s.history.length > 1 && (
        <select
          value={pickedId ?? ''}
          onChange={(e) => setPickedId(e.target.value ? Number(e.target.value) : null)}
          className="bg-black border border-zinc-800 text-zinc-300 text-[11px] h-[22px] px-1 rounded-sm focus:outline-none"
          title="Earlier briefs"
        >
          <option value="">latest</option>
          {s.history.slice(1).map((h) => (
            <option key={h.id} value={h.id}>{h.createdAt.slice(5, 16).replace('T', ' ')} {h.verdict?.toUpperCase()} {h.score}/5</option>
          ))}
        </select>
      )}
    </>
  ) : null;

  if (!symbol) return <div className="p-3 text-zinc-500 text-sm"><MorningStrip symbol={null} publish={publish} />pick a symbol</div>;
  const rec = picked ?? s?.latest ?? null;
  const b = rec?.brief ?? null;

  return (
    <div className="h-full min-h-0 overflow-auto px-3 py-2 text-[12.5px]">
      {toolbarEl && controls && createPortal(controls, toolbarEl)}

      <MorningStrip symbol={symbol} publish={publish} />
      <div className="flex items-baseline gap-2 text-[12px] text-zinc-400">
        <span className="flex-1">
          {s?.latest ? `Briefed ${ago(s.latest.createdAt)} (${usd(s.latest.costUsd)})` : 'Never briefed'}
          {s?.latest ? ` · ${s.skip.reason}` : ''}
        </span>
        {s && <span className="text-[11px] text-zinc-500 whitespace-nowrap" title="AI spend vs caps">today {usd(s.spend.todayUsd)}{s.spend.dailyCap !== null ? `/${s.spend.dailyCap.toFixed(2)}` : ''}</span>}
      </div>

      <div className="mt-2 flex items-baseline gap-2">
        <span className="text-[12px] text-zinc-500">Your note (the LLM sees it)</span>
        {!editing && (
          <button className="ml-auto text-[11px] px-1.5 h-[20px] border border-zinc-800 rounded-sm text-zinc-400 hover:text-zinc-100" onClick={() => { setNoteDraft(s?.note?.note ?? ''); setEditing(true); }}>edit note</button>
        )}
      </div>
      {editing ? (
        <div className="mt-1">
          <textarea
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            rows={3}
            autoFocus
            className="w-full bg-black border border-zinc-700 text-zinc-200 text-[12.5px] p-1.5 rounded-sm focus:outline-none focus:border-zinc-500"
            placeholder="thesis, levels you care about, a question for the brief…"
          />
          <div className="flex gap-1.5 mt-1">
            <button className={`${BTN} border-zinc-600 text-zinc-100`} onClick={() => void saveNote()}>save</button>
            <button className={`${BTN} border-zinc-800 text-zinc-400`} onClick={() => setEditing(false)}>cancel</button>
          </div>
        </div>
      ) : (
        <div className="text-[12.5px] text-zinc-300 whitespace-pre-wrap">{s?.note?.note ?? <span className="text-zinc-600">No note yet.</span>}</div>
      )}

      {error && <div className="mt-2 px-2 py-1 text-[12px] text-red-300 bg-red-950/40 border border-red-900/50 rounded-sm">{error}</div>}

      {confirm && (
        <div className="mt-2 p-2 border border-amber-500/40 bg-amber-500/5 rounded-sm text-[12px]">
          <div className="text-amber-200">
            Run a brief on {confirm.symbol} with {confirm.model}: about {confirm.estInputTokens.toLocaleString()} input tokens, est. {usd(confirm.estCostUsd)}.
          </div>
          <div className="text-zinc-400 mt-0.5">{confirm.skip.reason}{s ? ` · spent today ${usd(s.spend.todayUsd)}${s.spend.dailyCap !== null ? ` of ${usd(s.spend.dailyCap)}` : ''}` : ''}</div>
          {confirm.capBlock && <div className="text-red-300 mt-0.5">{confirm.capBlock}</div>}
          <div className="flex gap-1.5 mt-1.5">
            <button className={`${BTN} border-amber-500/60 text-amber-200 hover:bg-amber-500/15`} disabled={!!confirm.capBlock} onClick={() => void runPaid()}>run brief</button>
            <button className={`${BTN} border-zinc-800 text-zinc-400`} onClick={() => setConfirm(null)}>cancel</button>
          </div>
        </div>
      )}

      {busy === 'brief' && <div className="mt-3 text-[12px] text-amber-300">JACK is writing the brief… (usually 15–60 s)</div>}

      {dry && (
        <div className="mt-2 p-2 border border-zinc-800 rounded-sm text-[12px]">
          <div className="flex items-baseline gap-2">
            <span className="text-zinc-300">Dry run · {dry.model} · ~{dry.estInputTokens.toLocaleString()} input tokens · est. {usd(dry.estCostUsd)}</span>
            <button className="ml-auto text-[11px] text-zinc-400 hover:text-zinc-100" onClick={() => setState({ showPrompt: !showPrompt })}>{showPrompt ? 'hide prompt' : 'show prompt'}</button>
            <button className="text-[11px] text-zinc-500 hover:text-zinc-100" onClick={() => setDry(null)}>✕</button>
          </div>
          {dry.capBlock && <div className="text-red-300">{dry.capBlock}</div>}
          {showPrompt && <pre className="mt-1.5 max-h-[320px] overflow-auto whitespace-pre-wrap font-mono text-[11px] text-zinc-400 leading-[15px]">{dry.prompt}</pre>}
        </div>
      )}

      {rec && b ? (
        <div className="mt-3 border-t border-zinc-800 pt-2">
          <div className="flex items-center gap-2 flex-wrap text-[11.5px]">
            <span className={`px-1.5 py-[1px] rounded-sm font-bold text-[11px] ${VERDICT_CLS[b.verdict] ?? 'bg-zinc-600 text-black'}`}>{b.verdict.toUpperCase()} {b.score}/5</span>
            <span className="text-zinc-400 font-mono">{rec.createdAt.slice(5, 16).replace('T', ' ')} · {rec.model} · {usd(rec.costUsd)} · dilution risk: <span className={b.dilution_risk === 'high' ? 'text-red-300' : b.dilution_risk === 'medium' ? 'text-amber-300' : 'text-zinc-300'}>{b.dilution_risk}</span></span>
          </div>
          <div className="mt-1.5 text-[15px] font-semibold text-zinc-50 leading-snug">{b.headline}</div>
          <Section title="Cause">{b.cause}</Section>
          <Section title="Narrative">{b.narrative}</Section>
          <Section title="Risks"><ul className="list-disc pl-4">{b.risks.map((r, i) => <li key={i}>{r}</li>)}</ul></Section>
          <Section title="Catalysts ahead"><ul className="list-disc pl-4">{b.catalysts.map((r, i) => <li key={i}>{r}</li>)}</ul></Section>
          <Section title="Peers">{b.peers}</Section>
          <Section title="Next check">{b.next_check}</Section>
          {rec.mdPath && <div className="mt-2 text-[10.5px] text-zinc-600 font-mono break-all">saved {rec.mdPath}</div>}
        </div>
      ) : (
        s && !busy && <div className="mt-4 text-zinc-500 text-[12px]">No brief yet for {symbol}. “dry run” shows exactly what the model would see; “brief (paid)…” runs it.</div>
      )}
    </div>
  );
}
