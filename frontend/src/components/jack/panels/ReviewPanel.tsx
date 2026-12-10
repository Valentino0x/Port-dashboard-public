/**
 * End-of-day review. Every round trip closed on a session (default: the
 * newest one you traded) with its fills, the day's summary, and the journal
 * inline — initial risk (which turns P&L into R) and a note — saved through
 * the same journal the Trades tab uses. Setup and grade are the Playbook
 * review's (Phase 4, A1): shown here with a link to review the trade there.
 * Click a trip to send its symbol to the link group: a 1m / 5m chart there
 * shows your actual fills.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { showInPlaybook } from '../../../lib/handoff';
import { NOT_IN_PLAYBOOK_TITLE, lacksSetup, playbookCellOf, playbookLabel, tripRowLabel } from '../../playbook/loopText';
import { jackApi, type DayReview, type ReviewTrip } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtPrice } from '../format';
import type { PanelProps } from './types';

const usd = (v: number | null | undefined) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return DASH;
  const s = `$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
  return v < 0 ? `−${s}` : v > 0 ? `+${s}` : s;
};
const etTime = (iso: string | null) => (iso
  ? new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit' })
  : DASH);
const input = 'bg-black border border-zinc-700 text-zinc-100 text-[11.5px] h-[22px] px-1.5 rounded-sm focus:outline-none focus:border-zinc-500';

function Journal({ t, onSaved }: { t: ReviewTrip; onSaved: () => void }) {
  const [risk, setRisk] = useState(t.journal?.riskUsd != null ? String(t.journal.riskUsd) : '');
  const [note, setNote] = useState(t.journal?.note ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    setRisk(t.journal?.riskUsd != null ? String(t.journal.riskUsd) : ''); setNote(t.journal?.note ?? ''); setMsg(null);
  }, [t.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // Only the journal's own fields: a setup or grade left out of the body keeps what is stored.
  const save = async () => {
    setMsg(null);
    const res = await fetch('/api/trades/journal', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tripKey: t.key, note: note || null, riskUsd: risk === '' ? null : Number(risk) }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { setMsg((body as { detail?: string; error?: string }).detail ?? (body as { error?: string }).error ?? `HTTP ${res.status}`); return; }
    setMsg('saved');
    onSaved();
  };

  const target = playbookCellOf(t).target;
  const legacy = t.journal?.setup || t.journal?.grade
    ? `journal: ${[t.journal?.setup, t.journal?.grade].filter(Boolean).join(' ')}`
    : null;

  return (
    <div className="mt-1 space-y-1">
      <div className="flex flex-wrap gap-2 items-center text-[11.5px]">
        <span className={lacksSetup({ journal: null, playbookSetup: t.playbookSetup, playbookGrade: t.playbookGrade, playbookMixed: t.playbookMixed }) ? 'text-amber-300/80' : 'text-zinc-200'}>{playbookLabel(t)}</span>
        {legacy && <span className="text-zinc-500" title="Set in the trade journal before setups moved to the Playbook review; it still counts first">{legacy}</span>}
        {target
          ? <button onClick={() => showInPlaybook(target)} className="text-sky-300 hover:underline" title="Set the setup and grade on the trade's Playbook review">review in Playbook ↗</button>
          : <span className="text-zinc-600" title={NOT_IN_PLAYBOOK_TITLE}>not in the Playbook</span>}
      </div>
      <div className="flex flex-wrap gap-1 items-center">
        <input className={`${input} w-[90px]`} placeholder="risk $ → R" value={risk} onChange={(e) => setRisk(e.target.value.replace(/[^0-9.]/g, ''))} title="Initial $ risked on the trade — turns P&L into an R multiple" />
        <button onClick={() => { void save(); }} className="h-[22px] px-2 rounded-sm border border-emerald-700 text-emerald-300 hover:bg-emerald-900/30 text-[11px]">save</button>
        {msg && <span className={`text-[11px] ${msg === 'saved' ? 'text-emerald-400' : 'text-red-300'}`}>{msg}</span>}
      </div>
      <textarea className={`${input} w-full h-[44px] py-1 font-sans`} placeholder="what happened — plan vs execution, what to repeat or fix" value={note} onChange={(e) => setNote(e.target.value)} />
    </div>
  );
}

function TripRow({ t, open, onToggle, selected, publish, onSaved }: {
  t: ReviewTrip; open: boolean; onToggle: () => void; selected: boolean; publish: (s: string) => void; onSaved: () => void;
}) {
  // The journal's setup when it has one, else the Playbook review's (A1); 'setups differ' when its trades name different ones.
  const label = tripRowLabel(t);
  return (
    <div className={`border-b border-zinc-900 ${selected ? 'bg-zinc-900/60' : ''}`}>
      <div className="flex items-baseline gap-2 px-1.5 py-[3px] cursor-pointer hover:bg-zinc-800/40" onMouseDown={() => { publish(t.underlying); onToggle(); }}>
        <span className="text-zinc-500 w-[86px] shrink-0 font-mono text-[11px]">{t.daytrade ? `${etTime(t.entryTime)}→${etTime(t.exitTime)}` : `${t.openDate.slice(5)}→${etTime(t.exitTime)}`}</span>
        <span className="text-zinc-100 font-semibold">{t.symbol}</span>
        <span className="text-zinc-500 text-[11px]">{t.accountTag}</span>
        {t.side && <span className={`text-[11px] ${t.side === 'short' ? 'text-orange-300' : 'text-sky-300'}`}>{t.side}</span>}
        <span className="text-zinc-500 text-[11px]">{t.quantity.toLocaleString('en-US')}</span>
        <span className={`text-[10px] px-1 rounded-sm ${t.daytrade ? 'bg-sky-500/15 text-sky-300' : 'bg-zinc-700/40 text-zinc-400'}`}>{t.daytrade ? 'day' : `${t.daysHeld}d swing`}</span>
        <span className={`ml-auto font-mono ${chgColor(t.pnl)}`}>{usd(t.pnl)}</span>
        <span className={`font-mono w-[46px] text-right ${chgColor(t.rMultiple)}`}>{t.rMultiple !== null ? `${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(1)}R` : ''}</span>
        <span className={`text-[11px] w-[140px] min-w-[70px] truncate ${label.tagged ? 'text-zinc-300' : 'text-amber-300/80'}`} title={label.text}>
          {label.text}
        </span>
      </div>
      {open && (
        <div className="px-3 pb-2">
          {t.fills.length > 0 && (
            <table className="w-full font-mono text-[11px] text-zinc-400">
              <tbody>
                {t.fills.map((f, i) => (
                  <tr key={i}>
                    <td className="pr-2">{etTime(f.openTime)}→{etTime(f.closeTime)}</td>
                    <td className={`pr-2 ${f.side === 'short' ? 'text-orange-300' : 'text-sky-300'}`}>{f.side ?? DASH}</td>
                    <td className="pr-2 text-right">{f.quantity.toLocaleString('en-US')}</td>
                    <td className="pr-2 text-right">{fmtPrice(f.entry)} → {fmtPrice(f.exit)}</td>
                    <td className={`text-right ${chgColor(f.pnl)}`}>{usd(f.pnl)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Journal t={t} onSaved={onSaved} />
        </div>
      )}
    </div>
  );
}

export default function ReviewPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const date = (node.state.date as string | null) ?? null;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const r = usePoll<DayReview>(`review:${date ?? 'latest'}`, () => jackApi<DayReview>(`/review${date ? `?date=${date}` : ''}`), 120_000);
  const d = r.data;
  const s = d?.summary;

  const controls = (
    <>
      <input
        type="date"
        className="bg-black border border-zinc-700 text-zinc-200 text-[11px] h-[22px] px-1 rounded-sm"
        value={date ?? d?.date ?? ''}
        onChange={(e) => setState({ date: e.target.value || null })}
      />
      {date && <button className="h-[20px] px-1.5 text-[11px] rounded-sm border border-zinc-800 text-zinc-400 hover:text-zinc-100" onClick={() => setState({ date: null })}>latest</button>}
    </>
  );

  return (
    <div className="h-full min-h-0 overflow-auto text-[12px] leading-[16px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {r.error && !d && <div className="p-2 text-red-300">{r.error}</div>}
      {!d && !r.error && <div className="p-2 text-zinc-600">loading…</div>}
      {d && !d.date && <div className="p-2 text-zinc-500">no closed trades yet</div>}
      {d && d.date && s && (
        <>
          <div className="px-1.5 py-1.5 border-b border-zinc-900 font-sans">
            <div className="flex items-baseline gap-3">
              <span className="text-zinc-100 font-semibold">{d.date}</span>
              <span className={`font-mono text-[13px] ${chgColor(s.net)}`}>{usd(s.net)}</span>
              <span className="text-zinc-400">{s.trips} trip{s.trips === 1 ? '' : 's'} · {s.winRate !== null ? `${Math.round(s.winRate * 100)}% win` : DASH}</span>
            </div>
            <div className="text-[11px] text-zinc-500">
              daytrades {s.daytrades.count} <span className={chgColor(s.daytrades.net)}>{usd(s.daytrades.net)}</span>
              {' · '}swings {s.swings.count} <span className={chgColor(s.swings.net)}>{usd(s.swings.net)}</span>
              {' · '}best {usd(s.largestWin)} · worst {usd(s.largestLoss)}
              {s.untagged > 0 && <span className="text-amber-300/80"> · {s.untagged} untagged</span>}
            </div>
          </div>
          {d.trips.length === 0 && <div className="p-2 text-zinc-500">no round trips closed on {d.date}</div>}
          {d.trips.map((t) => (
            <TripRow
              key={t.key}
              t={t}
              open={openKey === t.key}
              onToggle={() => setOpenKey(openKey === t.key ? null : t.key)}
              selected={t.underlying === symbol}
              publish={publish}
              onSaved={() => r.refresh()}
            />
          ))}
        </>
      )}
    </div>
  );
}
