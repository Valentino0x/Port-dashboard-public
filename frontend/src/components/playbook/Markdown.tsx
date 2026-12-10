/**
 * Rendered markdown. The app's only dangerouslySetInnerHTML: the HTML comes
 * from lib/markdown.ts (marked → DOMPurify, images only from the Playbook's
 * own route, links only http(s)/mailto), never from anywhere else.
 */
import { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { createMarkdownRenderer } from '../../lib/markdown';

const render = createMarkdownRenderer(DOMPurify);

// No typography plugin here, so the rendered elements are styled from the wrapper.
const PROSE = [
  'text-base leading-relaxed text-gray-100 break-words',
  '[&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0',
  '[&_h1]:text-xl [&_h1]:font-semibold [&_h1]:mt-4 [&_h1]:mb-2',
  '[&_h2]:text-lg [&_h2]:font-semibold [&_h2]:mt-4 [&_h2]:mb-2',
  '[&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1',
  '[&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold',
  '[&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-6 [&_ol]:pl-6 [&_ul]:my-2 [&_ol]:my-2 [&_li]:my-0.5',
  '[&_a]:text-sky-300 [&_a]:underline [&_a:hover]:text-sky-200',
  '[&_strong]:font-semibold [&_strong]:text-white',
  '[&_blockquote]:border-l-2 [&_blockquote]:border-gray-600 [&_blockquote]:pl-3 [&_blockquote]:my-2 [&_blockquote]:text-gray-300',
  '[&_code]:font-mono [&_code]:text-[0.9em] [&_code]:bg-gray-800 [&_code]:px-1 [&_code]:rounded',
  '[&_pre]:bg-gray-950 [&_pre]:border [&_pre]:border-gray-800 [&_pre]:rounded [&_pre]:p-3 [&_pre]:my-2 [&_pre]:overflow-x-auto',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_table]:my-2 [&_table]:border-collapse [&_table]:text-sm [&_table]:font-mono',
  '[&_th]:border [&_th]:border-gray-700 [&_th]:px-2 [&_th]:py-1 [&_th]:bg-gray-900 [&_th]:text-left',
  '[&_td]:border [&_td]:border-gray-800 [&_td]:px-2 [&_td]:py-1',
  '[&_hr]:border-gray-700 [&_hr]:my-3',
  '[&_img]:max-w-full [&_img]:rounded [&_img]:my-2',
].join(' ');

export default function Markdown({ text, className = '' }: { text: string | null | undefined; className?: string }) {
  const html = useMemo(() => render(text ?? ''), [text]);
  if (!html) return null;
  return <div className={`${PROSE} ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
