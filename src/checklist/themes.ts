/**
 * The spec's three default theme baskets (SPEC §2.2 C) as JACK themes
 * (jack_themes, through src/jack/factors.ts saveTheme), so the checklist's
 * "Theme baskets vs SPY" reading has them from the first morning. Called once,
 * on the first daily template seed (src/checklist/templates.ts), and never
 * again: a theme the owner deletes stays deleted. The baskets themselves are
 * in theme-seeds.ts, which the hand-off comparison reads too.
 */
import { listThemes, saveTheme } from '../jack/factors';
import { DEFAULT_THEMES } from './theme-seeds';

export { DEFAULT_THEMES };

/** The spec's three default theme baskets as jack_themes rows (contract §5.5). Returns the names created. */
export function seedDefaultThemes(): string[] {
  const have = new Set(listThemes().map((t) => t.name.trim().toLowerCase()));
  const created: string[] = [];
  for (const t of DEFAULT_THEMES) {
    if (have.has(t.name.toLowerCase())) continue;
    saveTheme({ name: t.name, symbols: [...t.symbols] });
    created.push(t.name);
  }
  return created;
}
