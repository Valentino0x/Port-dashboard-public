/**
 * The spec's three default theme baskets (SPEC §2.2 C), written as JACK
 * themes on the checklist's first daily template seed (themes.ts). No
 * imports: the hand-off comparison (src/transfer/containment.ts) reads them
 * without opening the app's database, so an untouched seed (the same name and
 * symbols, never edited) doesn't block a takeover.
 *
 * 'Power semis' goes in without IFX / IFNNY: neither is in the tracked
 * universe, so JACK would only show "1 without price history yet"; the owner
 * can add one in JACK → Factor baskets.
 */

export const DEFAULT_THEMES: readonly { name: string; symbols: string[] }[] = [
  { name: 'AI infra / neocloud', symbols: ['NVDA', 'AVGO', 'CRWV', 'NBIS', 'ORCL'] },
  { name: 'Power semis', symbols: ['ON', 'WOLF', 'STM'] },
  { name: 'Critical minerals', symbols: ['MP', 'ALB', 'LAC', 'USAR'] },
];

/** Each default as jack_themes stores it: saveTheme (src/jack/factors.ts) sorts the symbols and joins them with spaces. */
export function defaultThemeRows(): { name: string; symbols: string }[] {
  return DEFAULT_THEMES.map((t) => ({ name: t.name, symbols: [...t.symbols].sort().join(' ') }));
}
