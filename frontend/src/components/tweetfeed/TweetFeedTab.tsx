/**
 * Flow Feed tab — the tweet feed module's panel (src/tweet-feed/, README
 * there). Header: one health badge per followed account (click = filter to
 * it) and the desktop X reader's state. Sub-tabs: the parsed flow table with
 * filters, the news & chart feed, the performance slices (Phase 6), the
 * sources editor, the alert rules and the alert log. New posts arrive live
 * over the module's SSE stream: rows go to the top and a toast shows. Times
 * are America/Chicago.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLinkedSymbol } from '../../lib/groups';
import { sendToSizer } from '../../lib/handoff';
import { addSip, ApiError as ChecklistApiError, getToday } from '../brief/checklist/api';
import {
  EMPTY_FILTERS, extractNow, fetchContext, fetchFlows, fetchHealth, fetchNewsTickers, fetchTweets, PREMIUM_CHOICES, pollNow, requestXLogin,
  type FeedContext, type FeedHealth, type FlowFilters, type FlowView, type NewsTicker, type SourceHealth, type StreamEvent, type TweetView,
} from './api';
import { fmtAgo, fmtPremium, headline } from './format';
import AlertLog from './AlertLog';
import PerformancePanel from './PerformancePanel';
import RulesEditor from './RulesEditor';
import SourcesEditor, { STATUS_DOT } from './SourcesEditor';
import { CARD, FeedList, FlowTable, LABEL, SENTIMENT_TONE } from './tables';

type SubTab = 'flow' | 'feed' | 'performance' | 'sources' | 'rules' | 'alerts';
const SUB_TABS: { id: SubTab; label: string }[] = [
  { id: 'flow', label: 'Flow' },
  { id: 'feed', label: 'News & charts' },
  { id: 'performance', label: 'Performance' },
  { id: 'sources', label: 'Sources' },
  { id: 'rules', label: 'Alert rules' },
  { id: 'alerts', label: 'Alert log' },
];

const INPUT = 'bg-gray-950 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-gray-100 focus:outline-none focus:border-sky-500';
const BTN = 'text-xs font-mono px-2 py-1 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-40';

interface Toast {
  id: string;
  handle: string;
  title: string;
  body: string;
  url: string;
  bullish: boolean | null;
}

// ── Hooks ──────────────────────────────────────────────────────────────────

function usePolled<T>(fetcher: () => Promise<T>, intervalMs: number, enabled = true, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const ref = useRef(fetcher);
  ref.current = fetcher;
  const refresh = useCallback(async () => {
    try {
      setData(await ref.current());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    void refresh();
    if (!intervalMs) return;
    const id = setInterval(() => { if (document.visibilityState !== 'hidden') void refresh(); }, intervalMs);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, intervalMs, refresh, ...deps]);
  return { data, error, loading, refresh };
}

/** The module's SSE stream; the browser reconnects on its own. */
function useTweetStream(onTweet: (e: StreamEvent) => void): boolean {
  const [connected, setConnected] = useState(false);
  const cb = useRef(onTweet);
  cb.current = onTweet;
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/tweet-feed/api/stream');
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('tweet', (ev) => {
      try { cb.current(JSON.parse((ev as MessageEvent).data) as StreamEvent); } catch { /* malformed event */ }
    });
    return () => es.close();
  }, []);
  return connected;
}

// ── Header pieces ──────────────────────────────────────────────────────────

function HealthBadge({ s, active, onClick }: { s: SourceHealth; active: boolean; onClick: () => void }) {
  const tip = [
    `@${s.handle}${s.display_name ? ` · ${s.display_name}` : ''}`,
    `status ${s.status}${s.enabled ? '' : ' (disabled)'} · access ${s.access} · profile ${s.parser_profile}`,
    `last success ${s.last_success_at ? `${fmtAgo(s.last_success_at)} ago via ${s.last_source ?? '?'}` : 'never'}`,
    `${s.tweets} tweets · ${s.flows} flow lines`,
    s.last_error ? `error: ${s.last_error}` : null,
  ].filter(Boolean).join('\n');
  return (
    <button
      type="button"
      onClick={onClick}
      title={tip}
      className={`flex items-center gap-1.5 px-2 py-1 rounded border text-xs font-mono ${active ? 'border-sky-500/60 bg-sky-500/10 text-sky-200' : 'border-gray-800 bg-gray-900/80 text-gray-300 hover:border-gray-600'}`}
    >
      <span className={`w-2 h-2 rounded-full ${STATUS_DOT[s.status]}`} />
      @{s.handle}
      <span className="text-gray-500">{s.flows}</span>
    </button>
  );
}

function ReaderChip({ ctx, health, onLogin }: { ctx: FeedContext | null; health: FeedHealth | null; onLogin: () => void }) {
  const r = health?.reader ?? ctx?.reader ?? null;
  const browserSources = (health?.sources ?? []).filter((s) => s.access === 'browser' && s.enabled).length;
  if (!r || browserSources === 0) return null;
  const seenAgo = r.lastSeenAt ? Date.now() - Date.parse(r.lastSeenAt) : Infinity;
  const alive = seenAgo < 60_000;
  let text: string;
  let tone: string;
  if (!alive) { text = 'Desktop X reader offline — open the desktop app on the live computer'; tone = 'text-red-300 border-red-500/40'; }
  else if (r.loggedIn === false) { text = 'Desktop X reader: X login needed'; tone = 'text-amber-300 border-amber-500/40'; }
  else if (r.loggedIn) { text = `Desktop X reader: connected${r.machine ? ` on ${r.machine}` : ''}`; tone = 'text-emerald-300 border-emerald-500/40'; }
  else { text = 'Desktop X reader: starting'; tone = 'text-gray-300 border-gray-700'; }
  return (
    <div className={`flex items-center gap-2 px-2 py-1 rounded border bg-gray-900/80 text-xs font-mono ${tone}`} title={r.lastError ?? ''}>
      <span>{text}</span>
      {alive && r.loggedIn === false && <button type="button" className={BTN} onClick={onLogin}>Connect X…</button>}
    </div>
  );
}

/** Names in the news over the last day; click one to filter the flow table to it. */
function NewsStrip({ tickers, active, onPick }: { tickers: NewsTicker[]; active: string; onPick: (t: string) => void }) {
  if (!tickers.length) return null;
  const TONE_TEXT = { emerald: 'text-emerald-300', red: 'text-red-300', gray: 'text-gray-300', amber: 'text-amber-300', sky: 'text-sky-300', violet: 'text-violet-300' };
  return (
    <div className="flex flex-wrap items-center gap-1.5 mb-3">
      <span className="text-[10px] font-mono uppercase tracking-wider text-gray-500 mr-1" title="Tickers the news and chart posts were about in the last 24 hours">In the news</span>
      {tickers.slice(0, 24).map((t) => {
        const tone = t.bullish > t.bearish ? 'emerald' : t.bearish > t.bullish ? 'red' : SENTIMENT_TONE[t.latest.sentiment];
        const tip = `${t.n} post(s) · ${t.bullish} bullish / ${t.bearish} bearish\nlatest ${fmtAgo(t.latest.created_at)} ago @${t.latest.handle}: ${t.latest.summary}`;
        return (
          <button
            key={t.ticker}
            type="button"
            title={tip}
            onClick={() => onPick(active === t.ticker ? '' : t.ticker)}
            className={`px-1.5 py-0.5 rounded border text-[11px] font-mono ${active === t.ticker ? 'border-sky-500/60 bg-sky-500/10' : 'border-gray-800 bg-gray-900/80 hover:border-gray-600'} ${TONE_TEXT[tone]}`}
          >
            {t.ticker}{t.n > 1 && <span className="text-gray-500"> {t.n}</span>}
          </button>
        );
      })}
    </div>
  );
}

// ── Tab ────────────────────────────────────────────────────────────────────

export default function TweetFeedTab() {
  const [subTab, setSubTab] = useState<SubTab>('flow');
  const [filters, setFilters] = useState<FlowFilters>(EMPTY_FILTERS);
  const [live, setLive] = useState<FlowView[]>([]);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const link = useLinkedSymbol();

  const health = usePolled(fetchHealth, 15_000);
  const ctx = usePolled(fetchContext, 60_000);
  const flows = usePolled(() => fetchFlows(filters, 300), 60_000, subTab === 'flow', [filters]);
  const feed = usePolled(() => fetchTweets(filters.sources, ['news', 'chart'], 100), 60_000, subTab === 'feed', [filters.sources.join(',')]);
  const newsTickers = usePolled(() => fetchNewsTickers(24), 120_000, subTab === 'flow' || subTab === 'feed');

  // A fresh fetch supersedes the rows added live (they are in it, annotated).
  useEffect(() => { setLive([]); }, [flows.data]);

  const matchesFilters = useCallback((f: FlowView): boolean => {
    if (filters.sources.length && !filters.sources.some((h) => h.toLowerCase() === f.handle.toLowerCase())) return false;
    if (filters.ticker.trim() && f.ticker !== filters.ticker.trim().replace(/^\$/, '').toUpperCase()) return false;
    if (filters.right && f.right !== filters.right) return false;
    if (filters.side && f.side !== filters.side) return false;
    if (filters.minPremium && (f.premium_usd ?? 0) < Number(filters.minPremium)) return false;
    if (filters.from && f.posted_at < `${filters.from}T00:00:00.000Z`) return false;
    if (filters.to && f.posted_at > `${filters.to}T23:59:59.999Z`) return false;
    return true;
  }, [filters]);

  const onTweet = useCallback((e: StreamEvent) => {
    const watch = new Set(ctx.data?.watchlist ?? []);
    const held = new Set(ctx.data?.positions ?? []);
    const rows: FlowView[] = e.flows.map((f) => ({
      ...f, handle: e.handle, display_name: null, url: e.tweet.url, kind: e.tweet.kind, confirmed: false,
      on_watchlist: watch.has(f.ticker), in_position: held.has(f.ticker), news: [], traded: false,
    })).filter(matchesFilters);
    if (rows.length) {
      setLive((prev) => [...rows, ...prev.filter((p) => !rows.some((r) => r.id === p.id))]);
      setFresh((prev) => new Set([...prev, ...rows.map((r) => r.id)]));
      setTimeout(() => setFresh((prev) => { const next = new Set(prev); rows.forEach((r) => next.delete(r.id)); return next; }), 15_000);
    }
    const first = e.flows[0];
    const toast: Toast = {
      id: e.tweet.id,
      handle: e.handle,
      title: first ? `${first.ticker} · ${fmtPremium(first.premium_usd)} · ${first.right === 'C' ? 'call' : 'put'} ${first.side}${e.flows.length > 1 ? ` +${e.flows.length - 1}` : ''}` : e.tweet.kind,
      body: headline(e.tweet.text),
      url: e.tweet.url,
      bullish: first ? first.direction === 'bullish' : null,
    };
    setToasts((prev) => (prev.some((t) => t.id === toast.id) ? prev : [toast, ...prev].slice(0, 4)));
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== toast.id)), 10_000);
    if (subTab === 'feed' && e.tweet.kind !== 'flow') void feed.refresh();
  }, [ctx.data, matchesFilters, subTab, feed]);
  const streamUp = useTweetStream(onTweet);

  const toggleSource = (handle: string) => setFilters((f) => ({
    ...f, sources: f.sources.includes(handle) ? f.sources.filter((h) => h !== handle) : [...f.sources, handle],
  }));
  const set = <K extends keyof FlowFilters>(k: K, v: FlowFilters[K]) => setFilters((f) => ({ ...f, [k]: v }));

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setNotice(null);
    try { await fn(); setNotice(done); void health.refresh(); void flows.refresh(); } catch (err) { setNotice(err instanceof Error ? err.message : String(err)); }
    setTimeout(() => setNotice(null), 6_000);
  };

  const addToWatchlist = async (r: FlowView) => {
    setNotice(null);
    try {
      const note = `Flow @${r.handle}: ${fmtPremium(r.premium_usd)} ${r.right === 'C' ? 'Call' : 'Put'} ${r.side}`;
      const res = await fetch('/api/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticker: r.ticker, note }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNotice(`Added ${r.ticker} to Watchlist`);
      void ctx.refresh();
      void flows.refresh();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
    setTimeout(() => setNotice(null), 6_000);
  };

  const addToSip = async (r: FlowView) => {
    setNotice(null);
    try {
      const today = await getToday(true);
      const sessionId = today.daily?.id;
      if (!sessionId) throw new Error('No daily checklist session exists for today yet');
      const catalyst = `@${r.handle} ${fmtPremium(r.premium_usd)} ${r.right === 'C' ? 'Call' : 'Put'} ${r.side} ${r.expiry_text}${r.strike != null ? ` ${r.strike}` : ''}`.trim();
      await addSip(sessionId, {
        ticker: r.ticker,
        direction: r.direction === 'bullish' ? 'long' : 'short',
        catalyst_kind: 'flow',
        catalyst,
      });
      setNotice(`Added ${r.ticker} to today's Stocks in Play`);
    } catch (err) {
      if (err instanceof ChecklistApiError && err.status === 409) {
        setNotice(`${r.ticker} is already in today's Stocks in Play`);
      } else {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    }
    setTimeout(() => setNotice(null), 6_000);
  };

  const toSizer = (r: FlowView) => {
    sendToSizer({
      symbol: r.ticker,
      direction: r.direction === 'bullish' ? 'long' : 'short',
      instrument: r.ticker.startsWith('/') ? 'future' : 'equity',
      source: `flow @${r.handle}`,
    });
  };

  const rows: FlowView[] = [...live, ...(flows.data?.rows ?? []).filter((r) => !live.some((l) => l.id === r.id))];
  const sources = health.data?.sources ?? [];
  const relay = ctx.data?.alertRelay ?? false;

  return (
    <div className="p-4 max-w-[1500px] mx-auto">
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <h1 className="text-sm font-mono uppercase tracking-[0.2em] text-gray-400">Flow Feed</h1>
        <div className="flex flex-wrap items-center gap-1.5">
          {sources.map((s) => <HealthBadge key={s.id} s={s} active={filters.sources.includes(s.handle)} onClick={() => toggleSource(s.handle)} />)}
          {sources.length === 0 && !health.loading && <span className="text-xs font-mono text-gray-500">No sources yet — add one under Sources.</span>}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <ReaderChip ctx={ctx.data} health={health.data} onLogin={() => void act(() => requestXLogin(), 'Asked the desktop app to open the X login window')} />
          <span className={`text-[10px] font-mono uppercase tracking-wider ${streamUp ? 'text-emerald-400' : 'text-gray-500'}`} title="Live updates over the module's event stream">{streamUp ? 'live' : 'offline'}</span>
          <button type="button" className={BTN} onClick={() => void act(() => pollNow(), 'Polled every source')} title="Poll every public source now; browser sources are read by the desktop app">Poll now</button>
        </div>
      </div>

      {(health.error || notice) && (
        <div className={`mb-3 text-xs font-mono ${health.error ? 'text-red-300' : 'text-sky-300'}`}>{health.error ?? notice}</div>
      )}

      <div className="flex items-center gap-3 mb-3">
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {SUB_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider ${subTab === t.id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {subTab === 'flow' && flows.data && (
          <span className="text-[11px] font-mono text-gray-500">{flows.data.total.toLocaleString()} flow line(s){flows.data.total > rows.length ? `, showing ${rows.length}` : ''}</span>
        )}
        {!relay && subTab !== 'sources' && ctx.data && (
          <span className="ml-auto text-[10px] font-mono text-gray-600" title="ALERT_WEBHOOK_URL is empty, so Phase 5 pushes would stay in-app">no push relay configured</span>
        )}
      </div>

      {subTab === 'flow' && (
        <div className={`${CARD} p-3`}>
          <div className="flex flex-wrap items-end gap-2 mb-3">
            <label className="text-[10px] font-mono uppercase text-gray-500">Ticker<br />
              <input className={`${INPUT} w-28`} value={filters.ticker} onChange={(e) => set('ticker', e.target.value.toUpperCase())} placeholder="any" />
            </label>
            <label className="text-[10px] font-mono uppercase text-gray-500">Right<br />
              <select className={INPUT} value={filters.right} onChange={(e) => set('right', e.target.value as FlowFilters['right'])}>
                <option value="">Calls & puts</option><option value="C">Calls</option><option value="P">Puts</option>
              </select>
            </label>
            <label className="text-[10px] font-mono uppercase text-gray-500">Side<br />
              <select className={INPUT} value={filters.side} onChange={(e) => set('side', e.target.value as FlowFilters['side'])}>
                <option value="">Buyers & sellers</option><option value="buyer">Buyers</option><option value="seller">Sellers</option>
              </select>
            </label>
            <label className="text-[10px] font-mono uppercase text-gray-500">Premium<br />
              <select className={INPUT} value={filters.minPremium} onChange={(e) => set('minPremium', e.target.value)}>
                {PREMIUM_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </label>
            <label className="text-[10px] font-mono uppercase text-gray-500">From<br /><input type="date" className={INPUT} value={filters.from} onChange={(e) => set('from', e.target.value)} /></label>
            <label className="text-[10px] font-mono uppercase text-gray-500">To<br /><input type="date" className={INPUT} value={filters.to} onChange={(e) => set('to', e.target.value)} /></label>
            {filters.sources.length > 0 && (
              <span className="text-[11px] font-mono text-sky-300">sources: {filters.sources.map((h) => `@${h}`).join(', ')}</span>
            )}
            <button type="button" className={BTN} onClick={() => setFilters(EMPTY_FILTERS)}>Clear</button>
            <button type="button" className={BTN} onClick={() => void flows.refresh()} disabled={flows.loading}>Refresh</button>
            <span className="ml-auto text-[10px] font-mono text-gray-600">
              <span className="inline-block w-2 h-2 rounded-sm bg-emerald-500 mr-1" />held
              <span className="inline-block w-2 h-2 rounded-sm bg-amber-400 ml-3 mr-1" />watchlist
            </span>
          </div>
          {flows.error && <div className="mb-2 text-xs font-mono text-red-300">{flows.error}</div>}
          <NewsStrip tickers={newsTickers.data?.tickers ?? []} active={filters.ticker} onPick={(t) => set('ticker', t)} />
          <FlowTable
            rows={rows}
            fresh={fresh}
            onTicker={(t) => link.publish(t, 'tweet-feed')}
            onAddSip={(r) => void addToSip(r)}
            onAddWatchlist={(r) => void addToWatchlist(r)}
            onSizer={toSizer}
          />
        </div>
      )}

      {subTab === 'feed' && (
        <div className={`${CARD} p-3`}>
          <div className="flex flex-wrap items-center gap-3 mb-2">
            <div className={LABEL}>News & chart posts{filters.sources.length ? ` · ${filters.sources.map((h) => `@${h}`).join(', ')}` : ''}</div>
            {ctx.data?.news && (
              <span className="text-[10px] font-mono text-gray-500" title={ctx.data.news.lastSweep ? `last sweep ${fmtAgo(ctx.data.news.lastSweep.at)} ago: ${ctx.data.news.lastSweep.ok} ok, ${ctx.data.news.lastSweep.failed} failed${ctx.data.news.lastSweep.stopped ? ` — ${ctx.data.news.lastSweep.stopped}` : ''}` : 'no sweep yet'}>
                {ctx.data.news.enabled
                  ? <>extraction on · {ctx.data.news.model} · {ctx.data.news.ok} read{ctx.data.news.pending ? <span className="text-amber-300"> · {ctx.data.news.pending} pending</span> : null}{ctx.data.news.failed ? ` · ${ctx.data.news.failed} failed` : ''}</>
                  : <span className="text-amber-300">extraction off: {ctx.data.news.reason}</span>}
              </span>
            )}
            {ctx.data?.news?.enabled && ctx.data.news.pending > 0 && (
              <button type="button" className={BTN} onClick={() => void act(async () => { await extractNow(); await feed.refresh(); await ctx.refresh(); }, 'Extraction sweep done')}>Extract now</button>
            )}
          </div>
          <NewsStrip tickers={newsTickers.data?.tickers ?? []} active={filters.ticker} onPick={(t) => { set('ticker', t); setSubTab('flow'); }} />
          {feed.error && <div className="mb-2 text-xs font-mono text-red-300">{feed.error}</div>}
          <FeedList rows={(feed.data?.rows ?? []) as TweetView[]} />
        </div>
      )}

      {subTab === 'performance' && <PerformancePanel sources={filters.sources} />}

      {subTab === 'sources' && (
        <SourcesEditor health={health.data} profiles={ctx.data?.profiles ?? ['ctl', 'generic']} onChanged={() => { void health.refresh(); void ctx.refresh(); }} />
      )}

      {subTab === 'rules' && <RulesEditor sources={sources} />}

      {subTab === 'alerts' && <AlertLog />}

      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-40 w-80 space-y-2">
          {toasts.map((t) => (
            <a
              key={t.id}
              href={t.url}
              target="_blank"
              rel="noreferrer"
              className={`block rounded border p-3 shadow-lg backdrop-blur ${t.bullish === null ? 'border-gray-700 bg-gray-900/90' : t.bullish ? 'border-emerald-500/50 bg-emerald-950/80' : 'border-red-500/50 bg-red-950/80'}`}
            >
              <div className="text-[10px] font-mono uppercase tracking-wider text-gray-400">@{t.handle}</div>
              <div className="text-sm font-mono font-bold text-gray-100">{t.title}</div>
              <div className="text-xs font-mono text-gray-300 truncate">{t.body}</div>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
