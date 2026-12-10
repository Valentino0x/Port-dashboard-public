/**
 * Alert rules: which posts become dashboard alerts and phone pushes. One row
 * per rule with its kind, value, source scope, push and enabled toggles; an
 * add form whose value field follows the kind. The relay banner says whether
 * a push can reach the phone at all (ALERT_WEBHOOK_URL + ALERT_WEBHOOK_KINDS).
 */
import { useCallback, useEffect, useState } from 'react';
import { createRule, deleteRule, fetchRules, updateRule, type RuleKind, type RuleRow, type RulesResponse, type SourceHealth } from './api';
import { fmtPremium } from './format';
import { CARD, LABEL } from './tables';

const INPUT = 'bg-gray-950 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-gray-100 focus:outline-none focus:border-sky-500';
const BTN = 'text-xs font-mono px-2 py-1 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-40';
const BTN_DANGER = 'text-xs font-mono px-2 py-1 rounded bg-red-500/20 text-red-200 hover:bg-red-500/30 disabled:opacity-40';
const TH = 'py-1.5 pr-3 whitespace-nowrap';

const NEEDS_VALUE: Record<RuleKind, 'premium' | 'ticker' | 'text' | null> = {
  watchlist: null, positions: null, min_premium: 'premium', ticker: 'ticker', keyword: 'text', source_all: null, confirmed: null,
};

function describeValue(r: RuleRow): string {
  if (r.kind === 'min_premium') return `≥ ${fmtPremium(Number(r.value))}`;
  if (r.kind === 'ticker') return `$${r.value}`;
  if (r.kind === 'keyword') return `"${r.value}"`;
  return '—';
}

function Toggle({ on, label, onChange, disabled }: { on: boolean; label: string; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded border ${on ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300' : 'border-gray-700 text-gray-500'} disabled:opacity-40`}
      title={`${label}: ${on ? 'on' : 'off'}`}
    >
      {label} {on ? 'on' : 'off'}
    </button>
  );
}

export default function RulesEditor({ sources }: { sources: SourceHealth[] }) {
  const [data, setData] = useState<RulesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<RuleKind>('ticker');
  const [value, setValue] = useState('');
  const [sourceId, setSourceId] = useState<string>('');
  const [push, setPush] = useState(true);
  const [name, setName] = useState('');

  const load = useCallback(async () => {
    try { setData(await fetchRules()); setError(null); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); await load(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  };

  const add = () => run(async () => {
    await createRule({
      kind,
      value: NEEDS_VALUE[kind] ? value : null,
      source_id: sourceId ? Number(sourceId) : null,
      push,
      name: name.trim() || undefined,
    });
    setValue(''); setName('');
  });

  const sourceName = (id: number | null) => (id === null ? 'all sources' : `@${sources.find((s) => s.id === id)?.handle ?? id}`);
  const valueKind = NEEDS_VALUE[kind];

  return (
    <div className="space-y-4">
      {data && (
        <div className={`text-xs font-mono px-3 py-2 rounded border ${data.relayed && data.relayConfigured ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200' : 'border-amber-500/40 bg-amber-950/40 text-amber-200'}`}>
          {data.relayConfigured
            ? data.relayed
              ? 'Pushes reach the phone: ALERT_WEBHOOK_URL is set and the tweet-feed kind is relayed.'
              : 'ALERT_WEBHOOK_URL is set but ALERT_WEBHOOK_KINDS does not include tweet-feed — alerts stay in-app until it does (then restart the backend).'
            : 'No ALERT_WEBHOOK_URL: alerts show in the dashboard only.'}
        </div>
      )}

      <div className={`${CARD} p-3`}>
        <div className={`${LABEL} mb-2`}>Add a rule</div>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <label className="text-[10px] font-mono uppercase text-gray-500">Kind<br />
            <select className={INPUT} value={kind} onChange={(e) => setKind(e.target.value as RuleKind)}>
              {(data?.kinds ?? []).map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          {valueKind && (
            <label className="text-[10px] font-mono uppercase text-gray-500">{valueKind === 'premium' ? 'Min premium ($)' : valueKind === 'ticker' ? 'Ticker' : 'Keyword'}<br />
              <input className={`${INPUT} w-40`} value={value} onChange={(e) => setValue(valueKind === 'ticker' ? e.target.value.toUpperCase() : e.target.value)} placeholder={valueKind === 'premium' ? '1000000' : valueKind === 'ticker' ? 'AMZN' : 'text'} />
            </label>
          )}
          <label className="text-[10px] font-mono uppercase text-gray-500">Source<br />
            <select className={INPUT} value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
              <option value="">{kind === 'source_all' ? 'pick a source…' : 'all sources'}</option>
              {sources.map((s) => <option key={s.id} value={s.id}>@{s.handle}</option>)}
            </select>
          </label>
          <label className="text-[10px] font-mono uppercase text-gray-500">Name<br /><input className={`${INPUT} w-40`} value={name} onChange={(e) => setName(e.target.value)} placeholder="optional" /></label>
          <label className="flex items-center gap-1 text-[11px] font-mono text-gray-300 pb-1"><input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} /> push to phone</label>
          <button type="submit" className={`${BTN} bg-sky-500/20 text-sky-200 border-sky-500/40 hover:bg-sky-500/30`} disabled={busy || (valueKind !== null && !value.trim()) || (kind === 'source_all' && !sourceId)}>Add</button>
        </form>
        {data && <div className="mt-2 text-[11px] font-mono text-gray-500">{kind}: {data.help[kind]}.</div>}
        {error && <div className="mt-2 text-xs font-mono text-red-300">{error}</div>}
      </div>

      <div className={`${CARD} p-3`}>
        <div className={`${LABEL} mb-2`}>Rules</div>
        {data && data.rules.length === 0 && <div className="text-sm font-mono text-gray-500">No rules. Nothing pushes until you add one.</div>}
        {data && data.rules.length > 0 && (
          <table className="w-full text-sm font-mono">
            <thead>
              <tr className="text-left text-xs text-gray-500 uppercase">
                <th className={TH}>Name</th>
                <th className={TH}>Kind</th>
                <th className={TH}>Value</th>
                <th className={TH}>Scope</th>
                <th className={TH}>Push</th>
                <th className={TH}>Enabled</th>
                <th className={TH}></th>
              </tr>
            </thead>
            <tbody>
              {data.rules.map((r) => (
                <tr key={r.id} className={`border-t border-gray-800/70 ${r.enabled ? '' : 'opacity-60'}`}>
                  <td className="py-1.5 pr-3 text-gray-100">{r.name}</td>
                  <td className="py-1.5 pr-3 text-gray-400" title={data.help[r.kind]}>{r.kind}</td>
                  <td className="py-1.5 pr-3 text-gray-300">{describeValue(r)}</td>
                  <td className="py-1.5 pr-3 text-gray-400">{sourceName(r.source_id)}</td>
                  <td className="py-1.5 pr-3"><Toggle on={r.push === 1} label="push" disabled={busy} onChange={(v) => void run(() => updateRule(r.id, { push: v }))} /></td>
                  <td className="py-1.5 pr-3"><Toggle on={r.enabled === 1} label="enabled" disabled={busy} onChange={(v) => void run(() => updateRule(r.id, { enabled: v }))} /></td>
                  <td className="py-1.5 pr-3 text-right">
                    <button type="button" className={BTN_DANGER} disabled={busy} onClick={() => { if (window.confirm(`Delete rule "${r.name}"?`)) void run(() => deleteRule(r.id)); }}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
