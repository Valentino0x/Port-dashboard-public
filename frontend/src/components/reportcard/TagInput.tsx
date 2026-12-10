import { useMemo, useRef, useState } from 'react';
import type { RcTag } from '../../types';
import { createTag } from './api';

interface Props {
  kind: 'good' | 'bad';
  allTags: RcTag[];
  selectedIds: number[];
  onChange: (ids: number[]) => void;
  onTagCreated: (tag: RcTag) => void;
}

export default function TagInput({ kind, allTags, selectedIds, onChange, onTagCreated }: Props) {
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const tagsOfKind = useMemo(() => allTags.filter((t) => t.kind === kind), [allTags, kind]);

  // Available = unused tags, optionally filtered by what's typed
  const available = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return tagsOfKind
      .filter((t) => !selectedIds.includes(t.id))
      .filter((t) => !ql || t.name.toLowerCase().includes(ql));
  }, [tagsOfKind, selectedIds, q]);

  const exactMatch = tagsOfKind.find((t) => t.name.toLowerCase() === q.trim().toLowerCase());
  const canCreate = q.trim().length > 0 && !exactMatch;

  const addTag = (id: number) => {
    onChange([...selectedIds, id]);
    setQ('');
    inputRef.current?.focus();
  };

  const handleCreate = async () => {
    const name = q.trim();
    if (!name) return;
    const created = await createTag(name, kind);
    if (created) {
      onTagCreated(created);
      addTag(created.id);
    }
  };

  const handleKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (available.length > 0) addTag(available[0].id);
      else if (canCreate) void handleCreate();
    } else if (e.key === 'Backspace' && q === '' && selectedIds.length > 0) {
      onChange(selectedIds.slice(0, -1));
    }
  };

  const selectedTags = selectedIds
    .map((id) => allTags.find((t) => t.id === id))
    .filter((t): t is RcTag => !!t);

  const selectedChip = kind === 'good'
    ? 'bg-emerald-900/50 text-emerald-100 border-emerald-700'
    : 'bg-rose-900/50 text-rose-100 border-rose-700';

  const availableChip = kind === 'good'
    ? 'border-emerald-800/60 text-emerald-300 hover:bg-emerald-900/40 hover:text-emerald-100'
    : 'border-rose-800/60 text-rose-300 hover:bg-rose-900/40 hover:text-rose-100';

  return (
    <div>
      {/* Selected tags + search input */}
      <div
        className="flex flex-wrap gap-2 p-2.5 bg-gray-900 border border-gray-800 rounded cursor-text"
        onClick={() => inputRef.current?.focus()}
      >
        {selectedTags.map((t) => (
          <span
            key={t.id}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-base border ${selectedChip}`}
          >
            {t.name}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onChange(selectedIds.filter((id) => id !== t.id));
              }}
              className="opacity-70 hover:opacity-100"
            >
              ×
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={handleKey}
          placeholder={selectedIds.length === 0 ? `search or add new ${kind} tag…` : 'search or add…'}
          className="flex-1 min-w-[160px] bg-transparent outline-none text-lg py-1.5 text-gray-50 placeholder:text-gray-400"
        />
      </div>

      {/* Always-visible row of available tags + create button */}
      {(available.length > 0 || canCreate) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {available.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => addTag(t.id)}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-base border bg-gray-900/40 ${availableChip}`}
              title={`Used ${t.usage_count ?? 0} time${t.usage_count === 1 ? '' : 's'}`}
            >
              + {t.name}
            </button>
          ))}
          {canCreate && (
            <button
              type="button"
              onClick={handleCreate}
              className="inline-flex items-center px-3 py-1.5 rounded text-base border border-blue-700 bg-blue-900/30 text-blue-200 hover:bg-blue-900/60"
            >
              + create "{q.trim()}"
            </button>
          )}
        </div>
      )}
    </div>
  );
}
