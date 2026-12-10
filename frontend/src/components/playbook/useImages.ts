/**
 * The screenshots of one entry or setup: uploads (re-encoded, one at a time so
 * a multi-image paste keeps its order), caption, section moves, reorder and
 * delete. Pending uploads are listed per section with their progress or error.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PlaybookImage, Section } from './types';
import { SECTION_LABEL, SECTION_ORDER } from './types';
import { deleteImage, reorderImages, updateImage, uploadImage, type ImageOwner } from './api';
import { encodeForUpload, isRasterImage } from './encode';

export interface PendingUpload {
  key: number;
  section: Section;
  name: string;
  stage: 'encoding' | 'uploading';
  progress: number;
  error: string | null;
}

export function sortImages(list: PlaybookImage[]): PlaybookImage[] {
  return [...list].sort((a, b) =>
    SECTION_ORDER[a.section] - SECTION_ORDER[b.section] || a.sort_order - b.sort_order || a.id - b.id);
}

// An upload outlives the view that started it (a tab switch mid-upload). One
// that fails after its view closed has no tile left to show the error in, so
// it is kept here for the Playbook tab to report.
export interface LateFailure { key: number; message: string }
let lateFailures: LateFailure[] = [];
let lateSeq = 0;
const lateListeners = new Set<() => void>();
const emitLate = () => { for (const l of lateListeners) l(); };

function reportLate(message: string) {
  lateFailures = [...lateFailures, { key: ++lateSeq, message }];
  emitLate();
}

export function dismissLateFailure(key: number) {
  lateFailures = lateFailures.filter((f) => f.key !== key);
  emitLate();
}

export function useLateUploadFailures(): LateFailure[] {
  return useSyncExternalStore(
    (l) => { lateListeners.add(l); return () => { lateListeners.delete(l); }; },
    () => lateFailures,
  );
}

export function useImages(resolveOwner: () => Promise<ImageOwner>) {
  const [images, setImages] = useState<PlaybookImage[]>([]);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [error, setError] = useState<string | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const seq = useRef(0);
  const ownerRef = useRef(resolveOwner);
  ownerRef.current = resolveOwner;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  // The pending list as of now (state lags a render), for idle().
  const pending = useRef<PendingUpload[]>([]);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const setPending = useCallback((fn: (u: PendingUpload[]) => PendingUpload[]) => {
    pending.current = fn(pending.current);
    setUploads(pending.current);
  }, []);

  const upload = useCallback((section: Section, files: File[]) => {
    const list = files.filter(isRasterImage);
    if (!list.length) {
      if (files.length) setError('Only image files can be added here.');
      return;
    }
    for (const file of list) {
      const key = ++seq.current;
      const name = file.name || 'pasted image';
      const patch = (p: Partial<PendingUpload>) => setPending((u) => u.map((x) => (x.key === key ? { ...x, ...p } : x)));
      setPending((u) => [...u, { key, section, name, stage: 'encoding', progress: 0, error: null }]);
      queue.current = queue.current.then(async () => {
        try {
          const owner = await ownerRef.current();
          const enc = await encodeForUpload(file);
          patch({ stage: 'uploading' });
          const img = await uploadImage(owner, section, enc.blob, { width: enc.width, height: enc.height }, (f) => patch({ progress: f }));
          setImages((all) => [...all.filter((i) => i.id !== img.id), img]);
          setPending((u) => u.filter((x) => x.key !== key));
        } catch (e) {
          const message = (e as Error).message;
          patch({ error: message });
          if (!mounted.current) reportLate(`${name} was not added to ${SECTION_LABEL[section]} (it failed after you left): ${message}`);
        }
      });
    }
  }, [setPending]);

  /** Resolves once every queued upload has settled, with the ones that failed while it waited. */
  const idle = useCallback(async (): Promise<PendingUpload[]> => {
    const failedBefore = new Set(pending.current.filter((u) => u.error).map((u) => u.key));
    // An upload queued while waiting extends the chain; wait for that too.
    for (let q = queue.current; ; q = queue.current) {
      await q;
      if (q === queue.current) break;
    }
    return pending.current.filter((u) => u.error && !failedBefore.has(u.key));
  }, []);

  const dismissUpload = useCallback((key: number) => setPending((u) => u.filter((x) => x.key !== key)), [setPending]);

  const replace = (img: PlaybookImage) => setImages((all) => all.map((i) => (i.id === img.id ? img : i)));

  const setCaption = useCallback(async (id: number, caption: string) => {
    try {
      replace(await updateImage(id, { caption: caption.trim() || null }));
    } catch (e) {
      setError(`Caption not saved: ${(e as Error).message}`);
    }
  }, []);

  const move = useCallback(async (id: number, section: Section) => {
    try {
      replace(await updateImage(id, { section }));
    } catch (e) {
      setError(`Screenshot not moved: ${(e as Error).message}`);
    }
  }, []);

  const remove = useCallback(async (id: number) => {
    try {
      await deleteImage(id);
      setImages((all) => all.filter((i) => i.id !== id));
    } catch (e) {
      setError(`Screenshot not deleted: ${(e as Error).message}`);
    }
  }, []);

  /** `ids` = one section's images in their new order. Shown at once, put back if the save fails. */
  const reorder = useCallback(async (ids: number[]) => {
    const before = new Map(imagesRef.current.map((i) => [i.id, i.sort_order]));
    setImages((all) => all.map((i) => (ids.includes(i.id) ? { ...i, sort_order: ids.indexOf(i.id) } : i)));
    try {
      await reorderImages(ids);
    } catch (e) {
      setImages((all) => all.map((i) => (ids.includes(i.id) && before.has(i.id) ? { ...i, sort_order: before.get(i.id)! } : i)));
      setError(`Order not saved: ${(e as Error).message}`);
    }
  }, []);

  const inSection = useCallback(
    (section: Section) => sortImages(images.filter((i) => i.section === section)),
    [images],
  );

  return {
    images: sortImages(images), setImages, inSection, uploads, upload, dismissUpload, idle,
    setCaption, move, remove, reorder, error, setError,
    busy: uploads.some((u) => !u.error),
  };
}
