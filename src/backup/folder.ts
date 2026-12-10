/**
 * The backup folder's contents, by file name and size only: no file is opened
 * (opening a cloud-only OneDrive file would download it).
 */
import fs from 'fs';
import path from 'path';
import { parseBackupName, parsePartialName, type BackupName } from './names';

export interface BackupFileInfo extends BackupName {
  file: string;
  bytes: number;
}

/** Every backup in the folder (any computer's), newest first. Throws if the folder can't be read. */
export function listBackupFiles(dir: string): BackupFileInfo[] {
  const out: BackupFileInfo[] = [];
  for (const n of fs.readdirSync(dir)) {
    const p = parseBackupName(n);
    if (!p) continue;
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile()) out.push({ ...p, file: path.join(dir, n), bytes: st.size });
    } catch { /* vanished meanwhile */ }
  }
  return out.sort((a, b) => (a.stamp === b.stamp ? b.id.localeCompare(a.id) : b.stamp.localeCompare(a.stamp)));
}

/** Backups still being written (or left half-written by a run that was killed). */
export function listPartials(dir: string): Array<BackupName & { file: string; mtimeMs: number }> {
  const out: Array<BackupName & { file: string; mtimeMs: number }> = [];
  for (const n of fs.readdirSync(dir)) {
    const p = parsePartialName(n);
    if (!p) continue;
    try {
      out.push({ ...p, file: path.join(dir, n), mtimeMs: fs.statSync(path.join(dir, n)).mtimeMs });
    } catch { /* vanished meanwhile */ }
  }
  return out;
}
