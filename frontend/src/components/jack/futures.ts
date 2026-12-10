/**
 * JACK's futures roots (CME / Schwab style, the backend's src/jack/futures.ts
 * FUTURES list). The top bar needs them synchronously: `/NQ` is a symbol, not
 * the code "NQ" — no command code is also a futures root.
 */
export const FUTURES_ROOTS = [
  '/ES', '/MES', '/NQ', '/MNQ', '/RTY',
  '/GC', '/MGC', '/SI', '/SIL', '/HG',
  '/ZN', '/ZB', '/ZC', '/ZW', '/ZS',
  '/6J', '/6E',
] as const;

const ROOTS = new Set<string>(FUTURES_ROOTS);
const MONTHS = 'FGHJKMNQUVXZ';

/** A listed root ('/NQ') or one of its contracts ('/NQZ26'). */
export function isFuturesInput(s: string): boolean {
  const u = s.trim().toUpperCase();
  if (ROOTS.has(u)) return true;
  const m = /^(\/[A-Z0-9]{1,3}?)([A-Z])(\d{1,2})$/.exec(u);
  return !!m && MONTHS.includes(m[2]) && ROOTS.has(m[1]);
}
