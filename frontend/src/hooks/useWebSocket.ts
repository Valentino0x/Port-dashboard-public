import { useEffect, useRef, useState, useCallback } from 'react';

export function useWebSocket<T>(url: string) {
  const [data, setData] = useState<T | null>(null as T | null);
  const [connected, setConnected] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Flipped by the effect cleanup so a socket we closed on purpose (unmount,
  // StrictMode's dev double-mount, url change) never schedules a reconnect.
  // Without this, the closed socket's onclose fired after cleanup and opened
  // a second live socket, so every typed message (alerts…) arrived twice.
  const disposed = useRef(false);

  const connect = useCallback(() => {
    if (disposed.current) return;
    const ws = new WebSocket(url);

    ws.onopen = () => {
      if (wsRef.current === ws) setConnected(true);
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return; // stale socket, ignore
      try {
        const parsed = JSON.parse(event.data);
        // Typed messages (alerts, shadow fills, …) carry a `type`; snapshot
        // payloads never do. Route typed ones to a DOM event so any component
        // can subscribe without threading state through the tree.
        if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
          window.dispatchEvent(new CustomEvent('dashboard-ws-message', { detail: parsed }));
          return;
        }
        setData(parsed);
      } catch {
        // skip malformed messages
      }
    };

    ws.onclose = () => {
      // Only the current socket may drive state or reconnect.
      if (wsRef.current !== ws || disposed.current) return;
      setConnected(false);
      // Reconnect after 3 seconds
      reconnectTimer.current = setTimeout(connect, 3000);
    };

    ws.onerror = () => ws.close();

    wsRef.current = ws;
  }, [url]);

  useEffect(() => {
    disposed.current = false;
    connect();
    return () => {
      disposed.current = true;
      clearTimeout(reconnectTimer.current);
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
  }, [connect]);

  return { data, connected };
}
