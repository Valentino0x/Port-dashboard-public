/**
 * Pick a trade: ticker + from / to over GET /api/playbook/trades (the one
 * search rule: '/NQ', 'NQ' and 'nq' are the same; 'MU' finds MU and its
 * options, never MUR). Used to link an entry (trades not linked yet) and to
 * attach an orphaned review (trades without a review).
 */
import { useEffect, useRef, useState } from 'react';
import type { TradeQuery, TradeSummary } from './tradeTypes';
import { listTrades } from './api';
import { DirectionBadge, ErrorLine, FIELD_SM, SMALL_LABEL, BTN_N } from './ui';
import { NetValue, StateBadge, spanText } from './tradeUi';
import AccountTag from '../AccountTag';

interface Props {
  title: string;
  /** Extra server filters: { linked: false } for an entry. */
  query?: TradeQuery;
  /** Client-side cut, e.g. trades without a review. */
  accept?: (t: TradeSummary) => boolean;
  initialTicker?: string;
  onPick: (t: TradeSummary) => void;
  onClose: () => void;
  busy?: boolean;
}

const LIMIT = 200;

export default function LinkTradePicker({ title, query, accept, initialTicker = '', onPick, onClose, busy = false }: Props) {
  const [ticker, setTicker] = useState(initialTicker);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rows, setRows] = useState<TradeSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);
  const queryKey = JSON.stringify(query ?? {});

  // Typing refetches after a short pause.
  useEffect(() => {
    const id = ++reqId.current;
    const t = setTimeout(() => {
      listTrades({ ...(JSON.parse(queryKey) as TradeQuery), ticker: ticker.trim() || undefined, from: from || undefined, to: to || undefined, limit: LIMIT })
        .then((list) => {
          if (id !== reqId.current) return;
          setRows(list.trades);
          setTotal(list.total);
          setError(null);
        })
        .catch((e) => { if (id === reqId.current) setError((e as Error).message); });
    }, 250);
    return () => clearTimeout(t);
  }, [ticker, from, to, queryKey]);

  // Esc closes; capture phase, so it never reaches the inbox or the form underneath.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const shown = rows ? (accept ? rows.filter(accept) : rows) : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 flex items-start justify-center p-6 overflow-y-auto"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="bg-gray-950 border border-gray-700 rounded-lg w-full max-w-4xl p-5 space-y-4 shadow-2xl">
        <div className="flex items-center gap-3">
          <h3 className="text-lg text-gray-50 font-semibold">{title}</h3>
          <button type="button" onClick={onClose} className={`${BTN_N} ml-auto`}>Close</button>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1">
            <span className={SMALL_LABEL}>Ticker</span>
            <input
              autoFocus
              value={ticker}
              onChange={(e) => setTicker(e.target.value.toUpperCase())}
              placeholder="NVDA, /NQ"
              className={`${FIELD_SM} w-36 font-mono`}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className={SMALL_LABEL}>From</span>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={FIELD_SM} />
          </label>
          <label className="flex flex-col gap-1">
            <span className={SMALL_LABEL}>To</span>
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={FIELD_SM} />
          </label>
          {rows && (
            <span className="text-sm font-mono text-gray-500 pb-2">
              {shown!.length} shown{total > rows.length ? ` (first ${rows.length} of ${total.toLocaleString('en-US')}: narrow the search)` : ''}
            </span>
          )}
        </div>
        <ErrorLine error={error} onDismiss={() => setError(null)} />
        {shown === null && !error && <div className="text-sm font-mono text-gray-500">Loading…</div>}
        {shown && shown.length === 0 && <div className="text-sm text-gray-400">No trades match.</div>}
        {shown && shown.length > 0 && (
          <div className="max-h-[60vh] overflow-y-auto border border-gray-800 rounded">
            <table className="w-full text-left">
              <tbody>
                {shown.map((t) => (
                  <tr key={t.key} className="border-b border-gray-800/70 last:border-0 hover:bg-gray-800/40">
                    <td className="px-3 py-2 font-mono text-sm text-gray-300 whitespace-nowrap">{t.close_session ?? t.session}</td>
                    <td className="px-3 py-2"><AccountTag tag={t.account_tag} /></td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onPick(t)}
                        className="text-left font-mono text-sm text-gray-100 hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded disabled:opacity-40"
                      >
                        {t.display}
                      </button>
                      <div className="text-xs font-mono text-gray-500">{spanText(t.opened_at, t.closed_at)}</div>
                    </td>
                    <td className="px-3 py-2"><DirectionBadge direction={t.direction} /></td>
                    <td className="px-3 py-2 text-sm text-gray-400">{t.timeframe}</td>
                    <td className="px-3 py-2 text-right text-sm"><NetValue t={t} /></td>
                    <td className="px-3 py-2"><StateBadge state={t.review_state} review={t.review} /></td>
                    <td className="px-3 py-2 text-right">
                      <button type="button" disabled={busy} onClick={() => onPick(t)} className={BTN_N}>Choose</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
