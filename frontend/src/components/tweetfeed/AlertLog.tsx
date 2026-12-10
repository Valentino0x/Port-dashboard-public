/**
 * The alert delivery log: every post that matched a rule, one row per rule it
 * matched, with the channel (ntfy push or in-app toast), the message and any
 * delivery error. Newest first; refreshes every 30 s.
 */
import { useCallback, useEffect, useState } from 'react';
import { fetchAlertLog, type AlertLogView } from './api';
import { fmtChicagoShort } from './format';
import { CARD, LABEL } from './tables';

const TH = 'py-1.5 pr-3 whitespace-nowrap';

export default function AlertLog() {
  const [rows, setRows] = useState<AlertLogView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setRows((await fetchAlertLog(200)).alerts); setError(null); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }, []);
  useEffect(() => {
    void load();
    const id = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 30_000);
    return () => clearInterval(id);
  }, [load]);

  return (
    <div className={`${CARD} p-3`}>
      <div className={`${LABEL} mb-2`}>Alert log</div>
      {error && <div className="mb-2 text-xs font-mono text-red-300">{error}</div>}
      {rows && rows.length === 0 && <div className="text-sm font-mono text-gray-500">No alerts yet. A post that matches an enabled rule shows up here.</div>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm font-mono">
            <thead>
              <tr className="text-left text-xs text-gray-500 uppercase">
                <th className={TH}>Sent (CT)</th>
                <th className={TH}>Source</th>
                <th className={TH}>Channel</th>
                <th className="py-1.5 pr-3">Alert</th>
                <th className={TH}>Rule</th>
                <th className={TH}>Result</th>
                <th className={TH}></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-gray-800/70 align-top">
                  <td className="py-1.5 pr-3 whitespace-nowrap text-gray-400" title={r.sent_at}>{fmtChicagoShort(r.sent_at)}</td>
                  <td className="py-1.5 pr-3 whitespace-nowrap text-gray-400">{r.handle ? `@${r.handle}` : '—'}</td>
                  <td className="py-1.5 pr-3 whitespace-nowrap">
                    <span className={`text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded border ${r.channel === 'ntfy' ? 'border-sky-500/40 text-sky-300 bg-sky-500/10' : 'border-gray-700 text-gray-400'}`}>{r.channel === 'ntfy' ? 'push' : 'in-app'}</span>
                  </td>
                  <td className="py-1.5 pr-3 max-w-[520px]">
                    <div className="text-gray-100">{r.title ?? '(no title)'}</div>
                    {r.body && <div className="text-xs text-gray-500 whitespace-pre-wrap">{r.body}</div>}
                  </td>
                  <td className="py-1.5 pr-3 whitespace-nowrap text-gray-300">{r.rule_name ?? (r.rule_id !== null ? `#${r.rule_id}` : '—')}</td>
                  <td className="py-1.5 pr-3 whitespace-nowrap">{r.error ? <span className="text-red-300" title={r.error}>failed</span> : <span className="text-emerald-400">sent</span>}</td>
                  <td className="py-1.5 pr-3">{r.url && <a href={r.url} target="_blank" rel="noreferrer" className="text-gray-500 hover:text-sky-300" title="Open the post on X">↗</a>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
