/**
 * One Playbook entry, read: the trade (a linked one with its chart from the
 * fills), then each written section with its screenshots.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { PlaybookEntry, PlaybookImage } from './types';
import { DEFAULT_PASTE_SECTION, ENTRY_SECTIONS, SECTION_LABEL, SETUP_TIMEFRAME_LABEL } from './types';
import { deleteEntry, getEntry } from './api';
import { sortImages, useImages } from './useImages';
import { usePasteAndDrop } from './paste';
import Markdown from './Markdown';
import Lightbox from './Lightbox';
import { ImageGrid } from './ImageStrip';
import { TradeChartLoader } from './TradeChart';
import { chartRevOf } from './chartModel';
import { LinkedTradeFacts } from './tradeUi';
import { BTN_D, BTN_N, BTN_P, CARD, DirectionBadge, ErrorLine, GradeBadge, SMALL_LABEL, TagChips, etStamp, fmtPnl, fmtR } from './ui';
import { pnlColor } from '../../utils/colors';
import { useLinkedSymbol } from '../../lib/groups';

interface Props {
  uid: string;
  backLabel: string;
  onBack: () => void;
  onEdit: () => void;
  onDeleted: () => void;
  onOpenSetup: (id: number) => void;
  onOpenTrade: (key: string) => void;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className={SMALL_LABEL}>{label}</div>
      <div className="text-lg text-gray-100 mt-0.5">{children}</div>
    </div>
  );
}

export default function EntryPage({ uid, backLabel, onBack, onEdit, onDeleted, onOpenSetup, onOpenTrade }: Props) {
  const [entry, setEntry] = useState<PlaybookEntry | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const link = useLinkedSymbol();
  // Ctrl+V here too: the screenshot lands in the default section, and Edit
  // can move it (a thumbnail's caption row has a section picker).
  const pasted = useImages(useCallback(async () => ({ entry: uid }), [uid]));

  useEffect(() => {
    let cancelled = false;
    getEntry(uid).then((e) => { if (!cancelled) setEntry(e); }).catch((e) => { if (!cancelled) setError((e as Error).message); });
    return () => { cancelled = true; };
  }, [uid]);

  usePasteAndDrop((files) => pasted.upload(DEFAULT_PASTE_SECTION, files), !!entry);

  const remove = async () => {
    if (!window.confirm('Delete this entry, its write-up and its screenshots? This cannot be undone.')) return;
    try {
      await deleteEntry(uid);
      onDeleted();
    } catch (e) {
      setError(`Not deleted: ${(e as Error).message}`);
    }
  };

  if (error && !entry) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={BTN_N}>← {backLabel}</button>
        <ErrorLine error={`Entry not loaded: ${error}`} />
      </div>
    );
  }
  if (!entry) return <div className="text-gray-500 text-sm font-mono">Loading…</div>;

  const images = sortImages([...entry.images, ...pasted.images.filter((p) => !entry.images.some((i) => i.id === p.id))]);
  const pending = pasted.uploads.filter((u) => !u.error).length;
  // The form loads the entry as it is on the server, so a screenshot still
  // uploading would be missing there (and a fresh entry would read as empty
  // and be discarded on Back). Edit waits for it.
  const editTitle = pending ? 'Wait for the screenshot upload to finish' : undefined;
  const failed = pasted.uploads.filter((u) => u.error);
  const open = (img: PlaybookImage) => setLightbox(images.findIndex((i) => i.id === img.id));
  const sections = ENTRY_SECTIONS
    .map((s) => ({ ...s, text: entry[s.key]?.trim() ? entry[s.key] : null, imgs: images.filter((i) => i.section === s.key) }))
    .filter((s) => s.text || s.imgs.length);
  const linked = entry.trade_key != null;
  // A linked entry's trade facts come from the fills (LinkedTradeFacts), not the manual fields.
  const symbol = linked ? null : entry.manual_symbol;
  const dates = linked ? [] : [entry.manual_opened_on, entry.manual_closed_on].filter(Boolean);

  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={onBack} className={BTN_N}>← {backLabel}</button>
        <span className="text-sm font-mono text-gray-500">Ctrl+V adds a screenshot to {SECTION_LABEL[DEFAULT_PASTE_SECTION]}</span>
        <div className="ml-auto flex items-center gap-2">
          <button type="button" onClick={() => void remove()} className={BTN_D}>Delete</button>
          <button type="button" onClick={onEdit} disabled={pending > 0} title={editTitle} className={BTN_P}>Edit</button>
        </div>
      </div>
      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <ErrorLine error={pasted.error} onDismiss={() => pasted.setError(null)} />
      {failed.map((u) => (
        <ErrorLine key={u.key} error={`${u.name} not added: ${u.error}`} onDismiss={() => pasted.dismissUpload(u.key)} />
      ))}
      {pending > 0 && (
        <div className="text-sm font-mono text-blue-300">
          adding {pending} screenshot{pending === 1 ? '' : 's'} to {SECTION_LABEL[DEFAULT_PASTE_SECTION]}…
        </div>
      )}

      {/* Header */}
      <section className={`${CARD} p-5 space-y-4`}>
        <div className="flex items-start gap-4">
          <GradeBadge grade={entry.grade} large />
          <div className="min-w-0 flex-1">
            <h2 className="text-2xl text-gray-50 font-semibold break-words">{entry.title}</h2>
            <div className="text-sm font-mono text-gray-400 mt-1">
              {entry.session_date ?? 'no session date'}
              {entry.timeframe && ` · ${SETUP_TIMEFRAME_LABEL[entry.timeframe]}`}
              {` · updated ${etStamp(entry.updated_at)}`}
            </div>
          </div>
        </div>
        {linked && <LinkedTradeFacts trade={entry.trade} missing={entry.trade_missing} onOpenTrade={onOpenTrade} />}
        <div className="flex flex-wrap gap-x-8 gap-y-3">
          {symbol && (
            <Fact label="Symbol">
              <button
                type="button"
                onClick={() => link.publish(symbol, 'playbook')}
                className="font-mono hover:text-sky-300"
                title={link.group ? `Send ${symbol} to link group ${link.group}` : symbol}
              >
                {symbol}
              </button>{' '}
              <DirectionBadge direction={entry.manual_direction} />
            </Fact>
          )}
          {!linked && !symbol && entry.manual_direction && <Fact label="Direction"><DirectionBadge direction={entry.manual_direction} /></Fact>}
          {dates.length > 0 && (
            <Fact label="Held">
              <span className="font-mono">
                {entry.manual_opened_on ?? '?'}
                {entry.manual_closed_on && entry.manual_closed_on !== entry.manual_opened_on ? ` → ${entry.manual_closed_on}` : ''}
              </span>
            </Fact>
          )}
          {!entry.trade && entry.net_pnl != null && <Fact label="Net P&L"><span className={`font-mono ${pnlColor(entry.net_pnl)}`}>{fmtPnl(entry.net_pnl)}</span></Fact>}
          {!entry.trade && entry.r != null && <Fact label="R"><span className={`font-mono ${pnlColor(entry.r)}`}>{fmtR(entry.r)}</span></Fact>}
          <Fact label="Setup">
            {entry.setup_id != null && entry.setup_name ? (
              <button type="button" onClick={() => onOpenSetup(entry.setup_id!)} className="text-sky-300 hover:text-sky-200 underline-offset-2 hover:underline">
                {entry.setup_name}
                {entry.setup_active === 0 && <span className="text-gray-500 text-sm"> (retired)</span>}
              </button>
            ) : (
              <span className="text-gray-500">none</span>
            )}
          </Fact>
          {entry.grade && <Fact label="Grade"><span className="font-mono">{entry.grade}</span> <span className="text-sm text-gray-500">process, not P&L</span></Fact>}
        </div>
        {entry.tags.length > 0 && <TagChips tags={entry.tags} />}
      </section>

      {entry.trade && (
        <section className={`${CARD} p-4`}>
          <TradeChartLoader tradeKey={entry.trade.key} rev={chartRevOf(entry.trade)} height={440} />
        </section>
      )}

      {sections.length === 0 && (
        <div className={`${CARD} p-6 text-gray-400 text-base`}>
          Nothing written yet. <button type="button" onClick={onEdit} disabled={pending > 0} title={editTitle} className="text-sky-300 hover:underline disabled:opacity-40 disabled:no-underline">Edit</button> to write up the trade and paste its screenshots.
        </div>
      )}

      {sections.map((s) => (
        <section key={s.key} className={`${CARD} p-5`}>
          <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100 mb-3">{s.label}</h3>
          {s.text && s.imgs.length ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <Markdown text={s.text} />
              <ImageGrid images={s.imgs} onOpen={open} large />
            </div>
          ) : s.text ? (
            <Markdown text={s.text} />
          ) : (
            <ImageGrid images={s.imgs} onOpen={open} large={s.imgs.length < 3} />
          )}
        </section>
      ))}

      {lightbox != null && <Lightbox images={images} start={lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}
