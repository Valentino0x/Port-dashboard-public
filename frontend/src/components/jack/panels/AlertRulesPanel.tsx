/**
 * Formula alert rules: any screener formula over any list, evaluated after
 * every quote poll while the market is open, delivered as dashboard alerts
 * (toast, browser notification, ALERT_WEBHOOK_URL push).
 *
 * Edge-triggered: a rule arms on its first pass (what already matches never
 * alerts), then a symbol alerts when it NEWLY matches — once per rule per
 * day. Below the rules: price alerts set from the chart (all symbols), then
 * the latest rule, price and filing alerts.
 */
import { useState } from 'react';
import { jackApi, jackPost, type AlertRule, type DashboardAlert, type FilterResult, type ListInfo } from '../api';
import { priceAlertsChanged, useDebounced, usePoll, usePriceAlerts, refreshJack } from '../hooks';
import { DASH, fmtPct, fmtPrice } from '../format';
import type { PanelProps } from './types';

const input = 'bg-black border border-zinc-700 text-zinc-100 text-[11.5px] h-[22px] px-1.5 rounded-sm focus:outline-none focus:border-zinc-500';
const SEV_COLOR: Record<string, string> = { info: 'text-sky-300', warn: 'text-amber-300', critical: 'text-red-400' };

const ago = (iso: string | null) => {
  if (!iso) return 'never';
  const t = Date.parse(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

async function send(path: string, method: 'PUT' | 'DELETE', body?: unknown) {
  return jackApi(path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
}

function NewRule({ lists, onDone }: { lists: ListInfo[]; onDone: () => void }) {
  const [name, setName] = useState('');
  const [list, setList] = useState('tracked');
  const [severity, setSeverity] = useState('warn');
  const [formula, setFormula] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const deb = useDebounced(formula.trim(), 400);
  const check = usePoll<FilterResult>(deb ? `rulecheck:${list}:${deb}` : null, () => jackPost<FilterResult>('/filter', { formula: deb, list }), 0);
  const ok = check.data?.ok === true;

  const save = async () => {
    setErr(null);
    try {
      await jackPost('/alert-rules', { name: name || formula.slice(0, 40), formula, list, severity });
      setName(''); setFormula(''); onDone();
    } catch (e) { setErr((e as Error).message); }
  };

  return (
    <div className="px-1.5 py-1.5 border-b border-zinc-900 space-y-1">
      <div className="flex gap-1">
        <input className={`${input} w-[120px]`} placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
        <select className={input} value={list} onChange={(e) => setList(e.target.value)} title="Which symbols the rule watches">
          {lists.map((l) => <option key={l.id} value={l.id}>{l.label} ({l.count})</option>)}
        </select>
        <select className={input} value={severity} onChange={(e) => setSeverity(e.target.value)}>
          <option value="info">info</option><option value="warn">warn</option><option value="critical">critical</option>
        </select>
      </div>
      <input
        className={`${input} w-full font-mono`}
        placeholder='formula, e.g.  rvol > 2 and chg1d > 3   ·   cross_above(close, sma(close, 50))   ·   setup("doji:trigger")'
        value={formula}
        onChange={(e) => setFormula(e.target.value)}
        spellCheck={false}
      />
      <div className="flex items-center gap-2 text-[11px]">
        {deb && check.data && !check.data.ok && <span className="text-red-300">{check.data.error}</span>}
        {deb && ok && check.data?.ok && (
          <span className="text-zinc-400">valid · {check.data.count} match now <span className="text-zinc-600">(those won't alert — only names that newly match will)</span></span>
        )}
        <button disabled={!ok} onClick={() => { void save(); }} className={`ml-auto h-[20px] px-2 rounded-sm border ${ok ? 'border-emerald-600 text-emerald-300 hover:bg-emerald-900/30' : 'border-zinc-800 text-zinc-600'}`}>add rule</button>
      </div>
      {err && <div className="text-[11px] text-red-300">{err}</div>}
    </div>
  );
}

export default function AlertRulesPanel({ publish }: PanelProps) {
  const rules = usePoll<AlertRule[]>('alert-rules', () => jackApi<AlertRule[]>('/alert-rules'), 30_000);
  const lists = usePoll<ListInfo[]>('lists', () => jackApi<ListInfo[]>('/lists'), 120_000);
  const recent = usePoll<DashboardAlert[]>('rule-alerts', async () => {
    const res = await fetch('/api/alerts?limit=150');
    const all = (await res.json()) as DashboardAlert[];
    return all.filter((a) => a.kind === 'jack-rule' || a.kind === 'filing' || a.kind === 'price-alert').slice(0, 25);
  }, 30_000);
  const prices = usePriceAlerts(undefined);
  const [adding, setAdding] = useState(false);
  const reload = () => { rules.refresh(); refreshJack(); };

  return (
    <div className="h-full min-h-0 overflow-auto text-[12px] leading-[16px]">
      <div className="px-1.5 py-1 flex items-center gap-2 border-b border-zinc-900 text-[10.5px] text-zinc-500">
        <span>edge-triggered: alerts when a name newly matches · once per rule per day · runs while the market is open, window or not</span>
        <button className="ml-auto text-sky-300 hover:text-sky-200 whitespace-nowrap" onClick={() => setAdding((v) => !v)}>{adding ? 'close' : '+ new rule'}</button>
      </div>
      {adding && <NewRule lists={lists.data ?? []} onDone={() => { setAdding(false); reload(); }} />}

      {(rules.data ?? []).length === 0 && !adding && (
        <div className="p-2 text-zinc-500">no rules yet — e.g. <span className="font-mono text-zinc-400">rvol &gt; 2 and chg1d &gt; 3</span> over Positions, or <span className="font-mono text-zinc-400">setup("doji:trigger")</span> over Tracked</div>
      )}
      {(rules.data ?? []).map((r) => (
        <div key={r.id} className={`px-1.5 py-1 border-b border-zinc-900 ${r.enabled ? '' : 'opacity-50'}`}>
          <div className="flex items-baseline gap-2">
            <span className="text-zinc-100 font-semibold">{r.name}</span>
            <span className={`text-[10.5px] ${SEV_COLOR[r.severity]}`}>{r.severity}</span>
            <span className="text-[10.5px] text-zinc-500">{r.list}</span>
            <span className="ml-auto flex gap-2 text-[11px]">
              <button className="text-zinc-400 hover:text-zinc-100" onClick={() => { void send(`/alert-rules/${r.id}`, 'PUT', { enabled: !r.enabled }).then(reload); }}>{r.enabled ? 'pause' : 'enable'}</button>
              <button className="text-red-400/80 hover:text-red-300" onClick={() => { if (confirm(`Delete rule "${r.name}"?`)) void send(`/alert-rules/${r.id}`, 'DELETE').then(reload); }}>delete</button>
            </span>
          </div>
          <div className="font-mono text-[11px] text-zinc-300 break-all">{r.formula}</div>
          <div className="text-[10.5px] text-zinc-500">
            {r.status?.error ? <span className="text-red-300">error: {r.status.error}</span>
              : !r.enabled ? 'paused'
              : r.status ? <>{r.status.armed ? 'armed' : 'arming'} · {r.status.matches} matching now</>
              : 'waits for the next quote poll (market hours)'}
            {' · '}fired {r.fireCount}× · last {ago(r.lastFiredAt)}
          </div>
        </div>
      ))}

      <div className="px-1.5 pt-2 pb-0.5 text-[10px] tracking-[0.15em] text-zinc-500">PRICE ALERTS</div>
      {(prices.data ?? []).length === 0 && <div className="px-1.5 pb-1 text-zinc-600">none — pick <span className="text-zinc-400">alert</span> in a chart's toolbar, then click a price</div>}
      {(prices.data ?? []).map((p) => (
        <div key={p.id} className={`px-1.5 py-[2px] flex items-baseline gap-2 font-mono text-[11.5px] cursor-pointer hover:bg-zinc-800/50 ${p.status === 'active' ? '' : 'opacity-50'}`} onMouseDown={() => publish(p.symbol)}>
          <span className="text-zinc-100 font-semibold w-[52px]">{p.symbol}</span>
          <span className={p.status === 'active' ? 'text-orange-300' : 'text-zinc-500'}>{p.direction === 'above' ? '▲' : '▼'} {fmtPrice(p.price)}</span>
          <span className="text-zinc-500">{p.status === 'active' ? (p.last ? `${fmtPct((p.price / p.last - 1) * 100, 1)} away` : DASH) : `hit ${ago(p.triggeredAt)} @ ${fmtPrice(p.triggerPrice)}`}</span>
          <button className="ml-auto text-zinc-500 hover:text-red-300" title="Delete this alert" onMouseDown={(e) => e.stopPropagation()} onClick={() => { void send(`/price-alerts/${p.id}`, 'DELETE').then(priceAlertsChanged); }}>×</button>
        </div>
      ))}

      <div className="px-1.5 pt-2 pb-0.5 text-[10px] tracking-[0.15em] text-zinc-500">RECENT RULE, PRICE & FILING ALERTS</div>
      {(recent.data ?? []).length === 0 && <div className="px-1.5 pb-2 text-zinc-600">none yet</div>}
      {(recent.data ?? []).map((a) => {
        const sym = /^([A-Z][A-Z0-9.\-]{0,9})\s/.exec(a.title)?.[1] ?? null;
        return (
          <div key={a.id} className={`px-1.5 py-[2px] ${sym ? 'cursor-pointer hover:bg-zinc-800/50' : ''}`} onMouseDown={() => { if (sym) publish(sym); }} title={a.body ?? undefined}>
            <span className="text-zinc-600 font-mono text-[10.5px] mr-1.5">{ago(a.created_at)}</span>
            <span className={`${SEV_COLOR[a.severity]} mr-1`}>●</span>
            <span className="text-zinc-300">{a.title}</span>
          </div>
        );
      })}
    </div>
  );
}
