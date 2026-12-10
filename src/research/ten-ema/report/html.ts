/**
 * The report's HTML (the PDF's source): the same blocks as the Markdown, with
 * the charts inline as SVG, laid out for Letter paper. Self-contained: no
 * script, no external resource.
 */
import type { Block } from './blocks';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

/** **bold** → <b>; everything else escaped. */
const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');

export function blocksToHtml(blocks: Block[], title: string): string {
  const body: string[] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case 'h1': body.push(`<h1>${inline(b.text)}</h1>`); break;
      case 'h2': body.push(`<h2>${inline(b.text)}</h2>`); break;
      case 'h3': body.push(`<h3>${inline(b.text)}</h3>`); break;
      case 'p': body.push(`<p>${inline(b.text)}</p>`); break;
      case 'banner': body.push(`<div class="banner">${inline(b.text)}</div>`); break;
      case 'ul': body.push(`<ul>${b.items.map((i) => `<li>${inline(i)}</li>`).join('')}</ul>`); break;
      case 'table': {
        const al = (i: number) => (b.align?.[i] === 'r' ? ' class="r"' : '');
        body.push(`<table>${b.caption ? `<caption>${inline(b.caption)}</caption>` : ''}<thead><tr>${b.head.map((h, i) => `<th${al(i)}>${inline(h)}</th>`).join('')}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c, i) => `<td${al(i)}>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
        break;
      }
      case 'chart': body.push(`<figure>${b.svg}<figcaption>${inline(b.caption)}</figcaption></figure>`); break;
    }
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #111827; font-size: 10.5px; line-height: 1.45; margin: 0; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  h2 { font-size: 15px; margin: 18px 0 6px; border-bottom: 1px solid #e5e7eb; padding-bottom: 3px; page-break-after: avoid; }
  h3 { font-size: 12.5px; margin: 12px 0 4px; page-break-after: avoid; }
  p, li { margin: 4px 0; }
  ul { padding-left: 18px; }
  .banner { background: #fef3c7; border: 1px solid #f59e0b; padding: 7px 9px; margin: 8px 0; border-radius: 4px; }
  table { border-collapse: collapse; width: 100%; margin: 6px 0 10px; font-size: 9px; page-break-inside: avoid; }
  caption { text-align: left; font-style: italic; color: #374151; padding: 2px 0; }
  th, td { border-bottom: 1px solid #e5e7eb; padding: 2px 4px; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; font-weight: 600; }
  .r { text-align: right; font-variant-numeric: tabular-nums; }
  figure { margin: 8px 0; page-break-inside: avoid; }
  figure svg { width: 100%; height: auto; }
  figcaption { font-style: italic; color: #374151; }
</style></head>
<body>
${body.join('\n')}
</body></html>
`;
}
