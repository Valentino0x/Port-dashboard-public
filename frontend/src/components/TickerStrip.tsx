import { useEffect, useState } from 'react';
import { useLinkedSymbol } from '../lib/groups';

interface Quote { symbol: string; price: number; changePct: number }

// Reference tickers for the strip. Equity/ETF via TradeStation, crypto via Coinbase.
const EQUITY = ['SPY', 'QQQ', 'DIA', 'IWM', 'GLD'];
const CRYPTO = ['BTC', 'ETH', 'SOL'];
const LABELS: Record<string, string> = { SPY: 'S&P 500', QQQ: 'Nasdaq', DIA: 'Dow', IWM: 'Russell', GLD: 'Gold' };

function fmtPrice(p: number): string {
  if (p >= 100) return p.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return p.toLocaleString('en-US', { maximumFractionDigits: p < 1 ? 4 : 2 });
}

export default function TickerStrip() {
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const link = useLinkedSymbol();

  useEffect(() => {
    let alive = true;
    const url = `/api/quotes?equity=${EQUITY.join(',')}&crypto=${CRYPTO.join(',')}`;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      fetch(url)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (alive && Array.isArray(d)) setQuotes(d); })
        .catch(() => {});
    };
    load();
    const id = setInterval(load, 15_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  if (quotes.length === 0) return null;

  return (
    <div className="px-6 py-2 border-b border-gray-800 overflow-x-auto">
      <div className="flex gap-6 text-xs font-mono whitespace-nowrap">
        {quotes.map((q) => {
          const up = q.changePct >= 0;
          return (
            <button
              key={q.symbol}
              type="button"
              onClick={() => link.publish(q.symbol, 'ticker-strip')}
              className="inline-flex items-center gap-1.5 hover:opacity-80 transition-opacity"
              title={`Open ${q.symbol} in linked panels`}
            >
              <span className="text-gray-400 uppercase tracking-wide">{LABELS[q.symbol] ?? q.symbol}</span>
              <span className="text-gray-200">${fmtPrice(q.price)}</span>
              <span className={up ? 'text-emerald-400' : 'text-red-400'}>
                {up ? '+' : ''}{q.changePct.toFixed(2)}%
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
