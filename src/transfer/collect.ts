/**
 * What a hand-off carries besides the database, and this computer's name.
 * Shared by the hand-off (cli.ts) and the nightly backup (src/backup/), so a
 * backup always holds the same files a hand-off would.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BundleFile, headerName } from './bundle';
import { listMemoryFiles } from './memory';

/** The database's path inside a transfer or backup file. */
export const DB_ENTRY = 'data/portfolio.db';
/** data/ files that travel (takeover installs the incoming copy). */
export const EXTRA_DATA_FILES = ['earnings.json', 'options-notes.json'];
/** The HTTPS cert (Schwab's callback); takeover installs it only where none exists. */
export const CERT_FILES = ['server.cert', 'server.key'];

/** This computer's name in transfer and backup files: PCC_MACHINE_NAME (environment, then .env), else the hostname. */
export function machineNameOf(envFile?: Map<string, string>): string {
  return headerName(process.env.PCC_MACHINE_NAME || envFile?.get('PCC_MACHINE_NAME') || os.hostname());
}

/** A name as it appears in a file name: letters, digits and dashes. */
export const nameSlug = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'computer';

/**
 * Every file a hand-off carries besides the database, in bundle order: .env,
 * config/ (recursively), data/earnings.json and options-notes.json, the HTTPS
 * cert, and Claude's notes (memoryDir null = none). Missing files are left out.
 */
export function collectCarryFiles(o: { root: string; dataDir: string; envPath: string; memoryDir: string | null }): { files: BundleFile[]; notes: number } {
  const files: BundleFile[] = [];
  if (fs.existsSync(o.envPath)) files.push({ path: '.env', source: o.envPath });
  const walk = (d: string): void => {
    for (const n of fs.existsSync(d) ? fs.readdirSync(d) : []) {
      const f = path.join(d, n);
      if (fs.statSync(f).isDirectory()) walk(f);
      else files.push({ path: path.relative(o.root, f).split(path.sep).join('/'), source: f });
    }
  };
  walk(path.join(o.root, 'config'));
  for (const n of [...EXTRA_DATA_FILES, ...CERT_FILES]) {
    const f = path.join(o.dataDir, n);
    if (fs.existsSync(f)) files.push({ path: `data/${n}`, source: f });
  }
  const notes = o.memoryDir ? listMemoryFiles(o.memoryDir) : [];
  for (const m of notes) files.push({ path: `claude-memory/${m.name}`, source: m.file, mtimeMs: m.mtimeMs });
  return { files, notes: notes.length };
}
