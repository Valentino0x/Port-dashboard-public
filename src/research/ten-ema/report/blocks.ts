/**
 * The report as a list of blocks, rendered to Markdown (markdown.ts) and to
 * HTML for the PDF (html.ts) from the same content, so the two never differ
 * and the number check reads one text.
 */
export type Block =
  | { kind: 'h1' | 'h2' | 'h3'; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'banner'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'table'; head: string[]; rows: string[][]; caption?: string; align?: ('l' | 'r')[] }
  | { kind: 'chart'; name: string; svg: string; caption: string };

/** The text the number check reads: every block's words (charts by caption only; their SVG is drawing, not text). */
export function blocksText(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'ul') out.push(...b.items);
    else if (b.kind === 'table') { if (b.caption) out.push(b.caption); out.push(b.head.join(' | ')); for (const r of b.rows) out.push(r.join(' | ')); }
    else if (b.kind === 'chart') out.push(b.caption);
    else out.push(b.text);
  }
  return out.join('\n');
}
