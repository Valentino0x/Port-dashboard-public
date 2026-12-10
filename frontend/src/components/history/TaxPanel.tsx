import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  TaxHarvestRow, TaxPrior1256, TaxStrength, TaxSummary, TaxWashLocation, TaxWashMatch, TaxWashResponse, TaxWashRule,
} from '../../types';
import { formatSignedCurrency } from '../../utils/format';
import { pnlColor } from '../../utils/colors';
import AccountTag from '../AccountTag';

/**
 * History → Tax: the tax desk (src/tax/, /api/tax/*). Realized gains by
 * treatment and account, Section 1256 with the §1212(c) carryback sheet,
 * wash sales across every account (the Roth included), and the harvest list.
 * Facts for the owner's CPA, never advice.
 */

const k = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n) >= 10_000 ? `${(Math.abs(n) / 1000).toFixed(1)}k` : Math.round(Math.abs(n)).toLocaleString('en-US')}`;
const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
const signed = (n: number) => (Math.abs(n) < 0.5 ? '—' : formatSignedCurrency(n));
const shortDate = (d: string | null) => (d ? new Date(`${d}T12:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—');

const LOCATION_NAME: Record<TaxWashLocation, string> = {
  'same-account': 'Same acct, identical',
  'same-account-adjust': 'Same acct, other',
  'other-taxable': 'Other taxable',
  roth: 'TS-R Roth',
  '401k': 'SC-4k 401k',
};
const LOCATION_HINT: Record<TaxWashLocation, string> = {
  'same-account': 'identical security, same account: broker-reported on the 1099-B',
  'same-account-adjust': 'same account but not on the 1099-B (a call after a stock loss, a sale under §1091(e), or beyond a closed account\'s statement): you/CPA adjust',
  'other-taxable': 'not on any 1099: you/CPA adjust',
  roth: 'lost for good (Rev. Rul. 2008-5)',
  '401k': 'possibly lost for good (the ruling names IRAs only)',
};
const STRENGTH_HINT: Record<TaxStrength, string> = {
  definite: 'same stock or same option contract',
  likely: 'stock loss, then a call bought or a put sold on it',
  possible: 'option loss, then the stock or another series',
};
const ROW_TONE: Record<TaxWashLocation, string> = {
  'same-account': '',
  'same-account-adjust': '',
  'other-taxable': '',
  roth: 'bg-red-950/40',
  '401k': 'bg-amber-950/30',
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail ?? `HTTP ${res.status}`);
  return res.json();
}

function Section({ title, sub, children, right }: { title: string; sub?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="bg-gray-900/60 border border-gray-800 rounded-lg p-3">
      <div className="flex items-start justify-between gap-3 mb-2 flex-wrap">
        <div>
          <h2 className="text-[11px] font-mono uppercase tracking-[0.15em] text-gray-400">{title}</h2>
          {sub && <div className="text-[11px] text-gray-500 mt-0.5 max-w-4xl">{sub}</div>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

function Tile({ label, value, sub, tone = 'text-gray-100', title }: { label: string; value: ReactNode; sub?: ReactNode; tone?: string; title?: string }) {
  return (
    <div className="rounded-lg px-3 py-2.5 border bg-gray-900 border-gray-800" title={title}>
      <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">{label}</div>
      <div className={`text-lg font-semibold font-mono mt-0.5 ${tone}`}>{value}</div>
      {sub != null && <div className="text-[11px] font-mono mt-1 text-gray-500">{sub}</div>}
    </div>
  );
}

const TH = 'px-2 py-1 font-normal';
const TD = 'px-2 py-1';

function RealizedTable({ s }: { s: TaxSummary }) {
  const taxed = s.realized.filter((r) => r.accountClass === 'taxable');
  const sum = (f: (r: TaxSummary['realized'][number]) => number, rows = taxed) => rows.reduce((a, r) => a + f(r), 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs font-mono">
        <thead className="text-gray-500 uppercase">
          <tr className="border-b border-gray-800">
            <th className={`${TH} text-left`}>Account</th>
            <th className={`${TH} text-left`} title="fills = the dashboard's stored fills, matched FIFO; statement = the broker's gain/loss statement via the trading-analyzer">Source</th>
            <th className={`${TH} text-right`}>Lots</th>
            <th className={`${TH} text-right`}>Short-term</th>
            <th className={`${TH} text-right`}>Long-term</th>
            <th className={`${TH} text-right`} title="Section 1256: futures, options on futures, broad index options (SPX/SPXW/VIX/NDX/RUT…)">§1256</th>
            <th className={`${TH} text-right`}>1256 · 60% LT</th>
            <th className={`${TH} text-right`}>1256 · 40% ST</th>
            <th className={`${TH} text-right`} title="Roth IRA and 401k: realized, not taxed">Untaxed</th>
            <th className={`${TH} text-right`}>Total</th>
            <th className={`${TH} text-left`}>Notes</th>
          </tr>
        </thead>
        <tbody>
          {s.realized.map((r) => (
            <tr key={r.accountTag} className={`border-b border-gray-800/50 ${r.accountClass !== 'taxable' ? 'text-gray-500' : ''}`}>
              <td className={TD}><AccountTag tag={r.accountTag} /> <span className="text-gray-500">{r.label}</span></td>
              <td className={`${TD} text-gray-500`}>{r.source === 'fills' ? 'fills · FIFO' : 'statement'}</td>
              <td className={`${TD} text-right text-gray-400`}>{r.lots.toLocaleString()}</td>
              <td className={`${TD} text-right ${pnlColor(r.st)}`}>{signed(r.st)}</td>
              <td className={`${TD} text-right ${pnlColor(r.lt)}`}>{signed(r.lt)}</td>
              <td className={`${TD} text-right ${pnlColor(r.s1256)}`}>{signed(r.s1256)}</td>
              <td className={`${TD} text-right text-gray-400`}>{signed(r.s1256Lt)}</td>
              <td className={`${TD} text-right text-gray-400`}>{signed(r.s1256St)}</td>
              <td className={`${TD} text-right ${r.untaxed ? pnlColor(r.untaxed) : ''}`}>{r.accountClass !== 'taxable' ? <>{signed(r.untaxed)} <span className="text-gray-600">untaxed</span></> : '—'}</td>
              <td className={`${TD} text-right ${pnlColor(r.total)}`}>{signed(r.total)}</td>
              <td className={`${TD} text-gray-500`}>
                {r.brokerWashAddBack ? <span title="Broker-reported wash-sale add-backs, included in short-term">broker washes +{k(r.brokerWashAddBack)} </span> : null}
                {r.expiredAssumed.lots ? <span title={`Options past expiry with no closing fill: at 0 when out of the money at the underlying's close, at intrinsic when a cash-settled index option was in the money${r.expiredAssumed.unverified ? `; ${r.expiredAssumed.unverified} had no close on file (unverified)` : ''}`}>{r.expiredAssumed.lots} expired {k(r.expiredAssumed.pnl)}{r.expiredAssumed.unverified ? ` (${r.expiredAssumed.unverified} unverified)` : ''} </span> : null}
                {r.exercised.lots ? <span className="text-amber-300" title="Equity options in the money at expiry with no closing fill: exercised or assigned. Left out of realized: the premium belongs in the shares' basis or proceeds. Check the statement.">{r.exercised.lots} exercised? (left out)</span> : null}
              </td>
            </tr>
          ))}
          <tr className="border-t border-gray-700 text-gray-200">
            <td className={TD} colSpan={3}>Taxable accounts</td>
            <td className={`${TD} text-right ${pnlColor(s.taxable.st)}`}>{signed(s.taxable.st)}</td>
            <td className={`${TD} text-right ${pnlColor(s.taxable.lt)}`}>{signed(s.taxable.lt)}</td>
            <td className={`${TD} text-right ${pnlColor(s.taxable.s1256Realized)}`}>{signed(s.taxable.s1256Realized)}</td>
            <td className={`${TD} text-right text-gray-400`}>{signed(sum((r) => r.s1256Lt))}</td>
            <td className={`${TD} text-right text-gray-400`}>{signed(sum((r) => r.s1256St))}</td>
            <td className={`${TD} text-right text-gray-500`}>{signed(s.taxable.untaxed)}</td>
            <td className={`${TD} text-right ${pnlColor(sum((r) => r.total))}`}>{signed(sum((r) => r.total))}</td>
            <td className={`${TD} text-gray-500`}>realized only; open §1256 below</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function PriorYearRow({ year, row, onSaved }: { year: number; row: TaxPrior1256 | undefined; onSaved: () => void }) {
  const [value, setValue] = useState(row ? String(Math.round(row.net)) : '');
  const [cgn, setCgn] = useState(row?.capital_gain_net != null ? String(Math.round(row.capital_gain_net)) : '');
  const [note, setNote] = useState(row?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setValue(row ? String(Math.round(row.net)) : '');
    setCgn(row?.capital_gain_net != null ? String(Math.round(row.capital_gain_net)) : '');
    setNote(row?.note ?? '');
  }, [row]);
  const save = async () => {
    const net = Number(value.replace(/[$,\s]/g, ''));
    if (!Number.isFinite(net) || value.trim() === '') { setErr('a number'); return; }
    const capitalGainNet = cgn.trim() === '' ? null : Number(cgn.replace(/[$,\s]/g, ''));
    if (capitalGainNet != null && !Number.isFinite(capitalGainNet)) { setErr('capital gain net income: a number or empty'); return; }
    setBusy(true); setErr(null);
    try {
      const res = await fetch(`/api/tax/1256/${year}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ net, capitalGainNet, note: note || null }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      onSaved();
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  return (
    <tr className="border-b border-gray-800/50 align-top">
      <td className={TD}>{year}</td>
      <td className={`${TD} text-right`}>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="net 1256"
          className="w-28 bg-gray-950 border border-gray-700 rounded px-1.5 py-0.5 text-right text-gray-100" />
      </td>
      <td className={`${TD} text-right`}>
        <input value={cgn} onChange={(e) => setCgn(e.target.value)} placeholder="Sch D line 16" title="That year's capital gain net income (Schedule D line 16 when a gain; 0 for a loss year): the carryback can't exceed it"
          className="w-28 bg-gray-950 border border-gray-700 rounded px-1.5 py-0.5 text-right text-gray-100" />
      </td>
      <td className={TD}>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="source (Form 6781 line 7)"
          className="w-full min-w-[12rem] bg-gray-950 border border-gray-700 rounded px-1.5 py-0.5 text-gray-300" />
      </td>
      <td className={`${TD} text-gray-500 whitespace-nowrap`}>{row ? row.source : 'not entered'}</td>
      <td className={TD}>
        <button onClick={save} disabled={busy} className="px-2 py-0.5 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-50">{busy ? '…' : 'save'}</button>
        {err && <span className="ml-2 text-red-400">{err}</span>}
      </td>
    </tr>
  );
}

function Sheet1256({ s, onSaved, mfs, setMfs }: { s: TaxSummary; onSaved: () => void; mfs: boolean; setMfs: (v: boolean) => void }) {
  const sh = s.sheet1256;
  const cb = sh.carryback;
  const years = [s.year - 3, s.year - 2, s.year - 1];
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      <div>
        <table className="w-full text-xs font-mono">
          <tbody>
            {sh.realized.map((r) => (
              <tr key={r.accountTag} className="border-b border-gray-800/50">
                <td className={TD}><AccountTag tag={r.accountTag} /> realized</td>
                <td className={`${TD} text-right ${pnlColor(r.pnl)}`}>{signed(r.pnl)}</td>
              </tr>
            ))}
            {sh.open.map((p) => (
              <tr key={`${p.accountTag}|${p.symbol}`} className="border-b border-gray-800/50 text-gray-400">
                <td className={TD}><AccountTag tag={p.accountTag} /> open {p.symbol} × {p.quantity} <span className="text-gray-600">marked today</span></td>
                <td className={`${TD} text-right ${pnlColor(p.openPnl)}`}>{signed(p.openPnl)}</td>
              </tr>
            ))}
            {sh.openTotal === null && (
              <tr><td className={`${TD} text-amber-400`} colSpan={2}>positions unavailable: open futures and index options not marked</td></tr>
            )}
            <tr className="border-t border-gray-700 text-gray-100">
              <td className={TD}>Net §1256 {s.year} (realized + open marked today)</td>
              <td className={`${TD} text-right font-semibold ${pnlColor(sh.net)}`}>{signed(sh.net)}</td>
            </tr>
            <tr className="text-gray-400">
              <td className={TD}>60% long-term / 40% short-term</td>
              <td className={`${TD} text-right`}>{signed(sh.lt)} / {signed(sh.st)}</td>
            </tr>
          </tbody>
        </table>
        <div className="text-[11px] text-gray-500 mt-2">
          Open positions are marked at today's price; the year's figure is their 12/31 settlement (Form 6781, broker's 1099-B boxes 8–11).
        </div>
      </div>
      <div>
        <div className="text-[11px] text-gray-400 mb-1">
          §1212(c) carryback: the lesser of the net §1256 loss less the §1211(b) allowance ({usd(cb.net1256Loss)} − {usd(Math.min(cb.allowance, cb.net1256Loss))} = {usd(cb.prong1256)})
          {' '}and the capital loss carryover without the election ({usd(cb.netCapitalLoss)} − {usd(Math.min(cb.allowance, cb.netCapitalLoss))} = {usd(cb.prongCarryover)}) ={' '}
          <span className="text-gray-100">{usd(cb.available)}</span>, on the base reading (identical washes; the Roth lost, the 401k not). Earliest year first; each year takes up to the lesser of its net §1256 gain and its capital gain net income.
          <label className="ml-2 inline-flex items-center gap-1 text-gray-400 cursor-pointer">
            <input type="checkbox" checked={mfs} onChange={(e) => setMfs(e.target.checked)} /> married filing separately ($1,500)
          </label>
        </div>
        <table className="w-full text-xs font-mono">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className={`${TH} text-left`}>Year</th>
              <th className={`${TH} text-right`} title="Form 6781 line 7">Net §1256</th>
              <th className={`${TH} text-right`} title="Schedule D line 16 when a gain; 0 for a loss year">Cap. gain net</th>
              <th className={`${TH} text-left`}>Note</th>
              <th className={`${TH} text-left`}>Source</th>
              <th className={TH} />
            </tr>
          </thead>
          <tbody>
            {years.map((y) => <PriorYearRow key={y} year={y} row={sh.prior.find((p) => p.year === y)} onSaved={onSaved} />)}
          </tbody>
        </table>
        {!cb.complete && (
          <div className="text-[11px] text-amber-300 mt-2">
            Split by year pending: {cb.missing.join('; ')}. The earliest year comes first, so no year's share can be shown until all three are in.
          </div>
        )}
        <table className="w-full text-xs font-mono mt-2">
          <tbody>
            {cb.steps.map((st) => (
              <tr key={st.year} className="border-b border-gray-800/50">
                <td className={TD}>carried back to {st.year}</td>
                <td className={`${TD} text-right ${st.applied ? 'text-emerald-400' : 'text-gray-500'}`}>{st.applied == null ? 'pending' : st.applied ? usd(st.applied) : '—'}</td>
                <td className={`${TD} text-gray-500`}>{st.room == null ? 'figures not entered' : st.room <= 0 ? 'no room that year' : `room ${usd(st.room)}`}</td>
              </tr>
            ))}
            <tr className="text-gray-300">
              <td className={TD}>carried forward</td>
              <td className={`${TD} text-right`}>{cb.carriedForward == null ? 'pending' : cb.carriedForward ? usd(cb.carriedForward) : '—'}</td>
              <td className={`${TD} text-gray-500`}>elect on Form 6781 box D; the CPA also checks it doesn't create or increase a net operating loss in the earlier year</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Readings({ s }: { s: TaxSummary }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs font-mono">
        <thead className="text-gray-500 uppercase">
          <tr className="border-b border-gray-800">
            <th className={`${TH} text-left`}>Reading</th>
            <th className={`${TH} text-left`} title="Calls bought (or puts sold) on a stock sold at a loss, counted as replacements: §1091(a) names options to acquire">Calls count</th>
            <th className={`${TH} text-left`} title="A loss washed by a 401k purchase counted as lost, like an IRA (Rev. Rul. 2008-5 names IRAs only)">401k counts</th>
            <th className={`${TH} text-right`}>Net capital</th>
            <th className={`${TH} text-right`}>§1212(c) carryback</th>
          </tr>
        </thead>
        <tbody>
          {s.netCapital.readings.map((r) => (
            <tr key={r.key} className={`border-b border-gray-800/50 ${r.key === 'identical' ? 'text-gray-100' : 'text-gray-400'}`}>
              <td className={TD}>{r.label}{r.key === 'identical' ? <span className="text-gray-600"> · base</span> : null}</td>
              <td className={TD}>{r.key === 'before' ? '—' : r.options ? 'yes' : 'no'}</td>
              <td className={TD}>{r.key === 'before' ? '—' : r.with401k ? 'yes' : 'no'}</td>
              <td className={`${TD} text-right ${pnlColor(r.net)}`}>{signed(r.net)}</td>
              <td className={`${TD} text-right`}>{r.carryback ? usd(r.carryback) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-[11px] text-gray-500 mt-1">
        Which washes count is the CPA's call: the swing between these readings is the question to ask, not a figure to file.
      </div>
    </div>
  );
}

const STRENGTHS: TaxStrength[] = ['definite', 'likely', 'possible'];
const LOCATIONS: TaxWashLocation[] = ['same-account', 'same-account-adjust', 'other-taxable', 'roth', '401k'];
const RULES: TaxWashRule[] = ['acquisition', 'sale'];

function WashSection({ s, wash, error }: { s: TaxSummary; wash: TaxWashResponse | null; error: string | null }) {
  const [strengths, setStrengths] = useState<Set<TaxStrength>>(new Set(['definite', 'likely']));
  const [locations, setLocations] = useState<Set<TaxWashLocation>>(new Set(['same-account-adjust', 'other-taxable', 'roth', '401k']));
  const [rules, setRules] = useState<Set<TaxWashRule>>(new Set(['acquisition', 'sale']));
  const [limit, setLimit] = useState(100);
  const toggle = <T,>(set: Set<T>, v: T, put: (s: Set<T>) => void) => { const n = new Set(set); if (n.has(v)) n.delete(v); else n.add(v); put(n); };
  const rows: TaxWashMatch[] = useMemo(
    () => (wash?.matches ?? []).filter((m) => strengths.has(m.strength) && locations.has(m.location) && rules.has(m.rule)),
    [wash, strengths, locations, rules],
  );
  const shown = rows.slice(0, limit);
  const totals = s.wash.totals;
  const cell = (st: TaxStrength, loc: TaxWashLocation, rule: TaxWashRule = 'acquisition') => totals.find((t) => t.strength === st && t.location === loc && t.rule === rule);
  const tiers: { st: TaxStrength; rule: TaxWashRule; label: string; hint: string }[] = [
    ...STRENGTHS.map((st) => ({ st, rule: 'acquisition' as const, label: st, hint: STRENGTH_HINT[st] })),
    { st: 'definite', rule: 'sale', label: '§1091(e)', hint: 'a short-sale loss and a sale of the same stock within 30 days; how it carries is the CPA\'s call (not in the readings)' },
  ];
  const filteredSum = rows.reduce((a, m) => a + m.disallowed, 0);
  const e = s.wash.effect;
  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 mb-3">
        <Tile label="Lost in the Roth" tone={e.permanentRoth ? 'text-red-300' : 'text-gray-100'} value={usd(s.wash.effectDefinite.permanentRoth)}
          sub={`identical; with calls ${usd(e.permanentRoth)}`} title="Rev. Rul. 2008-5: a loss washed by a Roth purchase is lost for good" />
        <Tile label="401k (possibly lost)" tone={e.possibly401k ? 'text-amber-300' : 'text-gray-100'} value={usd(s.wash.effectDefinite.possibly401k)}
          sub={`with calls ${usd(e.possibly401k)}; a separate reading`} />
        <Tile label="Deferred to next year" value={usd(e.deferred)} sub="replacement still held (12/31)" />
        <Tile label="Year's add-back" value={usd(s.wash.effectDefinite.total)} sub={`Roth + deferred, identical; with calls ${usd(e.total)}`} />
      </div>
      <div className="overflow-x-auto mb-3">
        <table className="w-full text-xs font-mono">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className={`${TH} text-left`}>Disallowed (gross, 1099-B box 1g style)</th>
              {LOCATIONS.map((l) => <th key={l} className={`${TH} text-right`} title={LOCATION_HINT[l]}>{LOCATION_NAME[l]}</th>)}
            </tr>
          </thead>
          <tbody>
            {tiers.map(({ st, rule, label, hint }) => (
              <tr key={`${st}|${rule}`} className="border-b border-gray-800/50">
                <td className={TD} title={hint}>{label} <span className="text-gray-600">{hint}</span></td>
                {LOCATIONS.map((l) => {
                  const c = cell(st, l, rule);
                  const tone = !c ? 'text-gray-600' : l === 'roth' ? 'text-red-300' : l === '401k' ? 'text-amber-300' : 'text-gray-200';
                  return (
                    <td key={l} className={`${TD} text-right ${tone}`} title={c ? `${c.matches} matches on ${c.losses} losing sales, ${Math.round(c.shares).toLocaleString()} sh-eq; deferred ${usd(c.deferred)}` : ''}>
                      {c ? usd(c.disallowed) : '—'}
                      {c && <span className="text-gray-600"> · {c.losses}</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-[11px] text-gray-500 mt-1">
          Same account, identical: the broker re-washes a loss each time it repeats, so the gross is large; inside the year it nets out unless the last replacement is held at 12/31.
          Losses draw on one pool of purchases in every account, earliest first, share for share (an option = 100 shares). Convention (the CPA's call): a purchase made before the sale counts only for shares still held at the sale.
          Closed accounts: the broker's own washes (statement WS_Adj legs) come off first and are never washed again.
        </div>
      </div>

      <div className="flex items-center gap-3 flex-wrap text-[11px] font-mono mb-2">
        <span className="text-gray-500">strength</span>
        {STRENGTHS.map((st) => (
          <label key={st} className="flex items-center gap-1 text-gray-300 cursor-pointer">
            <input type="checkbox" checked={strengths.has(st)} onChange={() => toggle(strengths, st, setStrengths)} /> {st}
          </label>
        ))}
        <span className="text-gray-500 ml-3">rule</span>
        {RULES.map((r) => (
          <label key={r} className="flex items-center gap-1 text-gray-300 cursor-pointer">
            <input type="checkbox" checked={rules.has(r)} onChange={() => toggle(rules, r, setRules)} /> {r === 'sale' ? '§1091(e) sale' : 'purchase'}
          </label>
        ))}
        <span className="text-gray-500 ml-3">where</span>
        {LOCATIONS.map((l) => (
          <label key={l} className="flex items-center gap-1 text-gray-300 cursor-pointer">
            <input type="checkbox" checked={locations.has(l)} onChange={() => toggle(locations, l, setLocations)} /> {LOCATION_NAME[l]}
          </label>
        ))}
        <span className="ml-auto text-gray-400">{rows.length.toLocaleString()} matches · {usd(filteredSum)}</span>
      </div>
      {error && <div className="text-xs text-red-400 mb-2">{error}</div>}
      <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
        <table className="w-full text-xs font-mono">
          <thead className="text-gray-500 uppercase sticky top-0 bg-gray-900">
            <tr className="border-b border-gray-800">
              <th className={`${TH} text-left`}>Sold</th>
              <th className={`${TH} text-left`}>Loss</th>
              <th className={`${TH} text-right`}>Lot loss</th>
              <th className={`${TH} text-left`}>Replacement</th>
              <th className={`${TH} text-right`}>Days</th>
              <th className={`${TH} text-right`}>Sh-eq</th>
              <th className={`${TH} text-right`}>Disallowed</th>
              <th className={`${TH} text-left`}>Strength</th>
              <th className={`${TH} text-left`}>Where</th>
              <th className={`${TH} text-right`} title="Basis carried onto shares still held at year end">Deferred</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((m, i) => (
              <tr key={`${m.lossId}|${m.acqId}|${i}`} className={`border-b border-gray-800/50 ${ROW_TONE[m.location]}`}>
                <td className={`${TD} whitespace-nowrap`}>{shortDate(m.saleDate)}</td>
                <td className={`${TD} whitespace-nowrap`}><AccountTag tag={m.lossAccountTag} /> {m.lossSide === 'short' ? 'short ' : ''}{m.lossSymbol}</td>
                <td className={`${TD} text-right text-red-400`}>{usd(m.lossPnl)}</td>
                <td className={`${TD} whitespace-nowrap`}><AccountTag tag={m.acqAccountTag} /> {m.rule === 'sale' ? 'sold' : m.acqSide === 'sell' ? 'shorted' : 'bought'} {m.acqSymbol} {shortDate(m.acqDate)}</td>
                <td className={`${TD} text-right text-gray-500`}>{m.offsetDays > 0 ? `+${m.offsetDays}` : m.offsetDays}</td>
                <td className={`${TD} text-right text-gray-400`}>{Math.round(m.shares).toLocaleString()}</td>
                <td className={`${TD} text-right ${m.location === 'roth' ? 'text-red-300' : m.location === '401k' ? 'text-amber-300' : 'text-gray-200'}`}>{usd(m.disallowed)}</td>
                <td className={`${TD} text-gray-400`}>{m.rule === 'sale' ? '§1091(e)' : m.strength}</td>
                <td className={`${TD} text-gray-400`} title={m.who}>{LOCATION_NAME[m.location]}</td>
                <td className={`${TD} text-right text-gray-400`}>{m.deferred > 0.5 ? usd(m.deferred) : '—'}</td>
              </tr>
            ))}
            {!shown.length && <tr><td className={`${TD} text-gray-500`} colSpan={10}>{wash ? 'No matches for these filters.' : 'Loading…'}</td></tr>}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length && (
        <button onClick={() => setLimit((n) => n + 200)} className="mt-2 text-[11px] font-mono text-gray-400 hover:text-gray-200">show more ({(rows.length - shown.length).toLocaleString()} left)</button>
      )}
    </>
  );
}

function HarvestTable({ rows, error }: { rows: TaxHarvestRow[] | null; error: string | null }) {
  if (error) return <div className="text-xs text-amber-400">{error}</div>;
  if (!rows) return <div className="text-xs text-gray-500">Loading…</div>;
  if (!rows.length) return <div className="text-xs text-gray-500">No open losses in the taxable accounts (stocks and equity options).</div>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs font-mono">
        <thead className="text-gray-500 uppercase">
          <tr className="border-b border-gray-800">
            <th className={`${TH} text-left`}>Position</th>
            <th className={`${TH} text-right`}>Qty</th>
            <th className={`${TH} text-right`}>Open loss</th>
            <th className={`${TH} text-left`}>Held since</th>
            <th className={`${TH} text-left`} title="Purchases in the last 30 days, any account, held or since sold: a sale now would be washed by them">Buys in the last 30 days</th>
            <th className={`${TH} text-left`} title="Clear of every purchase in the window, held or not (§1091(a) has no held-at-sale condition)">First clean sale</th>
            <th className={`${TH} text-left`} title="The desk's convention: only purchases still held count. A judgment call for the CPA, not the statute's text">If only held buys count</th>
            <th className={`${TH} text-left`} title="After that sale, no buy of it (or a call on it) in ANY account, the Roth included, until">Don't rebuy anywhere until</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.accountTag}|${r.symbol}`} className={`border-b border-gray-800/50 ${r.permanentRisk ? 'bg-red-950/30' : ''}`}>
              <td className={`${TD} whitespace-nowrap`}><AccountTag tag={r.accountTag} /> {r.symbol}</td>
              <td className={`${TD} text-right text-gray-400`}>{r.quantity.toLocaleString()}</td>
              <td className={`${TD} text-right text-red-400`}>{usd(r.openPnl)}</td>
              <td className={`${TD} text-gray-400`}>{shortDate(r.acquired)}{r.term ? ` · ${r.term}` : ''}</td>
              <td className={`${TD} text-gray-400`}>
                {r.replacements.length
                  ? r.replacements.slice(0, 4).map((x, i) => (
                    <span key={i} className={`mr-2 ${x.accountTag === 'TS-R' || x.accountTag === 'SC-4k' ? 'text-red-300' : ''}`}>
                      {x.accountTag} {x.symbol} {shortDate(x.date)} ({Math.round(x.shares).toLocaleString()} sh-eq{x.strength === 'likely' ? ', option' : ''}{x.held < x.shares - 1e-9 ? (x.held > 0 ? `, ${Math.round(x.held).toLocaleString()} held` : ', sold') : ''})
                    </span>
                  ))
                  : <span className="text-gray-600">none</span>}
              </td>
              <td className={`${TD} whitespace-nowrap ${r.replacements.length ? 'text-amber-300' : 'text-emerald-400'}`}>{shortDate(r.firstCleanSale)}</td>
              <td className={`${TD} whitespace-nowrap text-gray-500`}>{r.firstCleanSaleHeldOnly !== r.firstCleanSale ? shortDate(r.firstCleanSaleHeldOnly) : '—'}</td>
              <td className={`${TD} whitespace-nowrap text-gray-300`}>{shortDate(r.noRebuyUntil)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-[11px] text-gray-500 mt-1">
        The first clean sale counts every purchase in the window, held or since sold: §1091(a) has no held-at-sale condition, so selling the replacement doesn't clear it.
        The next column is the desk's matching convention (only shares still held at the sale count): a judgment call for the CPA. Red rows: a Roth or 401k buy is in the window, where a washed loss is lost for good.
      </div>
    </div>
  );
}

function Reconcile({ s }: { s: TaxSummary }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs font-mono">
      <div>
        <div className="text-[11px] text-gray-400 mb-1">FIFO (tax lots, as the brokers match) vs the dashboard's LIFO trades, all stored fills</div>
        <table className="w-full">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className={`${TH} text-left`}>Account</th>
              <th className={`${TH} text-right`}>FIFO</th>
              <th className={`${TH} text-right`}>LIFO</th>
              <th className={`${TH} text-right`} title="Contracts with no open lots left: the two must agree">Flat: diff</th>
              <th className={`${TH} text-right`}>Open</th>
              <th className={`${TH} text-left`}>Differences</th>
            </tr>
          </thead>
          <tbody>
            {s.compare.map((c) => (
              <tr key={c.accountTag} className="border-b border-gray-800/50">
                <td className={TD}><AccountTag tag={c.accountTag} /></td>
                <td className={`${TD} text-right ${pnlColor(c.fifo)}`}>{signed(c.fifo)}</td>
                <td className={`${TD} text-right ${pnlColor(c.lifo)}`}>{signed(c.lifo)}</td>
                <td className={`${TD} text-right ${Math.abs(c.flat.diff) > 1 ? 'text-amber-300' : 'text-gray-500'}`}>{Math.abs(c.flat.diff) > 1 ? signed(c.flat.diff) : '0'} <span className="text-gray-600">/{c.flat.contracts}</span></td>
                <td className={`${TD} text-right text-gray-400`}>{c.openContracts}</td>
                <td className={`${TD} text-gray-500`}>
                  {c.differences.slice(0, 3).map((d) => `${d.symbol} ${signed(d.diff)}`).join(' · ')}
                  {c.expiredAssumed.lots ? ` · ${c.expiredAssumed.lots} expired (FIFO only) ${k(c.expiredAssumed.pnl)}` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <div className="text-[11px] text-gray-400 mb-1">Brokers' own wash-sale add-backs (statements) vs this desk's identical same-account matches. Live accounts: matched from the fills. Closed accounts: the broker's are taken as reported, and the desk column is what it finds beyond them.</div>
        <table className="w-full">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className={`${TH} text-left`}>Account</th>
              <th className={`${TH} text-right`}>Broker</th>
              <th className={`${TH} text-left`}>through</th>
              <th className={`${TH} text-right`}>Desk, same dates</th>
              <th className={`${TH} text-right`} title="§1091(e) (a short-sale loss and a sale of the stock), same dates: whether the broker counts these is open">+ §1091(e)</th>
              <th className={`${TH} text-right`}>Desk, year</th>
            </tr>
          </thead>
          <tbody>
            {s.reconcile.brokerWash.map((r) => (
              <tr key={r.accountTag} className="border-b border-gray-800/50">
                <td className={TD}><AccountTag tag={r.accountTag} /> <span className="text-gray-600">{r.source === 'statement' ? 'statement' : 'fills'}</span></td>
                <td className={`${TD} text-right`}>{usd(r.broker)}</td>
                <td className={`${TD} text-gray-500`}>{r.brokerThrough ? shortDate(r.brokerThrough) : '—'}</td>
                <td className={`${TD} text-right`}>{r.brokerThrough ? usd(r.deskThrough) : '—'}{r.source === 'statement' ? <span className="text-gray-600"> extra</span> : null}</td>
                <td className={`${TD} text-right text-gray-400`}>{r.brokerThrough && r.deskSaleThrough ? usd(r.deskSaleThrough) : '—'}</td>
                <td className={`${TD} text-right text-gray-400`}>{usd(r.desk)}{r.deskSale ? <span className="text-gray-600"> + {usd(r.deskSale)} §1091(e)</span> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {s.unmatchedCloses.length > 0 && (
          <div className="text-[11px] text-gray-500 mt-2">
            Closes with no stored open (opened before the fills begin; no basis, left out): {s.unmatchedCloses.map((u) => `${u.accountTag} ${u.count}`).join(', ')}.
          </div>
        )}
      </div>
    </div>
  );
}

export default function TaxPanel() {
  const thisYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date()));
  const [year, setYear] = useState(thisYear);
  const [summary, setSummary] = useState<TaxSummary | null>(null);
  const [wash, setWash] = useState<TaxWashResponse | null>(null);
  const [harvest, setHarvest] = useState<TaxHarvestRow[] | null>(null);
  const [err, setErr] = useState<{ summary?: string; wash?: string; harvest?: string }>({});
  const [loading, setLoading] = useState(false);
  const [mfs, setMfs] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    const q = `year=${year}${mfs ? '&mfs=1' : ''}`;
    Promise.all([
      getJson<TaxSummary>(`/api/tax/summary?${q}`).then((s) => { setSummary(s); setErr((e) => ({ ...e, summary: undefined })); })
        .catch((e) => setErr((x) => ({ ...x, summary: String(e) }))),
      getJson<TaxWashResponse>(`/api/tax/wash?${q}&limit=5000`).then((w) => { setWash(w); setErr((e) => ({ ...e, wash: undefined })); })
        .catch((e) => setErr((x) => ({ ...x, wash: String(e) }))),
      year === thisYear
        ? getJson<{ rows: TaxHarvestRow[] }>('/api/tax/harvest').then((h) => { setHarvest(h.rows); setErr((e) => ({ ...e, harvest: undefined })); })
          .catch((e) => setErr((x) => ({ ...x, harvest: `positions unavailable: ${String(e)}` })))
        : Promise.resolve(setHarvest([])),
    ]).finally(() => setLoading(false));
  }, [year, thisYear, mfs]);

  useEffect(() => { load(); }, [load]);

  const s = summary;
  return (
    <div className="p-6 max-w-[1400px] mx-auto text-gray-100 space-y-4">
      <div className="rounded-lg border border-amber-500/60 bg-amber-950/30 px-3 py-2 text-xs font-mono text-amber-200">
        Not tax advice — facts for your CPA; reconcile to your 1099-Bs.
        <span className="text-amber-200/70"> Live accounts from the stored fills matched FIFO; closed accounts from the brokers' statements. Wash sales across every account, the Roth and 401k included.</span>
      </div>

      <div className="flex items-end justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-base font-mono uppercase tracking-[0.2em] text-gray-200">Tax desk · {year}</h1>
          <p className="text-xs text-gray-500 mt-1">{s ? `as of ${s.asOf}` : ''}</p>
        </div>
        <div className="flex items-center gap-2 text-xs font-mono">
          <select value={year} onChange={(e) => setYear(Number(e.target.value))} className="bg-gray-900 border border-gray-700 rounded px-2 py-1 text-gray-200">
            {[thisYear, thisYear - 1].map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
          <button onClick={load} disabled={loading} className="px-3 py-1 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-50">{loading ? 'loading…' : 'refresh'}</button>
        </div>
      </div>

      {err.summary && <div className="text-xs text-red-400 font-mono">Tax summary failed: {err.summary}</div>}

      {s && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
            <Tile label="Short-term" value={signed(s.taxable.st)} tone={pnlColor(s.taxable.st)} sub="taxable accounts, realized" />
            <Tile label="Long-term" value={signed(s.taxable.lt)} tone={pnlColor(s.taxable.lt)} />
            <Tile label="§1256 (60/40)" value={signed(s.taxable.s1256)} tone={pnlColor(s.taxable.s1256)}
              sub={s.taxable.s1256Open == null ? 'open positions not marked' : `incl. open ${signed(s.taxable.s1256Open)}`} />
            <Tile label="Wash add-back" value={usd(s.wash.effectDefinite.total)} sub="lost in the Roth + deferred; identical"
              title="Identical replacements: losses lost in the Roth plus losses deferred on replacements held at year end. The 401k and calls bought are separate readings (Section 1256 → readings)" />
            <Tile label="Net capital" value={signed(s.netCapital.definite)} tone={pnlColor(s.netCapital.definite)}
              sub={`base reading · range ${signed(Math.min(...s.netCapital.readings.map((r) => r.net)))} to ${signed(Math.max(...s.netCapital.readings.map((r) => r.net)))}`}
              title="ST + LT + §1256 + identical washes (the Roth lost, the 401k not). The readings table shows the others: a CPA question, not one figure" />
            <Tile label="Roth / 401k" value={signed(s.taxable.untaxed)} tone="text-gray-400" sub="realized, untaxed" />
          </div>

          <Section title="Realized by treatment and account" sub="Short- and long-term by ET dates; short sales are short-term; Section 1256 split 60/40 whatever the holding period.">
            <RealizedTable s={s} />
          </Section>

          <Section title="Section 1256 and the carryback sheet" sub="Futures, options on futures and broad-based index options, marked to market at year end. Prior years: 2025's §1256 from the trading-analyzer (SC-F futures realized, fees in; index options and the 12/31 mark left out, so prefer the 1099-B's box 11); enter each year's Form 6781 line 7 and Schedule D line 16.">
            <Sheet1256 s={s} onSaved={load} mfs={mfs} setMfs={setMfs} />
          </Section>

          <Section title="Net capital: readings" sub="The year's taxable net (short-term + long-term + §1256) by which wash sales count. Two judgment calls, each in or out: calls bought on a stock sold at a loss, and the 401k.">
            <Readings s={s} />
          </Section>

          <Section title="Wash sales" sub="A loss in a taxable account, and substantially identical stock bought within 30 days before or after the sale in any account. Only identical replacements in the same account are on the broker's 1099-B; the others are not.">
            <WashSection s={s} wash={wash} error={err.wash ?? null} />
          </Section>

          {year === thisYear && (
            <Section title="Harvest list" sub="Open losses in the taxable accounts (stocks and equity options): the first day a sale isn't washed by recent buys, and how long to stay out of the name in every account after it.">
              <HarvestTable rows={harvest} error={err.harvest ?? null} />
            </Section>
          )}

          <Section title="Reconciliation">
            <Reconcile s={s} />
            {s.notes.length > 0 && (
              <ul className="mt-3 text-[11px] text-gray-500 list-disc pl-4 space-y-0.5">
                {s.notes.map((n, i) => <li key={i}>{n}</li>)}
              </ul>
            )}
          </Section>
        </>
      )}
    </div>
  );
}
