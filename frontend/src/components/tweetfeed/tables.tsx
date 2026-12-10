/**
 * The flow table and the news/chart feed. Rows carry the spec's badges:
 * direction colour, "confirmed" when another source posted the same
 * ticker/right/direction within 30 min, and a watchlist / position mark.
 */
import type { FlowView, NewsHit, Sentiment, TweetView } from './api';
import { daysToExpiry, fmtChicagoShort, fmtPremium, fmtPrice, fmtQty, fmtStrike } from './format';

export const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
export const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const TH = 'py-1.5 pr-3 whitespace-nowrap';
const TD = 'py-1.5 pr-3 whitespace-nowrap';

export function DirectionBadge({ direction }: { direction: 'bullish' | 'bearish' }) {
  const cls = direction === 'bullish' ? 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30' : 'text-red-400 bg-red-500/10 border-red-500/30';
  return <span className={`inline-block px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wider ${cls}`}>{direction}</span>;
}

export type TagTone = 'amber' | 'sky' | 'violet' | 'emerald' | 'red' | 'gray';

export function Tag({ children, tone, title }: { children: string; tone: TagTone; title?: string }) {
  const cls = {
    amber: 'text-amber-300 border-amber-500/40 bg-amber-500/10', sky: 'text-sky-300 border-sky-500/40 bg-sky-500/10',
    violet: 'text-violet-300 border-violet-500/40 bg-violet-500/10', emerald: 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10',
    red: 'text-red-300 border-red-500/40 bg-red-500/10', gray: 'text-gray-300 border-gray-600 bg-gray-700/30',
  }[tone];
  return <span className={`inline-block px-1 py-px rounded border text-[9px] uppercase tracking-wider ${cls}`} title={title}>{children}</span>;
}

export const SENTIMENT_TONE: Record<Sentiment, TagTone> = { bullish: 'emerald', bearish: 'red', neutral: 'gray', mixed: 'amber' };

/** The "news" tag on a flow row: the tone of the latest post, every summary in the tooltip. */
export function NewsTag({ news }: { news: NewsHit[] }) {
  if (!news.length) return null;
  const tip = news.map((n) => `${fmtChicagoShort(n.created_at)} @${n.handle} · ${n.sentiment}: ${n.summary}`).join('\n');
  return <Tag tone={SENTIMENT_TONE[news[0].sentiment]} title={tip}>{news.length > 1 ? `news ×${news.length}` : 'news'}</Tag>;
}

export function FlowTable({ rows, onTicker, fresh, onAddSip, onAddWatchlist, onSizer }: {
  rows: FlowView[];
  /** Click on a ticker: publish it to this window's link group. */
  onTicker?: (ticker: string) => void;
  /** Flow ids that just arrived live, for a brief highlight. */
  fresh?: Set<number>;
  onAddSip?: (r: FlowView) => void;
  onAddWatchlist?: (r: FlowView) => void;
  onSizer?: (r: FlowView) => void;
}) {
  if (rows.length === 0) {
    return <div className="py-8 text-center text-sm font-mono text-gray-500">No flow lines match.</div>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm font-mono">
        <thead>
          <tr className="text-left text-xs text-gray-500 uppercase">
            <th className={TH}>Posted (CT)</th>
            <th className={TH}>Source</th>
            <th className={TH}>Ticker</th>
            <th className={`${TH} text-right`}>Qty</th>
            <th className={TH}>Expiry</th>
            <th className={`${TH} text-right`}>Strike</th>
            <th className={TH}>Right</th>
            <th className={TH}>Side</th>
            <th className={TH}>Direction</th>
            <th className={`${TH} text-right`}>Price</th>
            <th className={`${TH} text-right`}>Premium</th>
            <th className="py-1.5 pr-3">Note</th>
            <th className={TH}></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const dte = daysToExpiry(r.expiry_date);
            const edge = r.in_position ? 'border-l-2 border-l-emerald-500' : r.on_watchlist ? 'border-l-2 border-l-amber-400' : 'border-l-2 border-l-transparent';
            const glow = fresh?.has(r.id) ? 'bg-sky-500/10' : '';
            return (
              <tr key={r.id} className={`border-t border-gray-800/70 hover:bg-gray-800/40 ${edge} ${glow}`}>
                <td className={`${TD} text-gray-400`} title={r.posted_at}>{fmtChicagoShort(r.posted_at)}</td>
                <td className={`${TD} text-gray-400`} title={r.display_name ?? r.handle}>@{r.handle}</td>
                <td className={TD}>
                  <button
                    type="button"
                    onClick={() => onTicker?.(r.ticker)}
                    className="font-bold text-gray-100 hover:text-sky-300"
                    title="Send this symbol to the window's link group"
                  >
                    {r.ticker}
                  </button>
                  <span className="ml-1.5 space-x-1">
                    {r.in_position && <Tag tone="sky">held</Tag>}
                    {r.on_watchlist && !r.in_position && <Tag tone="amber">watch</Tag>}
                    {r.confirmed && <Tag tone="violet">confirmed</Tag>}
                    {r.traded && <Tag tone="sky" title="A trade in your journal is linked to this flow">taken</Tag>}
                    <NewsTag news={r.news ?? []} />
                  </span>
                </td>
                <td className={`${TD} text-right`}>{fmtQty(r.qty)}</td>
                <td className={TD} title={r.expiry_date ? `${r.expiry_date}${dte !== null ? ` · ${dte}d` : ''}` : 'expiry did not resolve'}>
                  <span className={r.expiry_date ? 'text-gray-200' : 'text-amber-400'}>{r.expiry_text}</span>
                  {dte !== null && <span className="ml-1 text-[10px] text-gray-500">{dte}d</span>}
                </td>
                <td className={`${TD} text-right`}>{fmtStrike(r.strike)}</td>
                <td className={`${TD} ${r.right === 'C' ? 'text-emerald-300' : 'text-red-300'}`}>{r.right === 'C' ? 'Call' : 'Put'}</td>
                <td className={`${TD} text-gray-300`}>{r.side}</td>
                <td className={TD}><DirectionBadge direction={r.direction} /></td>
                <td className={`${TD} text-right`}>{fmtPrice(r.price)}</td>
                <td className={`${TD} text-right ${r.premium_usd !== null && r.premium_usd >= 1_000_000 ? 'text-gray-100 font-bold' : 'text-gray-300'}`}>{fmtPremium(r.premium_usd)}</td>
                <td className="py-1.5 pr-3 text-gray-500 max-w-[260px] truncate" title={r.note ?? ''}>{r.note ?? ''}</td>
                <td className={`${TD} text-right`}>
                  <div className="inline-flex items-center gap-1">
                    {onAddSip && (
                      <button
                        type="button"
                        onClick={() => onAddSip(r)}
                        className="px-1.5 py-0.5 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-[10px]"
                        title="Add to today's Stocks in Play"
                      >
                        +SiP
                      </button>
                    )}
                    {onAddWatchlist && !r.on_watchlist && !r.in_position && (
                      <button
                        type="button"
                        onClick={() => onAddWatchlist(r)}
                        className="px-1.5 py-0.5 rounded bg-gray-800 hover:bg-gray-700 text-amber-300/90 text-[10px]"
                        title="Add to Watchlist"
                      >
                        +Watch
                      </button>
                    )}
                    {onSizer && (
                      <button
                        type="button"
                        onClick={() => onSizer(r)}
                        className="px-1.5 py-0.5 rounded bg-gray-800 hover:bg-gray-700 text-sky-300 text-[10px]"
                        title="Send to Position Sizer"
                      >
                        Size →
                      </button>
                    )}
                    <a href={r.url} target="_blank" rel="noreferrer" className="text-gray-500 hover:text-sky-300 ml-1" title="Open the post on X">↗</a>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function FeedList({ rows }: { rows: TweetView[] }) {
  if (rows.length === 0) {
    return <div className="py-8 text-center text-sm font-mono text-gray-500">No news or chart posts yet.</div>;
  }
  return (
    <ul className="divide-y divide-gray-800/70">
      {rows.map((t) => (
        <li key={t.id} className="py-3 flex gap-3">
          <div className="w-28 shrink-0 text-[11px] font-mono text-gray-500" title={t.created_at}>
            <div>{fmtChicagoShort(t.created_at)}</div>
            <div>@{t.author}</div>
            <div className="uppercase tracking-wider text-[9px] text-gray-600">{t.kind}</div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm text-gray-200 whitespace-pre-wrap break-words">{t.text.replace(/https?:\/\/t\.co\/\S+/g, '').trim()}</div>
            {t.extraction && (
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-gray-400" title="What the model read out of the post">
                <Tag tone={SENTIMENT_TONE[t.extraction.sentiment]}>{t.extraction.sentiment}</Tag>
                {t.extraction.tickers.map((s) => <span key={s} className="text-gray-200">${s}</span>)}
                {t.extraction.summary && <span className="text-gray-500">— {t.extraction.summary}</span>}
              </div>
            )}
            {t.media.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                {t.media.map((m, i) => (
                  <a key={`${t.id}-${i}`} href={m.url} target="_blank" rel="noreferrer" className="block">
                    <img
                      src={m.type === 'photo' ? m.url : m.thumbnail ?? m.url}
                      alt={m.type}
                      loading="lazy"
                      className="h-28 rounded border border-gray-800 object-cover"
                    />
                  </a>
                ))}
              </div>
            )}
          </div>
          <a href={t.url} target="_blank" rel="noreferrer" className="shrink-0 text-gray-500 hover:text-sky-300" title="Open the post on X">↗</a>
        </li>
      ))}
    </ul>
  );
}
