/**
 * Flush the SQLite WAL into the main portfolio.db file, so a single-file copy is
 * complete. Run this (with the dev server stopped) before copying the DB to a new
 * machine — see MIGRATION.md.
 *
 *   npm run checkpoint-db
 */
import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import { env } from '../config/env';
import { describeGuard, readGuard } from '../transfer/guard';

const dbPath = path.resolve(process.cwd(), env.DB_PATH);

const guard = readGuard(dbPath);
if (guard) {
  console.error(describeGuard(guard));
  process.exit(3);
}

if (!fs.existsSync(dbPath)) {
  console.error(`[checkpoint] No database at ${dbPath}`);
  process.exit(1);
}

const db = new Database(dbPath);
const result = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{
  busy: number;
  log: number;
  checkpointed: number;
}>;
db.close();

const row = result?.[0];
if (row?.busy) {
  console.error(
    '[checkpoint] Checkpoint incomplete — a connection is still open. Stop the ' +
      'dev server and re-run.',
  );
  process.exit(1);
}

console.log(
  `[checkpoint] WAL flushed into ${path.basename(dbPath)} ` +
    `(${row?.checkpointed ?? 0} frames). Safe to copy the .db file now.`,
);
