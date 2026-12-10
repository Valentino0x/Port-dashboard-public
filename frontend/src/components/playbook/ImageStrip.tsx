/**
 * One section's screenshots in a form: thumbnails in order (drag to reorder,
 * or onto another section's strip to move it there), caption edit, delete,
 * click for the lightbox, plus a file picker. Pasting (a window-level
 * listener) and dropped files (the section card's DropZone) are the form's;
 * the strip only reports that it is the active section when clicked or focused.
 */
import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { PlaybookImage, Section } from './types';
import type { PendingUpload } from './useImages';
import { isRasterImage } from './encode';

// The thumbnail being dragged. dataTransfer contents can't be read during
// dragover, and a drag between two strips needs to know where it started.
let dragging: { id: number; section: Section } | null = null;
const DRAG_TYPE = 'application/x-playbook-image';

export const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';
export const THUMB = 'w-40 h-24 shrink-0 rounded overflow-hidden';

interface Props {
  section: Section;
  images: PlaybookImage[];
  uploads: PendingUpload[];
  active?: boolean;
  onActivate?: () => void;
  onFiles: (files: File[]) => void;
  onReorder: (ids: number[]) => void;
  /** A thumbnail dropped here from another section's strip. */
  onMove?: (id: number, section: Section) => void;
  /** Sections offered in a thumbnail's edit row ("move to…"). */
  moveTargets?: { key: Section; label: string }[];
  onCaption: (id: number, caption: string) => void;
  onDelete: (id: number) => void;
  onOpen: (img: PlaybookImage) => void;
  onDismissUpload: (key: number) => void;
}

export default function ImageStrip(props: Props) {
  const { section, images, uploads, active, onActivate, onFiles, onReorder, onMove, onOpen, onDismissUpload } = props;
  const [over, setOver] = useState(false);
  const [dropAt, setDropAt] = useState<{ id: number; after: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const dropOnThumb = (target: PlaybookImage, after: boolean) => {
    if (!dragging || dragging.section !== section || dragging.id === target.id) return;
    const moving = dragging.id;
    const ids = images.map((i) => i.id).filter((id) => id !== moving);
    const at = ids.indexOf(target.id) + (after ? 1 : 0);
    ids.splice(at, 0, moving);
    onReorder(ids);
  };

  /** The keyboard's reorder (Shift+←/→ on a focused thumbnail): one place earlier or later. */
  const nudge = (img: PlaybookImage, delta: -1 | 1): boolean => {
    const ids = images.map((i) => i.id);
    const from = ids.indexOf(img.id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return false;
    ids.splice(from, 1);
    ids.splice(to, 0, img.id);
    onReorder(ids);
    return true;
  };

  return (
    <div
      tabIndex={0}
      onFocus={onActivate}
      onMouseDown={onActivate}
      // Dropped files are taken by the section card around the strip (DropZone);
      // the strip itself only takes thumbnails dragged in from another section.
      onDragOver={(e) => {
        if (dragging && dragging.section !== section && onMove) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          setOver(true);
        }
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={(e) => {
        setOver(false);
        if (!dragging) return;
        if (dragging.section !== section && onMove) { e.preventDefault(); onMove(dragging.id, section); }
        dragging = null;
      }}
      className={`rounded border border-dashed p-2 outline-none transition-colors ${
        over ? 'border-blue-400 bg-blue-900/20' : active ? 'border-blue-600/60 bg-blue-950/10' : 'border-gray-800'
      }`}
    >
      <div className="flex flex-wrap gap-3">
        {images.map((img, index) => (
          <Thumb
            key={img.id}
            img={img}
            index={index}
            onNudge={(delta) => nudge(img, delta)}
            indicator={dropAt?.id === img.id ? (dropAt.after ? 'after' : 'before') : null}
            onDragStartThumb={() => { dragging = { id: img.id, section }; }}
            onDragEndThumb={() => { dragging = null; setDropAt(null); }}
            onDragOverThumb={(e) => {
              if (!dragging || dragging.section !== section || dragging.id === img.id) return;
              e.preventDefault();
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              setDropAt({ id: img.id, after: e.clientX > r.left + r.width / 2 });
            }}
            onDropThumb={(e) => {
              if (!dragging || dragging.section !== section) return;
              e.preventDefault();
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              dropOnThumb(img, e.clientX > r.left + r.width / 2);
              dragging = null;
              setDropAt(null);
            }}
            onOpen={() => onOpen(img)}
            onCaption={(c) => props.onCaption(img.id, c)}
            onDelete={() => props.onDelete(img.id)}
            onMoveTo={props.moveTargets ? (s) => props.onMove?.(img.id, s) : undefined}
            moveTargets={props.moveTargets}
          />
        ))}
        {uploads.map((u) => (
          <div key={u.key} className={`${THUMB} border ${u.error ? 'border-red-800 bg-red-950/30' : 'border-gray-800 bg-gray-950'} p-2 flex flex-col justify-center text-xs font-mono`}>
            {u.error ? (
              <>
                <div className="flex items-start gap-1 text-red-300">
                  <span className="flex-1 break-words line-clamp-3">{u.error}</span>
                  <button type="button" onClick={() => onDismissUpload(u.key)} className="text-red-400 hover:text-red-200" title="Dismiss">×</button>
                </div>
                <div className="text-gray-500 truncate mt-1">{u.name}</div>
              </>
            ) : (
              <>
                <div className="text-gray-300">{u.stage === 'encoding' ? 'preparing…' : `uploading ${Math.round(u.progress * 100)}%`}</div>
                <div className="h-1 mt-2 bg-gray-800 rounded overflow-hidden">
                  <div className="h-full bg-blue-500 transition-all" style={{ width: `${u.stage === 'encoding' ? 5 : Math.max(5, u.progress * 100)}%` }} />
                </div>
              </>
            )}
          </div>
        ))}
        <button
          type="button"
          onClick={() => { onActivate?.(); fileRef.current?.click(); }}
          className={`${THUMB} border border-dashed border-gray-700 text-gray-500 hover:text-gray-300 hover:border-gray-500 text-xs font-mono flex flex-col items-center justify-center gap-1 px-2 text-center`}
        >
          <span className="text-xl leading-none">+</span>
          <span>{active ? 'Ctrl+V pastes here' : 'paste, drop or browse'}</span>
        </button>
        <input
          ref={fileRef}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []).filter(isRasterImage);
            e.target.value = '';
            if (files.length) onFiles(files);
          }}
        />
      </div>
    </div>
  );
}

function Thumb({ img, index, onNudge, indicator, onDragStartThumb, onDragEndThumb, onDragOverThumb, onDropThumb, onOpen, onCaption, onDelete, onMoveTo, moveTargets }: {
  img: PlaybookImage;
  index: number;
  onNudge: (delta: -1 | 1) => boolean;
  indicator: 'before' | 'after' | null;
  onDragStartThumb: () => void;
  onDragEndThumb: () => void;
  onDragOverThumb: (e: DragEvent<HTMLDivElement>) => void;
  onDropThumb: (e: DragEvent<HTMLDivElement>) => void;
  onOpen: () => void;
  onCaption: (caption: string) => void;
  onDelete: () => void;
  onMoveTo?: (s: Section) => void;
  moveTargets?: { key: Section; label: string }[];
}) {
  const [editing, setEditingState] = useState(false);
  const [draft, setDraft] = useState(img.caption ?? '');
  // Enter and the blur that follows both commit; only the first one counts.
  const open = useRef(false);
  const setEditing = (v: boolean) => { open.current = v; setEditingState(v); };
  // Moving a node in the DOM can drop its focus; a keyboard move puts it back.
  const imgRef = useRef<HTMLImageElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    imgRef.current?.focus();
  }, [index]);

  const commit = () => {
    if (!open.current) return;
    setEditing(false);
    if ((draft.trim() || null) !== (img.caption ?? null)) onCaption(draft);
  };

  return (
    <div className="w-40 shrink-0">
      <div
        draggable={!editing}
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, String(img.id));
          e.dataTransfer.effectAllowed = 'move';
          onDragStartThumb();
        }}
        onDragEnd={onDragEndThumb}
        onDragOver={onDragOverThumb}
        onDrop={onDropThumb}
        className={`group relative ${THUMB} bg-gray-950 border border-gray-800 cursor-grab active:cursor-grabbing ${
          indicator === 'before' ? 'shadow-[inset_3px_0_0_0_#60a5fa]' : indicator === 'after' ? 'shadow-[inset_-3px_0_0_0_#60a5fa]' : ''
        }`}
        title="Click (or Enter) to enlarge · drag (or Shift+←/→) to reorder"
      >
        {/* A focusable image rather than a <button>, so the drag still starts from the thumbnail itself. */}
        <img
          ref={imgRef}
          src={img.url}
          alt={img.caption ?? ''}
          draggable={false}
          loading="lazy"
          decoding="async"
          role="button"
          tabIndex={0}
          aria-label={`Enlarge ${img.caption ? `"${img.caption}"` : 'screenshot'}`}
          aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
          onClick={onOpen}
          // As a native button: Enter on keydown, Space on keyup (keydown only stops the scroll).
          onKeyUp={(e) => { if (e.key === ' ') { e.preventDefault(); onOpen(); } }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); onOpen(); }
            else if (e.key === ' ') e.preventDefault();
            else if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
              e.preventDefault();
              refocus.current = onNudge(e.key === 'ArrowLeft' ? -1 : 1);
            }
          }}
          className="w-full h-full object-cover focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400"
        />
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); if (window.confirm('Delete this screenshot?')) onDelete(); }}
          className="absolute top-1 right-1 w-6 h-6 rounded bg-black/70 text-gray-200 hover:bg-red-700 text-sm leading-none opacity-0 group-hover:opacity-100 focus:opacity-100"
          title="Delete screenshot"
        >
          ×
        </button>
      </div>
      {editing ? (
        <div
          className="mt-1 space-y-1"
          onBlur={(e) => {
            // Focus moving between the caption box and the section select keeps the editor open.
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) commit();
          }}
        >
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); commit(); }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(img.caption ?? ''); setEditing(false); }
            }}
            placeholder="caption"
            className="w-full bg-gray-900 border border-gray-700 rounded px-2 py-1 text-sm text-gray-50 focus:outline-none focus:border-blue-600"
          />
          {onMoveTo && moveTargets && (
            <select
              value={img.section}
              onChange={(e) => { commit(); onMoveTo(e.target.value as Section); }}
              className="w-full bg-gray-900 border border-gray-700 rounded px-1 py-1 text-xs text-gray-200"
              title="Move to another section"
            >
              {moveTargets.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => { setDraft(img.caption ?? ''); setEditing(true); }}
          className={`mt-1 w-full text-left text-sm truncate ${img.caption ? 'text-gray-300' : 'text-gray-600 italic'} hover:text-gray-100`}
          title={img.caption ?? 'Add a caption'}
        >
          {img.caption || 'add caption'}
        </button>
      )}
    </div>
  );
}

/** Read-only thumbnails for the entry and setup pages. */
export function ImageGrid({ images, onOpen, large = false, label }: {
  images: PlaybookImage[];
  onOpen: (img: PlaybookImage) => void;
  large?: boolean;
  label?: (img: PlaybookImage) => string | null;
}) {
  if (!images.length) return null;
  return (
    <div className={`grid gap-3 ${large ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4'}`}>
      {images.map((img) => (
        <figure key={img.id} className="min-w-0">
          <button
            type="button"
            onClick={() => onOpen(img)}
            className="block w-full aspect-[16/10] bg-gray-950 border border-gray-800 rounded overflow-hidden hover:border-gray-600"
            title="Click to enlarge"
          >
            <img src={img.url} alt={img.caption ?? ''} loading="lazy" decoding="async" className="w-full h-full object-contain" />
          </button>
          {(img.caption || label?.(img)) && (
            <figcaption className="mt-1 text-sm text-gray-300 truncate">
              {img.caption}
              {label?.(img) && <span className="text-gray-500">{img.caption ? ' · ' : ''}{label(img)}</span>}
            </figcaption>
          )}
        </figure>
      ))}
    </div>
  );
}
