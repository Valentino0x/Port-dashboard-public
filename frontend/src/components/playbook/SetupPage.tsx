/**
 * One setup, read: its rules, its own screenshots, its stats (Phase 4: the
 * closed trades under it, decay, breakdowns, the A-grade trades' charts), the
 * A-grade examples, every linked entry and every trade reviewed under it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PlaybookImage, SetupDetail } from './types';
import { SETUP_FIELDS, SETUP_TIMEFRAME_LABEL } from './types';
import { createSetup, getSetup, retireSetup } from './api';
import SetupStats from './SetupStats';
import Markdown from './Markdown';
import Lightbox from './Lightbox';
import { ImageGrid } from './ImageStrip';
import { BTN_D, BTN_N, BTN_P, CARD, DirectionBadge, ErrorLine, GradeBadge, SMALL_LABEL, fmtPnl, fmtR } from './ui';
import { EXERCISED_SUFFIX, EXERCISED_TITLE, aGradeCounts, aGradeText, avgText } from './tradeText';
import { NetValue, RValue, StateBadge, TradeBadge } from './tradeUi';
import AccountTag from '../AccountTag';
import { pnlColor } from '../../utils/colors';
import { dowDate, signedWhole } from './loopText';

interface Props {
  id: number;
  onBack: () => void;
  onEdit: () => void;
  onOpenEntry: (uid: string) => void;
  onOpenTrade: (key: string) => void;
}

export default function SetupPage({ id, onBack, onEdit, onOpenEntry, onOpenTrade }: Props) {
  const [data, setData] = useState<SetupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lightbox, setLightbox] = useState<{ images: PlaybookImage[]; start: number } | null>(null);

  const load = useCallback(() => getSetup(id).then(setData).catch((e) => setError((e as Error).message)), [id]);
  useEffect(() => { void load(); }, [load]);

  const titles = useMemo(() => new Map((data?.entries ?? []).map((e) => [e.uid, e.title])), [data]);
  const entryOf = (img: PlaybookImage) => (img.entry_uid ? titles.get(img.entry_uid) ?? null : null);

  if (error && !data) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={BTN_N}>← Setups</button>
        <ErrorLine error={`Setup not loaded: ${error}`} />
      </div>
    );
  }
  if (!data) return <div className="text-gray-500 text-sm font-mono">Loading…</div>;

  const { setup, images, entries, gallery } = data;
  const trades = data.trades ?? [];
  // A linked entry of this setup is one of its trades: its net shows as the
  // trade's (an open one's on the mark, an exercised one's never bare).
  const tradeOf = new Map(trades.map((t) => [t.key, t]));
  const exercised = new Set(trades.filter((t) => t.flags.includes('exercised')).map((t) => t.key));
  const rules = SETUP_FIELDS.filter((f) => setup[f.key]?.trim());
  const aGrades = aGradeCounts(entries, trades);

  const retire = async () => {
    if (!window.confirm(`Retire "${setup.name}"? It leaves the setup lists; its entries keep the link, and creating a setup with this name again brings it back.`)) return;
    setBusy(true);
    try { await retireSetup(setup.id); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  // Creating a setup under a retired name revives that row.
  const revive = async () => {
    setBusy(true);
    try { await createSetup({ name: setup.name }); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={onBack} className={BTN_N}>← Setups</button>
        <div className="ml-auto flex items-center gap-2">
          {setup.active === 1
            ? <button type="button" onClick={() => void retire()} disabled={busy} className={BTN_D}>Retire</button>
            : <button type="button" onClick={() => void revive()} disabled={busy} className={BTN_N}>Revive</button>}
          <button type="button" onClick={onEdit} className={BTN_P}>Edit</button>
        </div>
      </div>
      <ErrorLine error={error} onDismiss={() => setError(null)} />

      <section className={`${CARD} p-5`}>
        <h2 className="text-2xl text-gray-50 font-semibold break-words">
          {setup.name}
          {setup.active !== 1 && <span className="ml-3 text-sm font-mono uppercase tracking-wider text-gray-500 align-middle">retired</span>}
        </h2>
        <div className="text-sm font-mono text-gray-400 mt-1">
          {setup.timeframe ? SETUP_TIMEFRAME_LABEL[setup.timeframe] : 'no timeframe'}
          {` · ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`}
          {` · ${trades.length} trade${trades.length === 1 ? '' : 's'}`}
          {` · ${aGradeText(aGrades)}`}
          {setup.jack_screen ? ` · candidates from the JACK screen ${setup.jack_screen}` : ''}
        </div>
      </section>

      {rules.length === 0 && images.length === 0 && (
        <div className={`${CARD} p-6 text-gray-400 text-base`}>
          No rules written yet. <button type="button" onClick={onEdit} className="text-sky-300 hover:underline">Edit</button> to describe the setup: when it works, how to enter, where the stop and targets go, what invalidates it.
        </div>
      )}

      {rules.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {rules.map((f) => (
            <section key={f.key} className={`${CARD} p-5`}>
              <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100 mb-3">{f.label}</h3>
              <Markdown text={setup[f.key]} />
            </section>
          ))}
        </div>
      )}

      {images.length > 0 && (
        <section className={`${CARD} p-5`}>
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100 mb-3">Screenshots</h3>
          <ImageGrid images={images} onOpen={(img) => setLightbox({ images, start: images.indexOf(img) })} />
        </section>
      )}

      <SetupStats setupId={setup.id} onOpenTrade={onOpenTrade} />

      <section className={`${CARD} p-5`}>
        <div className="flex items-baseline gap-3 mb-3">
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">A-grade screenshots</h3>
          <span className="text-sm text-gray-400">pasted on the entries graded A (the trades' own charts are in Stats above)</span>
        </div>
        {gallery.length ? (
          <ImageGrid
            images={gallery}
            label={entryOf}
            onOpen={(img) => setLightbox({ images: gallery, start: gallery.indexOf(img) })}
          />
        ) : (
          <div className="text-sm text-gray-500">
            {aGrades.entries > 0
              ? `No screenshots on the ${aGrades.entries} A-grade entr${aGrades.entries === 1 ? 'y' : 'ies'} yet.`
              : 'No A-grade entries yet: screenshots pasted on an entry graded A collect here.'}
          </div>
        )}
      </section>

      <section className={`${CARD} overflow-hidden`}>
        <div className="px-5 pt-5 pb-3">
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Entries</h3>
        </div>
        {entries.length === 0 ? (
          <div className="px-5 pb-5 text-sm text-gray-500">
            No entries linked yet. Pick this setup on an entry, or tick entries under Entries and add them.
          </div>
        ) : (
          <table className="w-full text-left">
            <thead className="border-y border-gray-800 bg-gray-900/80">
              <tr className={SMALL_LABEL}>
                <th className="px-5 py-2 font-normal">Entry session</th>
                <th className="px-3 py-2 font-normal">Entry</th>
                <th className="px-3 py-2 font-normal">Symbol</th>
                <th className="px-3 py-2 font-normal">Grade</th>
                <th className="px-3 py-2 font-normal text-right">Net P&L</th>
                <th className="px-5 py-2 font-normal text-right">R</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const linked = e.trade_key ? tradeOf.get(e.trade_key) : undefined;
                return (
                  <tr key={e.uid} onClick={() => onOpenEntry(e.uid)} className="border-b border-gray-800/70 last:border-0 cursor-pointer hover:bg-gray-800/40">
                    <td className="px-5 py-2.5 font-mono text-sm text-gray-300 whitespace-nowrap">{e.session_date ? dowDate(e.session_date) : '—'}</td>
                    <td className="px-3 py-2.5 text-base text-gray-100">
                      {/* The row takes clicks; this button is its keyboard way in. */}
                      <button
                        type="button"
                        onClick={(ev) => { ev.stopPropagation(); onOpenEntry(e.uid); }}
                        className="text-left rounded hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                      >
                        {e.title}
                      </button>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-sm text-gray-200 whitespace-nowrap">
                      {e.symbol ?? '—'} <DirectionBadge direction={e.direction} /> {e.trade_key && <TradeBadge />}
                    </td>
                    <td className="px-3 py-2.5"><GradeBadge grade={e.grade} /></td>
                    {linked ? (
                      <td className="px-3 py-2.5 text-right text-sm whitespace-nowrap"><NetValue t={linked} whole /></td>
                    ) : (
                      <td
                        className={`px-3 py-2.5 text-right font-mono text-sm whitespace-nowrap ${e.net_pnl != null ? pnlColor(e.net_pnl) : 'text-gray-500'}`}
                        title={e.net_pnl != null ? fmtPnl(e.net_pnl) : undefined}
                      >
                        {signedWhole(e.net_pnl)}
                        {e.net_pnl != null && e.trade_key && exercised.has(e.trade_key) && (
                          <span title={EXERCISED_TITLE} className="ml-1 text-xs text-amber-300">{EXERCISED_SUFFIX}</span>
                        )}
                      </td>
                    )}
                    <td className={`px-5 py-2.5 text-right font-mono text-sm ${e.r != null ? pnlColor(e.r) : 'text-gray-500'}`}>{fmtR(e.r)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className={`${CARD} overflow-hidden`}>
        <div className="px-5 pt-5 pb-3 flex items-baseline gap-3">
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Linked trades</h3>
          <span className="text-sm text-gray-400">every trade whose review names this setup, promoted or not</span>
        </div>
        {trades.length === 0 ? (
          <div className="px-5 pb-5 text-sm text-gray-500">
            None yet. Pick this setup when you review a trade in the Inbox or the trade's page.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="border-y border-gray-800 bg-gray-900/80">
                <tr className={SMALL_LABEL}>
                  <th className="px-5 py-2 font-normal">Closed</th>
                  <th className="px-3 py-2 font-normal">Account</th>
                  <th className="px-3 py-2 font-normal">Trade</th>
                  <th className="px-3 py-2 font-normal">Timeframe</th>
                  <th className="px-3 py-2 font-normal">Avg in → out</th>
                  <th className="px-3 py-2 font-normal">Grade</th>
                  <th className="px-3 py-2 font-normal text-right">Net</th>
                  <th className="px-3 py-2 font-normal text-right">R</th>
                  <th className="px-5 py-2 font-normal">State</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => (
                  <tr key={t.key} onClick={() => onOpenTrade(t.key)} className="border-b border-gray-800/70 last:border-0 cursor-pointer hover:bg-gray-800/40">
                    <td className="px-5 py-2.5 font-mono text-sm text-gray-300 whitespace-nowrap">
                      {t.close_session ? dowDate(t.close_session) : <span className="text-gray-500" title={`Opened ${dowDate(t.session)}`}>open</span>}
                    </td>
                    <td className="px-3 py-2.5"><AccountTag tag={t.account_tag} /></td>
                    <td className="px-3 py-2.5 font-mono text-sm text-gray-100 whitespace-nowrap">
                      {/* The row takes clicks; this button is its keyboard way in. */}
                      <button
                        type="button"
                        onClick={(ev) => { ev.stopPropagation(); onOpenTrade(t.key); }}
                        className="text-left rounded hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                      >
                        {t.display}
                      </button>{' '}
                      <DirectionBadge direction={t.direction} />
                    </td>
                    <td className="px-3 py-2.5 text-sm text-gray-400">{t.timeframe}</td>
                    <td className="px-3 py-2.5 font-mono text-sm text-gray-300 whitespace-nowrap">{avgText(t)}</td>
                    <td className="px-3 py-2.5"><GradeBadge grade={t.review?.grade ?? null} /></td>
                    <td className="px-3 py-2.5 text-right text-sm whitespace-nowrap"><NetValue t={t} whole /></td>
                    <td className="px-3 py-2.5 text-right text-sm whitespace-nowrap"><RValue t={t} /></td>
                    <td className="px-5 py-2.5"><StateBadge state={t.review_state} review={t.review} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {lightbox && (
        <Lightbox images={lightbox.images} start={lightbox.start} onClose={() => setLightbox(null)} note={entryOf} />
      )}
    </div>
  );
}
