/**
 * One trade from the stored fills: its chart with every fill, the legs (split
 * a leg out, or restore the automatic grouping), the fill timeline, any
 * exercise delivery it likely caused, and its review. Phase 4: the observed
 * first stop (D15), the setup suggestion (C3) and the marks at each nightly
 * run while it was open (C8). Journaling only.
 */
import { useEffect, useState } from 'react';
import type { PlaybookSetup } from './types';
import type { Trade } from './tradeTypes';
import { fmtPrice } from './tradeTypes';
import { ApiError, getTrade, listSetups, promoteTrade, putReview, resetLeg, splitLeg } from './api';
import { ACTION_WORD, avgText, deliveryText, etWall, holdText, qtyText, tripKeyText, usd2 } from './tradeText';
import { Fact, FlagChips, NetValue, RValue, StateBadge, spanText } from './tradeUi';
import { TradeChartLoader, forgetChart } from './TradeChart';
import { chartRevOf } from './chartModel';
import ReviewForm from './ReviewForm';
import SetupSuggestionChip from './SetupSuggestionChip';
import MarksHistory from './MarksHistory';
import { REGIME_LABEL, observedUnusedNote, plannedStopNote } from './sipText';
import AccountTag from '../AccountTag';
import { BTN_N, BTN_P, CARD, DirectionBadge, ErrorLine, NoteLine, SMALL_LABEL, etStamp, fmtPnl, todayEt } from './ui';
import { pnlColor } from '../../utils/colors';

interface Props {
  tradeKey: string;
  backLabel: string;
  onBack: () => void;
  /** The trade now lives under another key (split, restored grouping). */
  onKeyChange: (key: string) => void;
  onOpenTrade: (key: string) => void;
  onOpenEntry: (uid: string) => void;
  onOpenEntryEdit: (uid: string) => void;
}

export default function TradeDetail({ tradeKey, backLabel, onBack, onKeyChange, onOpenTrade, onOpenEntry, onOpenEntryEdit }: Props) {
  const [trade, setTrade] = useState<Trade | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [setups, setSetups] = useState<PlaybookSetup[]>([]);
  const [busy, setBusy] = useState(false);
  const [chartRev, setChartRev] = useState(0);
  const [splitOff, setSplitOff] = useState<{ key: string; display: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setTrade(null);
    setLoadError(null);
    getTrade(tradeKey)
      .then((t) => { if (!cancelled) setTrade(t); })
      .catch((e) => { if (!cancelled) setLoadError((e as Error).message); });
    return () => { cancelled = true; };
  }, [tradeKey]);

  useEffect(() => { listSetups(true).then(setSetups).catch(() => undefined); }, []);

  if (loadError) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={BTN_N}>← {backLabel}</button>
        <ErrorLine error={`Trade not loaded: ${loadError}`} />
      </div>
    );
  }
  if (!trade) return <div className="text-gray-500 text-sm font-mono">Loading…</div>;

  const t = trade;
  const linked = t.entry_uid != null;
  const status = t.review?.status ?? null;

  const withBusy = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const setStatus = (s: 'reviewed' | 'dismissed' | 'inbox') => withBusy(async () => {
    const next = await putReview(t.key, { status: s });
    setTrade(next);
    setNote(`Now ${next.review_state}.`);
  });

  const promote = () => withBusy(async () => {
    try {
      const e = await promoteTrade(t.key);
      onOpenEntryEdit(e.uid);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && typeof err.body.entry_uid === 'string') onOpenEntry(err.body.entry_uid);
      else throw err;
    }
  });

  const split = (legKey: string) => withBusy(async () => {
    const leg = t.legs.find((l) => l.key === legKey);
    if (!window.confirm(`Split ${leg?.symbol ?? 'this leg'} out into a trade of its own?`)) return;
    const r = await splitLeg(legKey);
    const own = r.trades[0];
    // The review was about the whole trade: when the anchor leg leaves, it moves to the remainder.
    const rest = r.trades.slice(1);
    const stay = legKey === t.key ? rest[0] ?? own : rest.find((x) => x.key === t.key) ?? rest[0] ?? own;
    forgetChart(t.key);
    setSplitOff(own && own.key !== stay.key ? { key: own.key, display: own.display } : null);
    setNote(`${leg?.symbol ?? 'The leg'} is now a trade of its own.`);
    if (stay.key !== tradeKey) onKeyChange(stay.key);
    else { setTrade(stay); setChartRev((n) => n + 1); }
  });

  const restore = () => withBusy(async () => {
    if (!window.confirm('Restore the automatic grouping? Legs merged or split by hand go back to how the fills group them.')) return;
    const r = await resetLeg(t.key);
    forgetChart(t.key);
    setNote('Automatic grouping restored.');
    if (r.trade.key !== tradeKey) onKeyChange(r.trade.key);
    else { setTrade(r.trade); setChartRev((n) => n + 1); }
  });

  const hold = holdText(t.hold_minutes);
  const option = t.asset_type === 'option';
  // Where the planned stop came from: the full sentence (why a plan stop isn't used) is the review form's, below.
  const planNote = plannedStopNote(t, todayEt());
  // D15: a first stop seen while open that R doesn't use, and why.
  const observedNote = observedUnusedNote(t);
  // C3: shown until the review names a setup; "use" saves it as the trader's pick.
  const suggestion = !t.review?.setup_id ? t.setup_suggestion ?? null : null;
  const applySuggestion = async (setupId: number) => {
    const next = await putReview(t.key, { setup_id: setupId });
    setTrade(next);
    forgetChart(next.key);
  };

  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={onBack} className={BTN_N}>← {backLabel}</button>
        <div className="ml-auto flex items-center gap-2 flex-wrap">
          {!linked && status !== 'reviewed' && <button type="button" onClick={() => void setStatus('reviewed')} disabled={busy} className={BTN_N}>Mark reviewed</button>}
          {!linked && status !== 'dismissed' && <button type="button" onClick={() => void setStatus('dismissed')} disabled={busy} className={BTN_N}>Dismiss</button>}
          {!linked && (status === 'reviewed' || status === 'dismissed') && (
            <button type="button" onClick={() => void setStatus('inbox')} disabled={busy} className={BTN_N} title="Clear the review status (a trade closed before the inbox's start goes back to history)">
              Back to inbox
            </button>
          )}
          {linked
            ? <button type="button" onClick={() => onOpenEntry(t.entry_uid!)} className={BTN_P}>Open entry</button>
            : <button type="button" onClick={() => void promote()} disabled={busy} className={BTN_P}>Promote to Playbook</button>}
        </div>
      </div>
      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <NoteLine note={note} onDismiss={() => setNote(null)} />
      {splitOff && (
        <div className="text-sm font-mono text-gray-400">
          Split out:{' '}
          <button type="button" onClick={() => onOpenTrade(splitOff.key)} className="text-sky-300 hover:underline">{splitOff.display}</button>
        </div>
      )}

      {/* Header */}
      <section className={`${CARD} p-5 space-y-4`}>
        <div className="flex items-center gap-3 flex-wrap">
          <h2 className="text-2xl font-mono text-gray-50 break-all">{t.display}</h2>
          <AccountTag tag={t.account_tag} />
          <DirectionBadge direction={t.direction} />
          <span className="text-sm font-mono text-gray-400">{t.timeframe} · {t.status}</span>
          <StateBadge state={t.review_state} review={t.review} />
          <FlagChips flags={t.flags} />
        </div>
        <div className="text-sm font-mono text-gray-400">
          {spanText(t.opened_at, t.closed_at)}{hold && ` · held ${hold}`}
          {t.session !== (t.close_session ?? t.session) ? ` · sessions ${t.session} → ${t.close_session}` : ` · session ${t.session}`}
        </div>
        <div className="flex flex-wrap gap-x-8 gap-y-3">
          <Fact label="Qty">
            <span className="font-mono">{t.qty_max != null ? qtyText(t.qty_max) : `${t.leg_count} legs`}</span>
            {t.open_qty != null && t.open_qty > 0 && <span className="text-sm text-amber-200"> ({qtyText(t.open_qty)} open)</span>}
          </Fact>
          <Fact label="Avg in → out"><span className="font-mono">{avgText(t)}</span></Fact>
          <Fact label="Gross"><span className={`font-mono ${pnlColor(t.gross)}`}>{fmtPnl(t.gross)}</span></Fact>
          <Fact label="Fees"><span className="font-mono">{usd2(t.fees)}</span></Fact>
          <Fact label="Net"><NetValue t={t} /></Fact>
          {/* The open P&L itself is in Net (NetValue labels it "open"); this is what it was marked at. */}
          {t.mark && (
            <Fact label="Mark">
              <span className="font-mono" title={t.mark.price == null ? 'A multi-leg trade has no one mark price' : undefined}>
                {t.mark.price != null ? fmtPrice(t.mark.price) : '—'}
              </span>
              <span className="text-sm text-gray-500"> {etStamp(t.mark.at)}</span>
            </Fact>
          )}
          <Fact label="Planned stop">
            <span className="font-mono" title={planNote?.text}>{t.planned_stop != null ? fmtPrice(t.planned_stop) : '—'}</span>
            {t.stop_source && (
              <span className="text-sm text-gray-500"> {t.stop_source === 'sip' ? 'Stocks in Play' : t.stop_source === 'observed' ? 'observed' : 'review'}</span>
            )}
          </Fact>
          <Fact label="Risk">
            <span className="font-mono">{t.risk_usd != null ? usd2(t.risk_usd) : '—'}</span>
          </Fact>
          <Fact label="R"><RValue t={t} words /></Fact>
          <Fact label="Regime">
            <span className="font-mono" title="The regime on the session's morning checklist">{t.regime ? REGIME_LABEL[t.regime] : '—'}</span>
          </Fact>
        </div>
        {t.sip && (
          <div className="text-sm text-gray-400">
            <span className={SMALL_LABEL}>In play</span>{' '}
            <span className="font-mono text-gray-300">
              {t.sip.ticker} on the {t.sip.session_date} checklist{t.sip.a_list ? ' · A-list' : ''}{t.sip.direction ? ` · ${t.sip.direction}` : ''}
              {t.sip.stop != null ? ` · plan stop ${fmtPrice(t.sip.stop)}` : ''}
              {t.sip.targets.length ? ` · target${t.sip.targets.length > 1 ? 's' : ''} ${t.sip.targets.map(fmtPrice).join(' / ')}` : ''}
            </span>
            {t.sip.catalyst && <span className="text-gray-400"> · {t.sip.catalyst}</span>}
          </div>
        )}
        {observedNote && <div className="text-sm text-gray-500">{observedNote}</div>}
        <div className="text-sm text-gray-400">
          <span className={SMALL_LABEL}>Round trips</span>{' '}
          <span className="font-mono text-gray-300 break-all" title={t.trip_keys.join('\n')}>
            {t.trip_keys.length ? t.trip_keys.map((k) => tripKeyText(k, t.account_id, t.account_tag)).join(', ') : 'none (still open, or not in the round-trip history)'}
          </span>
        </div>
      </section>

      <section className={`${CARD} p-4`}>
        <TradeChartLoader key={`${t.key}:${chartRev}`} tradeKey={t.key} rev={chartRevOf(t)} height={460} />
      </section>

      <MarksHistory tradeKey={t.key} />

      {/* Legs */}
      <section className={`${CARD} overflow-hidden`}>
        <div className="px-5 pt-4 pb-2 flex items-baseline gap-3 flex-wrap">
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">{t.leg_count === 1 ? 'Leg' : `Legs (${t.leg_count})`}</h3>
          <span className="text-sm text-gray-400">
            {t.grouping === 'order' ? 'grouped by broker order' : t.grouping === 'manual' ? 'grouped by hand' : 'one contract, flat to flat'}
          </span>
          {t.grouping === 'manual' && (
            <button type="button" onClick={() => void restore()} disabled={busy} className={`${BTN_N} ml-auto`}>Restore automatic grouping</button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="border-y border-gray-800 bg-gray-900/80">
              <tr className={SMALL_LABEL}>
                <th className="px-5 py-2 font-normal">Contract</th>
                <th className="px-3 py-2 font-normal">Dir</th>
                <th className="px-3 py-2 font-normal">Status</th>
                <th className="px-3 py-2 font-normal">Held</th>
                <th className="px-3 py-2 font-normal text-right">Qty</th>
                <th className="px-3 py-2 font-normal">Avg in → out</th>
                <th className="px-3 py-2 font-normal text-right">Net</th>
                <th className="px-3 py-2 font-normal" />
              </tr>
            </thead>
            <tbody>
              {t.legs.map((l) => (
                <tr key={l.key} className="border-b border-gray-800/70 last:border-0">
                  <td className="px-5 py-2 font-mono text-sm text-gray-100 whitespace-nowrap">
                    {l.symbol}
                    {l.key === t.key && t.leg_count > 1 && <span className="ml-2 text-[10px] uppercase tracking-wider text-gray-500">anchor</span>}
                    {l.flags.length > 0 && <div className="mt-1"><FlagChips flags={l.flags} /></div>}
                  </td>
                  <td className="px-3 py-2"><DirectionBadge direction={l.direction} /></td>
                  <td className="px-3 py-2 text-sm text-gray-400">{l.status}</td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-400 whitespace-nowrap">{spanText(l.opened_at, l.closed_at)}</td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-200 text-right">{qtyText(l.qty_max)}</td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-300 whitespace-nowrap">{avgText(l)}</td>
                  <td className="px-3 py-2 text-sm text-right"><NetValue t={l} /></td>
                  <td className="px-3 py-2 text-right">
                    {t.leg_count > 1 && <button type="button" onClick={() => void split(l.key)} disabled={busy} className={BTN_N}>Split out</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Fills */}
      <section className={`${CARD} overflow-hidden`}>
        <div className="px-5 pt-4 pb-2 flex items-baseline gap-3 flex-wrap">
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Fills ({t.fill_count})</h3>
          <span className="text-sm text-gray-400">
            times ET{t.broker === 'tradestation' || t.legs.some((l) => l.broker === 'tradestation') ? '; TradeStation shows one line per order, at completion' : ''}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="border-y border-gray-800 bg-gray-900/80">
              <tr className={SMALL_LABEL}>
                <th className="px-5 py-2 font-normal">Time</th>
                <th className="px-3 py-2 font-normal">Leg</th>
                <th className="px-3 py-2 font-normal">Action</th>
                <th className="px-3 py-2 font-normal text-right">Qty</th>
                <th className="px-3 py-2 font-normal text-right">Price</th>
                <th className="px-3 py-2 font-normal text-right">Fees</th>
                <th className="px-3 py-2 font-normal">Order</th>
              </tr>
            </thead>
            <tbody>
              {t.fills.map((f, i) => (
                <tr key={`${f.fill_id ?? 'x'}|${f.leg_key}|${i}`} className="border-b border-gray-800/70 last:border-0">
                  <td className="px-5 py-2 font-mono text-sm text-gray-300 whitespace-nowrap">{etWall(f.time, f.et_date)}</td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-100 whitespace-nowrap">{f.symbol}</td>
                  <td className={`px-3 py-2 text-sm ${f.side === 'buy' ? 'text-sky-300' : 'text-orange-300'}`}>{ACTION_WORD[f.action]}</td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-200 text-right">{qtyText(f.quantity)}</td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-200 text-right">{fmtPrice(f.price)}</td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-400 text-right">{f.fees != null ? usd2(f.fees) : '—'}</td>
                  <td className="px-3 py-2 font-mono text-xs text-gray-500">{f.order_id ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {option && <div className="px-5 py-2 text-xs text-gray-500">Option prices are premiums; the chart shows the underlying.</div>}
      </section>

      {t.deliveries.length > 0 && (
        <section className={`${CARD} p-5 space-y-2 border-amber-700/50`}>
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-amber-200">Exercise delivery (likely)</h3>
          <div className="text-sm text-gray-400">
            Exercised or assigned contracts deliver shares with no fill of their own, so the closes below pair with no stored opening fill and carry no P&L here.
          </div>
          <ul className="space-y-1">
            {t.deliveries.map((u) => (
              <li key={u.fill_id} className="text-sm font-mono text-gray-200">
                <span className="mr-2"><AccountTag tag={u.account_tag} /></span>
                {deliveryText(u)}
                {u.trade_key && u.trade_key !== t.key && (
                  <button type="button" onClick={() => onOpenTrade(u.trade_key!)} className="ml-2 text-sky-300 hover:underline">open its trade</button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Review */}
      <section className={`${CARD} p-5 space-y-3`}>
        <div className="flex items-baseline gap-3 flex-wrap">
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Review</h3>
          {t.review?.reviewed_at && <span className="text-sm text-gray-500">reviewed {etStamp(t.review.reviewed_at)}</span>}
          {linked && <span className="text-sm text-violet-200">linked to a Playbook entry: grade and setup are shared with it</span>}
        </div>
        {suggestion && <SetupSuggestionChip suggestion={suggestion} onUse={applySuggestion} />}
        <ReviewForm
          key={t.key}
          trade={t}
          setups={setups}
          onSaved={(next) => { setTrade(next); forgetChart(next.key); }}
          onSetupCreated={(s) => setSetups((all) => [...all.filter((x) => x.id !== s.id), s].sort((a, b) => a.name.localeCompare(b.name)))}
        />
      </section>
    </div>
  );
}
