/**
 * .env handling for computer transfers. The incoming .env (from the computer
 * that was in use) wins for shared keys, except:
 *   - machine-specific keys (folders, this computer's name) keep this computer's value;
 *   - a key whose two values are both absolute paths keeps this computer's value;
 *   - an empty incoming value never blanks a value this computer has;
 *   - keys only this computer has are kept (appended at the end).
 * Values are never logged; reports list key names only.
 */

// DB_PATH: the takeover installs the database at this computer's path; taking the
// other computer's value would point the next start at a missing file (and a new empty DB).
// PCC_BACKUP_DIR: each computer writes its nightly backups to its own folder (src/backup/).
// RESEARCH_DB_PATH: the research bar store (src/research/store/) is per computer and never
// travels, so the other computer's path would point at a store that isn't here.
export const DEFAULT_MACHINE_KEYS = ['PCC_TRANSFER_DIR', 'PCC_BACKUP_DIR', 'PCC_MACHINE_NAME', 'TS_TRADELIST_DIR', 'DB_PATH', 'RESEARCH_DB_PATH'];

const KEY_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

interface ParsedLine {
  raw: string;
  key?: string;
  value?: string;
}

/** dotenv-style value: quotes stripped; unquoted values lose a trailing " # comment". */
export function envValue(rhs: string): string {
  const v = rhs.trim();
  const q = v[0];
  if ((q === '"' || q === "'" || q === '`') && v.length >= 2) {
    const end = v.indexOf(q, 1);
    if (end > 0) return v.slice(1, end);
  }
  return v.replace(/\s+#.*$/, '').trim();
}

/** Quote a value so dotenv reads it back verbatim. */
export function formatEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"') && !value.includes('\\')) return `"${value}"`;
  if (!value.includes('`')) return `\`${value}\``;
  throw new Error('value contains every quote character; set it by hand');
}

function parse(text: string): ParsedLine[] {
  return text.split(/\r?\n/).map((raw) => {
    const m = KEY_RE.exec(raw);
    return m ? { raw, key: m[1], value: envValue(m[2]) } : { raw };
  });
}

/** Last occurrence wins, matching how dotenv resolves a key defined twice. */
export function parseEnvText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of parse(text)) if (l.key) out.set(l.key, l.value ?? '');
  return out;
}

const eol = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');

/** Set KEY=value: rewrites every existing line for the key, or appends one. */
export function setEnvKey(text: string, key: string, value: string): string {
  const nl = eol(text);
  const line = `${key}=${formatEnvValue(value)}`;
  const lines = text.length ? text.split(/\r?\n/) : [];
  let found = false;
  const out = lines.map((raw) => {
    const m = KEY_RE.exec(raw);
    if (m && m[1] === key) {
      found = true;
      return line;
    }
    return raw;
  });
  if (!found) {
    while (out.length && out[out.length - 1] === '') out.pop();
    out.push(line, '');
  }
  return out.join(nl);
}

const isAbsPath = (v: string) => /^[A-Za-z]:[\\/]/.test(v) || v.startsWith('/') || v.startsWith('\\\\');

export interface EnvMergeReport {
  /** Keys this computer did not have, now taken from the other computer. */
  added: string[];
  /** Keys whose value changed to the other computer's. */
  updated: string[];
  /** Machine-specific keys (or differing paths) that kept this computer's value. */
  keptHere: string[];
  /** Keys the other computer left empty, where this computer's non-empty value was kept. */
  keptNonEmpty: string[];
  /** Keys only this computer has, kept. */
  onlyHere: string[];
  /** Machine-specific keys the other computer had but this one doesn't (not copied). */
  skippedMachineSpecific: string[];
}

export function machineKeysFor(local: Map<string, string>, other: Map<string, string>): Set<string> {
  const keys = new Set(DEFAULT_MACHINE_KEYS);
  for (const src of [local, other]) {
    for (const k of (src.get('PCC_MACHINE_KEYS') ?? '').split(',')) if (k.trim()) keys.add(k.trim());
  }
  return keys;
}

export function mergeEnv(localText: string, otherText: string): { text: string; report: EnvMergeReport } {
  const local = parseEnvText(localText);
  const otherLines = parse(otherText);
  const other = parseEnvText(otherText);
  const machineKeys = machineKeysFor(local, other);
  const localRaw = new Map<string, string>();
  for (const l of parse(localText)) if (l.key) localRaw.set(l.key, l.raw);

  const report: EnvMergeReport = { added: [], updated: [], keptHere: [], keptNonEmpty: [], onlyHere: [], skippedMachineSpecific: [] };
  const note = (list: string[], k: string) => { if (!list.includes(k)) list.push(k); };
  const out: string[] = [];
  const keptLocal = new Set<string>(); // a key defined twice over there still gets one local line
  for (const l of otherLines) {
    if (!l.key) {
      out.push(l.raw);
      continue;
    }
    const k = l.key;
    const hasLocal = local.has(k);
    const lv = local.get(k) ?? '';
    const ov = other.get(k) ?? '';
    const pathPair = hasLocal && isAbsPath(lv) && isAbsPath(ov) && lv !== ov;
    if (machineKeys.has(k) || pathPair) {
      if (hasLocal) {
        if (!keptLocal.has(k)) out.push(localRaw.get(k)!);
        keptLocal.add(k);
        if (lv !== ov) note(report.keptHere, k);
      } else {
        note(report.skippedMachineSpecific, k);
      }
    } else if (hasLocal && ov === '' && lv !== '') {
      if (!keptLocal.has(k)) out.push(localRaw.get(k)!);
      keptLocal.add(k);
      note(report.keptNonEmpty, k);
    } else {
      out.push(l.raw);
      if (!hasLocal) note(report.added, k);
      else if (lv !== ov) note(report.updated, k);
    }
  }
  const onlyHere = [...local.keys()].filter((k) => !other.has(k));
  if (onlyHere.length) {
    while (out.length && out[out.length - 1] === '') out.pop();
    out.push('', '# Kept from this computer (the other computer has no value for these)');
    for (const k of onlyHere) {
      out.push(localRaw.get(k)!);
      report.onlyHere.push(k);
    }
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  out.push('');
  return { text: out.join(eol(localText || otherText)), report };
}
