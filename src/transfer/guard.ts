/**
 * Single-writer guard for moving the dashboard between computers.
 *
 * Exactly one computer may run the backend against its copy of the database.
 * `npm run handoff` leaves data/HANDOFF.json behind on the computer being left,
 * and `npm run takeover` holds data/TRANSFER.lock while it swaps databases.
 * While either file exists, nothing may open the database: a backend started
 * here by the VS Code folder-open task or the desktop app would record scans,
 * shadow fills and snapshots that the other computer never sees, and the two
 * databases would have to be merged by hand.
 */
import fs from 'fs';
import path from 'path';

export const HANDOFF_FILE = 'HANDOFF.json';
export const LOCK_FILE = 'TRANSFER.lock';

export interface HandoffMarker {
  handedOffAt: string;
  machineName: string;
  bundleId: string;
  bundleFile: string;
  /** sha256 of data/portfolio.db after the backend stopped and the WAL was checkpointed. */
  dbSha256: string;
  dbBytes: number;
}

export interface TransferLock {
  op: 'handoff' | 'takeover';
  startedAt: string;
  pid: number;
  step: string;
  /** takeover only: where the previous database was moved. */
  backupDir?: string;
}

export type Guard =
  | { kind: 'handoff'; file: string; marker: HandoffMarker | null }
  | { kind: 'lock'; file: string; lock: TransferLock | null };

/** The folder holding the guard files: the database's own folder. */
export function guardDir(dbPath: string): string {
  return path.dirname(path.resolve(dbPath));
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function readGuard(dbPath: string): Guard | null {
  const dir = guardDir(dbPath);
  const lockFile = path.join(dir, LOCK_FILE);
  if (fs.existsSync(lockFile)) return { kind: 'lock', file: lockFile, lock: readJson<TransferLock>(lockFile) };
  const handoffFile = path.join(dir, HANDOFF_FILE);
  if (fs.existsSync(handoffFile)) return { kind: 'handoff', file: handoffFile, marker: readJson<HandoffMarker>(handoffFile) };
  return null;
}

export function describeGuard(g: Guard): string {
  if (g.kind === 'lock') {
    const l = g.lock;
    return [
      '',
      '  The dashboard is in the middle of a computer transfer',
      `  (${l ? `${l.op} started ${l.startedAt}, step "${l.step}"` : 'details unreadable'}).`,
      '  Let it finish. If no transfer window is open, it was interrupted: double-click',
      '  Takeover.cmd (or Handoff.cmd, whichever you ran) and it will clean up.',
      '',
    ].join('\n');
  }
  const m = g.marker;
  return [
    '',
    '  This computer handed the dashboard off to another computer',
    `  ${m ? `on ${new Date(m.handedOffAt).toLocaleString()} (transfer file ${path.basename(String(m.bundleFile))})` : '(marker unreadable)'}.`,
    '  It stays locked so the two copies of your data cannot drift apart.',
    '',
    '  To use it here again: first double-click Handoff.cmd on the other computer',
    '  and let the transfer folder sync, then double-click Takeover.cmd here.',
    '',
  ].join('\n');
}

export class TransferGuardError extends Error {
  constructor(readonly guard: Guard) {
    super(describeGuard(guard));
    this.name = 'TransferGuardError';
  }
}

/**
 * Throws if the database must not be opened on this computer right now.
 * The transfer tool itself opens its databases directly with better-sqlite3,
 * so only app code passes through here; PCC_IGNORE_HANDOFF=1 is an escape hatch
 * for read-only inspection.
 */
export function assertDbAvailable(dbPath: string): void {
  if (process.env.PCC_IGNORE_HANDOFF === '1') return;
  const g = readGuard(dbPath);
  if (g) throw new TransferGuardError(g);
}
