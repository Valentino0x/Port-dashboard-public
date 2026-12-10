/**
 * The five setup names seedReportCardDefaults wrote until 2026-11-22, and the
 * rule that retires them when the Playbook starts empty (retireSeedSetups in
 * src/db/schema.ts). The hand-off comparison (src/transfer/containment.ts)
 * runs the same rule on an incoming file: a file from older code still has
 * the seeds unmarked, and its first start on this code retires them, so a
 * seed revived here must count as "only here". No imports: containment.ts
 * reads this without opening the app's database.
 */

export const SEED_SETUPS = ['Breakout', 'Pullback', 'Reversal', 'News Catalyst', 'Range'] as const;

/** Where a setup name is in use: a seed named in any of these stays active. */
const SEED_USES = [
  { table: 'trade_journal', column: 'setup' },
  { table: 'rc_entries', column: 'setup_type' },
  { table: 'position_plans', column: 'setup' },
] as const;

/**
 * SELECT of the names in `schema`'s rc_setups that retirement sets inactive:
 * unmarked (origin IS NULL, or no origin column yet), a seed name, and unused.
 * `has(table, column)` says what exists in that schema; a missing use column
 * uses nothing. One parameter: JSON.stringify(SEED_SETUPS).
 */
export function retiredSeedsSql(schema: string, has: (table: string, column: string) => boolean): string {
  const unused = SEED_USES.filter((u) => has(u.table, u.column)).map((u) =>
    `AND lower(s.name) NOT IN (SELECT lower(trim(${u.column})) FROM ${schema}.${u.table} WHERE ${u.column} IS NOT NULL)`);
  return `SELECT s.name FROM ${schema}.rc_setups s
          WHERE ${has('rc_setups', 'origin') ? 's.origin IS NULL' : '1'}
            AND s.name IN (SELECT value FROM json_each(?))
            ${unused.join('\n            ')}`;
}
