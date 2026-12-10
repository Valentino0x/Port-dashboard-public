/** A markdown textarea with a Write / Preview toggle. */
import { useState } from 'react';
import Markdown from './Markdown';

const TEXTAREA =
  'w-full bg-gray-900 border border-gray-800 rounded px-3.5 py-2.5 text-base leading-relaxed text-gray-50 ' +
  'focus:outline-none focus:border-blue-600 min-h-[7rem] max-h-[70vh] [field-sizing:content] resize-y';

interface Props {
  value: string;
  onChange: (v: string) => void;
  onFocus?: () => void;
  placeholder?: string;
  rows?: number;
}

export default function MarkdownField({ value, onChange, onFocus, placeholder, rows = 4 }: Props) {
  const [preview, setPreview] = useState(false);
  return (
    <div>
      <div className="flex justify-end mb-1">
        <div className="flex rounded border border-gray-800 overflow-hidden text-xs font-mono">
          {(['write', 'preview'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setPreview(m === 'preview')}
              className={`px-2.5 py-1 uppercase tracking-wider ${
                preview === (m === 'preview') ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>
      {preview ? (
        <div
          className="min-h-[7rem] bg-gray-950 border border-gray-800 rounded px-3.5 py-2.5 cursor-text"
          onClick={() => { setPreview(false); onFocus?.(); }}
          title="Click to edit"
        >
          {value.trim() ? <Markdown text={value} /> : <span className="text-gray-600 italic">Nothing to preview.</span>}
        </div>
      ) : (
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={onFocus}
          rows={rows}
          placeholder={placeholder}
          spellCheck
          // Grows with its text (Chromium's field-sizing); rows is the floor elsewhere.
          className={TEXTAREA}
        />
      )}
    </div>
  );
}
