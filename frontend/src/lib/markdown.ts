/**
 * Markdown → sanitized HTML for the Playbook's text fields. Pure: the caller
 * hands in a DOMPurify instance (the browser's default one in Markdown.tsx, a
 * jsdom-backed one in tests/playbook-markdown.test.ts), so the same config is
 * what the test checks.
 *
 * What survives: the tags marked emits for GFM text (headings, lists, tables,
 * code, quotes, links, images). Images only from the Playbook's own image
 * route, so a note can never load a foreign URL (a tracking pixel) or a data:
 * blob; links only http(s)/mailto, opened outside the app.
 */
import { Marked } from 'marked';
import type { Config, DOMPurify } from 'dompurify';

export const PLAYBOOK_IMAGE_SRC = /^\/api\/playbook\/images\/\d+$/;
const SAFE_HREF = /^(?:https?:|mailto:)/i;

// An allow-list, not just the forbid-list: DOMPurify's defaults also pass
// svg <image>, <video>/<audio>/<source> and srcset, each of which can fetch a
// foreign URL.
const ALLOWED_TAGS = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'div', 'dl', 'dt',
  'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's',
  'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
];
const ALLOWED_ATTR = ['href', 'src', 'alt', 'title', 'align', 'colspan', 'rowspan', 'start', 'width', 'height', 'open'];
const FORBID_TAGS = ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'link', 'meta'];

const CONFIG: Config = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  FORBID_TAGS,
  FORBID_ATTR: ['style'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function createMarkdownRenderer(purify: DOMPurify): (md: string) => string {
  const marked = new Marked({ gfm: true, breaks: true });
  return (md: string): string => {
    if (!md) return '';
    // DOMPurify returns its input untouched where it can't run; never pass
    // raw HTML through in that case.
    if (!purify.isSupported) return `<pre>${escapeHtml(md)}</pre>`;
    const html = marked.parse(md, { async: false });
    const body = purify.sanitize(html, { ...CONFIG, RETURN_DOM: true });
    for (const img of Array.from(body.querySelectorAll('img'))) {
      if (!PLAYBOOK_IMAGE_SRC.test(img.getAttribute('src') ?? '')) img.remove();
    }
    for (const a of Array.from(body.querySelectorAll('a'))) {
      const href = a.getAttribute('href');
      if (href && SAFE_HREF.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      } else {
        a.removeAttribute('href');
      }
    }
    return body.innerHTML;
  };
}
