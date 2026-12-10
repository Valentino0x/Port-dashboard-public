/**
 * Daily Five review screen (Idea Engine tab → Daily Five): the nightly
 * watchlist draft — image card, thread (editable), PDF, Substack text — and
 * the one button that posts it to X. Nothing posts without that click.
 * Below it, the private scorecard of every past list.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const BTN = 'text-sm font-mono px-3 py-1.5 rounded border disabled:opacity-40 disabled:cursor-not-allowed';
const BTN_N = `${BTN} border-gray-700 text-gray-200 hover:bg-gray-800`;
const BTN_P = `${BTN} border-sky-500/50 bg-sky-500/20 text-sky-100 hover:bg-sky-500/30`;

type Status = 'draft' | 'posting' | 'posted' | 'failed' | 'skipped';

interface XPosting { configured: boolean; connected: boolean; canPost: boolean; user: string | null; grantedScopes: string[] | null }
interface Summary { lists: { date: string; status: Status; symbols: string[]; postedAt: string | null }[]; ready: string | null; building: boolean; x: XPosting }
interface Pick {
  rank: number; symbol: string; name: string | null; kind: 'setup' | 'mover'; label: string; held: boolean;
  stats: { close: number; chg1d: number | null };
  setup?: { plan: { entry: number; stop: number; target: number; riskReward: number | null } };
  mover?: { events: { title: string }[] };
}
interface ListView {
  date: string; status: Status; trigger: string | null; createdAt: string; updatedAt: string;
  facts: { date: string; forDate: string; picks: Pick[]; skipped: { symbol: string; kind: string; reason: string }[] };
  content: { headline: string; intro: string; source: 'claude' | 'template'; note?: string };
  posts: { text: string; media: string | null }[];
  checks: { field: string; numbers: string[] }[];
  model: string | null; costUsd: number; renderedAt: string | null; renderError: string | null;
  postedIds: (string | null)[]; postedAt: string | null; postError: string | null; skipReason: string | null;
  files: string[]; pdf: string; blockers: string[]; x?: XPosting;
}
interface ScoreRow {
  date: string; rank: number; symbol: string; kind: 'setup' | 'mover'; label: string; held: boolean;
  excess: Record<string, number | null>; shadow: { status: string; r: number | null; entryKind: string }[];
}
interface Scorecard { rows: ScoreRow[]; summary: { kind: string; horizon: number; n: number; meanExcess: number | null; beatRate: number | null }[] }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { error?: string }).error ?? ''; } catch { /* not JSON */ }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}
const send = (method: string, body?: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

/** X's weighted length (same rule as the backend's xLength). */
function xLength(text: string): number {
  let n = 0;
  const rest = text.replace(/https?:\/\/\S+/g, () => { n += 23; return ''; });
  for (const ch of rest) {
    const cp = ch.codePointAt(0)!;
    n += (cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247)) ? 1 : 2;
  }
  return n;
}

const STATUS_STYLE: Record<Status, string> = {
  draft: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  posting: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
  posted: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  failed: 'bg-red-500/15 text-red-300 border-red-500/40',
  skipped: 'bg-gray-700/40 text-gray-400 border-gray-600',
};

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`);
const tone = (v: number | null | undefined) => (v === null || v === undefined ? 'text-gray-600' : v > 0 ? 'text-emerald-400' : v < 0 ? 'text-red-400' : 'text-gray-400');

export default function DailyFivePanel() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [view, setView] = useState<ListView | null>(null);
  const [drafts, setDrafts] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [score, setScore] = useState<Scorecard | null>(null);

  const loadSummary = useCallback(async () => {
    const s = await req<Summary>('/api/daily-five');
    setSummary(s);
    setDate((d) => d ?? s.lists[0]?.date ?? null);
    return s;
  }, []);

  const loadView = useCallback(async (d: string) => {
    const v = await req<ListView>(`/api/daily-five/${d}`);
    setView(v);
    setDrafts(v.posts.map((p) => p.text));
  }, []);

  useEffect(() => { loadSummary().catch((e) => setError((e as Error).message)); }, [loadSummary]);
  useEffect(() => { if (date) loadView(date).catch((e) => setError((e as Error).message)); else setView(null); }, [date, loadView]);
  useEffect(() => { req<Scorecard>('/api/daily-five/scorecard').then(setScore).catch(() => setScore(null)); }, [summary?.lists.length]);

  // While a build or a post runs server-side, poll.
  useEffect(() => {
    if (!summary?.building && view?.status !== 'posting') return;
    const t = setInterval(() => {
      loadSummary().catch(() => undefined);
      if (date) loadView(date).catch(() => undefined);
    }, 4000);
    return () => clearInterval(t);
  }, [summary?.building, view?.status, date, loadSummary, loadView]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    setNote(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const dirty = useMemo(() => !!view && drafts.some((t, i) => t !== view.posts[i]?.text), [drafts, view]);
  const editable = view?.status === 'draft' || view?.status === 'failed';
  const stamp = view?.renderedAt ? encodeURIComponent(view.renderedAt) : '0';
  const file = (name: string) => (view ? `/api/daily-five/${view.date}/file/${encodeURIComponent(name)}?v=${stamp}` : '');
  const hasList = (d: string | null) => !!d && !!summary?.lists.some((l) => l.date === d);
  const x = view?.x ?? summary?.x;

  const build = (force: boolean) => run(force ? 'rebuild' : 'build', async () => {
    const target = force ? view?.date : summary?.ready ?? undefined;
    const v = await req<ListView | null>('/api/daily-five/build', send('POST', { date: target, force }));
    await loadSummary();
    if (v) { setDate(v.date); setView(v); setDrafts(v.posts.map((p) => p.text)); }
  });

  const save = () => run('save', async () => {
    const v = await req<ListView>(`/api/daily-five/${view!.date}/posts`, send('PUT', { texts: drafts }));
    setView({ ...v, x: view?.x }); setDrafts(v.posts.map((p) => p.text));
    setNote('Thread saved.');
  });

  const post = () => {
    if (!view) return;
    const warn = view.checks.length ? `\n\n${view.checks.reduce((n, c) => n + c.numbers.length, 0)} number(s) in Claude's text aren't in the fact sheet — check them first.` : '';
    if (!window.confirm(`Post the ${view.facts.forDate} Daily Five to X as @${x?.user ?? '?'}?\n\n${view.posts.length} posts, ${view.posts.filter((p) => p.media).length} images. This publishes publicly.${warn}`)) return;
    void run('post', async () => {
      const v = await req<ListView>(`/api/daily-five/${view.date}/post`, send('POST', { confirm: true }));
      setView({ ...v, x: view.x });
      await loadSummary();
      setNote(v.status === 'posted' ? 'Posted to X.' : null);
    });
  };

  const copy = (kind: 'md' | 'html') => run(`copy-${kind}`, async () => {
    const res = await fetch(file(kind === 'md' ? 'substack.md' : 'substack.html'));
    if (!res.ok) throw new Error('render the list first');
    const text = await res.text();
    if (kind === 'html' && 'ClipboardItem' in window) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([text], { type: 'text/html' }), 'text/plain': new Blob([text.replace(/<[^>]+>/g, '')], { type: 'text/plain' }) })]);
    } else {
      await navigator.clipboard.writeText(text);
    }
    setNote(kind === 'md' ? 'Substack markdown copied.' : 'Formatted post copied — paste into the Substack editor, then upload the chart images.');
  });

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className={`${CARD} p-4 space-y-3`}>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3 flex-wrap">
            <span className={LABEL}>Daily Five</span>
            <select
              className="bg-gray-950 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-gray-200"
              value={date ?? ''}
              onChange={(e) => setDate(e.target.value || null)}
            >
              {!summary?.lists.length && <option value="">no lists yet</option>}
              {summary?.lists.map((l) => (
                <option key={l.date} value={l.date}>{l.date} · {l.status} · {l.symbols.join(' ')}</option>
              ))}
            </select>
            {view && <span className={`text-xs font-mono px-2 py-0.5 rounded border ${STATUS_STYLE[view.status]}`}>{view.status}</span>}
            {view && <span className="text-xs font-mono text-gray-500">for {view.facts.forDate} · {view.content.source === 'claude' ? view.model : 'template text'} · ${view.costUsd.toFixed(3)}</span>}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {summary?.ready && !hasList(summary.ready) && (
              <button className={BTN_P} disabled={!!busy || summary.building} onClick={() => void build(false)}>
                {busy === 'build' || summary.building ? 'Building…' : `Build ${summary.ready}`}
              </button>
            )}
            {view && editable && (
              <button className={BTN_N} disabled={!!busy} onClick={() => { if (window.confirm('Rebuild this list? Picks and text are regenerated (a few cents of Claude); your edits are lost.')) void build(true); }}>
                {busy === 'rebuild' ? 'Rebuilding…' : 'Rebuild'}
              </button>
            )}
            {view && view.status !== 'skipped' && (
              <button className={BTN_N} disabled={!!busy} onClick={() => void run('render', async () => { const v = await req<ListView>(`/api/daily-five/${view.date}/render`, send('POST')); setView({ ...v, x: view.x }); })}>
                {busy === 'render' ? 'Rendering…' : 'Re-render'}
              </button>
            )}
            {view && editable && (
              <button className={BTN_N} disabled={!!busy} onClick={() => void run('skip', async () => { const v = await req<ListView>(`/api/daily-five/${view.date}/skip`, send('POST')); setView({ ...v, x: view.x }); await loadSummary(); })}>Skip</button>
            )}
            {view?.status === 'skipped' && view.facts.picks.length >= 3 && (
              <button className={BTN_N} disabled={!!busy} onClick={() => void run('unskip', async () => { const v = await req<ListView>(`/api/daily-five/${view.date}/unskip`, send('POST')); setView({ ...v, x: view.x }); await loadSummary(); })}>Bring back</button>
            )}
          </div>
        </div>

        {/* Messages */}
        {error && <div className="text-sm font-mono text-red-300 bg-red-500/10 border border-red-500/40 rounded px-3 py-2">{error}</div>}
        {note && <div className="text-sm font-mono text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded px-3 py-2">{note}</div>}
        {view?.content.note && <div className="text-sm font-mono text-amber-300">Template text: {view.content.note}</div>}
        {view?.renderError && <div className="text-sm font-mono text-red-300">Render failed: {view.renderError}</div>}
        {view?.postError && <div className="text-sm font-mono text-red-300">Posting stopped: {view.postError} — posts already up stay up; posting again continues from the next one.</div>}
        {view?.status === 'skipped' && <div className="text-sm font-mono text-gray-400">Skipped: {view.skipReason}</div>}
        {view && view.checks.length > 0 && (
          <div className="text-sm font-mono text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-3 py-2">
            Numbers Claude wrote that aren't in the fact sheet — check before posting:
            {view.checks.map((c) => <div key={c.field} className="text-amber-200/90 ml-2">· {c.field}: {c.numbers.join(', ')}</div>)}
          </div>
        )}
        {!view && summary && !summary.lists.length && (
          <div className="text-sm font-mono text-gray-500 py-4">
            No lists yet. A draft builds after each night's scan and JACK pipeline{summary.ready ? `; ${summary.ready} is ready now.` : '.'}
          </div>
        )}
      </div>

      {view && view.status !== 'skipped' && (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,420px)_minmax(0,1fr)] gap-4 items-start">
          {/* Card + files */}
          <div className={`${CARD} p-3 space-y-3`}>
            {view.files.includes('card.png')
              ? <a href={file('card.png')} target="_blank" rel="noreferrer"><img src={file('card.png')} alt="Daily Five card" className="w-full rounded border border-gray-800" /></a>
              : <div className="text-sm font-mono text-gray-500 py-10 text-center">not rendered</div>}
            <div className="flex flex-wrap gap-2">
              {view.files.includes(view.pdf) && <a className={BTN_N} href={file(view.pdf)} target="_blank" rel="noreferrer">PDF</a>}
              <button className={BTN_N} disabled={!!busy || !view.files.includes('substack.md')} onClick={() => void copy('html')}>Copy for Substack</button>
              <button className={BTN_N} disabled={!!busy || !view.files.includes('substack.md')} onClick={() => void copy('md')}>Copy markdown</button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {view.facts.picks.map((p) => {
                const name = view.files.find((f) => f.startsWith(`chart-${p.rank}-`));
                return name ? (
                  <a key={p.rank} href={`${file(name)}&download=1`} title={`Download ${name}`}>
                    <img src={file(name)} alt={`${p.symbol} chart`} className="w-full rounded border border-gray-800" />
                  </a>
                ) : null;
              })}
            </div>
            {view.facts.skipped.length > 0 && (
              <details className="text-xs font-mono text-gray-500">
                <summary className="cursor-pointer text-gray-400">Passed over ({view.facts.skipped.length})</summary>
                {view.facts.skipped.map((s, i) => <div key={i}>{s.symbol} ({s.kind}): {s.reason}</div>)}
              </details>
            )}
          </div>

          {/* Thread */}
          <div className={`${CARD} p-4 space-y-3`}>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <div className={LABEL}>X thread</div>
                <div className="text-xs font-mono text-gray-500 mt-1">
                  {x?.canPost ? `posts as @${x.user}` : x?.connected ? 'X is connected without posting rights — reconnect to grant tweet.write + media.write' : 'X is not connected'}
                  {' · ~$0.015 per post'}
                </div>
              </div>
              <div className="flex gap-2 flex-wrap">
                {(!x?.canPost) && (
                  <a className={BTN_N} href="/tweet-feed/x/login" target="_blank" rel="noreferrer" title={x?.configured ? 'Opens X; approve, then come back and refresh' : 'Set X_CLIENT_ID / X_CLIENT_SECRET in .env first'}>
                    {x?.connected ? 'Reconnect X' : 'Connect X'}
                  </a>
                )}
                {editable && <button className={BTN_N} disabled={!dirty || !!busy} onClick={() => void save()}>{busy === 'save' ? 'Saving…' : 'Save edits'}</button>}
                {editable && (
                  <button
                    className={BTN_P}
                    disabled={!!busy || dirty || view.blockers.length > 0}
                    title={dirty ? 'Save your edits first' : view.blockers.join('\n') || 'Post this thread to X'}
                    onClick={post}
                  >
                    {busy === 'post' ? 'Posting…' : view.status === 'failed' ? 'Resume posting' : 'Approve & post to X'}
                  </button>
                )}
              </div>
            </div>
            {editable && view.blockers.length > 0 && (
              <div className="text-xs font-mono text-gray-400">Can't post yet: {view.blockers.join(' · ')}</div>
            )}
            {view.posts.map((p, i) => {
              const text = drafts[i] ?? p.text;
              const len = xLength(text);
              const id = view.postedIds[i];
              return (
                <div key={i} className="flex gap-3 items-start border-t border-gray-800/70 pt-3">
                  <div className="w-24 shrink-0">
                    {p.media && view.files.includes(p.media)
                      ? <img src={file(p.media)} alt={p.media} className="w-full rounded border border-gray-800" />
                      : <div className="text-[10px] font-mono text-gray-600">{p.media ?? 'no image'}</div>}
                  </div>
                  <div className="flex-1 min-w-0">
                    <textarea
                      className="w-full bg-gray-950 border border-gray-800 rounded p-2 text-sm text-gray-100 font-sans leading-snug disabled:opacity-80"
                      rows={Math.min(9, text.split('\n').length + 1)}
                      value={text}
                      disabled={!editable || !!id}
                      onChange={(e) => setDrafts((d) => d.map((t, k) => (k === i ? e.target.value : t)))}
                    />
                    <div className="flex justify-between text-[11px] font-mono mt-1">
                      <span className={len > 280 ? 'text-red-400' : 'text-gray-500'}>{len}/280</span>
                      {id && <a className="text-sky-400 hover:underline" href={`https://x.com/i/status/${id}`} target="_blank" rel="noreferrer">on X ↗</a>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Scorecard */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-baseline justify-between gap-3 flex-wrap mb-3">
          <span className={LABEL}>Scorecard (private)</span>
          <span className="text-xs font-mono text-gray-500">close to close after the list's session, direction-adjusted, minus SPY</span>
        </div>
        {!score || score.rows.length === 0 ? (
          <div className="text-sm font-mono text-gray-500">No scored lists yet.</div>
        ) : (
          <>
            <table className="text-sm font-mono mb-4">
              <thead>
                <tr className="text-left text-xs text-gray-500 uppercase">
                  <th className="pr-6 py-1">Kind</th>
                  {[1, 5, 20].map((h) => <th key={h} className="pr-6 py-1 text-right">{h}d excess · beat · n</th>)}
                </tr>
              </thead>
              <tbody>
                {(['setup', 'mover', 'all'] as const).map((k) => (
                  <tr key={k} className="border-t border-gray-800/70">
                    <td className="pr-6 py-1 text-gray-300">{k}</td>
                    {[1, 5, 20].map((h) => {
                      const s = score.summary.find((x) => x.kind === k && x.horizon === h);
                      return (
                        <td key={h} className="pr-6 py-1 text-right">
                          <span className={tone(s?.meanExcess)}>{pct(s?.meanExcess)}</span>
                          <span className="text-gray-500"> · {s?.beatRate != null ? `${Math.round(s.beatRate * 100)}%` : '—'} · {s?.n ?? 0}</span>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="overflow-x-auto max-h-96 overflow-y-auto">
              <table className="w-full text-sm font-mono">
                <thead className="sticky top-0 bg-gray-900">
                  <tr className="text-left text-xs text-gray-500 uppercase">
                    <th className="py-1 pr-3">List</th><th className="py-1 pr-3">#</th><th className="py-1 pr-3">Name</th><th className="py-1 pr-3">Label</th>
                    <th className="py-1 pr-3 text-right">1d</th><th className="py-1 pr-3 text-right">5d</th><th className="py-1 pr-3 text-right">20d</th><th className="py-1">Shadow</th>
                  </tr>
                </thead>
                <tbody>
                  {score.rows.map((r) => (
                    <tr key={`${r.date}-${r.rank}`} className="border-t border-gray-800/70">
                      <td className="py-1 pr-3 text-gray-500">{r.date}</td>
                      <td className="py-1 pr-3 text-gray-600">{r.rank}</td>
                      <td className="py-1 pr-3 text-gray-100">{r.symbol}{r.held ? <span className="text-amber-300" title="held when listed"> •</span> : null}</td>
                      <td className="py-1 pr-3 text-gray-400">{r.label}</td>
                      {[1, 5, 20].map((h) => <td key={h} className={`py-1 pr-3 text-right ${tone(r.excess[h])}`}>{pct(r.excess[h])}</td>)}
                      <td className="py-1 text-gray-400">{r.shadow.map((s) => `${s.entryKind}: ${s.status}${s.r !== null ? ` ${s.r > 0 ? '+' : ''}${s.r.toFixed(2)}R` : ''}`).join(' · ') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
