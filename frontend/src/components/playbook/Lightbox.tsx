/** Full-screen screenshot viewer: ←/→ to step, Esc or a click outside to close. */
import { useEffect, useRef, useState } from 'react';
import type { PlaybookImage } from './types';
import { SECTION_LABEL } from './types';

interface Props {
  images: PlaybookImage[];
  start: number;
  onClose: () => void;
  /** A line under the caption per image, e.g. the entry it came from. */
  note?: (img: PlaybookImage) => string | null;
}

export default function Lightbox({ images, start, onClose, note }: Props) {
  const [i, setI] = useState(Math.min(Math.max(start, 0), Math.max(images.length - 1, 0)));
  const n = images.length;
  const box = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);

  // Focus moves into the viewer, so Enter or Space can't press the button
  // behind it, and goes back to whatever opened it on close.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtn.current?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setI((x) => (x + 1) % n); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); setI((x) => (x - 1 + n) % n); }
      else if (e.key === 'Tab') {
        // Tab cycles through the viewer's own buttons only.
        const buttons = Array.from(box.current?.querySelectorAll('button') ?? []);
        if (!buttons.length) return;
        e.preventDefault();
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : (at + 1) % buttons.length;
        buttons[next].focus();
      }
    };
    // Capture phase, so an Esc here never reaches the form underneath.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [n, onClose]);

  if (!n) return null;
  const img = images[Math.min(i, n - 1)];
  const sub = note?.(img);

  return (
    <div
      ref={box}
      className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Screenshot viewer"
    >
      <button
        ref={closeBtn}
        type="button"
        onClick={onClose}
        className="absolute top-3 right-4 text-3xl leading-none text-gray-300 hover:text-white"
        title="Close (Esc)"
      >
        ×
      </button>
      {n > 1 && (
        <>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setI((x) => (x - 1 + n) % n); }}
            className="absolute left-2 top-1/2 -translate-y-1/2 w-12 h-20 rounded bg-gray-900/60 hover:bg-gray-800 text-3xl text-gray-200"
            title="Previous (←)"
          >
            ‹
          </button>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); setI((x) => (x + 1) % n); }}
            className="absolute right-2 top-1/2 -translate-y-1/2 w-12 h-20 rounded bg-gray-900/60 hover:bg-gray-800 text-3xl text-gray-200"
            title="Next (→)"
          >
            ›
          </button>
        </>
      )}
      <img
        key={img.id}
        src={img.url}
        alt={img.caption ?? ''}
        onClick={(e) => e.stopPropagation()}
        className="max-w-[92vw] max-h-[84vh] object-contain rounded shadow-2xl"
      />
      <div className="mt-3 text-center font-mono" onClick={(e) => e.stopPropagation()}>
        {img.caption && <div className="text-base text-gray-100">{img.caption}</div>}
        <div className="text-xs text-gray-400 mt-1">
          {SECTION_LABEL[img.section]}{sub ? ` · ${sub}` : ''}{n > 1 ? ` · ${i + 1} / ${n}` : ''}
        </div>
      </div>
    </div>
  );
}
