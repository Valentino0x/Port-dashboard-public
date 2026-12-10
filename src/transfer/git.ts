/** Minimal git helpers for computer transfers (code travels through GitHub, data through the transfer file). */
import { spawnSync } from 'child_process';

/** Files that legitimately differ per computer and don't count as unshared code. */
const PER_COMPUTER = /^\.mcp\.json$/i;

function git(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  // Never wait on a terminal credential prompt (GitHub's credential manager uses its own window).
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.status === 0 ? '' : r.stderr ?? ''}`.replace(/\s+$/, '') };
}

export interface GitInfo {
  head: string;
  branch: string;
  upstream: string | null;
  /** `git status --porcelain` lines: tracked changes and untracked files (per-computer files excluded). */
  changes: string[];
  ahead: number;
  behind: number;
}

const pathOf = (porcelain: string) => porcelain.slice(3).replace(/^"|"$/g, '');

export function gitInfo(cwd: string): GitInfo | null {
  const head = git(cwd, 'rev-parse', 'HEAD');
  if (!head.ok) return null;
  const branch = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').out;
  const up = git(cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  const changes = git(cwd, 'status', '--porcelain=v1').out.split(/\r?\n/).filter(Boolean).filter((l) => !PER_COMPUTER.test(pathOf(l)));
  let ahead = 0;
  let behind = 0;
  if (up.ok) {
    const c = git(cwd, 'rev-list', '--left-right', '--count', 'HEAD...@{u}').out.split(/\s+/).map(Number);
    ahead = c[0] || 0;
    behind = c[1] || 0;
  }
  return { head: head.out.trim(), branch: branch.trim(), upstream: up.ok ? up.out.trim() : null, changes, ahead, behind };
}

export const trackedChanges = (g: GitInfo) => g.changes.filter((l) => !l.startsWith('??'));

/** Is this path present in the upstream branch (i.e. would another computer get it from `git pull`)? */
export function onUpstream(cwd: string, file: string): boolean {
  return git(cwd, 'cat-file', '-e', `@{u}:${file}`).ok;
}

export function fetch(cwd: string): boolean {
  return git(cwd, 'fetch', '--quiet').ok;
}

export function pullFastForward(cwd: string): { ok: boolean; out: string } {
  return git(cwd, 'pull', '--ff-only');
}

export function push(cwd: string): { ok: boolean; out: string } {
  return git(cwd, 'push');
}

export function hasCommit(cwd: string, commit: string): boolean {
  return git(cwd, 'cat-file', '-e', `${commit}^{commit}`).ok;
}

export function isAncestor(cwd: string, ancestor: string, of = 'HEAD'): boolean {
  return git(cwd, 'merge-base', '--is-ancestor', ancestor, of).ok;
}

export function changedFiles(cwd: string, from: string, to: string, ...paths: string[]): string[] {
  const r = git(cwd, 'diff', '--name-only', from, to, '--', ...paths);
  return r.ok ? r.out.split(/\r?\n/).filter(Boolean) : [];
}
