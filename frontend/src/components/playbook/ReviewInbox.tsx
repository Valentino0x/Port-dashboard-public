/**
 * Review Inbox (SPEC §3.8): every trade closed since the inbox's start date
 * that has no review yet, oldest close first, as cards with a thumbnail
 * chart, P&L and R. The selected card opens up: the full chart, grade, setup,
 * stop / typed risk $, note, and Promote / Dismiss. Keyboard: j/k move,
 * 1/2/3 grade (and mark reviewed), p promote, s stop, d dismiss, Enter
 * details, Esc leaves a field. Anything that takes the selected card away
 * first waits for its review form's saves, and stays put, saying why, while a
 * field there is refused or failed to save. Journaling only: nothing here
 * touches an order.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Ref } from 'react';
import type { PlaybookSetup } from './types';
import type { InboxResponse, OrphanReview, Trade, TradeSummary } from './tradeTypes';
import { ApiError, deleteReview, getInbox, getTrade, listSetups, promoteTrade, putReview, rekeyReview, setInboxFrom } from './api';
import { INBOX_OPEN_ATTR, inboxKeyAction, type InboxAction } from './inboxKeys';
import {
  ORPHAN_REASON_WORD, accountTagOf, avgText, cutoffChanged, cutoffDraftAfterLoad, holdText, parseEpisodeKey, qtyText, stopFieldOf,
} from './tradeText';
import { FlagChips, NetValue, RValue, spanText, UnpairedList } from './tradeUi';
import { MiniTradeChart, TradeChartLoader, forgetChart } from './TradeChart';
import { chartRevOf } from './chartModel';
import ReviewForm, { type ReviewFormHandle } from './ReviewForm';
import { unsavedText } from './reviewDraft';
import LinkTradePicker from './LinkTradePicker';
import SetupSuggestionChip from './SetupSuggestionChip';
import AccountTag from '../AccountTag';
import { BTN_D, BTN_N, BTN_P, CARD, CARD_BASE, DirectionBadge, ErrorLine, FIELD_SM, GradeBadge, NoteLine, SMALL_LABEL, todayEt } from './ui';

interface Props {
  onOpenTrade: (key: string) => void;
  onOpenEntryEdit: (uid: string) => void;
  /** Trades, filtered to history (closed before the inbox's start, not reviewed). */
  onOpenHistory: () => void;
}

// Kept for the session: back from a trade's detail finds the same card selected.
let savedSel: string | null = null;

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export default function ReviewInbox({ onOpenTrade, onOpenEntryEdit, onOpenHistory }: Props) {
  const [data, setData] = useState<InboxResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [setups, setSetups] = useState<PlaybookSetup[]>([]);
  const [selKey, setSelKeyState] = useState<string | null>(savedSel);
  const [picker, setPicker] = useState<OrphanReview | null>(null);
  const [cutoffDraft, setCutoffDraft] = useState('');
  const [suggested, setSuggested] = useState<Record<string, string>>({});
  const busy = useRef(false);
  const reqId = useRef(0);
  const cards = useRef(new Map<string, HTMLDivElement>());
  const stopRef = useRef<HTMLInputElement>(null);
  // The selected card's review form (the only one mounted).
  const formRef = useRef<ReviewFormHandle>(null);
  // Why the selected card didn't leave, shown on it.
  const [blocked, setBlocked] = useState<{ key: string; text: string } | null>(null);
  const scrollNext = useRef(false);
  // The start date last loaded: a reload updates the box only while it still shows that one.
  const shownCutoff = useRef('');

  const setSelKey = (k: string | null) => { savedSel = k; setSelKeyState(k); };

  const load = useCallback(async () => {
    const id = ++reqId.current;
    try {
      const d = await getInbox();
      if (id !== reqId.current) return;
      setData(d);
      // Read before replacing it: the updater runs at the next render.
      const prev = shownCutoff.current;
      shownCutoff.current = d.cutoff;
      setCutoffDraft((cur) => cutoffDraftAfterLoad(cur, prev, d.cutoff));
      setError(null);
    } catch (e) {
      if (id === reqId.current) setError(`Inbox not loaded: ${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void load();
    listSetups(true).then(setSetups).catch(() => undefined);
  }, [load]);

  const items = useMemo(() => data?.items ?? [], [data]);
  const selIndex = useMemo(() => {
    const i = items.findIndex((t) => t.key === selKey);
    return i >= 0 ? i : items.length ? 0 : -1;
  }, [items, selKey]);
  const selected = selIndex >= 0 ? items[selIndex] : null;
  // Read after an await, when this render's list may be stale.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const selIndexRef = useRef(selIndex);
  selIndexRef.current = selIndex;

  // The orphans' suggested trades, by display.
  useEffect(() => {
    const keys = (data?.orphans ?? []).map((o) => o.suggested_key).filter((k): k is string => !!k && !(k in suggested));
    if (!keys.length) return;
    let cancelled = false;
    Promise.all(keys.map((k) => getTrade(k).then((t) => [k, t.display] as const).catch(() => [k, ''] as const)))
      .then((pairs) => { if (!cancelled) setSuggested((s) => ({ ...s, ...Object.fromEntries(pairs) })); });
    return () => { cancelled = true; };
  }, [data, suggested]);

  // Keyboard moves scroll the newly selected card to the top.
  useEffect(() => {
    if (!scrollNext.current || !selected) return;
    scrollNext.current = false;
    cards.current.get(selected.key)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [selected]);

  /** A card leaves the inbox (reviewed, dismissed or promoted): the next one is selected. */
  const removeCard = (key: string) => {
    const list = itemsRef.current;
    const i = list.findIndex((t) => t.key === key);
    // Already gone (a late save from a card that left): the selection stays where it is.
    if (i < 0) return;
    const next = list[i + 1] ?? list[i - 1] ?? null;
    if (list[selIndexRef.current]?.key === key) setSelKey(next?.key ?? null);
    setData((d) => (d ? {
      ...d,
      items: d.items.filter((t) => t.key !== key),
      counts: { ...d.counts, inbox: Math.max(0, d.counts.inbox - 1) },
    } : d));
    void load();
  };

  const replaceCard = (t: Trade) => {
    forgetChart(t.key);
    if (!itemsRef.current.some((x) => x.key === t.key)) return;
    if (t.review_state !== 'inbox') { removeCard(t.key); return; }
    setData((d) => (d ? { ...d, items: d.items.map((x) => (x.key === t.key ? t : x)) } : d));
  };

  /** One action per card at a time: a second key press while one is in flight is ignored. */
  const run = async (fn: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { busy.current = false; }
  };

  /**
   * The selected card's review form sends what's unsaved and its saves are
   * waited for. False, with the reason on the card, when a field there is
   * still not saved (a refused number, a failed save): the card must not
   * leave and take it along. `action` names what was asked; null = moving off.
   */
  const settleSelected = async (action: string | null): Promise<boolean> => {
    const h = formRef.current;
    if (!h) return true;
    const left = await h.settle();
    if (!left.length) {
      setBlocked((b) => (b?.key === h.tradeKey ? null : b));
      return true;
    }
    const display = itemsRef.current.find((x) => x.key === h.tradeKey)?.display ?? h.tradeKey;
    setBlocked({ key: h.tradeKey, text: unsavedText(display, left, action) });
    return false;
  };

  /** Leaves the inbox (a trade's detail, Trades → History) once the selected card's review is saved. */
  const leave = (action: string | null, go: () => void) => run(async () => { if (await settleSelected(action)) go(); });
  const openTrade = (key: string) => void leave(key === formRef.current?.tradeKey ? 'opened' : null, () => onOpenTrade(key));
  const openHistory = () => void leave(null, onOpenHistory);

  /** Moves the selection, once the selected card's review is saved. */
  const moveTo = (target: () => string | null, scroll: boolean) => run(async () => {
    const want = target();
    if (!want || want === itemsRef.current[selIndexRef.current]?.key) return;
    if (!(await settleSelected(null))) return;
    scrollNext.current = scroll;
    setSelKey(itemsRef.current.some((x) => x.key === want) ? want : target());
  });

  const setStatus = (t: TradeSummary, status: 'reviewed' | 'dismissed', grade?: 'A' | 'B' | 'C') => run(async () => {
    // A linked entry owns the status (promoted); only the grade can change then.
    if (t.entry_uid && !grade) { setNote(`${t.display} is linked to a Playbook entry: its status follows the entry.`); return; }
    if (!(await settleSelected(grade ? `graded ${grade}` : status))) return;
    const updated = await putReview(t.key, t.entry_uid ? { grade } : grade ? { grade, status } : { status });
    forgetChart(t.key);
    setNote(`${t.display}: ${grade ? `graded ${grade}, ` : ''}${updated.review_state}`);
    if (updated.review_state !== 'inbox') removeCard(t.key);
    else replaceCard(updated);
  });

  const promote = (t: TradeSummary) => run(async () => {
    // The new entry copies the review: it must hold what's on the card.
    if (!(await settleSelected('promoted'))) return;
    try {
      const e = await promoteTrade(t.key);
      onOpenEntryEdit(e.uid);
    } catch (err) {
      // Already in the Playbook: open that entry instead.
      if (err instanceof ApiError && err.status === 409 && typeof err.body.entry_uid === 'string') onOpenEntryEdit(err.body.entry_uid);
      else throw err;
    }
  });

  const act = (a: InboxAction, e: KeyboardEvent) => {
    if (a.kind === 'blur') {
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur();
      return;
    }
    if (!items.length) return;
    e.preventDefault();
    if (a.kind === 'next' || a.kind === 'prev') {
      const step = a.kind === 'next' ? 1 : -1;
      void moveTo(() => {
        const list = itemsRef.current;
        return list.length ? list[Math.max(0, Math.min(list.length - 1, selIndexRef.current + step))].key : null;
      }, true);
      return;
    }
    if (!selected) return;
    if (a.kind === 'grade') void setStatus(selected, 'reviewed', a.grade);
    else if (a.kind === 'dismiss') void setStatus(selected, 'dismissed');
    else if (a.kind === 'promote') void promote(selected);
    else if (a.kind === 'open') openTrade(selected.key);
    else if (a.kind === 'stop') { stopRef.current?.focus(); stopRef.current?.select(); }
  };
  const actRef = useRef(act);
  actRef.current = act;
  const pickerOpen = useRef(false);
  pickerOpen.current = picker !== null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (pickerOpen.current) return;
      const a = inboxKeyAction(e);
      if (a) actRef.current(a, e);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const saveCutoff = async () => {
    if (!data || !cutoffChanged(cutoffDraft, data.cutoff)) return;
    try {
      await setInboxFrom(cutoffDraft);
      setNote(`The inbox now starts with trades closed on ${cutoffDraft}.`);
      await load();
    } catch (e) {
      setError(`Start date not saved: ${(e as Error).message}`);
    }
  };

  const attach = async (o: OrphanReview, target: string) => {
    try {
      const t = await rekeyReview(o.trade_key, target);
      setPicker(null);
      setNote(`Review attached to ${t.display}.`);
      await load();
    } catch (e) {
      setError(`Not attached: ${(e as Error).message}`);
    }
  };

  const removeOrphan = async (o: OrphanReview) => {
    if (!window.confirm('Delete this review, its grade, note and tags? This cannot be undone.')) return;
    try {
      await deleteReview(o.trade_key);
      await load();
    } catch (e) {
      setError(`Not deleted: ${(e as Error).message}`);
    }
  };

  if (!data) {
    return error ? <ErrorLine error={error} onDismiss={() => setError(null)} /> : <div className="text-gray-500 text-sm font-mono">Loading…</div>;
  }

  const known = [...data.items, ...data.open];
  const future = data.cutoff > todayEt();

  return (
    <div className="space-y-4">
      {/* Header: the start date, the counts */}
      <div className={`${CARD} px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2`}>
        <label className="flex items-center gap-2">
          <span className={SMALL_LABEL}>inbox starts</span>
          <input
            type="date"
            value={cutoffDraft}
            onChange={(e) => setCutoffDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void saveCutoff(); }}
            className={FIELD_SM}
          />
          {cutoffChanged(cutoffDraft, data.cutoff) && <button type="button" onClick={() => void saveCutoff()} className={BTN_P}>Set</button>}
        </label>
        <span className="text-base font-mono text-gray-100">{plural(data.counts.inbox, 'trade', 'trades')} to review</span>
        <span className="text-sm font-mono text-gray-400">{plural(data.counts.reviewed_today, 'reviewed', 'reviewed')} today</span>
        {data.counts.history > 0 && (
          <button type="button" onClick={openHistory} className="text-sm text-sky-300 hover:underline">
            {plural(data.counts.history, 'older trade is', 'older trades are')} in Trades → History
          </button>
        )}
        <button type="button" onClick={() => void load()} className={`${BTN_N} ml-auto`}>Refresh</button>
      </div>
      <div className="text-xs font-mono text-gray-500">
        j / k move · 1 / 2 / 3 grade A / B / C and mark reviewed · p promote to the Playbook · s stop · d dismiss · Enter details · Esc leaves a field
      </div>

      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <NoteLine note={note} onDismiss={() => setNote(null)} />

      {items.length === 0 && (
        <div className={`${CARD} px-6 py-10 text-center space-y-2`}>
          <p className="text-lg text-gray-100">
            {future
              ? `The inbox starts with trades closed on ${data.cutoff}.`
              : `Nothing to review: every trade closed since ${data.cutoff} is reviewed or dismissed.`}
          </p>
          <button type="button" onClick={openHistory} className="text-sm text-sky-300 hover:underline">Older trades are in Trades → History</button>
        </div>
      )}

      <div className="space-y-3">
        {items.map((t, i) => (
          <InboxCard
            key={t.key}
            t={t}
            selected={i === selIndex}
            cardRef={(el) => { if (el) cards.current.set(t.key, el); else cards.current.delete(t.key); }}
            onSelect={() => void moveTo(() => t.key, false)}
            setups={setups}
            onSetupCreated={(s) => setSetups((all) => [...all.filter((x) => x.id !== s.id), s].sort((a, b) => a.name.localeCompare(b.name)))}
            onSaved={replaceCard}
            stopRef={i === selIndex ? stopRef : undefined}
            formRef={i === selIndex ? formRef : undefined}
            blocked={blocked?.key === t.key ? blocked.text : null}
            onDismissBlocked={() => setBlocked((b) => (b?.key === t.key ? null : b))}
            onReviewed={() => void setStatus(t, 'reviewed')}
            onDismiss={() => void setStatus(t, 'dismissed')}
            onPromote={() => void promote(t)}
            onOpen={() => openTrade(t.key)}
            onUseSetup={async (setupId) => replaceCard(await putReview(t.key, { setup_id: setupId }))}
          />
        ))}
      </div>

      {data.open.length > 0 && (
        <section className={`${CARD} overflow-hidden`}>
          <div className="px-4 pt-4 pb-2 flex items-baseline gap-3">
            <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Open</h3>
            <span className="text-sm text-gray-400">opened since {data.cutoff}; reviewable once closed</span>
          </div>
          <table className="w-full text-left">
            <tbody>
              {data.open.map((t) => (
                <tr key={t.key} onClick={() => openTrade(t.key)} className="border-t border-gray-800/70 cursor-pointer hover:bg-gray-800/40">
                  <td className="px-4 py-2 font-mono text-sm text-gray-100">
                    <button type="button" onClick={(e) => { e.stopPropagation(); openTrade(t.key); }} className="text-left hover:text-sky-200">{t.display}</button>
                  </td>
                  <td className="px-3 py-2"><AccountTag tag={t.account_tag} /></td>
                  <td className="px-3 py-2"><DirectionBadge direction={t.direction} /></td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-400 whitespace-nowrap">{spanText(t.opened_at, null)}</td>
                  <td className="px-3 py-2 text-sm font-mono text-gray-300 text-right">{t.open_qty != null ? `${qtyText(t.open_qty)} open` : `${t.leg_count} legs`}</td>
                  <td className="px-3 py-2 text-sm text-right"><NetValue t={t} /></td>
                  <td className="px-4 py-2 text-sm text-right"><RValue t={t} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {data.orphans.length > 0 && (
        <section className={`${CARD} p-4 space-y-3`}>
          <div className="flex items-baseline gap-3">
            <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Reviews without a trade</h3>
            <span className="text-sm text-gray-400">attach each to its trade, or delete it</span>
          </div>
          {data.orphans.map((o) => {
            const k = parseEpisodeKey(o.trade_key);
            return (
              <div key={o.trade_key} className="border border-gray-800 rounded p-3 flex flex-wrap items-center gap-x-4 gap-y-2">
                <GradeBadge grade={o.review.grade} />
                {k ? (
                  <>
                    <AccountTag tag={accountTagOf(k.account_id, known)} />
                    <span className="font-mono text-gray-100">{k.symbol}</span>
                    <DirectionBadge direction={k.direction} />
                  </>
                ) : <span className="font-mono text-gray-300 break-all">{o.trade_key}</span>}
                <span className="text-sm font-mono text-gray-400">{o.session ?? 'no session'}</span>
                {o.review.note && <span className="text-sm text-gray-300 truncate max-w-md" title={o.review.note}>{o.review.note}</span>}
                <span className="text-sm text-amber-200/90">{ORPHAN_REASON_WORD[o.reason]}</span>
                {o.entry_uid && <span className="text-sm text-violet-200">linked to a Playbook entry</span>}
                <div className="ml-auto flex items-center gap-2">
                  {o.suggested_key && (
                    <button type="button" onClick={() => void attach(o, o.suggested_key!)} className={BTN_P}>
                      Attach to {suggested[o.suggested_key] || 'the suggested trade'}
                    </button>
                  )}
                  <button type="button" onClick={() => setPicker(o)} className={BTN_N}>Attach to trade…</button>
                  {!o.entry_uid && <button type="button" onClick={() => void removeOrphan(o)} className={BTN_D}>Delete review</button>}
                </div>
              </div>
            );
          })}
        </section>
      )}

      {data.unpaired.length > 0 && (
        <section className={`${CARD} p-4 space-y-3`}>
          <div className="flex items-baseline gap-3">
            <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Closes with no stored opening fill</h3>
            <span className="text-sm text-gray-400">in no trade and no P&L here; check the statement</span>
          </div>
          <UnpairedList rows={data.unpaired} onOpenTrade={openTrade} />
        </section>
      )}

      {picker && (
        <LinkTradePicker
          title="Attach the review to a trade without one"
          initialTicker={parseEpisodeKey(picker.trade_key)?.symbol ?? ''}
          accept={(t) => t.review == null && t.entry_uid == null}
          onPick={(t) => void attach(picker, t.key)}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

function InboxCard({
  t, selected, cardRef, onSelect, setups, onSetupCreated, onSaved, stopRef, formRef, blocked, onDismissBlocked,
  onReviewed, onDismiss, onPromote, onOpen, onUseSetup,
}: {
  t: TradeSummary;
  selected: boolean;
  cardRef: (el: HTMLDivElement | null) => void;
  onSelect: () => void;
  setups: PlaybookSetup[];
  onSetupCreated: (s: PlaybookSetup) => void;
  onSaved: (t: Trade) => void;
  stopRef?: Ref<HTMLInputElement>;
  formRef?: Ref<ReviewFormHandle>;
  /** Why the card didn't leave (an unsaved review field). */
  blocked: string | null;
  onDismissBlocked: () => void;
  onReviewed: () => void;
  onDismiss: () => void;
  onPromote: () => void;
  onOpen: () => void;
  /** C3's "use": saves the suggested setup on the review. */
  onUseSetup: (setupId: number) => Promise<void>;
}) {
  const hold = holdText(t.hold_minutes);
  // A pre-Phase 4 backend sends no suggestion; one naming a setup is moot once the review names one.
  const suggestion = !t.review?.setup_id ? t.setup_suggestion ?? null : null;
  return (
    <div ref={cardRef} className={`${CARD_BASE} scroll-mt-4 ${selected ? 'border-blue-600/70' : 'border-gray-800 hover:border-gray-600'}`}>
      {/* Marked: Enter here opens the selected trade rather than re-clicking this header (inboxKeys). */}
      <button type="button" onClick={onSelect} {...{ [INBOX_OPEN_ATTR]: '' }} className="block w-full text-left p-4">
        <div className="flex gap-4">
          <div className="flex-1 min-w-0 space-y-1.5">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-lg font-mono text-gray-50 break-all">{t.display}</span>
              <AccountTag tag={t.account_tag} />
              <DirectionBadge direction={t.direction} />
              <span className="text-sm font-mono text-gray-400">{t.timeframe}</span>
              <GradeBadge grade={t.review?.grade ?? null} />
              <FlagChips flags={t.flags} />
            </div>
            <div className="text-sm font-mono text-gray-400">
              {spanText(t.opened_at, t.closed_at)}{hold && ` · held ${hold}`}
            </div>
            <div className="flex items-center gap-x-5 gap-y-1 flex-wrap text-sm">
              <span className="font-mono text-gray-300">
                {t.qty_max != null ? `qty ${qtyText(t.qty_max)}` : `${t.leg_count} legs`}
              </span>
              <span className="font-mono text-gray-300">{avgText(t)}</span>
              <NetValue t={t} className="text-base" />
              <RValue t={t} words />
            </div>
            {t.review?.setup_name && <div className="text-sm text-sky-300">{t.review.setup_name}</div>}
          </div>
          {!selected && (
            <div className="hidden md:block w-[320px] shrink-0">
              <MiniTradeChart tradeKey={t.key} />
            </div>
          )}
        </div>
      </button>
      {/* C3, under the setup line; outside the header button, since it holds a button of its own. */}
      {suggestion && (
        <div className="px-4 -mt-2 pb-3">
          <SetupSuggestionChip suggestion={suggestion} onUse={onUseSetup} />
        </div>
      )}
      {selected && (
        <div className="px-4 pb-4 space-y-4">
          <TradeChartLoader tradeKey={t.key} rev={chartRevOf(t)} height={380} delayMs={350} />
          <ReviewForm key={t.key} trade={t} setups={setups} onSaved={onSaved} onSetupCreated={onSetupCreated} compact stopRef={stopRef} handle={formRef} onAllSaved={onDismissBlocked} />
          <ErrorLine error={blocked} onDismiss={onDismissBlocked} />
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={onReviewed} className={BTN_N} title="Mark reviewed (or press 1 / 2 / 3 to grade and mark)">Mark reviewed</button>
            <button type="button" onClick={onPromote} className={BTN_P} title="p">Promote to Playbook</button>
            <button type="button" onClick={onDismiss} className={BTN_N} title="d">Dismiss</button>
            <button type="button" onClick={onOpen} className={`${BTN_N} ml-auto`} title="Enter">Details</button>
          </div>
          <div className="text-xs font-mono text-gray-500">s focuses the {stopFieldOf(t).label}</div>
        </div>
      )}
    </div>
  );
}
