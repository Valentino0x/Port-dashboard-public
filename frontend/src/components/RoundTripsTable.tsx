import { useCallback, useEffect, useState } from 'react';
import type { RoundTrip, SetupStatsData, SetupStats } from '../types';
import { fetchRoundTrips, saveJournal, fetchSetupStats } from '../hooks/useActionable';
import { formatSignedCurrency, formatNumber, formatPercent } from '../utils/format';
import { pnlColor } from '../utils/colors';
import { showInPlaybook } from '../lib/handoff';
import { MIXED_TEXT, NOT_IN_PLAYBOOK_TITLE, lacksSetup, playbookCellOf } from './playbook/loopText';
import AccountTag from './AccountTag';
import ClosedTradesTable from './ClosedTradesTable';
import EdgePanel from './EdgePanel';
import TripContextChips from './TripContextChips';
import { EMPTY_FILTERS, fetchFlows, type FlowView } from './tweetfeed/api';
import { fmtChicagoShort, fmtPremium } from './tweetfeed/format';

/**
 * Real closed trades as round trips (lots merged), each with a journal row:
 * initial risk (for R), tags, a note and the flow it was taken on. Setup and
 * grade are the Playbook review's since Phase 4 (A1): shown here read-only,
 * with a link to the trade in the Playbook, where they are set (a setup or
 * grade typed into the journal before then still shows, marked "journal",
 * and still counts first). The expectancy-by-setup table at the top is
 * computed on real money — the thing that should gate any Phase 2 decision,
 * not the Shadow Book alone.
 */
const SUGGESTED_FROM: Record<NonNullable<RoundTrip['suggestedFrom']>, string> = {
  plan: "From this position's plan",
  idea: 'From the Idea Engine setup this trade came from',
  chart: 'A guess from the chart at entry (pattern at the prior close)',
};
const GRADE_CHIP: Record<string, string> = {
  A: 'bg-emerald-600 text-white',
  D: 'bg-red-700 text-white',
};
const ASSET_TYPES = ['equity', 'option', 'future'];
const ACCOUNTS = ['TS-M', 'TS-R', 'SC-M', 'SC-4k'];

function StatsRow({ s, label }: { s: SetupStats; label?: string }) {
  return (
    <tr className="border-b border-gray-800/60 text-gray-300">
      <td className="px-2 py-1">{label ?? s.key}</td>
      <td className="px-2 py-1 text-right text-gray-400">{s.n}</td>
      <td className="px-2 py-1 text-right text-gray-400">{s.n ? `${s.winRate.toFixed(0)}%` : '—'}</td>
      <td className={`px-2 py-1 text-right font-semibold ${pnlColor(s.pnl)}`}>{formatSignedCurrency(s.pnl)}</td>
      <td className={`px-2 py-1 text-right ${pnlColor(s.avgPnl)}`}>{s.n ? formatSignedCurrency(s.avgPnl) : '—'}</td>
      <td className="px-2 py-1 text-right text-gray-400">{s.profitFactor != null ? s.profitFactor.toFixed(2) : '—'}</td>
      <td className={`px-2 py-1 text-right ${s.avgR != null ? pnlColor(s.avgR) : 'text-gray-600'}`}>
        {s.avgR != null ? `${s.avgR >= 0 ? '+' : ''}${s.avgR.toFixed(2)}R` : '—'}
        {s.rCount > 0 && s.rCount < s.n && <span className="text-gray-600"> ({s.rCount})</span>}
      </td>
      <td className="px-2 py-1 text-right text-gray-500">{s.n ? s.avgDaysHeld.toFixed(1) : '—'}</td>
    </tr>
  );
}

function SetupStatsPanel({ data }: { data: SetupStatsData }) {
  const header = (
    <thead className="text-gray-500 uppercase">
      <tr className="border-b border-gray-800">
        <th className="text-left px-2 py-1 font-normal">Setup</th>
        <th className="text-right px-2 py-1 font-normal">n</th>
        <th className="text-right px-2 py-1 font-normal">Win</th>
        <th className="text-right px-2 py-1 font-normal">P&L</th>
        <th className="text-right px-2 py-1 font-normal">Avg</th>
        <th className="text-right px-2 py-1 font-normal">PF</th>
        <th className="text-right px-2 py-1 font-normal">Avg R</th>
        <th className="text-right px-2 py-1 font-normal">Days</th>
      </tr>
    </thead>
  );
  const taggedPnl = data.all.pnl - data.untagged.pnl;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
      <div className="bg-gray-900/50 rounded-lg p-3">
        <div className="flex items-baseline justify-between mb-2">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Expectancy by setup · real money</div>
          <div className="text-[10px] font-mono text-gray-600">
            {data.all.n - data.untagged.n} of {data.all.n} trips tagged · {formatSignedCurrency(taggedPnl)} tagged / {formatSignedCurrency(data.untagged.pnl)} untagged
          </div>
        </div>
        <table className="w-full text-xs font-mono">
          {header}
          <tbody>
            {data.bySetup.length === 0 && (
              <tr><td colSpan={8} className="px-2 py-3 text-center text-gray-600">Name a setup on the trades' Playbook reviews (open ↗ below) and this fills in.</td></tr>
            )}
            {data.bySetup.map((s) => <StatsRow key={s.key} s={s} />)}
            <StatsRow s={data.untagged} label="(untagged)" />
            {data.fromIdeas.n > 0 && <StatsRow s={data.fromIdeas} label="From Idea Engine" />}
            <StatsRow s={data.all} label="All trips" />
          </tbody>
        </table>
      </div>
      <div className="bg-gray-900/50 rounded-lg p-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">By grade · by tag</div>
        <table className="w-full text-xs font-mono">
          {header}
          <tbody>
            {data.byGrade.map((s) => <StatsRow key={`g-${s.key}`} s={s} label={`Grade ${s.key}`} />)}
            {data.byTag.slice(0, 8).map((s) => <StatsRow key={`t-${s.key}`} s={s} label={`#${s.key}`} />)}
            {data.byGrade.length === 0 && data.byTag.length === 0 && (
              <tr><td colSpan={8} className="px-2 py-3 text-center text-gray-600">No grades or tags yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * The flow line a trip was taken on (tweet feed Phase 7): the linked line
 * with a link to the post and an unlink, or a picker over the flow lines on
 * the trip's underlying posted in the week before it opened.
 */
function FlowLinkCell({ trip, busy, onLink }: { trip: RoundTrip; busy: boolean; onLink: (ref: { tweetId: string; lineNo: number } | null) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [cands, setCands] = useState<FlowView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = async () => {
    setOpen(true);
    setErr(null);
    setCands(null);
    try {
      const from = new Date(Date.parse(`${trip.openDate}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
      const r = await fetchFlows({ ...EMPTY_FILTERS, ticker: trip.underlying, from, to: trip.openDate }, 50);
      setCands(r.rows);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  if (trip.flow) {
    const f = trip.flow;
    return (
      <td className="px-2 py-1 text-xs font-mono whitespace-nowrap">
        <a href={f.url} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline" title={`@${f.handle} · ${fmtChicagoShort(f.postedAt)} · ${fmtPremium(f.premiumUsd)} · ${f.direction}`}>
          ${f.ticker} {f.strike}{f.right} {f.side}
        </a>
        <button type="button" disabled={busy} onClick={() => void onLink(null)} className="ml-1 text-gray-500 hover:text-red-300" title="Unlink this flow">✕</button>
      </td>
    );
  }
  const near = trip.context?.flow;
  return (
    <td className="px-2 py-1 text-xs font-mono">
      {!open && near && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onLink({ tweetId: near.tweetId, lineNo: near.lineNo })}
          className="block text-[10px] text-sky-400 hover:underline whitespace-nowrap"
          title={`Posted ${near.hoursBefore.toFixed(1)}h before your first entry — link it`}
        >
          @{near.handle} {near.strike}{near.right} {near.side}?
        </button>
      )}
      {!open && <button type="button" disabled={busy} onClick={() => void load()} className="text-[10px] text-gray-500 hover:text-sky-300 whitespace-nowrap" title={`Link a ${trip.underlying} flow line from the week before ${trip.openDate}`}>{near ? 'other…' : 'link flow'}</button>}
      {open && (
        <div className="min-w-64 max-w-md space-y-0.5">
          {err && <div className="text-red-300">{err}</div>}
          {cands === null && !err && <div className="text-gray-500">loading…</div>}
          {cands && cands.length === 0 && <div className="text-gray-500">no ${trip.underlying} flow in the week before {trip.openDate}</div>}
          {cands?.map((c) => (
            <button
              key={c.id}
              type="button"
              disabled={busy}
              onClick={() => { void onLink({ tweetId: c.tweet_id, lineNo: c.line_no }).then(() => setOpen(false)); }}
              className="block w-full text-left px-1 py-0.5 rounded hover:bg-gray-800 text-gray-300"
            >
              {fmtChicagoShort(c.posted_at)} @{c.handle} · {c.strike}{c.right} {c.side} · {fmtPremium(c.premium_usd)}
            </button>
          ))}
          <button type="button" onClick={() => setOpen(false)} className="text-[10px] text-gray-500 hover:text-gray-300">cancel</button>
        </div>
      )}
    </td>
  );
}

const MIXED_TITLE = 'The Playbook trades in this round trip disagree: open them to see each review';

/**
 * A1: the trip's setup and grade as every reader takes them (the journal's
 * legacy value first, else the Playbook review's), read-only, and the way to
 * the Playbook trade where they are set: one trade opens it, several open the
 * Trades list filtered to this trip. A trip whose trades' reviews disagree
 * says on what (grades, setups, or either when the roll-up gives neither).
 */
function PlaybookCell({ trip }: { trip: RoundTrip }) {
  const c = playbookCellOf(trip);
  const target = c.target;
  const several = (trip.playbookKeys ?? []).length;
  const on = c.mixedOn;
  // Setups that differ stand where the setup goes; differing grades follow the setup.
  const mixedInSetupSlot = !c.setup && on != null && on !== 'grades';
  return (
    // Two lines (the setup and grade, then the link), so Note and Flow still fit at 1280 px.
    <td className="px-2 py-1 text-xs">
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        {c.setup ? (
          <span
            className="text-gray-100 max-w-[10rem] truncate"
            title={c.setupFrom === 'journal' ? 'Set in the trade journal before setups moved to the Playbook review; it still counts first' : "The Playbook review's setup"}
          >
            {c.setup}{c.setupFrom === 'journal' && <span className="text-gray-500"> (journal)</span>}
          </span>
        ) : mixedInSetupSlot ? (
          <span className={on === 'setups' ? 'text-gray-400' : 'text-amber-400/90'} title={MIXED_TITLE}>{MIXED_TEXT[on]}</span>
        ) : trip.suggestedSetup ? (
          <span className="text-sky-400/80" title={`${SUGGESTED_FROM[trip.suggestedFrom ?? 'plan']}. Set a setup on the Playbook review.`}>
            {trip.suggestedSetup}?
          </span>
        ) : (
          <span className="text-amber-400/90">no setup</span>
        )}
        {c.grade && (
          <span
            className={`inline-flex w-5 h-5 items-center justify-center rounded text-[11px] font-bold ${GRADE_CHIP[c.grade] ?? 'bg-gray-600 text-white'}`}
            title={c.gradeFrom === 'journal' ? 'Grade from the trade journal' : 'The Playbook process grade'}
          >
            {c.grade}
          </span>
        )}
        {on != null && !mixedInSetupSlot && (
          <span className="text-[11px] text-gray-400" title={MIXED_TITLE}>{c.setupFrom === 'journal' ? `Playbook: ${MIXED_TEXT[on]}` : MIXED_TEXT[on]}</span>
        )}
      </div>
      <div className="whitespace-nowrap leading-tight">
        {target ? (
          <button
            type="button"
            onClick={() => showInPlaybook(target)}
            className="text-sky-300 hover:underline"
            title={'trade' in target ? 'Open this trade in the Playbook (set its setup and grade there)' : `Open the ${several} Playbook trades in this round trip`}
          >
            open ↗
          </button>
        ) : (
          <button type="button" disabled className="text-gray-600 cursor-not-allowed" title={NOT_IN_PLAYBOOK_TITLE}>not in the Playbook</button>
        )}
      </div>
    </td>
  );
}

function JournalCells({ trip, onSaved }: { trip: RoundTrip; onSaved: () => void }) {
  const j = trip.journal;
  const [risk, setRisk] = useState(j?.riskUsd != null ? String(j.riskUsd) : '');
  const [note, setNote] = useState(j?.note ?? '');
  const [tags, setTags] = useState((j?.tags ?? []).join(', '));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setRisk(j?.riskUsd != null ? String(j.riskUsd) : '');
    setNote(j?.note ?? '');
    setTags((j?.tags ?? []).join(', '));
  }, [j?.riskUsd, j?.note, j?.tags]);

  const save = async (patch: Omit<Parameters<typeof saveJournal>[0], 'tripKey'>) => {
    setBusy(true);
    try {
      await saveJournal({ tripKey: trip.key, ...patch });
      onSaved();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PlaybookCell trip={trip} />
      <td className="px-2 py-1">
        <input
          value={risk}
          onChange={(e) => setRisk(e.target.value)}
          onBlur={() => { const v = risk.trim(); const cur = j?.riskUsd != null ? String(j.riskUsd) : ''; if (v !== cur) void save({ riskUsd: v === '' ? null : Number(v.replace(/[$,]/g, '')) }); }}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
          placeholder="$ risk"
          className="w-20 bg-gray-800 border border-gray-700 rounded px-1 py-0.5 text-xs font-mono text-gray-100 text-right"
        />
      </td>
      <td className="px-2 py-1">
        <input
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          onBlur={() => { const cur = (j?.tags ?? []).join(', '); if (tags !== cur) void save({ tags: tags.split(',').map((s) => s.trim()).filter(Boolean) }); }}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
          placeholder="tags, comma"
          className="w-28 bg-gray-800 border border-gray-700 rounded px-1 py-0.5 text-xs text-gray-100"
        />
      </td>
      <td className="px-2 py-1">
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => { if (note !== (j?.note ?? '')) void save({ note: note || null }); }}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
          placeholder="why / what happened"
          className="w-full min-w-40 bg-gray-800 border border-gray-700 rounded px-1 py-0.5 text-xs text-gray-100"
        />
      </td>
      <FlowLinkCell trip={trip} busy={busy} onLink={(ref) => save({ flowRef: ref })} />
    </>
  );
}

export default function RoundTripsTable() {
  const [view, setView] = useState<'edge' | 'trips' | 'lots'>('edge');
  const [trips, setTrips] = useState<RoundTrip[]>([]);
  const [total, setTotal] = useState(0);
  const [untaggedCount, setUntaggedCount] = useState(0);
  const [page, setPage] = useState(1);
  const [untaggedOnly, setUntaggedOnly] = useState(false);
  const [accountTag, setAccountTag] = useState('');
  const [assetType, setAssetType] = useState('');
  const [symbol, setSymbol] = useState('');
  const [stats, setStats] = useState<SetupStatsData | null>(null);
  const pageSize = 25;

  const load = useCallback(() => {
    fetchRoundTrips({ page, pageSize, untagged: untaggedOnly, accountTag: accountTag || undefined, assetType: assetType || undefined, symbol: symbol || undefined })
      .then((r) => { setTrips(r.trips); setTotal(r.total); setUntaggedCount(r.untagged); })
      .catch(() => {});
  }, [page, untaggedOnly, accountTag, assetType, symbol]);

  const loadStats = useCallback(() => {
    fetchSetupStats().then(setStats).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadStats(); }, [loadStats]);
  useEffect(() => { setPage(1); }, [untaggedOnly, accountTag, assetType, symbol]);

  const onSaved = () => { load(); loadStats(); };
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const selectCls = 'bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200';

  return (
    <div className="px-6 py-4">
      <div className="flex items-center gap-4 mb-3 flex-wrap">
        <div className="text-xs text-gray-500 uppercase tracking-wider">
          Closed Trades {view !== 'edge' && <span className="text-gray-600">({formatNumber(total)} {view === 'trips' ? 'round trips' : 'lots'})</span>}
        </div>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden text-[10px] font-mono uppercase">
          {(['edge', 'trips', 'lots'] as const).map((v) => (
            <button key={v} onClick={() => setView(v)} className={`px-3 py-1 ${view === v ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}>{v}</button>
          ))}
        </div>
        {view === 'trips' && (
          <>
            <label className={`flex items-center gap-1 text-xs cursor-pointer ${untaggedOnly ? 'text-amber-300' : 'text-gray-400'}`}>
              <input type="checkbox" checked={untaggedOnly} onChange={(e) => setUntaggedOnly(e.target.checked)} />
              untagged only ({untaggedCount})
            </label>
            <select value={accountTag} onChange={(e) => setAccountTag(e.target.value)} className={selectCls}>
              <option value="">all accounts</option>
              {ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <select value={assetType} onChange={(e) => setAssetType(e.target.value)} className={selectCls}>
              <option value="">all types</option>
              {ASSET_TYPES.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <input value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} placeholder="symbol" className={`${selectCls} w-24 font-mono`} />
          </>
        )}
        {view === 'trips' && totalPages > 1 && (
          <div className="ml-auto flex items-center gap-2 text-sm">
            <button onClick={() => setPage(Math.max(1, page - 1))} disabled={page === 1} className="px-2 py-1 rounded bg-gray-800 text-gray-400 hover:text-white disabled:opacity-30">Prev</button>
            <span className="text-gray-500">{page} / {totalPages}</span>
            <button onClick={() => setPage(Math.min(totalPages, page + 1))} disabled={page === totalPages} className="px-2 py-1 rounded bg-gray-800 text-gray-400 hover:text-white disabled:opacity-30">Next</button>
          </div>
        )}
      </div>

      {view === 'edge' ? (
        <EdgePanel />
      ) : view === 'lots' ? (
        <ClosedTradesTable embedded />
      ) : (
        <>
          {stats && <SetupStatsPanel data={stats} />}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-gray-800">
                <tr>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase">Closed</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase">Symbol</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase">Type</th>
                  <th className="px-2 py-2 text-right text-xs font-medium text-gray-400 uppercase">Qty</th>
                  <th className="px-2 py-2 text-right text-xs font-medium text-gray-400 uppercase" title="Lots merged into this trip">Lots</th>
                  <th className="px-2 py-2 text-right text-xs font-medium text-gray-400 uppercase">Days</th>
                  <th className="px-2 py-2 text-right text-xs font-medium text-gray-400 uppercase">P&L</th>
                  <th className="px-2 py-2 text-right text-xs font-medium text-gray-400 uppercase">%</th>
                  <th className="px-2 py-2 text-right text-xs font-medium text-gray-400 uppercase" title="P&L / initial risk">R</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase">Acct</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase" title="The Playbook review's setup and process grade (set in the Playbook)">Playbook</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase" title="Initial $ risk (entry to stop × size) — enables R">Risk</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase">Tags</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase">Note</th>
                  <th className="px-2 py-2 text-left text-xs font-medium text-gray-400 uppercase" title="The tweet-feed flow line this trade was taken on">Flow</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800/50">
                {trips.map((t) => (
                  <tr key={t.key} className={`hover:bg-gray-800/30 ${lacksSetup(t) ? 'border-l-2 border-amber-500/40' : 'border-l-2 border-transparent'}`}>
                    <td className="px-2 py-1 text-gray-400 text-xs font-mono whitespace-nowrap">
                      {t.closeDate}{t.openDate !== t.closeDate && <div className="text-gray-600">from {t.openDate}</div>}
                    </td>
                    <td className="px-2 py-1 font-medium">
                      {t.symbol}
                      {t.ideaHit && (
                        <span className="ml-1 px-1 rounded bg-amber-500/20 text-amber-300 text-[9px] font-mono uppercase" title={`Idea #${t.ideaHit.id} · ${t.ideaHit.setupName} · scanned ${t.ideaHit.scanDate}`}>idea</span>
                      )}
                      {t.flow && (
                        <span className="ml-1 px-1 rounded bg-sky-500/20 text-sky-300 text-[9px] font-mono uppercase" title={`Taken on a @${t.flow.handle} flow: ${t.flow.ticker} ${t.flow.strike}${t.flow.right} ${t.flow.side} ${fmtPremium(t.flow.premiumUsd)}`}>flow</span>
                      )}
                      <TripContextChips context={t.context} />
                    </td>
                    <td className="px-2 py-1 text-gray-400 text-xs uppercase">{t.assetType}</td>
                    <td className="px-2 py-1 font-mono text-right">{formatNumber(t.quantity)}</td>
                    <td className="px-2 py-1 font-mono text-right text-gray-500">{t.lots}</td>
                    <td className="px-2 py-1 font-mono text-right text-gray-400">{t.daysHeld}</td>
                    <td className={`px-2 py-1 font-mono text-right ${pnlColor(t.pnl)}`}>{formatSignedCurrency(t.pnl)}</td>
                    <td className={`px-2 py-1 font-mono text-right text-xs ${pnlColor(t.pnlPct)}`}>{formatPercent(t.pnlPct, 1)}</td>
                    <td className={`px-2 py-1 font-mono text-right text-xs ${t.rMultiple != null ? pnlColor(t.rMultiple) : 'text-gray-700'}`}>
                      {t.rMultiple != null ? `${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(2)}` : '—'}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap"><AccountTag tag={t.accountTag} /></td>
                    <JournalCells trip={t} onSaved={onSaved} />
                  </tr>
                ))}
                {trips.length === 0 && (
                  <tr><td colSpan={15} className="px-3 py-6 text-center text-gray-500">{untaggedOnly ? 'Every trip has a setup.' : 'No closed trades match.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="text-[11px] text-gray-600 mt-2">
            Risk is the initial dollar risk you planned (entry to stop × size). Enter it and R fills in. Amber rows have no setup in the Playbook
            (a trip whose trades name different setups says so instead, and still counts as untagged): setups and grades are set on the
            trade's Playbook review (open ↗).
          </div>
        </>
      )}
    </div>
  );
}
