/**
 * "Which filing is open" per link group, shared across every JACK window:
 * a Filings panel selects, Filing viewer panels in the same group show it —
 * including a viewer popped out into its own window (BroadcastChannel), and
 * a viewer opened later (last selection kept in localStorage).
 */
import { useEffect, useState } from 'react';

export interface FilingRef {
  symbol: string;
  cik: number;
  accession: string;
  form: string;
  filingDate: string;
  document: string;
  description: string | null;
}

const KEY = (g: string) => `dashboard.jack.filing.${g}`;
const channel: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('jack-filings') : null;
const local = new Set<(group: string, ref: FilingRef) => void>();

export function selectFiling(group: string, ref: FilingRef): void {
  try { localStorage.setItem(KEY(group), JSON.stringify(ref)); } catch { /* ignore */ }
  channel?.postMessage({ group, ref });
  for (const l of local) l(group, ref);
}

function load(group: string): FilingRef | null {
  try {
    const raw = localStorage.getItem(KEY(group));
    return raw ? (JSON.parse(raw) as FilingRef) : null;
  } catch {
    return null;
  }
}

export function useSelectedFiling(group: string): FilingRef | null {
  const [ref, setRef] = useState<FilingRef | null>(() => load(group));
  useEffect(() => {
    setRef(load(group));
    const onLocal = (g: string, r: FilingRef) => { if (g === group) setRef(r); };
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data as { group?: string; ref?: FilingRef } | null;
      if (d?.group === group && d.ref) setRef(d.ref);
    };
    local.add(onLocal);
    channel?.addEventListener('message', onMsg);
    return () => {
      local.delete(onLocal);
      channel?.removeEventListener('message', onMsg);
    };
  }, [group]);
  return ref;
}

/** Short labels for 8-K item numbers. */
const ITEMS: Record<string, string> = {
  '1.01': 'agreement', '1.02': 'agreement ended', '1.03': 'bankruptcy', '1.05': 'cyber incident',
  '2.01': 'acquisition/disposal', '2.02': 'results', '2.03': 'new debt', '2.04': 'debt acceleration', '2.05': 'exit costs', '2.06': 'impairment',
  '3.01': 'listing notice', '3.02': 'unregistered sale', '3.03': 'holder rights change',
  '4.01': 'auditor change', '4.02': 'non-reliance',
  '5.01': 'control change', '5.02': 'officers/directors', '5.03': 'bylaws', '5.05': 'ethics code', '5.07': 'shareholder vote', '5.08': 'nominations',
  '7.01': 'Reg FD', '8.01': 'other events', '9.01': 'exhibits',
};

export function describeItems(items: string | null): string {
  if (!items) return '';
  return items.split(',').map((s) => s.trim()).filter(Boolean)
    .map((i) => (ITEMS[i] ? `${i} ${ITEMS[i]}` : i)).join(' · ');
}

/** Form colors: periodic reports amber, 8-K sky, offerings (dilution) rose, ownership violet. */
export function formColor(form: string): string {
  const f = form.toUpperCase();
  if (/^(10-K|10-Q|20-F|40-F)/.test(f)) return 'text-amber-300';
  if (/^(8-K|6-K)/.test(f)) return 'text-sky-300';
  if (/^(S-1|S-3|S-4|S-8|F-1|F-3|424B|FWP|EFFECT)/.test(f)) return 'text-rose-300';
  if (/^(SC 13|SCHEDULE 13|13F|DEF 14|DEFA14|PRE 14)/.test(f)) return 'text-violet-300';
  if (/^(3|4|5|144)(\/A)?$/.test(f)) return 'text-zinc-500';
  return 'text-zinc-300';
}

export const INSIDER_FORMS = /^(3|4|5|144)(\/A)?$/;
