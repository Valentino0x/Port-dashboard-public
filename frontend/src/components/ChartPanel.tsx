/**
 * Chart tab — a TradingView chart that follows this window's link group.
 *
 * Pop it out into its own window on a second monitor, put it in group A, and
 * every position row / idea hit / scan result clicked in another group-A
 * window redraws it. Two chart windows in the same group can show the same
 * name on different timeframes; in different groups they compare two names.
 *
 * Uses TradingView's free embeddable chart (an iframe), which is the web-shell
 * advantage over a native GUI: no chart engine of our own to maintain. It is a
 * research view only — nothing here places orders.
 */
import { useState, type FormEvent } from 'react';
import { useLinkedSymbol } from '../lib/groups';

const INTERVALS = [
  { id: '5', label: '5m' },
  { id: '15', label: '15m' },
  { id: '60', label: '1H' },
  { id: '240', label: '4H' },
  { id: 'D', label: 'D' },
  { id: 'W', label: 'W' },
  { id: 'M', label: 'M' },
] as const;
type Interval = (typeof INTERVALS)[number]['id'];

const INTERVAL_KEY = 'dashboard.chart.interval';

/** Map our broker symbols to something TradingView resolves. */
export function toTradingViewSymbol(raw: string): string {
  let s = raw.trim().toUpperCase();
  if (!s) return s;
  // Option symbols (e.g. "SPY 240920C500") — chart the underlying.
  if (s.includes(' ')) s = s.split(' ')[0];
  // Continuous futures "/ES" → "ES1!"; dated "ESZ26" → "ESZ2026".
  if (s.startsWith('/')) return `${s.slice(1)}1!`;
  const dated = s.match(/^([A-Z]{1,3})([FGHJKMNQUVXZ])(\d{2})$/);
  if (dated) return `${dated[1]}${dated[2]}20${dated[3]}`;
  // Crypto pairs from Coinbase-style "BTC-USD".
  const pair = s.match(/^([A-Z]{2,6})-(USD|USDT|USDC)$/);
  if (pair) return `${pair[1]}${pair[2]}`;
  return s; // equities pass through as-is (TradingView resolves "BRK.B" itself)
}

function embedUrl(symbol: string, interval: Interval): string {
  const p = new URLSearchParams({
    symbol,
    interval,
    theme: 'dark',
    style: '1',
    timezone: 'America/New_York',
    locale: 'en',
    toolbarbg: '030712',
    hidesidetoolbar: '0',
    withdateranges: '1',
    allow_symbol_change: '0',
    saveimage: '0',
    studies: 'MASimple@tv-basicstudies',
  });
  return `https://s.tradingview.com/widgetembed/?${p.toString()}#{"backgroundColor":"#030712","gridColor":"#1f2937"}`;
}

export default function ChartPanel() {
  const link = useLinkedSymbol();
  const [interval, setIntervalState] = useState<Interval>(() => {
    try {
      const saved = localStorage.getItem(INTERVAL_KEY);
      return (INTERVALS.some((i) => i.id === saved) ? saved : 'D') as Interval;
    } catch { return 'D'; }
  });
  const [typed, setTyped] = useState('');

  function setInterval(i: Interval) {
    setIntervalState(i);
    try { localStorage.setItem(INTERVAL_KEY, i); } catch { /* ignore */ }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const s = typed.trim().toUpperCase();
    if (!s) return;
    if (link.group) link.publish(s, 'chart');
    else setLocal(s);
    setTyped('');
  }

  // An unlinked chart window still needs a symbol of its own.
  const [local, setLocal] = useState<string | null>(null);
  const symbol = link.group ? link.symbol : local;

  return (
    <div className="flex flex-col h-full min-h-screen bg-gray-950 text-gray-100">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-800 bg-gray-900/60">
        <form onSubmit={submit} className="flex items-center gap-1">
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={symbol ?? 'symbol'}
            spellCheck={false}
            className="w-28 bg-gray-950 border border-gray-800 rounded px-2 py-1 text-sm font-mono uppercase focus:outline-none focus:border-gray-600"
          />
          <button type="submit" className="h-7 px-2 rounded border border-gray-800 text-xs text-gray-400 hover:text-gray-200 hover:border-gray-600">
            go
          </button>
        </form>
        <span className="font-mono text-lg font-semibold text-gray-100 ml-2">{symbol ?? <span className="text-gray-600 text-sm">select a symbol in any linked window</span>}</span>
        <div className="ml-auto flex items-center gap-1">
          {INTERVALS.map((i) => (
            <button
              key={i.id}
              onClick={() => setInterval(i.id)}
              className={`h-7 px-2 rounded text-xs font-mono border transition-colors ${
                interval === i.id ? 'bg-gray-800 border-gray-600 text-gray-100' : 'border-gray-800 text-gray-500 hover:text-gray-300'
              }`}
            >
              {i.label}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 min-h-[480px]">
        {symbol ? (
          <iframe
            key={`${symbol}|${interval}`}
            title={`${symbol} chart`}
            src={embedUrl(toTradingViewSymbol(symbol), interval)}
            className="w-full h-full min-h-[480px] block border-0"
            allow="clipboard-write"
          />
        ) : (
          <div className="h-full flex items-center justify-center text-gray-600 text-sm">
            Click a position, idea, or scan row in a window on group {link.group ?? '—'} to load a chart.
          </div>
        )}
      </div>
    </div>
  );
}
