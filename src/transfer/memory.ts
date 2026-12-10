/**
 * Claude Code's notes for this project live outside the repo, in
 * ~/.claude/projects/<repo path with non-alphanumerics as '-'>/memory/*.md.
 * The folder name depends on where the repo is cloned, so it differs per
 * computer. Bundles carry the notes; takeover merges them: a note missing here
 * is added, a differing note keeps the newer copy (the older one goes to the
 * takeover backup), and the MEMORY.md index keeps every entry from both sides.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export function memoryDirFor(repoRoot: string, home = os.homedir()): string {
  const slug = path.resolve(repoRoot).replace(/[^A-Za-z0-9]/g, '-');
  const projects = path.join(home, '.claude', 'projects');
  try {
    const hit = fs.readdirSync(projects).find((d) => d.toLowerCase() === slug.toLowerCase());
    if (hit) return path.join(projects, hit, 'memory');
  } catch { /* no Claude Code projects yet */ }
  return path.join(projects, slug, 'memory');
}

export function listMemoryFiles(dir: string): Array<{ name: string; file: string; mtimeMs: number }> {
  try {
    return fs.readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith('.md'))
      .map((name) => {
        const file = path.join(dir, name);
        return { name, file, mtimeMs: fs.statSync(file).mtimeMs };
      });
  } catch {
    return [];
  }
}

const LINK_RE = /^\s*-\s*\[[^\]]*\]\(([^)\s]+)\)/;

/** Union of two MEMORY.md indexes: the newer file's lines, plus entries only the other has. */
export function mergeMemoryIndex(newer: string, older: string): string {
  const nl = newer.includes('\r\n') ? '\r\n' : '\n';
  const lines = newer.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const have = new Set(lines.map((l) => LINK_RE.exec(l)?.[1]).filter(Boolean));
  for (const l of older.split(/\r?\n/)) {
    const target = LINK_RE.exec(l)?.[1];
    if (target && !have.has(target)) {
      lines.push(l);
      have.add(target);
    }
  }
  return lines.join(nl) + nl;
}

export interface MemoryMergeResult {
  added: string[];
  updated: string[];
  keptHere: string[];
}

/** Merge notes from `incomingDir` (with original mtimes) into `localDir`; losers are copied to `backupDir`. */
export function mergeMemory(
  incoming: Array<{ name: string; file: string; mtimeMs: number }>,
  localDir: string,
  backupDir: string,
): MemoryMergeResult {
  const res: MemoryMergeResult = { added: [], updated: [], keptHere: [] };
  fs.mkdirSync(localDir, { recursive: true });
  const backup = (file: string) => {
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(file, path.join(backupDir, path.basename(file)));
  };
  for (const f of incoming) {
    if (!/^[^\\/]+\.md$/i.test(f.name)) continue;
    const dest = path.join(localDir, f.name);
    const theirs = fs.readFileSync(f.file, 'utf8');
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, theirs);
      fs.utimesSync(dest, new Date(), new Date(f.mtimeMs));
      res.added.push(f.name);
      continue;
    }
    const mine = fs.readFileSync(dest, 'utf8');
    if (mine === theirs) continue;
    const mineMtime = fs.statSync(dest).mtimeMs;
    if (f.name.toUpperCase() === 'MEMORY.MD') {
      const merged = f.mtimeMs > mineMtime ? mergeMemoryIndex(theirs, mine) : mergeMemoryIndex(mine, theirs);
      if (merged !== mine) {
        backup(dest);
        fs.writeFileSync(dest, merged);
        res.updated.push(f.name);
      }
      continue;
    }
    if (f.mtimeMs > mineMtime) {
      backup(dest);
      fs.writeFileSync(dest, theirs);
      fs.utimesSync(dest, new Date(), new Date(f.mtimeMs));
      res.updated.push(f.name);
    } else {
      res.keptHere.push(f.name);
    }
  }
  return res;
}
