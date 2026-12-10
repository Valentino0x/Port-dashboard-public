import { useCallback, useEffect, useRef, useState } from 'react';
import { getToday, errorText } from '../components/brief/checklist/api';
import type { TodayResponse } from '../components/brief/checklist/types';
import { WS_MESSAGE_EVENT } from './useActionable';

/**
 * Today's checklist, compact (sections [] and only active Stocks in Play
 * rows): the Today's plan card. Polls every `intervalMs` and reloads (once,
 * debounced) on a WS `{ type: 'checklist' }` message. An answer that lands
 * after a newer request's is dropped.
 */
export function useChecklistToday(enabled = true, intervalMs = 60_000) {
  const [today, setToday] = useState<TodayResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const reload = useCallback(() => {
    const n = ++seq.current;
    getToday(true)
      .then((t) => { if (n === seq.current) { setToday(t); setError(null); } })
      .catch((e) => { if (n === seq.current) setError(errorText(e)); });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    reload();
    const t = setInterval(reload, intervalMs);
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (ev: Event) => {
      const d = (ev as CustomEvent).detail as { type?: unknown } | undefined;
      if (d?.type !== 'checklist') return;
      clearTimeout(debounce);
      debounce = setTimeout(reload, 500);
    };
    window.addEventListener(WS_MESSAGE_EVENT, onMessage);
    return () => {
      clearInterval(t);
      clearTimeout(debounce);
      window.removeEventListener(WS_MESSAGE_EVENT, onMessage);
    };
  }, [enabled, intervalMs, reload]);

  return { today, error, reload };
}
