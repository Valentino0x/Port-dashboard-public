/**
 * Formatting for the tweet feed panel. Times render in America/Chicago, the
 * owner's zone for this module (the rest of the dashboard uses ET / local).
 */

const CT_DATE_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const CT_TIME = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
const CT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });

function toDate(iso: string): Date | null {
  // SQLite's 'YYYY-MM-DD HH:MM:SS' defaults are UTC too; make them ISO.
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso) ? `${iso.replace(' ', 'T')}Z` : iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 'Oct 24, 8:31 AM' in Chicago time. */
export function fmtChicago(iso: string): string {
  const d = toDate(iso);
  return d ? CT_DATE_TIME.format(d) : iso;
}

/** Time only when it is today in Chicago, else date + time. */
export function fmtChicagoShort(iso: string, now = new Date()): string {
  const d = toDate(iso);
  if (!d) return iso;
  return CT_DAY.format(d) === CT_DAY.format(now) ? CT_TIME.format(d) : CT_DATE_TIME.format(d);
}

/** '$1.32M', '$420K', '$9M'; '—' when unknown. */
export function fmtPremium(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  const abs = Math.abs(usd);
  const trim = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));
  if (abs >= 1e9) return `$${trim(Math.round(usd / 1e7) / 100)}B`;
  if (abs >= 1e6) return `$${trim(Math.round(usd / 1e4) / 100)}M`;
  if (abs >= 1e3) return `$${trim(Math.round(usd / 1e3))}K`;
  return `$${Math.round(usd)}`;
}

export function fmtStrike(n: number): string {
  return Number.isInteger(n) ? String(n) : String(n);
}

export function fmtPrice(n: number): string {
  return n.toFixed(2);
}

export function fmtQty(n: number): string {
  return n.toLocaleString('en-US');
}

/** '12s', '3m', '2h', '5d' since the timestamp; '—' when null. */
export function fmtAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const d = toDate(iso);
  if (!d) return '—';
  const s = Math.max(0, Math.round((now - d.getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

/** Days from today (Chicago) to a YYYY-MM-DD expiry; null when unknown. */
export function daysToExpiry(expiry: string | null, now = new Date()): number | null {
  if (!expiry) return null;
  const today = CT_DAY.format(now);
  const a = Date.parse(`${today}T00:00:00Z`);
  const b = Date.parse(`${expiry}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

/** The first line of a post, trimmed to a toast-sized headline. */
export function headline(text: string, max = 90): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const clean = line.replace(/https?:\/\/\S+/g, '').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** '+1.8%' / '−0.4%' / '—'; `digits` after the point. */
export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const pct = v * 100;
  const s = `${Math.abs(pct).toFixed(digits)}%`;
  return pct > 0 ? `+${s}` : pct < 0 ? `−${s}` : s;
}

/** 'Oct 26' for a YYYY-MM-DD session date. */
export function fmtSession(ymd: string | null | undefined): string {
  if (!ymd) return '—';
  const d = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? ymd : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(d);
}
