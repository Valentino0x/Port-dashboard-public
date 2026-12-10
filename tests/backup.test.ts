/**
 * Nightly backup (src/backup/). Every path is a scratch folder: DB_PATH, the
 * transfer and backup folders and the passphrase are set before any src module
 * is loaded, and src modules are only ever loaded with await import().
 */
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const REPO = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-backup-test-'));
const ROOT = path.join(TMP, 'repo');
const DATA = path.join(ROOT, 'data');
const DB = path.join(DATA, 'portfolio.db');
const CLOUD = path.join(TMP, 'OneDrive');
const TRANSFER_DIR = path.join(CLOUD, 'PCC-transfer');
const BACKUP_DIR = path.join(CLOUD, 'PCC-backup'); // the default: beside PCC_TRANSFER_DIR
const MEM = path.join(TMP, 'claude-memory');
const PASS = 'backup-test-passphrase-123';
const MACHINE = 'TEST-PC';

// Empty, never deleted: src/config/env runs dotenv on the repo's own .env, and dotenv fills in a
// missing key (the owner's real PCC_BACKUP_DIR among them) but leaves a present one alone, even ''.
// The code treats '' as unset, and child processes inherit the empty value.
process.env.DB_PATH = DB;
process.env.PCC_TRANSFER_DIR = TRANSFER_DIR;
process.env.PCC_BACKUP_DIR = '';
process.env.PCC_TRANSFER_PASSPHRASE = PASS;
process.env.PCC_MACHINE_NAME = MACHINE;
process.env.PCC_IGNORE_HANDOFF = '';
process.env.ALERT_WEBHOOK_URL = '';

const KEY = ['fills', 'closed_trades', 'playbook_reviews', 'playbook_entries', 'checklist_sessions', 'rc_setups'];
const H = 3_600_000;
const quiet = () => { /* run logs */ };

/** The live database, left open (WAL, rows not checkpointed) the way the backend holds it. */
function makeLive(): Database.Database {
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'config', 'sub'), { recursive: true });
  fs.mkdirSync(TRANSFER_DIR, { recursive: true });
  fs.mkdirSync(MEM, { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'package.json'), '{"name":"portfolio-dashboard"}');
  fs.writeFileSync(path.join(ROOT, '.env'), 'SOME_KEY=from-test\n');
  fs.writeFileSync(path.join(ROOT, 'config', 'factors.json'), '[{"name":"x"}]');
  fs.writeFileSync(path.join(ROOT, 'config', 'sub', 'regimes.json'), '[]');
  fs.writeFileSync(path.join(DATA, 'earnings.json'), '{"NVDA":"2026-12-01"}');
  fs.writeFileSync(path.join(DATA, 'server.cert'), 'CERT');
  fs.writeFileSync(path.join(MEM, 'MEMORY.md'), '- [a](a.md) - a note\n');
  fs.writeFileSync(path.join(MEM, 'a.md'), 'note a');
  const db = new Database(DB);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE fills (fill_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, qty REAL, at TEXT);
    CREATE INDEX idx_fills_symbol ON fills(symbol, at);
    CREATE TABLE closed_trades (id INTEGER PRIMARY KEY, symbol TEXT, pnl REAL);
    CREATE TABLE playbook_reviews (trade_key TEXT PRIMARY KEY, grade TEXT);
    CREATE TABLE playbook_entries (uid TEXT PRIMARY KEY, title TEXT, body TEXT);
    CREATE TABLE checklist_sessions (id INTEGER PRIMARY KEY, kind TEXT, session_date TEXT, UNIQUE(kind, session_date));
    CREATE TABLE rc_setups (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
    CREATE TABLE playbook_image_data (sha256 TEXT PRIMARY KEY, data BLOB);
  `);
  const ins = db.transaction(() => {
    for (let i = 0; i < 500; i++) db.prepare('INSERT INTO fills VALUES (?, ?, ?, ?)').run(`f${i}`, `SYM${i % 17}`, i, `2025-0${1 + (i % 9)}-15T15:00:00Z`);
    for (let i = 0; i < 40; i++) db.prepare('INSERT INTO closed_trades (symbol, pnl) VALUES (?, ?)').run(`SYM${i}`, i * 3.5);
    for (let i = 0; i < 12; i++) db.prepare('INSERT INTO playbook_reviews VALUES (?, ?)').run(`E|k${i}`, 'ABC'[i % 3]);
    for (let i = 0; i < 5; i++) db.prepare('INSERT INTO playbook_entries VALUES (?, ?, ?)').run(`u${i}`, `entry ${i}`, 'x'.repeat(2000));
    for (let i = 0; i < 9; i++) db.prepare('INSERT INTO checklist_sessions (kind, session_date) VALUES (?, ?)').run('daily', `2026-11-${10 + i}`);
    for (const n of ['ORB', 'VWAP reclaim']) db.prepare('INSERT INTO rc_setups (name) VALUES (?)').run(n);
    db.prepare('INSERT INTO playbook_image_data VALUES (?, ?)').run('s1', crypto.randomBytes(200_000));
  });
  ins();
  return db;
}

const live = makeLive();
const countsOf = (db: Database.Database) => Object.fromEntries(KEY.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]));
const runsCount = () => (live.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'backup_runs'").get() as { n: number }).n
  ? (live.prepare('SELECT COUNT(*) AS n FROM backup_runs').get() as { n: number }).n : 0;
const lastRunRow = () => live.prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT 1').get() as Record<string, unknown>;
const backups = () => (fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter((n) => n.endsWith('.pccbak')).sort() : []);
const partials = () => (fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter((n) => n.endsWith('.partial')).sort() : []);
const busyError = (code = 'EBUSY') => Object.assign(new Error(`${code}: resource busy or locked (a test)`), { code });
const stagingGone = () => !fs.existsSync(path.join(DATA, 'backup-staging'));
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const childEnv = (over: Record<string, string>) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return { ...env, ...over };
};

after(() => {
  try { live.close(); } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ── pure ────────────────────────────────────────────────────────────────────
test('names: ET stamp, the exact pattern, and nothing else parses', async () => {
  const n = await import('../src/backup/names');
  const winter = new Date('2026-11-24T02:30:05Z'); // 21:30:05 EST on the 23rd
  assert.equal(n.etStamp(winter), '2026-11-23_213005');
  const name = n.backupFileName(winter, MACHINE, 'a1b2c3');
  assert.equal(name, 'PCC-backup-2026-11-23_213005-TEST-PC-a1b2c3.pccbak');
  const p = n.parseBackupName(name)!;
  assert.equal(p.machine, MACHINE);
  assert.equal(p.id, 'a1b2c3');
  assert.equal(p.date, '2026-11-23');
  assert.equal(p.at, winter.getTime());
  const summer = new Date('2026-07-01T01:30:00Z'); // 21:30 EDT on June 30
  assert.equal(n.etStamp(summer), '2026-06-30_213000');
  assert.equal(n.parseBackupName(n.backupFileName(summer, 'A-B-C', 'ffffff'))!.at, summer.getTime());
  assert.equal(n.parseBackupName(n.backupFileName(summer, 'A-B-C', 'ffffff'))!.machine, 'A-B-C');
  assert.equal(n.etStamp(new Date('2026-11-24T05:00:00Z')), '2026-11-24_000000'); // midnight is 00, not 24
  for (const bad of [
    `${name}.partial`, name.replace('.pccbak', '.pccx'), name.replace('a1b2c3', 'A1B2C3'), name.replace('a1b2c3', 'a1b2c'),
    'PCC-2026-11-23_213005-TEST-PC-a1b2c3.pccx', 'PCC-backup-2026-11-23_253005-TEST-PC-a1b2c3.pccbak', 'pcc-backup-2026-11-23_213005-TEST-PC-a1b2c3.pccbak',
    'PCC-backup-2026-11-23_213005-TEST PC-a1b2c3.pccbak', 'notes.txt',
  ]) assert.equal(n.parseBackupName(bad), null, bad);
  assert.equal(n.parsePartialName(`${name}.partial`)!.name, name);
  assert.equal(n.parsePartialName(`${name}.partial.partial`)!.name, name, "writeBundle's own temporary");
  assert.equal(n.parsePartialName(name), null);
});

test('retention: newest 7 plus the newest of the 4 most recent weeks not covered; never another machine or a stranger', async () => {
  const { planRetention } = await import('../src/backup/policy');
  const day = (i: number) => new Date(Date.UTC(2026, 10, 24 - i)).toISOString().slice(0, 10); // 2026-11-24 (a Tuesday) back
  const mk = (date: string, m = MACHINE, time = '213000') => `PCC-backup-${date}_${time}-${m}-${crypto.createHash('md5').update(date + m + time).digest('hex').slice(0, 6)}.pccbak`;
  const mine = Array.from({ length: 60 }, (_, i) => mk(day(i)));
  const others = [mk(day(40), 'OTHER-PC'), mk(day(59), 'OTHER-PC'), mk(day(30), 'test-pc')]; // machine names compare exactly
  const strangers = ['notes.txt', `${mine[30]}.partial`, mine[31].replace('.pccbak', '.pccx'), 'desktop.ini', mine[32].replace(/-[0-9a-f]{6}\.pccbak$/, '-ABCDEF.pccbak')];
  const plan = planRetention([...strangers, ...others, ...mine].reverse(), MACHINE, mine[0]);
  const dates = (xs: string[]) => xs.map((x) => x.slice(11, 21)).sort().reverse();
  // Newest 7 = 11-24..11-18 (ISO weeks 48 and 47); then the newest of weeks 46, 45, 44 and 43.
  assert.deepEqual(dates(plan.keep), ['2026-11-24', '2026-11-23', '2026-11-22', '2026-11-21', '2026-11-20', '2026-11-19', '2026-11-18', '2026-11-15', '2026-11-08', '2026-11-01', '2026-10-25']);
  assert.equal(plan.remove.length, 60 - 11);
  for (const x of [...others, ...strangers]) {
    assert.ok(!plan.remove.includes(x), `never removes ${x}`);
    assert.ok(plan.ignored.includes(x), `ignores ${x}`);
  }
  // Two runs a night (cron + catch-up) both count among the newest 7.
  const twice = [mk(day(0)), mk(day(0), MACHINE, '091500'), ...mine.slice(1, 12)];
  assert.deepEqual(dates(planRetention(twice, MACHINE, null).keep).slice(0, 8), ['2026-11-24', '2026-11-24', '2026-11-23', '2026-11-22', '2026-11-21', '2026-11-20', '2026-11-19', '2026-11-15']);
  // The file just written is kept even when its stamp is old (a wrong clock).
  assert.ok(planRetention(mine, MACHINE, mine[50]).keep.includes(mine[50]));
  assert.ok(!planRetention(mine, MACHINE, null).keep.includes(mine[50]));
  // Fewer than seven: nothing goes.
  assert.deepEqual(planRetention(mine.slice(0, 5), MACHINE, null).remove, []);
  // Gaps: a week with no backup (W42) is skipped and an older week counts instead; within a week only its newest stays.
  // 10-25 is W43, 10-11 and 10-10 W41, 10-04 W40, 09-27 and 09-26 W39.
  const sparse = [...mine.slice(0, 7), mine[30], mine[44], mine[45], mine[51], mine[58], mine[59]];
  assert.deepEqual(dates(planRetention(sparse, MACHINE, null).remove), ['2026-10-10', '2026-09-26']);
});

test('due: catch-up only when the newest success is over 26 h old, with a retry gap after failures', async () => {
  const { backupDue, retryGapMs } = await import('../src/backup/policy');
  const now = Date.parse('2026-11-24T12:00:00Z');
  const due = (lastOkH: number | null, lastAttemptH: number | null, failures = 0, running = false) =>
    backupDue({ now, lastOkAt: lastOkH === null ? null : now - lastOkH * H, lastAttemptAt: lastAttemptH === null ? null : now - lastAttemptH * H, failuresInARow: failures, running }).due;
  assert.equal(due(null, null), true, 'never backed up');
  assert.equal(due(25, 25), false);
  assert.equal(due(26, 26), false, 'exactly 26 h is not older than 26 h');
  assert.equal(due(26.01, 26.01), true);
  assert.equal(due(30, 30, 0, true), false, 'a run under way');
  assert.equal(due(30, 0.5, 1), false, 'one failure half an hour ago waits');
  assert.equal(due(30, 0.9, 1), true, 'the next hourly tick retries');
  assert.equal(due(30, 2, 3), false);
  assert.equal(due(30, 3, 3), true);
  assert.equal(due(null, 3.9, 12), true, 'the wait is capped near 4 h');
  assert.equal(retryGapMs(0), 0);
  assert.ok(retryGapMs(1) < H && retryGapMs(9) === retryGapMs(4));
});

test('alert: two failed attempts in a row, or nothing for 48 h after 2 h up', async () => {
  const { backupAlert } = await import('../src/backup/policy');
  const now = Date.parse('2026-11-24T12:00:00Z');
  const fail = { status: 'failed' as const, error: 'disk full' };
  const ok = { status: 'ok' as const, error: null };
  assert.match(backupAlert({ now, upSince: now - 60_000, lastOkAt: now - 20 * H, attempts: [fail, fail, ok] })!.title, /twice/);
  assert.match(backupAlert({ now, upSince: now - 60_000, lastOkAt: now - 20 * H, attempts: [fail, fail, ok] })!.body, /disk full/);
  assert.equal(backupAlert({ now, upSince: now - 60_000, lastOkAt: now - 20 * H, attempts: [fail, ok] }), null);
  assert.equal(backupAlert({ now, upSince: now - 3 * H, lastOkAt: now - 20 * H, attempts: [ok] }), null);
  assert.match(backupAlert({ now, upSince: now - 3 * H, lastOkAt: now - 49 * H, attempts: [ok] })!.title, /48 hours/);
  assert.equal(backupAlert({ now, upSince: now - 1 * H, lastOkAt: now - 49 * H, attempts: [ok] }), null, 'just started: the catch-up gets its chance');
  assert.match(backupAlert({ now, upSince: now - 3 * H, lastOkAt: null, attempts: [] })!.title, /48 hours/);
});

test('lock: a dead pid, an old lock or an unreadable stale one is broken; a live one is not', async () => {
  const { lockIsStale } = await import('../src/backup/run');
  const now = Date.now();
  const info = (pid: number, ageMs: number) => ({ pid, startedAt: new Date(now - ageMs).toISOString(), trigger: 'cron', host: 'x' });
  assert.equal(lockIsStale(info(42, 60_000), now, now, () => true), false);
  assert.equal(lockIsStale(info(42, 60_000), now, now, () => false), true);
  assert.equal(lockIsStale(info(42, 7 * H), now, now, () => true), true, 'pid reused');
  assert.equal(lockIsStale(null, now - 5_000, now, () => true), false, 'being written');
  assert.equal(lockIsStale(null, now - 120_000, now, () => true), true);
});

test('child process: node flags kept (tsx loader), debugger and test flags dropped, the CLI beside the module', async () => {
  const { childArgs, CLI_PATH } = await import('../src/backup/index');
  assert.deepEqual(
    childArgs(['--require', 'C:/x/tsx/dist/preflight.cjs', '--import', 'file:///C:/x/tsx/dist/loader.mjs', '--inspect=9229', '--inspect-port', '9230', '--test-reporter=spec'], 'C:/r/src/backup/cli.ts', ['run']),
    ['--require', 'C:/x/tsx/dist/preflight.cjs', '--import', 'file:///C:/x/tsx/dist/loader.mjs', 'C:/r/src/backup/cli.ts', 'run'],
  );
  assert.deepEqual(childArgs([], 'C:/r/dist/backup/cli.js', ['run']), ['C:/r/dist/backup/cli.js', 'run']);
  assert.deepEqual(childArgs([], 'C:/r/src/backup/cli.ts', ['run']), ['--import', 'tsx', 'C:/r/src/backup/cli.ts', 'run']);
  assert.equal(CLI_PATH, path.join(REPO, 'src', 'backup', 'cli.ts')); // under tsx; dist/backup/cli.js when compiled
  assert.ok(fs.existsSync(CLI_PATH));
});

// ── runs ────────────────────────────────────────────────────────────────────
let first: { file: string } | null = null;

test('round trip: backup while the database is open with unflushed WAL rows, then restore the same rows and sha', async () => {
  const { runBackup } = await import('../src/backup/run');
  const { restoreBackup } = await import('../src/backup/restore');
  const { readPublicHeader, readBundle } = await import('../src/transfer/bundle');
  live.prepare('INSERT INTO fills VALUES (?, ?, ?, ?)').run('wal-only', 'NVDA', 7, '2026-11-24T15:00:00Z'); // stays in the WAL
  const before = countsOf(live);
  const r = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet });
  assert.equal(r.status, 'ok', r.error ?? '');
  assert.ok(r.recorded);
  assert.equal(path.dirname(r.file!), BACKUP_DIR, 'default folder: PCC-backup beside PCC_TRANSFER_DIR');
  assert.match(path.basename(r.file!), /^PCC-backup-\d{4}-\d{2}-\d{2}_\d{6}-TEST-PC-[0-9a-f]{6}\.pccbak$/);
  assert.equal(readPublicHeader(r.file!).format, 'pcc-backup', 'code before this change accepts only pcc-transfer, so it refuses the header');
  assert.ok(stagingGone(), 'staging removed');
  assert.deepEqual(fs.readdirSync(BACKUP_DIR).filter((n) => n.endsWith('.partial')), []);
  const row = lastRunRow();
  assert.equal(row.status, 'ok');
  assert.equal(row.trigger, 'manual');
  assert.equal(row.file, path.basename(r.file!));
  assert.equal(row.machine, MACHINE);
  assert.ok(Number(row.bytes) > 0 && Number(row.ms) >= 0 && row.finished_at);
  first = { file: r.file! };

  const { manifest } = await readBundle(r.file!, PASS, null);
  assert.equal(manifest.kind, 'backup');
  const dataBefore = fs.readdirSync(DATA).sort();
  const outDir = path.join(TMP, 'restored');
  const res = await restoreBackup({ file: r.file!, passphrase: PASS, outDir, liveDbPath: DB, root: ROOT });
  assert.equal(res.integrity, 'ok');
  assert.equal(res.sha256, (manifest.db as { sha256: string }).sha256);
  assert.equal(sha(res.dbFile), res.sha256);
  assert.deepEqual(res.counts, before);
  assert.deepEqual(res.recordedCounts, before);
  const restored = new Database(res.dbFile, { readonly: true });
  try {
    assert.deepEqual(restored.prepare('SELECT * FROM fills ORDER BY fill_id').all(), live.prepare('SELECT * FROM fills ORDER BY fill_id').all());
    assert.deepEqual(restored.prepare('SELECT * FROM playbook_image_data').all(), live.prepare('SELECT * FROM playbook_image_data').all());
    assert.ok(restored.prepare("SELECT 1 FROM fills WHERE fill_id = 'wal-only'").get(), 'the WAL row is in the snapshot');
  } finally {
    restored.close();
  }
  // Everything else a hand-off carries came along.
  for (const [inBackup, source] of [
    ['.env', path.join(ROOT, '.env')], ['config/factors.json', path.join(ROOT, 'config', 'factors.json')], ['config/sub/regimes.json', path.join(ROOT, 'config', 'sub', 'regimes.json')],
    ['data/earnings.json', path.join(DATA, 'earnings.json')], ['data/server.cert', path.join(DATA, 'server.cert')], ['claude-memory/a.md', path.join(MEM, 'a.md')], ['claude-memory/MEMORY.md', path.join(MEM, 'MEMORY.md')],
  ]) assert.equal(sha(path.join(outDir, ...inBackup.split('/'))), sha(source), inBackup);
  assert.deepEqual(fs.readdirSync(DATA).sort(), dataBefore, 'restore wrote nothing next to the live database');

  // Restore never writes into the repo, a non-empty folder, or from a hand-off file.
  await assert.rejects(restoreBackup({ file: r.file!, passphrase: PASS, outDir: ROOT, liveDbPath: DB, root: ROOT }), /holds the live dashboard/);
  await assert.rejects(restoreBackup({ file: r.file!, passphrase: PASS, outDir: DATA, liveDbPath: DB, root: ROOT }), /holds the live dashboard|not empty/);
  await assert.rejects(restoreBackup({ file: r.file!, passphrase: PASS, outDir, liveDbPath: DB, root: ROOT }), /not empty/);
  await assert.rejects(restoreBackup({ file: r.file!, passphrase: PASS, outDir: path.join(ROOT, 'config', 'x'), liveDbPath: DB, root: ROOT }), /inside config/);
  // Nor into a cloud-synced folder, which would upload the decrypted .env and database.
  const { cloudFoldersOf, loadBackupConfig } = await import('../src/backup/config');
  const cloudDirs = cloudFoldersOf(loadBackupConfig({ root: ROOT }), { OneDrive: CLOUD });
  for (const [dir, what] of [[path.join(BACKUP_DIR, 'check'), /the backup folder/], [path.join(TRANSFER_DIR, 'x'), /the transfer folder/], [path.join(CLOUD, 'Documents', 'r'), /OneDrive \(OneDrive\)/]] as const) {
    await assert.rejects(restoreBackup({ file: r.file!, passphrase: PASS, outDir: dir, liveDbPath: DB, root: ROOT, cloudDirs }), (e: Error) => /won't restore into a cloud-synced folder/.test(e.message) && what.test(e.message));
    assert.equal(fs.existsSync(dir), false, dir);
  }
  // A checkout that itself lives under OneDrive keeps data/restore-<time>/ beside its own files.
  assert.deepEqual(cloudFoldersOf(loadBackupConfig({ root: ROOT }), { OneDrive: TMP }).map((c) => c.what), ['the backup folder', 'the transfer folder (PCC_TRANSFER_DIR)']);
  const { writeBundle } = await import('../src/transfer/bundle');
  const handoffFile = path.join(TMP, 'PCC-2026-11-24_000000-TEST-PC-abcdef.pccx');
  await writeBundle(handoffFile, PASS, { format: 'pcc-transfer', version: 1, bundleId: crypto.randomUUID(), createdAt: new Date().toISOString(), machineName: MACHINE }, {}, [{ path: 'data/portfolio.db', source: res.dbFile }]);
  await assert.rejects(restoreBackup({ file: handoffFile, passphrase: PASS, outDir: path.join(TMP, 'r-handoff'), liveDbPath: DB, root: ROOT }), /hand-off file, not a backup/);
  assert.equal(fs.existsSync(path.join(TMP, 'r-handoff')), false);
});

test('wrong passphrase on restore: refused, and nothing decrypted is left behind', async () => {
  assert.ok(first, 'needs the round-trip backup');
  const { restoreBackup, WRONG_BACKUP_PASSPHRASE } = await import('../src/backup/restore');
  const outDir = path.join(TMP, 'restore-wrong');
  await assert.rejects(restoreBackup({ file: first!.file, passphrase: 'not-the-passphrase', outDir, liveDbPath: DB, root: ROOT }), (e: Error) => e.message === WRONG_BACKUP_PASSPHRASE);
  assert.equal(fs.existsSync(outDir), false);
  // An empty folder given with --out is emptied again, not removed.
  fs.mkdirSync(outDir);
  await assert.rejects(restoreBackup({ file: first!.file, passphrase: 'not-the-passphrase', outDir, liveDbPath: DB, root: ROOT }));
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test('missing passphrase: the backup fails clearly (staging cleaned) and restore refuses without one', async () => {
  const { runBackup } = await import('../src/backup/run');
  const n0 = backups().length;
  process.env.PCC_TRANSFER_PASSPHRASE = '';
  try {
    const r = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet });
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /PCC_TRANSFER_PASSPHRASE is not set/);
    assert.equal(lastRunRow().status, 'failed');
    assert.ok(stagingGone());
    assert.equal(backups().length, n0);
  } finally {
    process.env.PCC_TRANSFER_PASSPHRASE = PASS;
  }
  // restore from the command line, no passphrase and no terminal to type one: refused before anything is written
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'src/backup/cli.ts', 'restore', first!.file, '--root', ROOT], {
    cwd: REPO, encoding: 'utf8', input: '', env: childEnv({ PCC_TRANSFER_PASSPHRASE: '' }),
  });
  assert.equal(res.status, 1, `${res.stdout}${res.stderr}`);
  assert.match(`${res.stdout}${res.stderr}`, /needs the passphrase/);
  assert.deepEqual(fs.readdirSync(DATA).filter((n) => n.startsWith('restore-')), []);
});

test('CLI: backup:status lists the backups and runs; backup:restore restores into data/restore-<stamp>/ only', async () => {
  assert.ok(first, 'needs the round-trip backup');
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/backup/cli.ts', ...args, '--root', ROOT], { cwd: REPO, encoding: 'utf8', input: '', env: childEnv({ PCC_TRANSFER_PASSPHRASE: PASS }) });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  let r = cli('status');
  assert.equal(r.code, 0, r.out);
  const stamp = path.basename(first!.file).match(/^PCC-backup-(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})/)!;
  assert.ok(r.out.includes(`${stamp[1]} ${stamp[2]}:${stamp[3]} ET`), r.out);
  assert.match(r.out, /TEST-PC \(this computer\)\s+[\d.]+ MB\s+.*ago/);
  assert.match(r.out, /Last runs:/);
  assert.match(r.out, /\bOK\b/);
  const liveSha = sha(DB);
  // --out into the backup folder (an easy slip: the backups live there) is refused before anything is written.
  r = cli('restore', first!.file, '--out', path.join(BACKUP_DIR, 'check'));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /won't restore into a cloud-synced folder/);
  assert.equal(fs.existsSync(path.join(BACKUP_DIR, 'check')), false);
  r = cli('restore', first!.file);
  assert.equal(r.code, 0, r.out);
  const made = fs.readdirSync(DATA).filter((n) => /^restore-\d{4}-\d{2}-\d{2}_\d{6}$/.test(n));
  assert.equal(made.length, 1, r.out);
  assert.ok(fs.existsSync(path.join(DATA, made[0], 'data', 'portfolio.db')));
  assert.match(r.out, /integrity_check: ok/);
  for (const t of KEY) assert.match(r.out, new RegExp(`${t}\\s+\\d+ -> \\d+`));
  assert.match(r.out, /fills\s+501 -> 501/);
  assert.match(r.out, /Stop the dashboard/);
  assert.equal(sha(DB), liveSha, 'the live database is untouched');
  fs.rmSync(path.join(DATA, made[0]), { recursive: true, force: true });
});

test('skips without touching anything while this computer is handed off or mid-transfer', async () => {
  const { runBackup } = await import('../src/backup/run');
  const n0 = backups().length;
  const rows0 = runsCount();
  for (const [file, why] of [['HANDOFF.json', /handed off/], ['TRANSFER.lock', /transfer is in progress/]] as const) {
    fs.writeFileSync(path.join(DATA, file), JSON.stringify({ handedOffAt: new Date().toISOString() }));
    try {
      const r = await runBackup({ trigger: 'cron', root: ROOT, memoryDir: MEM, log: quiet });
      assert.equal(r.status, 'skipped');
      assert.match(r.error ?? '', why);
      assert.equal(r.recorded, false);
    } finally {
      fs.unlinkSync(path.join(DATA, file));
    }
  }
  assert.equal(backups().length, n0, 'no file written');
  assert.equal(runsCount(), rows0, 'not even a backup_runs row: a handed-off database stays as it was handed off');
  assert.ok(stagingGone());
});

test('a forced failure after the snapshot, or a file that does not read back, leaves no staging and no file', async () => {
  const { runBackup } = await import('../src/backup/run');
  const n0 = backups().length;
  const r = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet, hooks: { afterSnapshot: (snap) => { assert.ok(fs.existsSync(snap)); throw new Error('forced failure'); } } });
  assert.equal(r.status, 'failed');
  assert.match(r.error ?? '', /forced failure/);
  assert.ok(stagingGone(), 'staging removed on failure');
  assert.equal(backups().length, n0);
  assert.deepEqual(fs.readdirSync(BACKUP_DIR).filter((n) => n.endsWith('.partial')), []);

  const r2 = await runBackup({
    trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet,
    hooks: { afterWrite: (f) => { const b = fs.readFileSync(f); b[Math.floor(b.length / 2)] ^= 0xff; fs.writeFileSync(f, b); } },
  });
  assert.equal(r2.status, 'failed');
  assert.match(r2.error ?? '', /does not read back/);
  assert.equal(backups().length, n0, 'a backup that cannot be read back never gets its real name');
  assert.deepEqual(fs.readdirSync(BACKUP_DIR).filter((n) => n.endsWith('.partial')), [], 'and its temporary file is deleted');
  assert.ok(stagingGone());
  assert.equal(lastRunRow().status, 'failed');
});

test('renameWithRetry: a locked file (EBUSY / EPERM / EACCES) is retried, at most `tries` times; other errors are not', async () => {
  const { renameWithRetry } = await import('../src/transfer/bundle');
  const dir = path.join(TMP, 'rename');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  fs.writeFileSync(a, 'x');
  const real = fs.renameSync;
  let calls = 0;
  let failWith = 'EBUSY';
  let failures = 2;
  const m = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    calls++;
    if (failures-- > 0) throw busyError(failWith);
    return real(from, to);
  });
  try {
    await renameWithRetry(a, b, 6, 1);
    assert.equal(calls, 3);
    assert.ok(fs.existsSync(b) && !fs.existsSync(a));
    calls = 0; failWith = 'ENOENT'; failures = 1;
    await assert.rejects(renameWithRetry(b, a, 6, 1), { code: 'ENOENT' });
    assert.equal(calls, 1, 'not a lock: no retry');
    for (const code of ['EPERM', 'EACCES']) {
      calls = 0; failWith = code; failures = Infinity;
      await assert.rejects(renameWithRetry(b, a, 4, 1), { code });
      assert.equal(calls, 4, `${code}: exactly tries attempts`);
    }
    assert.ok(fs.existsSync(b));
  } finally {
    m.mock.restore();
  }
});

test('the final rename: a lock is waited out; a backup that read back is kept as .partial when the lock outlasts the retries', async () => {
  const { runBackup } = await import('../src/backup/run');
  const { readBundle } = await import('../src/transfer/bundle');
  const real = fs.renameSync;
  let calls = 0;
  let busy = 0;
  // Only the final rename (to .pccbak): writeBundle's own (.partial.partial -> .partial) goes through.
  const m = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith('.pccbak')) {
      calls++;
      if (busy-- > 0) throw busyError();
    }
    return real(from, to);
  });
  try {
    const n0 = backups().length;
    busy = 3;
    const r = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet, finalRename: { tries: 5, waitMs: 1 } });
    assert.equal(r.status, 'ok', r.error ?? '');
    assert.equal(calls, 4);
    assert.equal(backups().length, n0 + 1);
    assert.deepEqual(partials(), []);

    calls = 0;
    busy = Infinity;
    const r2 = await runBackup({ trigger: 'cron', root: ROOT, memoryDir: MEM, log: quiet, finalRename: { tries: 3, waitMs: 1 } });
    assert.equal(r2.status, 'failed');
    assert.match(r2.error ?? '', /reads back, but the folder refused its final name .* kept as PCC-backup-.*\.pccbak\.partial/);
    assert.equal(calls, 3);
    assert.equal(backups().length, n0 + 1);
    const left = partials();
    assert.equal(left.length, 1, 'the verified backup is not thrown away');
    assert.match(left[0], /^PCC-backup-.*-TEST-PC-[0-9a-f]{6}\.pccbak\.partial$/);
    const back = await readBundle(path.join(BACKUP_DIR, left[0]), PASS, null);
    assert.equal(back.manifest.kind, 'backup');
    assert.equal(lastRunRow().status, 'failed');
    assert.ok(stagingGone());
    fs.unlinkSync(path.join(BACKUP_DIR, left[0]));
  } finally {
    m.mock.restore();
  }
});

test('one run at a time: a live lock skips (and is kept), a dead one is broken', async () => {
  const { runBackup } = await import('../src/backup/run');
  const { runningBackup } = await import('../src/backup/lock');
  const staging = path.join(DATA, 'backup-staging');
  const lock = path.join(staging, 'backup.lock');
  assert.equal(runningBackup(DATA), null, 'no lock: no backup running (what a hand-off checks before stopping the backend)');
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), trigger: 'cron', host: 'x' }));
  assert.equal(runningBackup(DATA)?.pid, process.pid);
  const r = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet });
  assert.equal(r.status, 'skipped');
  assert.match(r.error ?? '', /another backup is running/);
  assert.equal(lastRunRow().status, 'skipped');
  assert.ok(fs.existsSync(lock), "another run's lock is left alone");
  const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
  fs.writeFileSync(lock, JSON.stringify({ pid: dead, startedAt: new Date().toISOString(), trigger: 'cron', host: 'x' }));
  assert.equal(runningBackup(DATA), null, "a dead pid's lock is not a running backup");
  fs.mkdirSync(path.join(staging, `run-${dead}-deadbeef`));
  fs.writeFileSync(path.join(staging, `run-${dead}-deadbeef`, 'portfolio.db'), 'left by a killed run');
  const r2 = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: MEM, log: quiet });
  assert.equal(r2.status, 'ok', r2.error ?? '');
  assert.ok(stagingGone(), "the dead run's lock and copy are gone");
});

test('retention in a real run: old backups of this machine go; other machines, strangers and fresh partials stay', async () => {
  const { runBackup } = await import('../src/backup/run');
  const { backupFileName } = await import('../src/backup/names');
  const old = Array.from({ length: 40 }, (_, i) => backupFileName(new Date(Date.UTC(2026, 9, 1 + i, 2, 30)), MACHINE, crypto.randomBytes(3).toString('hex')));
  const other = backupFileName(new Date(Date.UTC(2026, 0, 5, 2, 30)), 'OTHER-PC', 'aaaaaa');
  const stranger = 'my-notes.pccbak';
  const stalePartial = `${backupFileName(new Date(Date.UTC(2026, 9, 3, 2, 30)), MACHINE, 'bbbbbb')}.partial`;
  const freshPartial = `${backupFileName(new Date(Date.UTC(2026, 9, 4, 2, 30)), MACHINE, 'cccccc')}.partial`;
  const otherPartial = `${backupFileName(new Date(Date.UTC(2026, 9, 5, 2, 30)), 'OTHER-PC', 'dddddd')}.partial`;
  const locked = backupFileName(new Date(Date.UTC(2026, 7, 1, 2, 30)), MACHINE, 'eeeeee'); // the oldest: retention deletes it, but OneDrive holds it
  for (const n of [...old, other, stranger, stalePartial, freshPartial, otherPartial, locked]) fs.writeFileSync(path.join(BACKUP_DIR, n), 'x');
  const longAgo = new Date(Date.now() - 24 * H);
  for (const n of [stalePartial, otherPartial]) fs.utimesSync(path.join(BACKUP_DIR, n), longAgo, longAgo);
  const realUnlink = fs.unlinkSync;
  const m = mock.method(fs, 'unlinkSync', (p: fs.PathLike) => {
    if (path.basename(String(p)) === locked) throw busyError();
    return realUnlink(p);
  });
  const lines: string[] = [];
  let r: Awaited<ReturnType<typeof runBackup>>;
  try {
    r = await runBackup({ trigger: 'cron', root: ROOT, memoryDir: MEM, log: (s) => lines.push(s) });
  } finally {
    m.mock.restore();
  }
  assert.equal(r.status, 'ok', r.error ?? '');
  const left = fs.readdirSync(BACKUP_DIR);
  assert.ok(left.includes(locked), 'a delete that fails leaves the file');
  assert.ok(!r.removed.includes(locked));
  assert.ok(lines.some((l) => /could not delete the old backup .*eeeeee.*a later run/.test(l)), lines.join('\n'));
  const mine = left.filter((n) => n.endsWith('.pccbak') && n.includes(`-${MACHINE}-`) && n !== locked);
  assert.equal(mine.length, 11, `kept ${mine.join(', ')}`);
  assert.ok(mine.includes(path.basename(r.file!)));
  for (const n of [other, stranger, freshPartial, otherPartial]) assert.ok(left.includes(n), `kept ${n}`);
  assert.ok(!left.includes(stalePartial), "this machine's stale partial is removed");
  assert.ok(r.removed.length > 0 && r.removed.every((n) => n.includes(`-${MACHINE}-`)));
  fs.unlinkSync(path.join(BACKUP_DIR, locked));
});

test('takeover refuses a backup: renamed into the transfer folder, or named directly', async () => {
  assert.ok(first, 'needs the round-trip backup');
  const pc = path.join(TMP, 'pc-b');
  fs.mkdirSync(path.join(pc, 'data'), { recursive: true });
  fs.mkdirSync(path.join(pc, 'mem'), { recursive: true });
  fs.writeFileSync(path.join(pc, 'package.json'), '{"name":"portfolio-dashboard"}');
  fs.writeFileSync(path.join(pc, '.env'), 'B_ONLY=1\n');
  const pcDb = path.join(pc, 'data', 'portfolio.db');
  const d = new Database(pcDb);
  d.exec("CREATE TABLE portfolio_snapshots (id INTEGER PRIMARY KEY, date TEXT UNIQUE, total_value REAL); INSERT INTO portfolio_snapshots (date, total_value) VALUES ('2026-11-20', 1)");
  d.close();
  const dbSha = sha(pcDb);
  const shared = path.join(TMP, 'shared');
  fs.mkdirSync(shared);
  const renamed = path.join(shared, 'PCC-2099-01-01_000000-TEST-PC-abcdef.pccx'); // newest, if it were a hand-off
  fs.copyFileSync(first!.file, renamed);
  fs.copyFileSync(first!.file, path.join(shared, path.basename(first!.file)));
  const transfer = (...args: string[]) => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/transfer/cli.ts', ...args, '--root', pc, '--dir', shared, '--memory-dir', path.join(pc, 'mem'), '--no-procs', '--no-git', '--no-snapshot'], {
      cwd: REPO, encoding: 'utf8', input: '', env: childEnv({ PCC_TRANSFER_PASSPHRASE: PASS, PCC_MACHINE_NAME: 'PC-B' }),
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  let r = transfer('takeover');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /No transfer file in/, 'a backup is never listed, even as .pccx');
  for (const f of [renamed, first!.file]) {
    r = transfer('takeover', f);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /is a nightly backup .* not a hand-off/);
  }
  r = transfer('status');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\(0 transfer file\(s\)\)/);
  assert.doesNotMatch(r.out, /NOT encrypted/, 'a .pccbak in the transfer folder is not a loose file');
  assert.equal(sha(pcDb), dbSha, "the other computer's database is untouched");
  for (const n of ['HANDOFF.json', 'TRANSFER.lock', 'transfer-staging']) assert.equal(fs.existsSync(path.join(pc, 'data', n)), false, n);

  // The last guard, after decrypting: a hand-off header with a manifest that says backup.
  const { writeBundle } = await import('../src/transfer/bundle');
  const otherDb = path.join(TMP, 'disguised.db');
  const o = new Database(otherDb);
  o.exec("CREATE TABLE portfolio_snapshots (id INTEGER PRIMARY KEY, date TEXT UNIQUE, total_value REAL); INSERT INTO portfolio_snapshots (date, total_value) VALUES ('2026-11-21', 2)");
  o.close();
  const bundleId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const disguised = path.join(shared, 'PCC-2099-01-02_000000-TEST-PC-fedcba.pccx');
  await writeBundle(disguised, PASS, { format: 'pcc-transfer', version: 1, bundleId, createdAt, machineName: MACHINE },
    { format: 'pcc-transfer', kind: 'backup', version: 1, bundleId, createdAt, lineage: [bundleId] }, [{ path: 'data/portfolio.db', source: otherDb }]);
  r = transfer('takeover', disguised);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is a nightly backup .* not a hand-off/);
  assert.equal(sha(pcDb), dbSha, "the other computer's database is untouched");
  for (const n of ['HANDOFF.json', 'TRANSFER.lock', 'transfer-staging']) assert.equal(fs.existsSync(path.join(pc, 'data', n)), false, n);
});

test('backend side: a run in a child process (tsx), its result, the status view and the alert', async () => {
  const idx = await import('../src/backup/index');
  const emitted: Array<Record<string, unknown>> = [];
  idx.configureBackup({ db: () => live, root: ROOT, emit: (x) => { emitted.push(x); return x; } });
  const extraArgs = ['--root', ROOT, '--memory-dir', MEM];
  const n0 = backups().length;
  // The cron and a catch-up at the same moment: one child, the other call skips without starting one.
  const [a, b] = await Promise.all([
    idx.runBackupInChild('cron', { extraArgs }),
    idx.runBackupInChild('catch-up', { extraArgs }),
  ]);
  const r = a.status === 'ok' ? a : b;
  const other = r === a ? b : a;
  assert.equal(r.status, 'ok', r.error ?? '');
  assert.equal(other.status, 'skipped');
  assert.match(other.error ?? '', /already running/);
  assert.equal(other.recorded, false);
  assert.equal(backups().length, n0 + 1 - r.removed.length, 'exactly one backup written');
  assert.ok(r.recorded, 'the child wrote its own row');
  assert.ok(fs.existsSync(r.file!));
  assert.ok(stagingGone());
  assert.equal(lastRunRow().file, path.basename(r.file!));
  assert.deepEqual(emitted, [], 'a good run raises nothing');

  const st = idx.backupStatus();
  assert.equal(st.folder.dir, BACKUP_DIR);
  assert.equal(st.folder.source, 'beside PCC_TRANSFER_DIR');
  assert.equal(st.folder.reachable, true);
  assert.equal(st.passphraseSet, true);
  assert.equal(st.files.newestMine?.name, path.basename(r.file!));
  assert.ok(st.files.mine >= 1 && st.files.count >= st.files.mine);
  assert.equal(st.lastRun?.status, 'ok');
  assert.equal(st.due.due, false);
  assert.equal(st.running, null);

  // A child stopped before it reports: recorded failed by the backend, its staging and lock gone.
  const t = await idx.runBackupInChild('manual', { extraArgs, timeoutMs: 1 });
  assert.equal(t.status, 'failed');
  assert.match(t.error ?? '', /stopped after running too long/);
  assert.equal(t.recorded, true);
  assert.equal(lastRunRow().status, 'failed');
  assert.ok(stagingGone());
  assert.deepEqual(emitted, [], 'one failure in a row raises nothing');

  // Two failed attempts in a row: one warn alert, keyed on the ET date.
  for (let i = 0; i < 2; i++) {
    live.prepare("INSERT INTO backup_runs (started_at, finished_at, status, trigger, error, machine) VALUES (?, ?, 'failed', 'cron', 'disk full', ?)")
      .run(new Date(Date.now() + (i + 1) * 1000).toISOString(), new Date(Date.now() + (i + 1) * 1000).toISOString(), MACHINE);
  }
  const at = Date.parse('2026-11-25T03:00:00Z'); // 22:00 ET on the 24th
  idx.checkBackupAlerts(at);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, 'backup');
  assert.equal(emitted[0].severity, 'warn');
  assert.equal(emitted[0].dedupeKey, 'backup-failed:2026-11-24');
  assert.match(String(emitted[0].title), /twice/);
});

test('an explicit PCC_BACKUP_DIR wins; an unreachable folder fails before any snapshot', async () => {
  const { runBackup } = await import('../src/backup/run');
  const explicit = path.join(TMP, 'elsewhere', 'Backups');
  fs.mkdirSync(path.dirname(explicit), { recursive: true });
  process.env.PCC_BACKUP_DIR = explicit;
  try {
    const r = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: null, log: quiet });
    assert.equal(r.status, 'ok', r.error ?? '');
    assert.equal(path.dirname(r.file!), explicit);
    process.env.PCC_BACKUP_DIR = path.join(TMP, 'no-such-drive', 'Backups');
    const r2 = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: null, log: quiet });
    assert.equal(r2.status, 'failed');
    assert.match(r2.error ?? '', /can't be reached/);
    assert.equal(fs.existsSync(path.join(TMP, 'no-such-drive')), false, 'never creates a folder whose parent is missing');
    assert.ok(stagingGone());
  } finally {
    process.env.PCC_BACKUP_DIR = ''; // never deleted: see the top of the file
  }
  process.env.PCC_TRANSFER_DIR = '';
  try {
    const r3 = await runBackup({ trigger: 'manual', root: ROOT, memoryDir: null, log: quiet });
    assert.equal(r3.status, 'failed');
    assert.match(r3.error ?? '', /no backup folder: set PCC_BACKUP_DIR/);
  } finally {
    process.env.PCC_TRANSFER_DIR = TRANSFER_DIR;
  }
});
