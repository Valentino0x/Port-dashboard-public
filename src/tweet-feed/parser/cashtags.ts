/** '$spy.' → 'SPY': uppercase, minus any punctuation glued to the end. */
export const cleanTicker = (raw: string) => raw.toUpperCase().replace(/[._\-]+$/, '');

/** Every $TICKER in a text, uppercased, deduplicated, in order of first appearance ($ES_F futures tags included). */
export function extractCashtags(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/\$([A-Za-z][A-Za-z0-9._\-]{0,9})(?![A-Za-z0-9])/g)) {
    const sym = cleanTicker(m[1]);
    if (sym && !seen.has(sym)) { seen.add(sym); out.push(sym); }
  }
  return out;
}
