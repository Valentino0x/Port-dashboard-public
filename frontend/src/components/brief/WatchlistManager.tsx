import { useState } from 'react';
import { useWatchlist } from '../../hooks/useWatchlist';

export default function WatchlistManager() {
  const { entries, loading, error, add, bulkAdd, remove, clear } = useWatchlist(true);
  const [ticker, setTicker] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const handleClear = async () => {
    if (!window.confirm(`Clear all ${entries.length} watchlist tickers?`)) return;
    setBusy(true);
    setAddError(null);
    try {
      await clear();
    } catch (e) {
      setAddError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async () => {
    // Accept a single ticker or a pasted list (comma / space / newline / semicolon separated).
    const tickers = Array.from(new Set(
      ticker
        .toUpperCase()
        .split(/[\s,;]+/)
        .map((t) => t.trim())
        .filter(Boolean),
    ));
    if (tickers.length === 0) return;
    setBusy(true);
    setAddError(null);
    try {
      if (tickers.length === 1) {
        // Single ticker — keep the optional note.
        await add(tickers[0], note.trim() || undefined);
      } else {
        // Pasted list — add all in one batch, refresh once.
        const failures = await bulkAdd(tickers);
        if (failures.length) setAddError(`Failed to add: ${failures.join(', ')}`);
      }
      setTicker('');
      setNote('');
    } catch (e) {
      setAddError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="flex items-center justify-between mb-3">
        <div className="text-xs font-mono uppercase tracking-[0.2em] text-gray-300">Watchlist</div>
        {entries.length > 0 && (
          <button
            onClick={handleClear}
            disabled={busy}
            className="text-xs font-mono px-2.5 py-1 text-gray-400 hover:text-red-300 hover:bg-red-500/10 rounded disabled:opacity-40"
          >
            Clear all
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-3">
        <input
          value={ticker}
          onChange={(e) => setTicker(e.target.value.toUpperCase())}
          onKeyDown={(e) => { if (e.key === 'Enter') handleAdd(); }}
          placeholder="TICKER  (or paste AAPL, MSFT, NVDA …)"
          className="flex-1 min-w-48 text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200 placeholder-gray-600 focus:border-blue-500/50 focus:outline-none uppercase"
        />
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') handleAdd(); }}
          placeholder="note (optional)"
          className="flex-1 min-w-40 text-sm bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200 placeholder-gray-600 focus:border-blue-500/50 focus:outline-none"
        />
        <button
          onClick={handleAdd}
          disabled={busy || !ticker.trim()}
          className="text-xs font-mono px-3 py-1.5 bg-blue-500/30 text-blue-200 hover:bg-blue-500/40 rounded disabled:opacity-40"
        >
          {busy ? 'Adding…' : 'Add'}
        </button>
      </div>

      {(error || addError) && (
        <div className="text-xs font-mono text-red-400 bg-red-500/10 rounded px-2 py-1 mb-2">{error || addError}</div>
      )}

      {loading && entries.length === 0 ? (
        <div className="text-gray-400 text-sm font-mono">Loading…</div>
      ) : entries.length === 0 ? (
        <div className="text-gray-400 text-sm font-mono">No watchlist tickers yet.</div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {entries.map((e) => (
            <span
              key={e.id}
              className="group inline-flex items-center gap-1.5 text-sm font-mono bg-gray-800/60 border border-gray-700 rounded px-2.5 py-1"
              title={e.note ?? undefined}
            >
              <span className="text-gray-100">{e.ticker}</span>
              {e.note && <span className="text-gray-400 max-w-32 truncate">· {e.note}</span>}
              <button
                onClick={() => remove(e.ticker)}
                className="text-gray-500 hover:text-red-400"
                title="Remove"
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
