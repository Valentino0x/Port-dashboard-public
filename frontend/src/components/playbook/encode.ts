/**
 * Screenshots are re-encoded in the browser before upload: WebP at quality
 * 0.9, the long side capped at 2560 px. A full-screen PNG of a chart is often
 * 2–6 MB; this keeps the database (which carries every image through a
 * hand-off) small without visibly softening the chart.
 */

export const MAX_SIDE = 2560;
const QUALITY = 0.9;

export interface Encoded { blob: Blob; width: number; height: number }

/** Image files a paste or drop may carry. SVG is never taken. */
export function isRasterImage(f: { type: string }): boolean {
  return /^image\//.test(f.type) && f.type !== 'image/svg+xml';
}

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file);
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export async function encodeForUpload(file: Blob): Promise<Encoded> {
  let decoded;
  try {
    decoded = await decode(file);
  } catch {
    throw new Error('not an image this browser can read');
  }
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas unavailable');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, width, height);
    // A browser without a WebP encoder hands back PNG (or null) instead.
    let blob = await toBlob(canvas, 'image/webp', QUALITY);
    if (!blob || blob.type !== 'image/webp') blob = await toBlob(canvas, 'image/png');
    if (!blob || (blob.type !== 'image/png' && blob.type !== 'image/webp')) throw new Error('could not encode the image');
    return { blob, width, height };
  } finally {
    decoded.close();
  }
}
