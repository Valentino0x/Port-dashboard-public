/**
 * Getting screenshots in. Ctrl+V anywhere on an open form uploads the
 * clipboard's images to the active section — a window-level listener, so it
 * works with the focus in a text box, on a button or nowhere. Only a clipboard
 * that holds image files is intercepted; text pastes into fields as usual.
 * While a form is open, a drop that misses every drop zone is swallowed, so a
 * stray file can't navigate the window away from unsaved work.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isRasterImage } from './encode';

export function clipboardImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file' || !isRasterImage(item)) continue;
    const f = item.getAsFile();
    if (f) out.push(f);
  }
  if (!out.length) for (const f of Array.from(data.files ?? [])) if (isRasterImage(f)) out.push(f);
  return out;
}

const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && t.type === 'text');
}

export function usePasteAndDrop(onFiles: (files: File[]) => void, enabled = true) {
  const cb = useRef(onFiles);
  cb.current = onFiles;
  useEffect(() => {
    if (!enabled) return;
    const onPaste = (e: ClipboardEvent) => {
      const files = clipboardImages(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      cb.current(files);
    };
    // Text dragged into a text box keeps its native drop; anything else that
    // reaches the document unhandled is cancelled.
    const guard = (e: DragEvent) => {
      if (!hasFiles(e) && isEditable(e.target)) return;
      e.preventDefault();
    };
    window.addEventListener('paste', onPaste);
    document.addEventListener('dragover', guard);
    document.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('paste', onPaste);
      document.removeEventListener('dragover', guard);
      document.removeEventListener('drop', guard);
    };
  }, [enabled]);
}

/** A section card that takes dropped image files (and lights up while one is over it). */
export function DropZone({ onFiles, className = '', children, ...rest }: {
  onFiles: (files: File[]) => void;
  className?: string;
  children: ReactNode;
  onFocus?: () => void;
  onMouseDown?: () => void;
}) {
  const [over, setOver] = useState(false);
  return (
    <div
      {...rest}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false); }}
      onDrop={(e) => {
        setOver(false);
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        const files = Array.from(e.dataTransfer.files).filter(isRasterImage);
        if (files.length) onFiles(files);
      }}
      className={`${className} ${over ? 'ring-2 ring-blue-400' : ''}`}
    >
      {children}
    </div>
  );
}
