/**
 * Headlines for the linked symbol (or the whole market) from Massive's news
 * feed, with the feed's per-ticker sentiment as a ▲/▼ marker. Click a
 * headline to read it in the browser; click a ticker chip to follow it.
 * Headlines published since you last viewed the same feed get an amber dot.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { jackApi, type NewsItem, type NewsResponse } from '../api';
import { usePoll } from '../hooks';
import { openExternal } from '../windows';
import type { PanelProps } from './types';

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
};

const SHORT_PUBLISHER: Record<string, string> = {
  'Zacks Investment Research': 'zacks',
  'The Motley Fool': 'fool',
  'Benzinga': 'benzinga',
  'GlobeNewswire Inc.': 'globenews',
  'PR Newswire': 'prnews',
  'Business Wire': 'bizwire',
  'Investing.com': 'investing',
  'Seeking Alpha': 'seekalpha',
  'MarketWatch': 'mktwatch',
  'Forbes': 'forbes',
};
const shortPub = (p: string | null) => (p ? SHORT_PUBLISHER[p] ?? p.toLowerCase().split(/\s+/)[0] : '');

function sentimentFor(n: NewsItem, symbol: string | null) {
  const i = symbol ? n.insights.find((x) => x.ticker.toUpperCase() === symbol) : null;
  if (!i) return null;
  const s = i.sentiment.toLowerCase();
  return { mark: s === 'positive' ? '▲' : s === 'negative' ? '▼' : '•', cls: s === 'positive' ? 'text-emerald-400' : s === 'negative' ? 'text-red-400' : 'text-zinc-500', why: i.sentiment_reasoning ?? s };
}

const SEEN_PREFIX = 'dashboard.jack.newsSeen.';

/**
 * When this feed was last opened, read once per feed: the stored time moves
 * to "now" as soon as the feed opens, but the markers keep comparing against
 * the previous visit for as long as you stay on it. A feed never opened
 * before marks nothing — a wall of "new" on first use says nothing.
 */
function useLastSeen(feed: string | null): number | null {
  const [baseline, setBaseline] = useState<number | null>(null);
  useEffect(() => {
    if (!feed) { setBaseline(null); return; }
    let prev: number | null = null;
    try {
      const raw = localStorage.getItem(SEEN_PREFIX + feed);
      prev = raw ? Number(raw) || null : null;
      localStorage.setItem(SEEN_PREFIX + feed, String(Date.now()));
    } catch { /* private mode */ }
    setBaseline(prev);
  }, [feed]);
  return baseline;
}

export default function NewsPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const market = (node.state.market as boolean) ?? false;
  const target = market ? null : symbol;
  const lastSeen = useLastSeen(market ? '*' : target);
  const isNew = (n: NewsItem) => lastSeen !== null && Date.parse(n.publishedAt) > lastSeen;
  const news = usePoll<NewsResponse>(
    market || target ? `news:${target ?? '*'}` : null,
    () => jackApi<NewsResponse>(`/news?limit=80${target ? `&symbol=${encodeURIComponent(target)}` : ''}`),
    5 * 60_000,
  );

  const items = news.data?.items ?? [];
  const newCount = items.filter(isNew).length;

  const controls = (
    <>
      <label className="flex items-center gap-1 text-[11px] text-zinc-300 cursor-pointer select-none whitespace-nowrap" title="Market-wide headlines instead of the linked symbol">
        <input type="checkbox" checked={market} onChange={() => setState({ market: !market })} /> market
      </label>
      {newCount > 0 && <span className="text-[11px] text-amber-300 whitespace-nowrap" title="Published since you last opened this feed">{newCount} new</span>}
    </>
  );
  return (
    <div className="h-full min-h-0 overflow-auto text-[12px] leading-[16px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {!market && !symbol && <div className="p-2 text-zinc-500">pick a symbol, or tick “market”</div>}
      {news.data && !news.data.available && <div className="p-2 text-amber-300">{news.data.error}</div>}
      {news.data?.error && news.data.available && <div className="px-2 py-1 text-[11px] text-red-300">{news.data.error} — showing cached headlines</div>}
      {news.data && news.data.available && items.length === 0 && <div className="p-2 text-zinc-500">no headlines{target ? ` for ${target}` : ''}</div>}
      <table className="w-full border-collapse">
        <tbody>
          {items.map((n) => {
            const s = sentimentFor(n, target);
            return (
              <tr key={n.id} className="align-top hover:bg-zinc-800/40">
                <td className="pl-1.5 pr-2 py-[3px] font-mono text-[11px] text-zinc-400 whitespace-nowrap">
                  <span className={isNew(n) ? 'text-amber-300' : 'invisible'} title="new since your last look">●</span> {fmtTime(n.publishedAt)}
                </td>
                <td className="pr-2 py-[3px] font-mono text-[11px] text-zinc-500 whitespace-nowrap">{shortPub(n.publisher)}</td>
                <td className="pr-1.5 py-[3px]">
                  {s && <span className={`${s.cls} mr-1`} title={s.why}>{s.mark}</span>}
                  <a
                    href={n.url ?? undefined}
                    onClick={(e) => { e.preventDefault(); if (n.url) openExternal(n.url); }}
                    className="text-zinc-200 hover:text-white hover:underline decoration-zinc-600 cursor-pointer"
                    title={n.description ?? n.title}
                  >{n.title}</a>
                  {market && n.tickers.length > 0 && (
                    <span className="ml-1.5 font-mono text-[10.5px]">
                      {n.tickers.slice(0, 4).map((t) => (
                        <button key={t} onClick={() => publish(t)} className="mr-1 text-sky-300/90 hover:text-sky-200">{t}</button>
                      ))}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
