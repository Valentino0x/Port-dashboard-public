/**
 * Backup file names (pure). A backup is
 *   PCC-backup-<YYYY-MM-DD_HHMMSS, ET>-<machine>-<6 hex>.pccbak
 * The .pccbak extension keeps it out of takeover's listing (which reads only
 * PCC-*.pccx); the header inside says 'pcc-backup' as well (src/transfer/bundle.ts).
 * <machine> is the computer's name as nameSlug writes it (letters, digits, dashes).
 */
import { etWallToUtcMs } from '../util/et-wall';

export const BACKUP_EXT = '.pccbak';
/** writeBundle's in-progress name for a file. */
export const PARTIAL_SUFFIX = '.partial';
const NAME_RE = /^PCC-backup-(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(\d{2})-([A-Za-z0-9-]+)-([0-9a-f]{6})\.pccbak$/;

export interface BackupName {
  name: string;
  /** ET date, YYYY-MM-DD. */
  date: string;
  /** 'YYYY-MM-DD_HHMMSS' (ET): sorts in time order. */
  stamp: string;
  machine: string;
  id: string;
  /** The instant the stamp names (ET wall clock read back to UTC). */
  at: number;
}

const ET_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

/** 'YYYY-MM-DD_HHMMSS' in America/New_York. */
export function etStamp(d: Date): string {
  const p = Object.fromEntries(ET_PARTS.formatToParts(d).map((x) => [x.type, x.value]));
  const hh = p.hour === '24' ? '00' : p.hour;
  return `${p.year}-${p.month}-${p.day}_${hh}${p.minute}${p.second}`;
}

export function backupFileName(d: Date, machineSlug: string, id: string): string {
  const name = `PCC-backup-${etStamp(d)}-${machineSlug}-${id}${BACKUP_EXT}`;
  if (!parseBackupName(name)) throw new Error(`not a valid backup name: ${name}`);
  return name;
}

/** The parts of a backup file name, or null for anything that isn't exactly one. */
export function parseBackupName(name: string): BackupName | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const [, date, hh, mi, ss, machine, id] = m;
  if (Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59 || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return null;
  return { name, date, stamp: `${date}_${hh}${mi}${ss}`, machine, id, at: etWallToUtcMs(date, `${hh}:${mi}`) + Number(ss) * 1000 };
}

/**
 * The backup a temporary file would have become, or null. A run writes
 * <name>.partial (writeBundle's own temporary is <name>.partial.partial),
 * reads it back, and only then renames it to <name>.
 */
export function parsePartialName(name: string): BackupName | null {
  const base = name.replace(/(\.partial)+$/, '');
  return base !== name ? parseBackupName(base) : null;
}
