/**
 * Universe manager: paste tickers (any reasonable format) or upload an
 * .xlsx/.csv, browse the list as chips (click = toggle active, ✕ = remove).
 */
import { useRef, useState } from 'react';
import { ImportResult, UniverseRow } from '../../hooks/useIdeas';

const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const BTN_SM = 'text-xs font-mono px-3 py-1.5 bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 rounded disabled:opacity-40 disabled:cursor-not-allowed';

interface Props {
  universe: UniverseRow[];
  importText: (text: string, replace: boolean) => Promise<ImportResult>;
  uploadFile: (file: File, replace: boolean) => Promise<ImportResult>;
  removeTicker: (ticker: string) => Promise<void>;
  toggleActive: (ticker: string, active: boolean) => Promise<void>;
  onError: (message: string) => void;
}

export default function UniverseManager({ universe, importText, uploadFile, removeTicker, toggleActive, onError }: Props) {
  const [text, setText] = useState('');
  const [replace, setReplace] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const activeCount = universe.filter((u) => u.active === 1).length;

  const report = (r: ImportResult) => {
    setMessage(
      r.mode === 'replace'
        ? `replaced — ${r.count} tickers`
        : `added ${r.added.length}${r.existing.length ? `, ${r.existing.length} already present` : ''}`,
    );
  };

  const confirmReplace = (): boolean =>
    !replace || window.confirm('Replace the ENTIRE universe with this import?');

  const doImportText = async () => {
    if (!text.trim() || !confirmReplace()) return;
    setImporting(true);
    try {
      report(await importText(text, replace));
      setText('');
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const doUpload = async (file: File | undefined) => {
    if (!file || !confirmReplace()) return;
    setImporting(true);
    try {
      report(await uploadFile(file, replace));
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setImporting(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  return (
    <div className={`${CARD} p-4 space-y-3`}>
      <div className="flex items-center justify-between">
        <div className={LABEL}>Universe</div>
        <div className="text-xs font-mono text-gray-500">
          {universe.length} tickers · {activeCount} active
        </div>
      </div>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={'Paste tickers — any format works:\nAAPL, MSFT NVDA\n$TSLA\nor a CSV with a Ticker column'}
        className="w-full h-24 bg-gray-950 border border-gray-800 rounded p-2 text-sm font-mono text-gray-200 placeholder:text-gray-600 focus:outline-none focus:border-gray-600 resize-y"
      />

      <div className="flex items-center gap-2 flex-wrap">
        <button className={BTN_SM} disabled={importing || !text.trim()} onClick={() => void doImportText()}>
          {importing ? 'Importing…' : 'Import pasted'}
        </button>
        <button className={BTN_SM} disabled={importing} onClick={() => fileInput.current?.click()}>
          Upload .xlsx / .csv
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".xlsx,.xlsm,.csv,.txt"
          className="hidden"
          onChange={(e) => void doUpload(e.target.files?.[0])}
        />
        <label className="flex items-center gap-1.5 text-xs font-mono text-gray-400 cursor-pointer select-none">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} className="accent-blue-500" />
          replace list
        </label>
      </div>

      {message && <div className="text-xs font-mono text-emerald-400">{message}</div>}

      {universe.length > 0 && (
        <div className="max-h-64 overflow-y-auto flex flex-wrap gap-1.5 pt-1">
          {universe.map((u) => (
            <span
              key={u.id}
              className={`group inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-mono cursor-pointer transition-colors ${
                u.active === 1
                  ? 'bg-gray-800 text-gray-200 hover:bg-gray-700'
                  : 'bg-gray-900 text-gray-600 line-through hover:bg-gray-800'
              }`}
              title={u.active === 1 ? 'Click to deactivate (kept but not scanned)' : 'Click to reactivate'}
              onClick={() => void toggleActive(u.ticker, u.active !== 1).catch((e) => onError((e as Error).message))}
            >
              {u.ticker}
              <button
                className="text-gray-600 hover:text-red-400"
                title="Remove"
                onClick={(e) => {
                  e.stopPropagation();
                  void removeTicker(u.ticker).catch((err) => onError((err as Error).message));
                }}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
