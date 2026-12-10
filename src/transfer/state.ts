/**
 * Per-computer transfer bookkeeping in data/transfer-state.json (gitignored).
 *
 * `lineage` lists the bundle ids this computer's database descends from, newest
 * first. A handoff prepends a new id; a takeover adopts the incoming bundle's
 * lineage. On takeover, "this computer handed off bundle X, has not changed
 * since, and the incoming bundle's lineage contains X" proves the incoming
 * database already holds everything this one has — no comparison needed.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { HANDOFF_FILE, HandoffMarker } from './guard';

export const STATE_FILE = 'transfer-state.json';
const MAX_LINEAGE = 100;

export interface TransferState {
  machineId: string;
  lineage: string[];
  lastExport?: { bundleId: string; at: string; file: string };
  lastImport?: { bundleId: string; at: string; fromMachine: string; createdAt: string };
}

export function loadState(dataDir: string): TransferState {
  const file = path.join(dataDir, STATE_FILE);
  let s: Partial<TransferState> = {};
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TransferState>;
  } catch { /* first use */ }
  const state: TransferState = { machineId: s.machineId || crypto.randomUUID(), lineage: Array.isArray(s.lineage) ? s.lineage : [] };
  if (s.lastExport) state.lastExport = s.lastExport;
  if (s.lastImport) state.lastImport = s.lastImport;
  if (!s.machineId) saveState(dataDir, state);
  return state;
}

export function saveState(dataDir: string, state: TransferState): void {
  state.lineage = state.lineage.slice(0, MAX_LINEAGE);
  writeJsonAtomic(path.join(dataDir, STATE_FILE), state);
}

export function readHandoff(dataDir: string): HandoffMarker | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, HANDOFF_FILE), 'utf8')) as HandoffMarker;
  } catch {
    return null;
  }
}

/** Write via a private temp file and rename; the temp file never outlives a failure. */
export function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

export interface TokenMeta {
  broker: string;
  expires_at: number;
  refresh_expires_at: number | null;
}

/**
 * Which copy of a broker login is newer. Schwab's refresh_expires_at is fixed at
 * authorization + 7 days, so a later one is a newer login; TradeStation has no
 * refresh expiry, so the later access-token expiry is the more recent refresh.
 */
export function newerToken(a: TokenMeta | undefined, b: TokenMeta | undefined): 'a' | 'b' {
  if (!a) return 'b';
  if (!b) return 'a';
  const ar = a.refresh_expires_at ?? 0;
  const br = b.refresh_expires_at ?? 0;
  if (ar !== br) return ar > br ? 'a' : 'b';
  return a.expires_at >= b.expires_at ? 'a' : 'b';
}
