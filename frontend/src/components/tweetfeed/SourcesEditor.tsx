/**
 * The sources editor: one row per followed account with its parser profile,
 * enabled toggle, priority, access mode and health; an add-handle form;
 * disable / purge. Purge asks first — it deletes the account's tweets too.
 */
import { useState } from 'react';
import { addSource, deleteSource, disconnectXApi, pollNow, reparse, updateSource, type FeedHealth, type SourceAccess, type SourceHealth, type XStatus } from './api';
import { fmtAgo, fmtChicagoShort } from './format';
import { CARD, LABEL } from './tables';

const INPUT = 'bg-gray-950 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-gray-100 focus:outline-none focus:border-sky-500';
const BTN = 'text-xs font-mono px-2 py-1 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-40';
const BTN_DANGER = 'text-xs font-mono px-2 py-1 rounded bg-red-500/20 text-red-200 hover:bg-red-500/30 disabled:opacity-40';
const TH = 'py-1.5 pr-3 whitespace-nowrap';

export const STATUS_DOT: Record<SourceHealth['status'], string> = {
  green: 'bg-emerald-400',
  amber: 'bg-amber-400',
  red: 'bg-red-500',
  disabled: 'bg-gray-600',
};

function Row({ s, profiles, xapiConnected, onChanged, onError }: {
  s: SourceHealth; profiles: string[]; xapiConnected: boolean; onChanged: () => void; onError: (msg: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    onError(null);
    try { await fn(); onChanged(); } catch (err) { onError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  };
  const purge = () => {
    const ok = window.confirm(`Delete @${s.handle} and its ${s.tweets} tweet(s) / ${s.flows} flow line(s)? This cannot be undone.\n\nUse Disable to keep the history.`);
    if (ok) void run(() => deleteSource(s.id, true));
  };
  return (
    <tr className={`border-t border-gray-800/70 ${s.enabled ? '' : 'opacity-60'}`}>
      <td className="py-1.5 pr-3 whitespace-nowrap">
        <span className={`inline-block w-2 h-2 rounded-full mr-2 ${STATUS_DOT[s.status]}`} />
        <span className="font-bold text-gray-100">@{s.handle}</span>
      </td>
      <td className="py-1.5 pr-3">
        <input
          className={`${INPUT} w-40`}
          defaultValue={s.display_name ?? ''}
          placeholder="display name"
          onBlur={(e) => { const v = e.target.value.trim(); if (v !== (s.display_name ?? '')) void run(() => updateSource(s.id, { display_name: v || null })); }}
        />
      </td>
      <td className="py-1.5 pr-3">
        <select className={INPUT} value={s.parser_profile} disabled={busy} onChange={(e) => void run(() => updateSource(s.id, { parser_profile: e.target.value }))}>
          {profiles.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      </td>
      <td className="py-1.5 pr-3">
        <select className={INPUT} value={s.access} disabled={busy} title="public: the backend reads it · browser: the desktop app's X reader, logged in as you · xapi: the X API with your login (pay-per-use)" onChange={(e) => void run(() => updateSource(s.id, { access: e.target.value as SourceAccess }))}>
          <option value="public">public</option>
          <option value="browser">browser</option>
          <option value="xapi" disabled={!xapiConnected && s.access !== 'xapi'}>xapi{xapiConnected || s.access === 'xapi' ? '' : ' (connect first)'}</option>
        </select>
      </td>
      <td className="py-1.5 pr-3">
        <input
          type="number"
          className={`${INPUT} w-16 text-right`}
          defaultValue={s.poll_priority}
          onBlur={(e) => { const v = Number(e.target.value); if (Number.isInteger(v) && v !== s.poll_priority) void run(() => updateSource(s.id, { poll_priority: v })); }}
        />
      </td>
      <td className="py-1.5 pr-3 text-right">{s.tweets.toLocaleString()}</td>
      <td className="py-1.5 pr-3 text-right">{s.flows.toLocaleString()}</td>
      <td className="py-1.5 pr-3 text-xs text-gray-400 max-w-[340px]">
        <div className="truncate" title={s.last_error ?? ''}>
          {s.status === 'disabled' ? 'disabled' : `${s.status} · last ok ${fmtAgo(s.last_success_at)} ago · via ${s.last_source ?? '—'}`}
          {s.consecutive_fails > 0 && <span className="text-amber-400"> · {s.consecutive_fails} fail(s)</span>}
        </div>
        {s.last_error && <div className="truncate text-red-300/80" title={s.last_error}>{s.last_error}</div>}
      </td>
      <td className="py-1.5 pr-3 whitespace-nowrap space-x-1">
        <button type="button" className={BTN} disabled={busy} onClick={() => void run(() => pollNow(s.handle))} title="Read this account now">Poll</button>
        <button type="button" className={BTN} disabled={busy} onClick={() => void run(() => reparse(s.handle))} title="Re-run the parser over this account's stored posts">Reparse</button>
        <button type="button" className={BTN} disabled={busy} onClick={() => void run(() => updateSource(s.id, { enabled: !s.enabled }))}>{s.enabled ? 'Disable' : 'Enable'}</button>
        <button type="button" className={BTN_DANGER} disabled={busy} onClick={purge}>Purge</button>
      </td>
    </tr>
  );
}

/** The X API login card: the paid, server-side reader for protected accounts. */
function XApiCard({ x, onChanged, onError }: { x: XStatus | null; onChanged: () => void; onError: (msg: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  if (!x) return null;
  const disconnect = async () => {
    if (!window.confirm('Disconnect the X API? Sources set to access = xapi stop being read until you connect again.')) return;
    setBusy(true);
    onError(null);
    try { await disconnectXApi(); onChanged(); } catch (err) { onError(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  };
  return (
    <div className={`${CARD} p-3`}>
      <div className="flex flex-wrap items-center gap-3">
        <div className={LABEL}>X API</div>
        {!x.configured && (
          <span className="text-xs font-mono text-gray-400">
            Not configured. Create an app at developer.x.com (OAuth 2.0 user authentication, read permissions), register the callback
            <span className="text-gray-200"> {x.redirectUri}</span>, and put its client id and secret in .env as X_CLIENT_ID / X_CLIENT_SECRET. Pay-per-use: X bills per post read. The desktop app's X reader is the free alternative.
          </span>
        )}
        {x.configured && !x.connected && (
          <>
            <span className="text-xs font-mono text-amber-300">Configured, not connected.</span>
            <a href="/tweet-feed/x/login" target="_blank" rel="noreferrer" className={`${BTN} bg-sky-500/20 text-sky-200 border-sky-500/40 hover:bg-sky-500/30`} title="Opens X's authorize page; approve, and the tab tells you when it is connected">Connect X API…</a>
            <span className="text-[11px] font-mono text-gray-500">callback {x.redirectUri} · scopes {x.scopes.join(' ')}</span>
          </>
        )}
        {x.connected && (
          <>
            <span className="text-xs font-mono text-emerald-300">Connected{x.user ? ` as @${x.user.username}` : ''}</span>
            <span className="text-[11px] font-mono text-gray-500" title={x.expiresAt ?? ''}>
              token {x.expiresAt ? `renews itself (current one to ${fmtChicagoShort(x.expiresAt)} CT)` : ''}{x.hasRefreshToken ? '' : ' · no refresh token: reconnect when it expires'}
            </span>
            <button type="button" className={BTN_DANGER} disabled={busy} onClick={() => void disconnect()}>Disconnect</button>
            <span className="text-[11px] font-mono text-gray-500">set a protected account's access to <span className="text-gray-300">xapi</span> to read it this way</span>
          </>
        )}
      </div>
    </div>
  );
}

export default function SourcesEditor({ health, profiles, onChanged }: { health: FeedHealth | null; profiles: string[]; onChanged: () => void }) {
  const [handle, setHandle] = useState('');
  const [name, setName] = useState('');
  const [profile, setProfile] = useState('generic');
  const [priority, setPriority] = useState('0');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const add = async () => {
    if (!handle.trim()) return;
    setAdding(true);
    setError(null);
    setNotice(null);
    try {
      const out = await addSource({ handle: handle.trim(), display_name: name.trim() || undefined, parser_profile: profile, poll_priority: Number(priority) || 0 });
      setNotice(out.source.access === 'browser'
        ? `@${out.source.handle} is a protected account — the desktop app's X reader will read it (connect your X login there if you haven't).`
        : out.source.access === 'xapi'
          ? `@${out.source.handle} is a protected account — read through the X API with your login: ${out.source.tweets} tweet(s) on the first poll.`
          : `@${out.source.handle} added: ${out.source.tweets} tweet(s) on the first poll.`);
      setHandle(''); setName(''); setPriority('0');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className={`${CARD} p-3`}>
        <div className={`${LABEL} mb-2`}>Add an account</div>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <label className="text-[10px] font-mono uppercase text-gray-500">Handle<br /><input className={`${INPUT} w-44`} value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@handle" /></label>
          <label className="text-[10px] font-mono uppercase text-gray-500">Display name<br /><input className={`${INPUT} w-44`} value={name} onChange={(e) => setName(e.target.value)} placeholder="optional" /></label>
          <label className="text-[10px] font-mono uppercase text-gray-500">Parser<br />
            <select className={INPUT} value={profile} onChange={(e) => setProfile(e.target.value)}>{profiles.map((p) => <option key={p} value={p}>{p}</option>)}</select>
          </label>
          <label className="text-[10px] font-mono uppercase text-gray-500">Priority<br /><input type="number" className={`${INPUT} w-16 text-right`} value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
          <button type="submit" className={`${BTN} bg-sky-500/20 text-sky-200 border-sky-500/40 hover:bg-sky-500/30`} disabled={adding || !handle.trim()}>{adding ? 'Adding…' : 'Add'}</button>
        </form>
        {error && <div className="mt-2 text-xs font-mono text-red-300">{error}</div>}
        {notice && <div className="mt-2 text-xs font-mono text-emerald-300">{notice}</div>}
        <div className="mt-2 text-[11px] font-mono text-gray-500">
          Profiles: <span className="text-gray-300">ctl</span> parses CTLNews-style flow lines; <span className="text-gray-300">generic</span> stores posts and cashtags only. A protected account is read by the desktop app's X reader (access = browser) or, when connected, the X API with your login (access = xapi); a public one by the backend.
        </div>
      </div>

      <XApiCard x={health?.xapi ?? null} onChanged={onChanged} onError={setError} />

      <div className={`${CARD} p-3`}>
        <div className={`${LABEL} mb-2`}>Accounts</div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm font-mono">
            <thead>
              <tr className="text-left text-xs text-gray-500 uppercase">
                <th className={TH}>Handle</th>
                <th className={TH}>Display name</th>
                <th className={TH}>Parser</th>
                <th className={TH}>Access</th>
                <th className={TH}>Priority</th>
                <th className={`${TH} text-right`}>Tweets</th>
                <th className={`${TH} text-right`}>Flows</th>
                <th className={TH}>Health</th>
                <th className={TH}></th>
              </tr>
            </thead>
            <tbody>
              {(health?.sources ?? []).map((s) => <Row key={s.id} s={s} profiles={profiles} xapiConnected={health?.xapi?.connected ?? false} onChanged={onChanged} onError={setError} />)}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
