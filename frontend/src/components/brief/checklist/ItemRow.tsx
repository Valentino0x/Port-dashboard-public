/**
 * One checklist item: its label and help, the reading (auto and hybrid
 * items), the trader's input by `input_kind`, a note, and the mark. The row
 * itself takes focus (Tab) and Enter marks it (keys.ts); every field on it is
 * a draft (drafts.tsx), so a reload never overwrites typing.
 */
import { useRef, useState, type ReactNode } from 'react';
import { Choice } from '../../playbook/ui';
import * as api from './api';
import AutoReadingView from './AutoReading';
import { DraftInput, DraftTextarea, useDraftRegistry } from './drafts';
import { REGIME_WORD, etTime, parsePrice } from './format';
import { ROW_ATTR, ROW_SECTION_ATTR } from './keys';
import { REGIME_ITEM_KEY, type ItemView, type Regime } from './types';

interface Props {
  item: ItemView;
  sessionId: number;
  /** The session is editable, or the item is in the post-close review (H stays editable after the lock). */
  canEdit: boolean;
  refreshing: boolean;
  onToggle: (itemKey: string) => void;
  onSaved: (item: ItemView) => void;
  /** A line under the reading from the view (the stored limits no longer in force). */
  notice?: ReactNode;
}

type ItemBody = { user_value?: string | null; note?: string | null };

export default function ItemRow({ item, sessionId, canEdit, refreshing, onToggle, onSaved, notice }: Props) {
  const [noteOpen, setNoteOpen] = useState(false);
  const checked = item.checked_at != null;
  const showNote = noteOpen || !!item.note;

  const save = async (body: ItemBody): Promise<string | null> => {
    const iv = await api.updateItem(sessionId, item.item_key, body);
    onSaved(iv);
    return iv.updated_at;
  };

  const rowAttrs = { [ROW_ATTR]: item.item_key, [ROW_SECTION_ATTR]: item.section };

  return (
    <div
      tabIndex={0}
      {...rowAttrs}
      className={`py-3 px-3 -mx-3 rounded outline-none focus:ring-2 focus:ring-blue-600/70 focus:bg-gray-900/60 ${item.enabled ? '' : 'opacity-70'}`}
    >
      <div className="flex items-start gap-3">
        <button
          type="button"
          disabled={!canEdit}
          // Not a Tab stop: Enter on the row marks it, so Tab goes row to row.
          tabIndex={-1}
          onClick={(e) => {
            onToggle(item.item_key);
            // A click hands focus back to the row, so Enter carries on down the list.
            if (e.detail > 0) (e.currentTarget.closest(`[${ROW_ATTR}]`) as HTMLElement | null)?.focus();
          }}
          title={checked ? `Marked ${etTime(item.checked_at)}: Enter on the row unmarks it` : 'Mark it (Enter on the row)'}
          className={`mt-0.5 w-7 h-7 shrink-0 rounded border flex items-center justify-center text-sm font-bold transition-colors disabled:cursor-not-allowed ${
            checked ? 'bg-emerald-600/80 border-emerald-500 text-white' : 'border-gray-600 text-transparent hover:border-gray-400 hover:text-gray-600'
          }`}
        >
          ✓
        </button>
        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className="text-base text-gray-100">{item.label}</span>
            {item.item_type === 'hybrid' && <span className="text-[10px] font-mono uppercase tracking-wider text-gray-500">reading + yours</span>}
            {!item.enabled && <span className="text-xs font-mono text-gray-500">disabled in the template</span>}
            {checked && <span className="text-xs font-mono text-emerald-300/80">marked {etTime(item.checked_at)}</span>}
          </div>
          {item.help && <div className="text-sm text-gray-500">{item.help}</div>}
          {item.item_type !== 'manual' && <AutoReadingView reading={item.auto} refreshing={refreshing} />}
          {notice}
          <ItemInput item={item} canEdit={canEdit} save={save} />
          {showNote ? (
            <DraftTextarea
              value={item.note}
              stamp={item.updated_at}
              save={(t) => save({ note: t })}
              disabled={!canEdit}
              placeholder="note"
              rows={2}
              autoFocus={noteOpen && !item.note}
            />
          ) : (
            canEdit && (
              <button type="button" onClick={() => setNoteOpen(true)} className="text-sm font-mono text-gray-400 hover:text-gray-200">
                + note
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
}

function ItemInput({ item, canEdit, save }: { item: ItemView; canEdit: boolean; save: (b: ItemBody) => Promise<string | null> }) {
  switch (item.input_kind) {
    case 'none':
      return null;
    case 'text':
      return (
        <DraftTextarea
          value={item.user_value}
          stamp={item.updated_at}
          save={(t) => save({ user_value: t })}
          disabled={!canEdit}
          rows={2}
          placeholder={item.item_type === 'hybrid' ? 'your own reading (optional)' : ''}
        />
      );
    case 'number':
      return (
        <DraftInput
          value={item.user_value}
          stamp={item.updated_at}
          inputMode="decimal"
          delay={1500}
          save={(t) => {
            const n = parsePrice(t);
            return save({ user_value: n == null ? null : String(n) });
          }}
          disabled={!canEdit}
          className="w-40 font-mono"
        />
      );
    case 'choice':
      return <ChoiceInput item={item} canEdit={canEdit} save={save} />;
  }
}

/** A choice saves at once; the newest click wins on screen until its answer is in. */
function ChoiceInput({ item, canEdit, save }: { item: ItemView; canEdit: boolean; save: (b: ItemBody) => Promise<string | null> }) {
  const registry = useDraftRegistry();
  const [pending, setPending] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const options = item.options ?? [];
  const value = pending !== undefined ? pending : item.user_value;
  const labels = item.item_key === REGIME_ITEM_KEY
    ? (Object.fromEntries(options.map((o) => [o, REGIME_WORD[o as Regime] ?? o])) as Record<string, string>)
    : undefined;

  if (!canEdit) {
    return <div className="text-base font-mono text-gray-200">{value ? (labels?.[value] ?? value) : <span className="text-gray-500">not set</span>}</div>;
  }

  const pick = (v: string) => {
    const n = ++seq.current;
    const next = v === '' ? null : v;
    setPending(next);
    setError(null);
    void registry.track(save({ user_value: next })).then(
      () => { if (n === seq.current) setPending(undefined); },
      (e) => { if (n === seq.current) { setPending(undefined); setError(api.errorText(e)); } },
    );
  };

  return (
    <div className="space-y-1">
      <Choice value={value ?? ''} options={options} onChange={pick} labels={labels} releaseFocus />
      {error && <div className="text-xs font-mono text-red-300">not saved: {error}</div>}
    </div>
  );
}
