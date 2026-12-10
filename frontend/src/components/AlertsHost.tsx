import { useCallback, useEffect, useState } from 'react';
import type { AlertRow } from '../types';
import { ackAlert, ackAllAlerts, fetchAlerts, WS_MESSAGE_EVENT } from '../hooks/useActionable';

/**
 * The dashboard's interrupt surface. Listens for typed WS `alert` messages,
 * shows them as toasts, mirrors them to the browser Notification API (so a
 * backgrounded tab still gets a banner), and keeps an unacknowledged tray.
 */
const SEV_STYLES: Record<AlertRow['severity'], string> = {
  info: 'border-sky-500/50 bg-sky-950/80',
  warn: 'border-amber-500/60 bg-amber-950/80',
  critical: 'border-red-500/70 bg-red-950/90',
};

export default function AlertsHost() {
  const [unacked, setUnacked] = useState<AlertRow[]>([]);
  const [toasts, setToasts] = useState<AlertRow[]>([]);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    fetchAlerts({ unacked: true, limit: 50 }).then(setUnacked).catch(() => {});
  }, []);

  useEffect(() => {
    load();
    // Ask once; the browser remembers the answer.
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }, [load]);

  useEffect(() => {
    const onMessage = (ev: Event) => {
      const detail = (ev as CustomEvent).detail as { type: string; alert?: AlertRow };
      if (detail?.type !== 'alert' || !detail.alert) return;
      const alert = detail.alert;
      // Dedupe by id in both lists. A duplicated message must never produce
      // two entries with the same React key — duplicate keys can leave a
      // ghost toast in the DOM that no state update removes.
      setUnacked((prev) => (prev.some((a) => a.id === alert.id) ? prev : [alert, ...prev]));
      setToasts((prev) => (prev.some((t) => t.id === alert.id) ? prev : [alert, ...prev].slice(0, 4)));
      setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== alert.id)), 12_000);
      try {
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(alert.title, { body: alert.body ?? undefined, tag: `alert-${alert.id}` });
        }
      } catch {
        // Notification API unavailable (insecure context, etc.)
      }
    };
    window.addEventListener(WS_MESSAGE_EVENT, onMessage);
    return () => window.removeEventListener(WS_MESSAGE_EVENT, onMessage);
  }, []);

  // Optimistic: clear the UI first, then persist. A failed request must not
  // strand a toast on screen; the tray reloads from the server anyway.
  const ack = (id: number) => {
    setUnacked((prev) => prev.filter((a) => a.id !== id));
    setToasts((prev) => prev.filter((a) => a.id !== id));
    ackAlert(id).catch(() => load());
  };
  const ackAll = () => {
    setUnacked([]);
    setToasts([]);
    ackAllAlerts().catch(() => load());
  };

  const critical = unacked.filter((a) => a.severity === 'critical').length;

  return (
    <>
      {/* Tray button (bottom-right, fixed — avoids overlapping top-right tab toolbars) */}
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`Alerts (${unacked.length} unacknowledged)`}
        className={`fixed bottom-4 right-4 z-40 flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-mono border shadow-lg transition-colors ${
          critical > 0
            ? 'border-red-500 bg-red-950/90 text-red-200 animate-pulse'
            : unacked.length > 0
              ? 'border-amber-500/60 bg-amber-950/80 text-amber-200'
              : 'border-gray-700 bg-gray-900/90 text-gray-500 hover:text-gray-300'
        }`}
        title="Alerts"
      >
        <span>⚠</span>
        <span>{unacked.length}</span>
      </button>

      {open && (
        <div role="dialog" aria-label="Alerts" className="fixed bottom-14 right-4 z-40 w-96 max-h-[70vh] overflow-auto rounded-lg border border-gray-700 bg-gray-900 shadow-xl">
          <div className="flex items-center justify-between px-3 py-2 border-b border-gray-800">
            <span className="text-xs uppercase tracking-wider text-gray-400">Alerts</span>
            {unacked.length > 0 && (
              <button onClick={ackAll} className="text-xs text-gray-400 hover:text-gray-200">acknowledge all</button>
            )}
          </div>
          {unacked.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-gray-600">Nothing outstanding.</div>
          ) : (
            unacked.map((a) => (
              <div key={a.id} className={`px-3 py-2 border-b border-gray-800 border-l-2 ${SEV_STYLES[a.severity]}`}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-sm text-gray-100">{a.title}</div>
                    {a.body && <div className="text-xs text-gray-400 mt-0.5">{a.body}</div>}
                    <div className="text-[10px] text-gray-600 mt-1 font-mono">
                      {(() => {
                        const s = a.created_at;
                        const norm = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
                        const d = new Date(norm);
                        return Number.isNaN(d.getTime()) ? s : d.toLocaleString();
                      })()}
                    </div>
                  </div>
                  <button onClick={() => ack(a.id)} className="text-xs text-gray-500 hover:text-gray-200 shrink-0">ack</button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Toasts (bottom-right, stacked above the tray pill) */}
      <div className="fixed bottom-14 right-4 z-50 flex flex-col gap-2 w-96 pointer-events-auto">
        {toasts.map((a) => (
          <div key={a.id} className={`rounded-lg border px-4 py-3 shadow-lg ${SEV_STYLES[a.severity]}`}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-sm font-semibold text-gray-50">{a.title}</div>
                {a.body && <div className="text-xs text-gray-300 mt-1">{a.body}</div>}
              </div>
              <button onClick={() => ack(a.id)} className="text-xs text-gray-400 hover:text-white shrink-0">ack</button>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
