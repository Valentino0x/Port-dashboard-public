/**
 * Pre-trade check: type a side and a size for the panel's symbol and see, before
 * you click in TradeStation or thinkorswim, whether the entry breaks your own
 * rules: the daily stop, first-fill cap, concentration, turnover, book beta,
 * trend flag, re-entry after a loss, earnings, risk to the stop. Read-only:
 * JACK places no orders. The 11-11 review's size guides show as warnings.
 */
import { useEffect, useMemo, useRef } from 'react';
import { jackApi, type CheckKind, type CheckStatus, type PreTradeCheck } from '../api';
import { useDebounced, usePoll } from '../hooks';
import { DASH, fmtCompact, fmtPrice } from '../format';
import { isFuturesInput } from '../futures';
import type { PanelProps } from './types';

const STATUS_CLS: Record<CheckStatus, string> = {
  breach: 'text-red-400',
  warn: 'text-amber-300',
  info: 'text-zinc-400',
  ok: 'text-emerald-400',
};
const STATUS_MARK: Record<CheckStatus, string> = { breach: '✖', warn: '▲', info: '·', ok: '✓' };
const VERDICT: Record<CheckStatus, { text: string; cls: string }> = {
  breach: { text: 'BREAKS A RULE', cls: 'bg-red-900/70 text-red-100 border-red-700' },
  warn: { text: 'CAUTION', cls: 'bg-amber-900/50 text-amber-100 border-amber-700' },
  info: { text: 'CLEAR', cls: 'bg-zinc-800 text-zinc-200 border-zinc-600' },
  ok: { text: 'CLEAR', cls: 'bg-emerald-900/50 text-emerald-100 border-emerald-700' },
};

/** "$40k", "40,000$" → dollars; "300" → quantity (an option ticket's number is its premium). */
export function parseSize(text: string, kind: CheckKind): { quantity?: number; dollars?: number } {
  const t = text.trim().toLowerCase().replace(/,/g, '');
  if (!t) return {};
  const money = t.startsWith('$') || t.endsWith('$') || t.endsWith('k');
  const n = Number(t.replace(/\$/g, '').replace(/k$/, '')) * (t.endsWith('k') ? 1000 : 1);
  if (!Number.isFinite(n) || n <= 0) return {};
  if (kind === 'option' || (money && kind !== 'future')) return { dollars: n };
  return { quantity: n };
}

export default function PreTradePanel({ node, symbol, setState }: PanelProps) {
  const future = !!symbol && isFuturesInput(symbol);
  const side = (node.state.side as 'buy' | 'short') ?? 'buy';
  const kind: CheckKind = future ? 'future' : (node.state.kind as CheckKind) === 'option' ? 'option' : 'stock';
  const size = (node.state.size as string) ?? '';
  const stop = (node.state.stop as string) ?? '';

  // Clear stale stop price when switching to a different symbol so a prior ticker's
  // stop level is never applied to a newly linked symbol.
  const prevSymbolRef = useRef<string | null>(symbol);
  useEffect(() => {
    if (prevSymbolRef.current !== null && prevSymbolRef.current !== symbol && stop) {
      setState({ stop: '' });
    }
    prevSymbolRef.current = symbol;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);
  // An option ticket's type: only a call bought can wash a stock loss (unset = unknown, checked as if a call).
  const right = kind === 'option' && (node.state.right === 'call' || node.state.right === 'put') ? (node.state.right as 'call' | 'put') : null;

  const params = useMemo(() => {
    if (!symbol) return null;
    const q = new URLSearchParams({ symbol, side, kind });
    if (right) q.set('right', right);
    const s = parseSize(size, kind);
    if (s.quantity) q.set('quantity', String(s.quantity));
    if (s.dollars) q.set('dollars', String(s.dollars));
    const st = Number(stop.replace(/[$,]/g, ''));
    if (stop.trim() && Number.isFinite(st) && st > 0) q.set('stop', String(st));
    return q.toString();
  }, [symbol, side, kind, right, size, stop]);
  const key = useDebounced(params, 400);
  const d = usePoll<PreTradeCheck>(key ? `check:${key}` : null, () => jackApi<PreTradeCheck>(`/precheck?${key}`), 20_000);
  const r = d.data;

  const btn = (on: boolean) => `h-[20px] px-2 text-[11px] rounded-sm border ${on ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`;
  const input = 'h-[20px] px-1.5 bg-zinc-950 border border-zinc-800 rounded-sm text-zinc-100 focus:outline-none focus:border-zinc-600';

  return (
    <div className="h-full min-h-0 flex flex-col font-mono text-[11.5px] leading-[16px]">
      <div className="shrink-0 flex flex-wrap items-center gap-1 px-1.5 py-1 border-b border-zinc-900">
        <span className="text-zinc-100 font-semibold mr-1">{symbol ?? DASH}</span>
        <button className={btn(side === 'buy')} onClick={() => setState({ side: 'buy' })}>buy</button>
        <button className={btn(side === 'short')} onClick={() => setState({ side: 'short' })}>short</button>
        {!future && (
          <>
            <span className="w-1" />
            <button className={btn(kind === 'stock')} onClick={() => setState({ kind: 'stock' })}>stock</button>
            <button className={btn(kind === 'option')} onClick={() => setState({ kind: 'option' })} title="an option ticket: enter its total premium">option</button>
            {kind === 'option' && (
              <>
                <button className={btn(right === 'call')} onClick={() => setState({ right: right === 'call' ? null : 'call' })} title="a call bought can wash a stock loss">call</button>
                <button className={btn(right === 'put')} onClick={() => setState({ right: right === 'put' ? null : 'put' })} title="a put bought washes nothing">put</button>
              </>
            )}
          </>
        )}
        <input
          value={size}
          onChange={(e) => setState({ size: e.target.value })}
          placeholder={kind === 'future' ? 'contracts' : kind === 'option' ? 'premium $' : '$40k or shares'}
          className={`${input} w-[92px]`}
          spellCheck={false}
        />
        {kind !== 'option' && (
          <input
            value={stop}
            onChange={(e) => setState({ stop: e.target.value })}
            placeholder="stop"
            className={`${input} w-[64px]`}
            spellCheck={false}
          />
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-auto px-1.5 py-1">
        {!symbol && <div className="text-zinc-600">pick a symbol: this panel checks the linked one</div>}
        {symbol && d.error && !r && <div className="text-red-300">{d.error}</div>}
        {symbol && !r && !d.error && <div className="text-zinc-600">checking…</div>}
        {r && (
          <>
            <div className="flex items-center gap-2 mb-1">
              <span className={`px-1.5 border rounded-sm text-[10.5px] font-semibold ${VERDICT[r.verdict].cls}`}>{VERDICT[r.verdict].text}</span>
              <span className="text-zinc-400">
                {r.side} {r.symbol} · {fmtPrice(r.price)}{r.priceSource === 'close' ? ' (last close)' : ''}
                {r.quantity ? ` · ${r.quantity.toLocaleString()} ${r.kind === 'future' ? 'ct' : r.kind === 'option' ? 'contracts' : 'sh'}` : ''}
                {r.dollars ? ` · ${fmtCompact(r.dollars, '$')}${r.kind === 'future' ? ' notional' : ''}` : ''}
                {r.dollars && r.nav ? ` · ${((r.dollars / r.nav) * 100).toFixed(1)}% NW` : ''}
              </span>
              {d.loading && <span className="text-zinc-700">…</span>}
            </div>
            <table className="w-full border-collapse">
              <tbody>
                {r.lines.map((l) => (
                  <tr key={l.id} className="align-top">
                    <td className={`pr-1 ${STATUS_CLS[l.status]}`}>{STATUS_MARK[l.status]}</td>
                    <td className={`pr-2 whitespace-nowrap ${l.status === 'breach' || l.status === 'warn' ? STATUS_CLS[l.status] : 'text-zinc-300'}`}>{l.label}</td>
                    <td className="text-zinc-400 font-sans text-[11.5px]">{l.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {r.problems.length > 0 && <div className="mt-1 text-zinc-600">{r.problems.join(' · ')}</div>}
          </>
        )}
      </div>
      <div className="shrink-0 px-1.5 py-0.5 border-t border-zinc-900 text-[10px] text-zinc-600 font-sans">
        Read-only: JACK places no orders. The 11-11 review's size guides show as warnings, not limits.
      </div>
    </div>
  );
}
