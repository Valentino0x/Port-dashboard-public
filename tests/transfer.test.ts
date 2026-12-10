import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import Database from 'better-sqlite3';
import dotenv from 'dotenv';
import {
  BundleError, DEFAULT_KDF, deriveKey, headerName, readBundle, readPublicHeader, safeEntryPath, validateHeader, writeBundle, WRONG_PASSPHRASE,
} from '../src/transfer/bundle';
import { mergeEnv, parseEnvText, setEnvKey } from '../src/transfer/envfile';
import { findLocalOnly } from '../src/transfer/containment';
import { newerToken } from '../src/transfer/state';
import { mergeMemory, mergeMemoryIndex } from '../src/transfer/memory';
import { assertDbAvailable, describeGuard, readGuard, TransferGuardError } from '../src/transfer/guard';

const REPO = path.resolve(__dirname, '..');
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `pcc-${name}-`));
const header = (machineName = 'TEST-PC', createdAt = new Date().toISOString()) => ({ format: 'pcc-transfer' as const, version: 1, bundleId: crypto.randomUUID(), createdAt, machineName });

function sampleFiles(dir: string) {
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'big.bin'), crypto.randomBytes(2_500_000));
  fs.writeFileSync(path.join(dir, 'config', 'factors.json'), '[{"name":"x"}]');
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  return [
    { path: 'data/portfolio.db', source: path.join(dir, 'big.bin') },
    { path: 'config/factors.json', source: path.join(dir, 'config', 'factors.json') },
    { path: 'notes/empty.txt', source: path.join(dir, 'empty.txt'), mtimeMs: 1_700_000_000_000 },
  ];
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
/** Hand-build a transfer file (correct key and format) with arbitrary records, to test the reader's checks. */
function craft(file: string, pass: string, hdr: Record<string, unknown>, records: Array<{ meta: Record<string, unknown>; data: Buffer }>) {
  const pub = Buffer.from(JSON.stringify(hdr));
  const prefix = Buffer.concat([Buffer.from('PCCX'), Buffer.from([1]), u32(pub.length), pub]);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', deriveKey(pass, salt, (hdr.kdf as typeof DEFAULT_KDF) ?? DEFAULT_KDF), iv);
  c.setAAD(prefix);
  const plain = Buffer.concat(records.flatMap((r) => { const j = Buffer.from(JSON.stringify(r.meta)); return [u32(j.length), j, r.data]; }));
  const ct = Buffer.concat([c.update(zlib.gzipSync(plain)), c.final()]);
  fs.writeFileSync(file, Buffer.concat([prefix, salt, iv, ct, c.getAuthTag()]));
}
function recordsFor(files: Record<string, Buffer>, manifestEntries?: Array<Record<string, unknown>>) {
  const entries = manifestEntries ?? Object.entries(files).map(([p, d]) => ({ path: p, size: d.length, sha256: sha(d) }));
  const m = Buffer.from(JSON.stringify({ entries }));
  return [
    { meta: { path: '__manifest__.json', size: m.length, sha256: sha(m) }, data: m },
    ...Object.entries(files).map(([p, d]) => ({ meta: { path: p, size: d.length, sha256: sha(d) }, data: d })),
    { meta: { path: '__end__', size: 0, sha256: sha(Buffer.alloc(0)) }, data: Buffer.alloc(0) },
  ];
}

test('bundle: round trip extracts every file byte-for-byte with its manifest', async () => {
  const dir = tmp('bundle');
  const files = sampleFiles(dir);
  const out = path.join(dir, 'PCC-test.pccx');
  const h = header();
  const res = await writeBundle(out, 'correct horse battery', h, { lineage: ['a', 'b'] }, files);
  assert.ok(res.bytes > 0);
  assert.equal(fs.existsSync(`${out}.partial`), false);
  assert.deepEqual(readPublicHeader(out), { ...h, kdf: DEFAULT_KDF });
  const verified = await readBundle(out, 'correct horse battery', null);
  assert.deepEqual(verified.manifest.lineage, ['a', 'b']);
  const x = path.join(dir, 'x');
  const got = await readBundle(out, 'correct horse battery', x);
  assert.equal(got.entries.length, 3);
  for (const f of files) assert.ok(fs.readFileSync(path.join(x, ...f.path.split('/'))).equals(fs.readFileSync(f.source)), f.path);
  assert.equal(got.entries.find((e) => e.path === 'notes/empty.txt')?.mtimeMs, 1_700_000_000_000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bundle: wrong passphrase, tampering and truncation are all rejected', async () => {
  const dir = tmp('bundle-bad');
  const out = path.join(dir, 'b.pccx');
  await writeBundle(out, 'right passphrase', header('ABC-PC'), {}, sampleFiles(dir));
  await assert.rejects(readBundle(out, 'wrong passphrase', null), (e: Error) => e instanceof BundleError && e.message === WRONG_PASSPHRASE);

  const buf = fs.readFileSync(out);
  const flipped = Buffer.from(buf);
  flipped[Math.floor(buf.length / 2)] ^= 0x01; // ciphertext
  fs.writeFileSync(path.join(dir, 'c.pccx'), flipped);
  await assert.rejects(readBundle(path.join(dir, 'c.pccx'), 'right passphrase', null), BundleError);

  const renamed = Buffer.from(buf.toString('latin1').replace('ABC-PC', 'XYZ-PC'), 'latin1'); // public header (AAD)
  fs.writeFileSync(path.join(dir, 'h.pccx'), renamed);
  assert.equal(readPublicHeader(path.join(dir, 'h.pccx')).machineName, 'XYZ-PC');
  await assert.rejects(readBundle(path.join(dir, 'h.pccx'), 'right passphrase', null), BundleError);

  fs.writeFileSync(path.join(dir, 't.pccx'), buf.subarray(0, buf.length - 1000));
  await assert.rejects(readBundle(path.join(dir, 't.pccx'), 'right passphrase', null), BundleError);
  fs.writeFileSync(path.join(dir, 'n.pccx'), 'not a bundle at all');
  assert.throws(() => readPublicHeader(path.join(dir, 'n.pccx')), BundleError);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bundle: headers are validated strictly (no path-like ids, no control characters)', () => {
  const ok = { ...header(), kdf: DEFAULT_KDF };
  assert.deepEqual(validateHeader(ok), ok);
  for (const bad of [
    { ...ok, bundleId: '..' }, { ...ok, bundleId: '../../x' }, { ...ok, bundleId: 'abc' },
    { ...ok, machineName: 'PC\u001b]52;c;x\u0007' }, { ...ok, machineName: '' }, { ...ok, machineName: 'x'.repeat(65) },
    { ...ok, createdAt: 'yesterday' }, { ...ok, kdf: { ...DEFAULT_KDF, N: 1000 } }, { ...ok, kdf: { ...DEFAULT_KDF, N: 2 ** 22 } }, { ...ok, version: 2 },
  ]) assert.throws(() => validateHeader(bad), BundleError, JSON.stringify(bad).slice(0, 80));
  assert.equal(headerName('Desktop-B'), 'Desktop-B');
  assert.equal(headerName('Bob\'s PC\u001b[2K'), "Bob's PC--2K");
  assert.doesNotThrow(() => validateHeader({ ...ok, machineName: headerName('-- weird\u0000name --') }));
});

test('bundle: unsafe paths are refused and a failed write leaves no file behind', async () => {
  for (const bad of ['../x', 'a/../../x', 'C:/Windows/x', '/etc/x', 'a//b', '', '.', 'config/factors.json:hidden', '.. /x', 'a/.../x', 'data/portfolio.db ', 'NUL', 'config/aux.json', 'com1']) {
    assert.throws(() => safeEntryPath(bad), BundleError, bad);
  }
  assert.equal(safeEntryPath('config\\factors.json'), 'config/factors.json');
  assert.equal(safeEntryPath('.env'), '.env');
  const dir = tmp('bundle-fail');
  const out = path.join(dir, 'f.pccx');
  await assert.rejects(writeBundle(out, 'passphrase-123', header(), {}, [{ path: 'x', source: path.join(dir, 'missing') }]));
  await assert.rejects(writeBundle(out, 'passphrase-123', header(), {}, [{ path: '../evil', source: __filename }]), BundleError);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bundle: records must match the manifest one-to-one', async () => {
  const dir = tmp('bundle-manifest');
  const pass = 'crafted-pass-123';
  const hdr = { ...header(), kdf: DEFAULT_KDF };
  const a = Buffer.from('aaa');
  const b = Buffer.from('bbb');
  const read = async (name: string, recs: ReturnType<typeof recordsFor>) => {
    const f = path.join(dir, name);
    craft(f, pass, hdr, recs);
    return readBundle(f, pass, path.join(dir, `${name}-out`));
  };
  assert.equal((await read('good', recordsFor({ 'a.txt': a, 'b.txt': b }))).entries.length, 2);
  // the manifest lists a.txt but the record is b.txt
  await assert.rejects(read('swap', recordsFor({ 'b.txt': b }, [{ path: 'a.txt', size: 3, sha256: sha(a) }])), /do not match its manifest/);
  // a manifest that lists one path twice
  await assert.rejects(read('dup', recordsFor({ 'a.txt': a }, [{ path: 'a.txt', size: 3, sha256: sha(a) }, { path: 'a.txt', size: 3, sha256: sha(a) }])), /corrupt manifest/);
  // an unlisted extra file after the listed ones
  const extra = recordsFor({ 'a.txt': a, 'x.txt': b }, [{ path: 'a.txt', size: 3, sha256: sha(a) }]);
  await assert.rejects(read('extra', extra), /do not match its manifest/);
  // a traversal path, even when listed
  await assert.rejects(read('trav', recordsFor({ '../x.txt': a })), /unsafe path/);
  assert.equal(fs.existsSync(path.join(dir, 'x.txt')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('env: the other computer wins shared keys; paths, machine keys and local-only keys stay', () => {
  const local = [
    'A=1',
    'PATH_KEY=C:\\Users\\me\\x',
    "PCC_TRANSFER_DIR='C:\\Users\\me\\OneDrive\\PCC-transfer'",
    'EMPTY_THERE=keep-me',
    'ONLY_HERE=yes',
    '',
  ].join('\n');
  const other = [
    '# broker keys',
    'A=2',
    'PATH_KEY=C:\\Users\\you\\x',
    'PCC_TRANSFER_DIR=D:\\you\\PCC-transfer',
    'EMPTY_THERE=',
    'NEW_KEY=v',
    'TS_TRADELIST_DIR=C:\\Users\\you\\TL',
    'DB_PATH=./data/elsewhere.db',
    'PCC_TRANSFER_PASSPHRASE=shared-secret',
    '',
  ].join('\n');
  const { text, report } = mergeEnv(local, other);
  const v = dotenv.parse(text);
  assert.equal(v.A, '2');
  assert.equal(v.PATH_KEY, 'C:\\Users\\me\\x');
  assert.equal(v.PCC_TRANSFER_DIR, 'C:\\Users\\me\\OneDrive\\PCC-transfer');
  assert.equal(v.EMPTY_THERE, 'keep-me');
  assert.equal(v.NEW_KEY, 'v');
  assert.equal(v.PCC_TRANSFER_PASSPHRASE, 'shared-secret');
  assert.equal(v.ONLY_HERE, 'yes');
  assert.equal(v.TS_TRADELIST_DIR, undefined);
  assert.equal(v.DB_PATH, undefined); // per computer: never repoint this computer's database
  assert.ok(text.includes('# broker keys'));
  assert.deepEqual(report.updated, ['A']);
  assert.deepEqual(report.added.sort(), ['NEW_KEY', 'PCC_TRANSFER_PASSPHRASE']);
  assert.deepEqual(report.keptHere.sort(), ['PATH_KEY', 'PCC_TRANSFER_DIR']);
  assert.deepEqual(report.keptNonEmpty, ['EMPTY_THERE']);
  assert.deepEqual(report.onlyHere, ['ONLY_HERE']);
  assert.deepEqual(report.skippedMachineSpecific.sort(), ['DB_PATH', 'TS_TRADELIST_DIR']);
});

test('env: setEnvKey quotes values so dotenv reads them back verbatim', () => {
  for (const value of ['plain', 'C:\\Users\\Me\\OneDrive - Personal\\PCC-transfer', "it's # not a comment", 'say "hi" # ok', 'p@ss w0rd!$%^&*()']) {
    const text = setEnvKey('A=1\nKEY=old\n', 'KEY', value);
    assert.equal(dotenv.parse(text).KEY, value, value);
    assert.equal(parseEnvText(text).get('KEY'), value, value);
    assert.equal(dotenv.parse(text).A, '1');
  }
  assert.equal(dotenv.parse(setEnvKey('', 'NEW', 'x y')).NEW, 'x y');
});

function makeDb(file: string, rows: { snaps?: Array<[string, number]>; journal?: Array<[string, string]>; shadow?: Array<[string, string]>; tickers?: string[] }) {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE portfolio_snapshots (id INTEGER PRIMARY KEY, date TEXT UNIQUE, total_value REAL);
    CREATE TABLE trade_journal (trip_key TEXT PRIMARY KEY, updated_at TEXT);
    CREATE TABLE shadow_trades (id INTEGER PRIMARY KEY, ticker TEXT, setup_key TEXT, period_id TEXT, status TEXT, scan_date TEXT);
    CREATE TABLE idea_universe (id INTEGER PRIMARY KEY, ticker TEXT UNIQUE);
  `);
  for (const [d, v] of rows.snaps ?? []) db.prepare('INSERT INTO portfolio_snapshots (date, total_value) VALUES (?, ?)').run(d, v);
  for (const [k, u] of rows.journal ?? []) db.prepare('INSERT INTO trade_journal VALUES (?, ?)').run(k, u);
  for (const [t, s] of rows.shadow ?? []) db.prepare("INSERT INTO shadow_trades (ticker, setup_key, period_id, status, scan_date) VALUES (?, 'ten-ema-tag', '2026-10', ?, '2026-10-01')").run(t, s);
  for (const t of rows.tickers ?? []) db.prepare('INSERT INTO idea_universe (ticker) VALUES (?)').run(t);
  db.close();
}

test('containment: lists what only this computer has, by natural key', () => {
  const dir = tmp('contain');
  const base = { snaps: [['2026-10-01', 100], ['2026-10-02', 101]] as Array<[string, number]>, journal: [['k1', '2026-10-01 10:00:00']] as Array<[string, string]>, shadow: [['AAA', 'open']] as Array<[string, string]>, tickers: ['AAA'] };
  makeDb(path.join(dir, 'incoming.db'), base);
  makeDb(path.join(dir, 'same.db'), base);
  assert.deepEqual(findLocalOnly(path.join(dir, 'same.db'), path.join(dir, 'incoming.db')).blocking, []);

  makeDb(path.join(dir, 'local.db'), {
    snaps: [['2026-10-01', 100], ['2026-10-02', 99], ['2026-10-03', 102]], // a differing NAV + an extra day
    journal: [['k1', '2026-10-05 09:00:00']], // edited later here
    shadow: [['AAA', 'closed']], // further along here
    tickers: ['AAA', 'ZZZ'],
  });
  const rep = findLocalOnly(path.join(dir, 'local.db'), path.join(dir, 'incoming.db'));
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g.count]));
  assert.deepEqual(by, { portfolio_snapshots: 2, shadow_trades: 1, trade_journal: 1 });
  assert.deepEqual(rep.info.map((g) => [g.table, g.count]), [['idea_universe', 1]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: data only newer code can hold blocks a takeover from older code', () => {
  const dir = tmp('contain-old');
  const newer = path.join(dir, 'newer.db');
  const older = path.join(dir, 'older.db');
  for (const [f, withNew] of [[newer, true], [older, false]] as const) {
    const db = new Database(f);
    db.exec(`CREATE TABLE idea_hits (id INTEGER PRIMARY KEY, scan_date TEXT, ticker TEXT, setup_key TEXT, memo_md TEXT, memo_model TEXT, workup_md TEXT, published INTEGER${withNew ? ', taken INTEGER' : ''});
             INSERT INTO idea_hits (scan_date, ticker, setup_key) VALUES ('2026-10-01', 'AAA', 'tag'), ('2026-10-01', 'BBB', 'tag');`);
    if (withNew) db.exec(`CREATE TABLE regime_views (date TEXT, regime TEXT, probability REAL, my_view TEXT, updated_at TEXT, PRIMARY KEY (date, regime));`);
    db.close();
  }
  // Same rows, nothing set in the new column, no regime views: nothing to lose.
  assert.deepEqual(findLocalOnly(newer, older).blocking, []);
  const db = new Database(newer);
  db.exec("UPDATE idea_hits SET taken = 1 WHERE ticker = 'AAA'; INSERT INTO regime_views VALUES ('2026-10-19', 'Risk-on', 0.6, 'agree', '2026-10-19 10:00:00');");
  db.close();
  const rep = findLocalOnly(newer, older);
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.equal(by.idea_hits?.count, 1);
  assert.match(by.idea_hits.label, /older code without taken/);
  assert.equal(by.regime_views?.count, 1);
  assert.match(by.regime_views.label, /no such table/);
  // The older computer taking over from the newer one loses nothing it has.
  assert.deepEqual(findLocalOnly(older, newer).blocking, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tokens: a newer Schwab authorization wins, then the later TradeStation refresh', () => {
  const t = (exp: number, rexp: number | null) => ({ broker: 'x', expires_at: exp, refresh_expires_at: rexp });
  assert.equal(newerToken(t(1, 200), t(9, 100)), 'a');
  assert.equal(newerToken(t(1, 100), t(9, 200)), 'b');
  assert.equal(newerToken(t(5, null), t(9, null)), 'b');
  assert.equal(newerToken(undefined, t(1, null)), 'b');
  assert.equal(newerToken(t(1, null), undefined), 'a');
});

test('memory: notes merge newest-wins and the index keeps entries from both sides', () => {
  assert.equal(
    mergeMemoryIndex('- [A](a.md) — new a\n- [B](b.md) — b\n', '- [A](a.md) — old a\n- [C](c.md) — c\n'),
    '- [A](a.md) — new a\n- [B](b.md) — b\n- [C](c.md) — c\n',
  );
  const dir = tmp('mem');
  const inc = path.join(dir, 'in');
  const loc = path.join(dir, 'local');
  fs.mkdirSync(inc);
  fs.mkdirSync(loc);
  const put = (d: string, n: string, s: string, mtime: number) => {
    fs.writeFileSync(path.join(d, n), s);
    fs.utimesSync(path.join(d, n), new Date(mtime), new Date(mtime));
  };
  put(inc, 'new.md', 'new', 1000_000);
  put(inc, 'newer-there.md', 'there', 3000_000);
  put(loc, 'newer-there.md', 'here', 2000_000);
  put(inc, 'newer-here.md', 'there', 1000_000);
  put(loc, 'newer-here.md', 'here', 2000_000);
  put(inc, 'MEMORY.md', '- [N](new.md) — n\n', 3000_000);
  put(loc, 'MEMORY.md', '- [L](local-only.md) — l\n', 1000_000);
  const files = fs.readdirSync(inc).map((name) => ({ name, file: path.join(inc, name), mtimeMs: fs.statSync(path.join(inc, name)).mtimeMs }));
  const r = mergeMemory(files, loc, path.join(dir, 'backup'));
  assert.deepEqual(r.added, ['new.md']);
  assert.deepEqual(r.updated.sort(), ['MEMORY.md', 'newer-there.md']);
  assert.deepEqual(r.keptHere, ['newer-here.md']);
  assert.equal(fs.readFileSync(path.join(loc, 'newer-there.md'), 'utf8'), 'there');
  assert.equal(fs.readFileSync(path.join(dir, 'backup', 'newer-there.md'), 'utf8'), 'here');
  assert.equal(fs.readFileSync(path.join(loc, 'MEMORY.md'), 'utf8'), '- [N](new.md) — n\n- [L](local-only.md) — l\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('guard: a handoff marker or transfer lock blocks opening the database', () => {
  const dir = tmp('guard');
  const db = path.join(dir, 'portfolio.db');
  assert.equal(readGuard(db), null);
  assert.doesNotThrow(() => assertDbAvailable(db));
  fs.writeFileSync(path.join(dir, 'HANDOFF.json'), JSON.stringify({ handedOffAt: new Date().toISOString(), bundleFile: 'x.pccx' }));
  assert.equal(readGuard(db)?.kind, 'handoff');
  assert.throws(() => assertDbAvailable(db), TransferGuardError);
  assert.match(describeGuard(readGuard(db)!), /Takeover\.cmd/);
  process.env.PCC_IGNORE_HANDOFF = '1';
  assert.doesNotThrow(() => assertDbAvailable(db));
  delete process.env.PCC_IGNORE_HANDOFF;
  fs.writeFileSync(path.join(dir, 'TRANSFER.lock'), JSON.stringify({ op: 'takeover', step: 'x', pid: 1, startedAt: '' }));
  assert.equal(readGuard(db)?.kind, 'lock');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── end to end: two simulated computers sharing a transfer folder ───────────

function makeComputer(name: string, env: string, snaps: Array<[string, number]>, tokens: Array<[string, string, number, number | null]>) {
  const root = tmp(`pc-${name}`);
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"portfolio-dashboard"}');
  fs.writeFileSync(path.join(root, '.env'), env);
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'config'));
  fs.writeFileSync(path.join(root, 'config', 'factors.json'), `[{"from":"${name}"}]`);
  const db = new Database(path.join(root, 'data', 'portfolio.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE portfolio_snapshots (id INTEGER PRIMARY KEY, date TEXT UNIQUE, total_value REAL);
    CREATE TABLE auth_tokens (broker TEXT PRIMARY KEY, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at INTEGER NOT NULL, refresh_expires_at INTEGER);
    CREATE TABLE idea_scans (id INTEGER PRIMARY KEY, scan_date TEXT, status TEXT, started_at TEXT, trigger_source TEXT);
    CREATE TABLE shadow_trades (id INTEGER PRIMARY KEY, ticker TEXT, setup_key TEXT, period_id TEXT, status TEXT, scan_date TEXT);
  `);
  for (const [d, v] of snaps) db.prepare('INSERT INTO portfolio_snapshots (date, total_value) VALUES (?, ?)').run(d, v);
  for (const t of tokens) db.prepare('INSERT INTO auth_tokens VALUES (?, ?, ?, ?, ?)').run(t[0], t[1], `${t[1]}-refresh`, t[2], t[3]);
  db.close();
  const mem = path.join(root, 'claude-memory');
  fs.mkdirSync(mem);
  fs.writeFileSync(path.join(mem, `${name}-note.md`), `note from ${name}`);
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), `- [${name}](${name}-note.md) — from ${name}\n`);
  return { root, mem, db: path.join(root, 'data', 'portfolio.db'), name: `PC-${name}` };
}

function cli(pc: { root: string; mem: string; name: string }, shared: string, ...args: string[]) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/transfer/cli.ts', ...args, '--root', pc.root, '--dir', shared, '--memory-dir', pc.mem, '--no-procs', '--no-git', '--no-snapshot'], {
    cwd: REPO, encoding: 'utf8', env: { ...process.env, PCC_TRANSFER_PASSPHRASE: 'e2e-passphrase-123', PCC_MACHINE_NAME: pc.name },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const snapDates = (db: string) => {
  const d = new Database(db, { readonly: true });
  try {
    return (d.prepare('SELECT date FROM portfolio_snapshots ORDER BY date').pluck().all() as string[]);
  } finally {
    d.close();
  }
};
const token = (db: string, broker: string) => {
  const d = new Database(db, { readonly: true });
  try {
    return d.prepare('SELECT access_token FROM auth_tokens WHERE broker = ?').pluck().get(broker);
  } finally {
    d.close();
  }
};
const pccx = (dir: string) => fs.readdirSync(dir).filter((n) => n.endsWith('.pccx')).sort();

test('end to end: hand off and back, fast path, forks, junk files, reclaim', { timeout: 300_000 }, () => {
  const shared = tmp('shared');
  const now = Date.now();
  const A = makeComputer('A', 'SHARED=from-a\nTS_TRADELIST_DIR=C:\\A\\TL\n', [['2026-10-01', 100], ['2026-10-02', 101]],
    [['schwab', 'A-schwab', now + 1_800_000, now + 7 * 86_400_000], ['tradestation', 'A-ts', now + 1_200_000, null]]);
  const B = makeComputer('B', 'SHARED=from-b\nTS_TRADELIST_DIR=C:\\B\\TL\nB_ONLY=1\n', [['2026-10-01', 100]],
    [['schwab', 'B-schwab', now - 1000, now + 86_400_000], ['tradestation', 'B-ts', now + 3_600_000, null]]);

  // Help never acts; unknown options are refused.
  let r = cli(A, shared, 'handoff', '--help');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Takeover options/);
  assert.equal(readGuard(A.db), null);
  r = cli(A, shared, 'takeover', '--discard_local');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /unknown option --discard_local/);

  // A -> B (B's first takeover: compared by content, B's single day is already in A's data)
  r = cli(A, shared, 'handoff');
  assert.equal(r.code, 0, r.out);
  assert.equal(readGuard(A.db)?.kind, 'handoff');
  assert.equal(pccx(shared).length, 1);
  // Handing off on B by mistake (A's file is waiting) is refused.
  r = cli(B, shared, 'handoff');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /You probably want Takeover/);
  assert.equal(readGuard(B.db), null);

  // A junk file that claims to be newest (no passphrase, future date) is skipped, not fatal.
  const junk = path.join(shared, 'PCC-2099-01-01_000000-EVIL-000000.pccx');
  craft(junk, 'attacker-does-not-know', { ...header('EVIL', '2099-01-01T00:00:00.000Z'), kdf: DEFAULT_KDF }, recordsFor({ 'data/portfolio.db': Buffer.from('x') }));
  r = cli(B, shared, 'takeover');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Skipped PCC-2099/);
  assert.match(r.out, /First takeover on this computer/);
  assert.deepEqual(snapDates(B.db), ['2026-10-01', '2026-10-02']);
  assert.equal(token(B.db, 'schwab'), 'A-schwab'); // newer authorization came along
  assert.equal(token(B.db, 'tradestation'), 'B-ts'); // B's own refresh was later
  const benv = dotenv.parse(fs.readFileSync(path.join(B.root, '.env')));
  assert.equal(benv.SHARED, 'from-a');
  assert.equal(benv.TS_TRADELIST_DIR, 'C:\\B\\TL');
  assert.equal(benv.B_ONLY, '1');
  assert.equal(fs.readFileSync(path.join(B.root, 'config', 'factors.json'), 'utf8'), '[{"from":"A"}]');
  assert.ok(fs.existsSync(path.join(B.mem, 'A-note.md')));
  assert.match(fs.readFileSync(path.join(B.mem, 'MEMORY.md'), 'utf8'), /A-note\.md[\s\S]*B-note\.md|B-note\.md[\s\S]*A-note\.md/);
  assert.equal(readGuard(B.db), null);
  assert.equal(fs.existsSync(path.join(B.root, 'data', 'transfer-staging')), false); // no decrypted leftovers
  r = cli(B, shared, 'takeover');
  assert.match(r.out, /Already took over/);

  // B records a day, hands back; A has not changed since its handoff -> fast path
  { const d = new Database(B.db); d.prepare("INSERT INTO portfolio_snapshots (date, total_value) VALUES ('2026-10-03', 102)").run(); d.close(); }
  r = cli(B, shared, 'handoff');
  assert.equal(r.code, 0, r.out);
  r = cli(A, shared, 'takeover');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /has not changed since it handed off/);
  assert.deepEqual(snapDates(A.db), ['2026-10-01', '2026-10-02', '2026-10-03']);

  // Fork: B is handed off but its database gets a day anyway; A records another and hands off.
  { const d = new Database(B.db); d.prepare("INSERT INTO portfolio_snapshots (date, total_value) VALUES ('2026-10-04', 103)").run(); d.close(); }
  { const d = new Database(A.db); d.prepare("INSERT INTO portfolio_snapshots (date, total_value) VALUES ('2026-10-05', 104)").run(); d.close(); }
  r = cli(A, shared, 'handoff');
  assert.equal(r.code, 0, r.out);
  r = cli(B, shared, 'takeover');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /records the incoming file does not[\s\S]*2026-10-04[\s\S]*nothing was changed/);
  assert.equal(readGuard(B.db)?.kind, 'handoff'); // still locked, untouched
  assert.ok(snapDates(B.db).includes('2026-10-04'));
  assert.equal(fs.existsSync(path.join(B.root, 'data', 'transfer-staging')), false); // decrypted copy removed even on refusal
  r = cli(B, shared, 'takeover', '--discard-local');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(snapDates(B.db), ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-05']);
  const discardedDir = fs.readdirSync(path.join(B.root, 'data', 'transfer-backups')).find((d) => d.endsWith('-discarded'));
  assert.ok(discardedDir, 'discarded data is kept in a -discarded backup');

  // An interrupted transfer whose lock names a reused pid (this test runner, not a transfer) is cleaned up, not fatal.
  fs.writeFileSync(path.join(B.root, 'data', 'TRANSFER.lock'), JSON.stringify({ op: 'handoff', step: 'packing', pid: process.pid, startedAt: new Date().toISOString() }));
  r = cli(B, shared, 'status');
  assert.match(r.out, /in progress or was interrupted/);

  // Several round trips: the discarded backup survives pruning; only this history's files are pruned.
  for (let i = 0; i < 4; i++) {
    r = cli(B, shared, 'handoff');
    assert.equal(r.code, 0, r.out);
    if (i === 0) assert.match(r.out, /was interrupted at step "packing"/);
    r = cli(A, shared, 'takeover');
    assert.equal(r.code, 0, r.out);
    r = cli(A, shared, 'handoff');
    assert.equal(r.code, 0, r.out);
    r = cli(B, shared, 'takeover');
    assert.equal(r.code, 0, r.out);
  }
  assert.ok(fs.readdirSync(path.join(B.root, 'data', 'transfer-backups')).includes(discardedDir!));
  assert.ok(fs.readdirSync(path.join(B.root, 'data', 'transfer-backups')).filter((d) => !d.endsWith('-discarded')).length <= 3);
  assert.ok(pccx(shared).includes(path.basename(junk)), 'files outside the known history are never deleted');
  assert.ok(pccx(shared).filter((n) => n !== path.basename(junk)).length <= 4);

  // Reclaim without a file, then Takeover says this computer is already live.
  r = cli(B, shared, 'handoff');
  assert.equal(r.code, 0, r.out);
  r = cli(B, shared, 'takeover');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /THIS computer made/);
  r = cli(B, shared, 'takeover', '--reclaim', '--yes');
  assert.equal(r.code, 0, r.out);
  assert.equal(readGuard(B.db), null);
  r = cli(B, shared, 'takeover');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already live/);

  for (const d of [A.root, B.root, shared]) fs.rmSync(d, { recursive: true, force: true });
});

test('containment: a shadow row stepped back later on the other computer, and direction corrections', () => {
  const dir = tmp('contain-restore');
  const local = path.join(dir, 'local.db');
  const incoming = path.join(dir, 'incoming.db');
  for (const [f, rows, marker] of [
    // This computer (left behind) still has the brackets the old direction rule expired
    [local, [['JAZZ', 'expired', '2026-10-14 00:04:27'], ['BHP', 'closed', '2026-10-20 15:00:00']], false],
    // The other computer restored JAZZ later (open); BHP there is older than its close here
    [incoming, [['JAZZ', 'open', '2026-10-20 13:41:48'], ['BHP', 'open', '2026-10-20 13:32:03']], true],
  ] as const) {
    const db = new Database(f);
    db.exec(`CREATE TABLE shadow_trades (id INTEGER PRIMARY KEY, ticker TEXT, setup_key TEXT, period_id TEXT, status TEXT, scan_date TEXT, updated_at TEXT);
             CREATE TABLE idea_hits (id INTEGER PRIMARY KEY, scan_date TEXT, ticker TEXT, setup_key TEXT, stats_json TEXT);`);
    for (const [t, s, u] of rows) db.prepare("INSERT INTO shadow_trades (ticker, setup_key, period_id, status, scan_date, updated_at) VALUES (?, 'ten-ema-tag-monthly-confirm', '2026-10', ?, '2026-10-01', ?)").run(t, s, u);
    const stats = marker ? '{"stats":{"direction":"short","direction corrected":"2026-10-19 (was long)"}}' : '{"stats":{"direction":"long"}}';
    db.prepare("INSERT INTO idea_hits (scan_date, ticker, setup_key, stats_json) VALUES ('2026-10-02', 'PLAY', 'ten-ema-tag', ?)").run(stats);
    db.close();
  }
  // Left-behind computer taking over: the restore isn't "only here", BHP's later close is.
  const rep = findLocalOnly(local, incoming);
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.deepEqual(Object.keys(by), ['shadow_trades']);
  assert.deepEqual(by.shadow_trades.samples, ['BHP  ten-ema-tag-monthly-confirm  2026-10  closed (there: open)']);
  // The other way round: a copy without the direction correction would revert it.
  const back = findLocalOnly(incoming, local);
  assert.deepEqual(back.blocking.map((g) => [g.table, g.count]), [['idea_hits', 1]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: broker fills are durable history, compared by fill id; hand-typed 1256 figures block', () => {
  const dir = tmp('contain-fills');
  const local = path.join(dir, 'local.db');
  const incoming = path.join(dir, 'incoming.db');
  type F = [id: string, etDate: string, symbol: string, effect: string, side: string, qty: number, price: number, fees: number | null];
  const shared: F[] = [
    ['tradestation-111-0', '2026-03-02', 'AAPL', 'open', 'buy', 100, 187.5, 1],
    ['schwab-222', '2026-11-19', '/ESZ26', 'open', 'sell', 1, 7163, 3.64],
  ];
  const make = (file: string, fills: F[], opts: { closed?: string[]; tax?: Array<[number, number, string | null, string | null]>; lots?: string[]; fillsTable?: 'new' | 'old' | 'none' }) => {
    const db = new Database(file);
    const table = opts.fillsTable ?? 'new';
    if (table !== 'none') {
      db.exec(`CREATE TABLE fills (fill_id TEXT PRIMARY KEY, broker TEXT, account_id TEXT, account_tag TEXT, symbol TEXT, asset_type TEXT,
               effect TEXT, side TEXT, quantity REAL, price REAL, multiplier REAL, time TEXT, et_date TEXT${table === 'new' ? ', fees REAL, description TEXT, seq INTEGER' : ''})`);
      for (const [id, d, sym, eff, side, q, p, fees] of fills) {
        db.prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier, time, et_date)
                    VALUES (?, ?, '10000002', 'TS-M', ?, 'equity', ?, ?, ?, ?, 1, ?, ?)`).run(id, id.split('-')[0], sym, eff, side, q, p, `${d}T15:00:00.000Z`, d);
        if (table === 'new') db.prepare('UPDATE fills SET fees = ? WHERE fill_id = ?').run(fees, id);
      }
    }
    db.exec('CREATE TABLE closed_trades (id INTEGER PRIMARY KEY, trade_id TEXT UNIQUE, close_date TEXT, realized_pnl REAL)');
    for (const t of opts.closed ?? []) db.prepare("INSERT INTO closed_trades (trade_id, close_date, realized_pnl) VALUES (?, '2026-03-05', 10)").run(t);
    db.exec('CREATE TABLE tax_prior_1256 (year INTEGER PRIMARY KEY, net REAL NOT NULL, source TEXT, note TEXT)');
    for (const [y, n, s, note] of opts.tax ?? []) db.prepare('INSERT INTO tax_prior_1256 VALUES (?, ?, ?, ?)').run(y, n, s, note);
    db.exec('CREATE TABLE closed_account_lots (source_key TEXT PRIMARY KEY, account_tag TEXT, symbol TEXT, sale_date TEXT)');
    for (const k of opts.lots ?? []) db.prepare("INSERT INTO closed_account_lots VALUES (?, 'TS-T', 'SPY', '2026-07-01')").run(k);
    db.close();
  };

  // Fills only here from the last week are this computer's own recent syncs (the next sync fetches them again):
  // they inform. Older ones may be the only copy: they block, on their own line with their date span.
  const today = '2026-11-20';
  // The other computer synced on (one more fill, a fee filled in) and holds the same 1256 sheet: nothing here is lost.
  make(local, shared, { tax: [[2024, 5000, 'manual', null]] });
  make(incoming, [...shared.map((f): F => [f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7] == null ? null : f[7] + 1]), ['schwab-333', '2026-11-20', '/ESZ26', 'close', 'buy', 1, 7168.25, 3.64]],
    { tax: [[2024, 5000, 'manual', 'same figure']] });
  let rep = findLocalOnly(local, incoming, { today });
  assert.deepEqual(rep.blocking, []);
  assert.deepEqual(rep.info, []);
  // Taking over the other way, today's fill is only there: it informs, since the next sync fetches it again...
  rep = findLocalOnly(incoming, local, { today });
  assert.deepEqual(rep.blocking, []);
  assert.deepEqual(rep.info.map((g) => [g.table, g.count, g.samples]), [['fills', 1, ['2026-11-20  TS-M  /ESZ26  close buy 1 @ 7168.25']]]);
  assert.match(rep.info[0].label, /last week.*, 2026-11-20$/);
  // ...but a week on, the other computer has synced past it and still lacks it: it blocks.
  rep = findLocalOnly(incoming, local, { today: '2026-11-28' });
  assert.deepEqual(rep.blocking.map((g) => [g.table, g.count]), [['fills', 1]]);
  assert.deepEqual(rep.info, []);
  fs.rmSync(local); fs.rmSync(incoming);

  // A pile of fresh fills can't hide an old one: ten from this week inform, the January fill blocks on its own,
  // and the span names its date even with a sample limit of one.
  const fresh: F[] = Array.from({ length: 10 }, (_, i): F => [`schwab-9${i}`, `2026-11-${String(14 + (i % 7)).padStart(2, '0')}`, 'MU', 'open', 'buy', 10, 100 + i, 0]);
  make(local, [...shared, ...fresh, ['tradestation-050-1', '2026-01-05', 'NVDA', 'close', 'sell', 50, 140.25, 1], ['tradestation-060-1', '2026-02-10', 'AMD', 'open', 'buy', 20, 170, 1]], {});
  make(incoming, shared, {});
  rep = findLocalOnly(local, incoming, { today, sampleLimit: 1 });
  assert.deepEqual(rep.blocking.map((g) => [g.table, g.count, g.samples]), [['fills', 2, ['2026-02-10  TS-M  AMD  open buy 20 @ 170']]]);
  assert.match(rep.blocking[0].label, /older than a week.*, 2026-01-05 to 2026-02-10$/);
  assert.deepEqual(rep.info.map((g) => [g.table, g.count]), [['fills', 10]]);
  assert.match(rep.info[0].label, /, 2026-11-14 to 2026-11-20$/);
  fs.rmSync(local); fs.rmSync(incoming);

  // A January fill only here (the brokers stop serving it after about a year) blocks; closed_trades, rebuilt from
  // fills, never does. Typed 1256 figures the other side lacks or holds differently block; analyzer rows and
  // closed-account lots are re-importable, so they only inform.
  make(local, [...shared, ['tradestation-099-1', '2026-01-05', 'NVDA', 'close', 'sell', 50, 140.25, 1]], {
    closed: ['tradestation-090-099-1'],
    tax: [[2023, -1200.5, 'manual', 'CPA'], [2022, 800, 'manual', null], [2025, 73263, 'analyzer', null], [2021, 10, null, null]],
    lots: ['AN-1', 'AN-2'],
  });
  make(incoming, shared, { tax: [[2022, 900, 'analyzer', null]], lots: ['AN-1'] });
  rep = findLocalOnly(local, incoming, { today });
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.deepEqual(Object.keys(by).sort(), ['fills', 'tax_prior_1256']);
  assert.deepEqual(by.fills.samples, ['2026-01-05  TS-M  NVDA  close sell 50 @ 140.25']);
  assert.equal(by.tax_prior_1256.count, 3); // 2023 missing there, 2022 differs (and is the analyzer's there), 2021 has no source: read as typed
  assert.deepEqual(by.tax_prior_1256.samples, ['2023  -1200.50  CPA', '2022  800.00  (there: 900.00 analyzer)', '2021  10.00']);
  assert.deepEqual(rep.info.map((g) => [g.table, g.count]).sort(), [['closed_account_lots', 1], ['tax_prior_1256', 1]]);
  fs.rmSync(local); fs.rmSync(incoming);

  // From older code: a fills table without fees still matches by id. A file with no fills table reads as having
  // none: the March fill blocks, yesterday's informs, each counted once.
  make(local, shared, {});
  make(incoming, shared, { fillsTable: 'old' });
  assert.deepEqual(findLocalOnly(local, incoming, { today }).blocking, []);
  fs.rmSync(incoming);
  make(incoming, [], { fillsTable: 'none' });
  rep = findLocalOnly(local, incoming, { today });
  assert.deepEqual(rep.blocking.map((g) => [g.table, g.count, g.samples]), [['fills', 1, ['2026-03-02  TS-M  AAPL  open buy 100 @ 187.5']]]);
  assert.match(rep.blocking[0].label, /no such table/);
  assert.deepEqual(rep.info.map((g) => [g.table, g.count]), [['fills', 1]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: Playbook entries, tags, screenshots and setups block; a file from before the Playbook reads as having none', async () => {
  // DDL only (no database of its own), loaded here like the tests' other src/ modules would be.
  const { ensurePlaybookSchema } = await import('../src/playbook/schema');
  const dir = tmp('contain-playbook');
  const local = path.join(dir, 'local.db');
  const older = path.join(dir, 'older.db');
  const copy = path.join(dir, 'copy.db');
  const seeds = ['Breakout', 'Pullback', 'Reversal', 'News Catalyst', 'Range'];
  const T0 = '2026-11-22T14:00:00.000Z';
  const T1 = '2026-11-22T15:00:00.000Z';

  // This computer, on Playbook code: the seeds retired, two setups of the owner's, one entry with a tag and a screenshot.
  let db = new Database(local);
  db.exec(`CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
             timeframe TEXT, description TEXT, ideal_conditions TEXT, rules_entry TEXT, rules_stop TEXT, rules_target TEXT, invalidation TEXT,
             origin TEXT, created_at TEXT, updated_at TEXT);
           CREATE TABLE rc_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(name, kind));`);
  ensurePlaybookSchema(db);
  for (const s of seeds) db.prepare("INSERT INTO rc_setups (name, active, origin, created_at, updated_at) VALUES (?, 0, 'seed', ?, ?)").run(s, T0, T0);
  db.prepare("INSERT INTO rc_setups (name, timeframe, rules_entry, origin, created_at, updated_at) VALUES ('ORB', 'intraday', 'Break of the 5-min high', 'user', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO rc_setups (name, origin, created_at, updated_at) VALUES ('Gap fill', 'user', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO rc_tags (name, kind) VALUES ('chased entry', 'bad')").run();
  db.prepare("INSERT INTO playbook_entries (uid, setup_id, title, session_date, created_at, updated_at) VALUES ('e-1', 6, 'MU opening drive', '2026-11-20', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO playbook_entry_tags VALUES ('e-1', 1, 'chased entry', 'bad')").run();
  db.prepare("INSERT INTO playbook_image_data VALUES ('ab12cd34ef56aa77', ?, 4, ?)").run(Buffer.from([0x89, 0x50, 0x4e, 0x47]), T0);
  db.prepare(`INSERT INTO playbook_images (uid, sha256, entry_uid, section, mime, bytes, created_at, updated_at)
              VALUES ('i-1', 'ab12cd34ef56aa77', 'e-1', 'ta_short', 'image/png', 4, ?, ?)`).run(T0, T0);
  db.close();
  // The other computer, on code from before the Playbook: rc_setups as it was (the seeds still active), the same tag, no Playbook tables.
  db = new Database(older);
  db.exec(`CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1);
           CREATE TABLE rc_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(name, kind));`);
  for (const s of [...seeds, 'Gap fill']) db.prepare('INSERT INTO rc_setups (name) VALUES (?)').run(s);
  db.prepare("INSERT INTO rc_tags (name, kind) VALUES ('chased entry', 'bad')").run();
  db.close();

  const rep = findLocalOnly(local, older);
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.deepEqual(Object.keys(by).sort(), ['playbook_entries', 'playbook_entry_tags', 'playbook_image_data', 'playbook_images', 'rc_setups']);
  assert.deepEqual(by.playbook_entries.samples, ['2026-11-20  MU opening drive']);
  assert.match(by.playbook_entries.label, /no such table/);
  assert.deepEqual(by.playbook_entry_tags.samples, ['e-1  bad: chased entry']);
  assert.deepEqual(by.playbook_images.samples, ['entry e-1  ta_short  ab12cd34ef56']);
  assert.deepEqual(by.playbook_image_data.samples, ['ab12cd34ef56  4 bytes']);
  // The retired seeds carry nothing; 'Gap fill' (no fields, active both sides) is there already.
  assert.deepEqual(by.rc_setups.samples, ['ORB']);
  // The older computer taking over from this one loses nothing: newer code retires its seeds on first start.
  assert.deepEqual(findLocalOnly(older, local).blocking, []);

  // Against its own copy nothing blocks. Edits made here later do, and a tag only here does; a later
  // timestamp alone (the seed retirement run at another time, say) doesn't.
  fs.copyFileSync(local, copy);
  assert.deepEqual(findLocalOnly(local, copy).blocking, []);
  db = new Database(local);
  db.prepare("UPDATE playbook_entries SET trade_review = 'Held the stop', updated_at = ? WHERE uid = 'e-1'").run(T1);
  db.prepare("UPDATE rc_setups SET updated_at = ? WHERE origin = 'seed' OR name = 'Gap fill'").run(T1);
  db.prepare("UPDATE rc_setups SET rules_stop = 'Below the range', updated_at = ? WHERE name = 'ORB'").run(T1);
  db.prepare("INSERT INTO rc_tags (name, kind) VALUES ('sized right', 'good')").run();
  db.close();
  const later = Object.fromEntries(findLocalOnly(local, copy).blocking.map((g) => [g.table, g.samples]));
  assert.deepEqual(later, { rc_setups: ['ORB'], rc_tags: ['good: sized right'], playbook_entries: ['2026-11-20  MU opening drive'] });
  // Edited later on the other computer instead: nothing here is newer.
  db = new Database(copy);
  db.prepare("UPDATE playbook_entries SET updated_at = '2026-11-22T16:00:00.000Z'").run();
  db.prepare("UPDATE rc_setups SET rules_stop = 'Under VWAP', updated_at = '2026-11-22T16:00:00.000Z' WHERE name = 'ORB'").run();
  db.prepare("INSERT INTO rc_tags (name, kind) VALUES ('sized right', 'good')").run();
  db.close();
  assert.deepEqual(findLocalOnly(local, copy).blocking, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: Playbook trade reviews, trade tags and spread merges block against a file from before Phase 2', async () => {
  const { ensurePlaybookSchema } = await import('../src/playbook/schema');
  const dir = tmp('contain-playbook-trades');
  const local = path.join(dir, 'local.db');
  const older = path.join(dir, 'older.db');
  const copy = path.join(dir, 'copy.db');
  const T0 = '2026-11-23T21:00:00.000Z';
  const T1 = '2026-11-23T22:00:00.000Z';
  const KEY = 'E|10000001|NBIS 261218C180|long|tradestation-1324150541-0';
  const LEG = 'E|10000001|NBIS 261218C230|short|tradestation-1324150541-1';

  // This computer, on Phase 2 code: one graded review with a tag, and a spread merged by hand.
  const setupsDdl = `CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
    timeframe TEXT, description TEXT, ideal_conditions TEXT, rules_entry TEXT, rules_stop TEXT, rules_target TEXT, invalidation TEXT,
    origin TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE rc_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(name, kind));`;
  let db = new Database(local);
  db.exec(setupsDdl);
  ensurePlaybookSchema(db);
  db.prepare("INSERT INTO rc_tags (name, kind) VALUES ('respected stop', 'good')").run();
  db.prepare("INSERT INTO playbook_reviews (trade_key, status, grade, session, reviewed_at, created_at, updated_at) VALUES (?, 'reviewed', 'A', '2026-11-23', ?, ?, ?)")
    .run(KEY, T0, T0, T0);
  db.prepare("INSERT INTO playbook_trade_tags VALUES (?, 1, 'respected stop', 'good')").run(KEY);
  db.prepare('INSERT INTO playbook_leg_links VALUES (?, ?, ?)').run(LEG, KEY, T0);
  db.close();
  // The other computer, on Phase 1 code: the Playbook's first tables, none of Phase 2's.
  db = new Database(older);
  db.exec(setupsDdl);
  db.exec(`CREATE TABLE playbook_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT UNIQUE NOT NULL, trade_key TEXT UNIQUE,
             setup_id INTEGER, title TEXT NOT NULL, session_date TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  db.prepare("INSERT INTO rc_tags (name, kind) VALUES ('respected stop', 'good')").run();
  db.close();

  const rep = findLocalOnly(local, older);
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.deepEqual(Object.keys(by).sort(), ['playbook_leg_links', 'playbook_reviews', 'playbook_trade_tags']);
  assert.deepEqual(by.playbook_reviews.samples, [`${KEY}  reviewed  A`]);
  assert.deepEqual(by.playbook_trade_tags.samples, [`${KEY}  good: respected stop`]);
  assert.deepEqual(by.playbook_leg_links.samples, [`${LEG}  → ${KEY}`]);
  for (const t of ['playbook_reviews', 'playbook_trade_tags', 'playbook_leg_links']) assert.match(by[t].label, /no such table/, t);
  assert.deepEqual(rep.info, []);

  // Against its own copy nothing blocks. A later edit here does; a later edit there doesn't.
  fs.copyFileSync(local, copy);
  assert.deepEqual(findLocalOnly(local, copy).blocking, []);
  db = new Database(local);
  db.prepare("UPDATE playbook_reviews SET grade = 'B', updated_at = ?").run(T1);
  db.prepare("UPDATE playbook_leg_links SET anchor_key = 'solo', updated_at = ?").run(T1);
  db.close();
  const later = Object.fromEntries(findLocalOnly(local, copy).blocking.map((g) => [g.table, g.samples]));
  assert.deepEqual(later, { playbook_reviews: [`${KEY}  reviewed  B`], playbook_leg_links: [`${LEG}  → solo`] });
  db = new Database(copy);
  db.prepare("UPDATE playbook_reviews SET updated_at = '2026-11-23T23:00:00.000Z'").run();
  db.prepare("UPDATE playbook_leg_links SET anchor_key = 'solo', updated_at = '2026-11-23T23:00:00.000Z'").run();
  db.close();
  assert.deepEqual(findLocalOnly(local, copy).blocking, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: checklist edits, sessions with input, answers and Stocks in Play rows block against a file from before Phase 3; untouched seeds and suggestions don\'t', async () => {
  // DDL only (no database of its own), loaded here like the tests' other src/ modules would be.
  const { ensureChecklistSchema } = await import('../src/checklist/schema');
  const dir = tmp('contain-checklist');
  const local = path.join(dir, 'local.db');
  const older = path.join(dir, 'older.db');
  const copy = path.join(dir, 'copy.db');
  const T0 = '2026-11-23T12:30:00.000Z';
  const T1 = '2026-11-23T13:10:00.000Z';
  const T2 = '2026-11-23T14:00:00.000Z';
  const setupsDdl = `CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
    timeframe TEXT, description TEXT, ideal_conditions TEXT, rules_entry TEXT, rules_stop TEXT, rules_target TEXT, invalidation TEXT,
    origin TEXT, created_at TEXT, updated_at TEXT)`;

  // This computer, on Phase 3 code: the seed with one item edited and one added, a session with a bias, an untouched
  // cron session, a noted answer, a row holding only its reading, an active Stocks in Play row and an untouched suggestion.
  let db = new Database(local);
  db.exec(setupsDdl);
  ensureChecklistSchema(db);
  db.exec('CREATE TABLE discipline_day_peak (et_date TEXT PRIMARY KEY, peak REAL, peak_at TEXT, prev REAL, prev_at TEXT, last REAL, last_at TEXT, updated_at TEXT NOT NULL)');
  db.prepare("INSERT INTO checklist_templates (id, kind, version, created_at, updated_at) VALUES (1, 'daily', 2, ?, ?)").run(T0, T1);
  const item = db.prepare(`INSERT INTO checklist_items (id, template_id, template_kind, item_key, section, label, item_type, source_key, input_kind, sort_order, origin, created_at, updated_at)
                           VALUES (?, 1, 'daily', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  item.run(1, 'breadth', 'A', 'Breadth (S&P 500 if I have it)', 'hybrid', 'breadth', 'text', 40, 'seed', T0, T1);
  item.run(2, 'u-gap-list-1a2b', 'D', 'Gap list reviewed', 'manual', null, 'none', 10, 'user', T1, T1);
  item.run(3, 'vol', 'A', 'VIX, VIX/VIX3M, VVIX', 'auto', 'vol', 'none', 20, 'seed', T0, T0);
  const session = db.prepare(`INSERT INTO checklist_sessions (id, kind, session_date, template_id, template_version, user_bias, created_by, refreshed_at, created_at, updated_at)
                              VALUES (?, 'daily', ?, 1, 1, ?, 'cron', ?, ?, ?)`);
  session.run(1, '2026-11-23', 'risk_off', T0, T0, T1);
  session.run(2, '2026-11-24', null, T0, T0, T0);
  const resp = db.prepare(`INSERT INTO checklist_responses (session_id, item_id, session_kind, session_date, item_key, auto_value_json, auto_at, user_value, note, updated_at)
                           VALUES (?, ?, 'daily', ?, ?, ?, ?, ?, ?, ?)`);
  resp.run(1, 1, '2026-11-23', 'breadth', '{"asOf":"x","error":"n/a"}', T0, null, 'Thin breadth under the index', T1);
  resp.run(1, 3, '2026-11-23', 'vol', '{"asOf":"x","basis":"b","lines":[],"data":{},"notes":[],"stale":false}', T0, null, null, null);
  // The empty row a template save gives the open session for a new item: no answer, so it never blocks.
  resp.run(2, 2, '2026-11-24', 'u-gap-list-1a2b', null, null, null, null, null);
  const sip = db.prepare(`INSERT INTO stocks_in_play (uid, session_id, session_kind, session_date, ticker, status, source, stop, stop_set_at, sort_order, created_at, updated_at)
                          VALUES (?, 1, 'daily', '2026-11-23', ?, ?, ?, ?, ?, ?, ?, ?)`);
  sip.run('sip-nvda', 'NVDA', 'active', 'daily_five', 182.25, T1, 1010, T0, T1);
  sip.run('sip-pgny', 'PGNY', 'suggested', 'earnings', null, null, 1001, T0, T0);
  db.prepare("INSERT INTO discipline_day_peak (et_date, peak, peak_at, updated_at) VALUES ('2026-11-23', 3200, ?, ?)").run(T1, T1);
  db.close();
  // The other computer, on Phase 2 code: none of the checklist tables.
  db = new Database(older);
  db.exec(setupsDdl);
  db.close();

  const rep = findLocalOnly(local, older);
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.deepEqual(Object.keys(by).sort(), ['checklist_items', 'checklist_responses', 'checklist_sessions', 'stocks_in_play']);
  assert.deepEqual(by.checklist_items.samples.sort(), ['daily  breadth  Breadth (S&P 500 if I have it)', 'daily  u-gap-list-1a2b  Gap list reviewed']);
  assert.deepEqual(by.checklist_sessions.samples, ['daily  2026-11-23  bias risk_off']);
  assert.deepEqual(by.checklist_responses.samples, ['daily  2026-11-23  breadth']);
  assert.deepEqual(by.stocks_in_play.samples, ['2026-11-23  NVDA  active']);
  for (const t of Object.keys(by)) assert.match(by[t].label, /no such table/, t);
  assert.deepEqual(rep.info.map((g) => [g.table, g.samples]), [['discipline_day_peak', ['2026-11-23  peak 3200.00']]]);
  // The older computer taking over from this one has nothing of the checklist's to lose.
  assert.deepEqual(findLocalOnly(older, local).blocking, []);

  // Against its own copy nothing blocks. Later edits here do; a copy that never touched the answer reads as older.
  fs.copyFileSync(local, copy);
  assert.deepEqual(findLocalOnly(local, copy).blocking, []);
  // A seed label corrected in place (templates.ts SEED_RELABELS: untouched seeds only, updated_at kept) blocks
  // neither way: one computer on the new code, the other not yet.
  db = new Database(local);
  db.prepare("UPDATE checklist_items SET label = 'VIX and VVIX, corrected' WHERE item_key = 'vol'").run();
  db.close();
  assert.deepEqual([findLocalOnly(local, copy).blocking, findLocalOnly(copy, local).blocking], [[], []]);
  db = new Database(local);
  db.prepare("UPDATE checklist_items SET label = 'VIX, VIX/VIX3M, VVIX' WHERE item_key = 'vol'").run();
  db.close();
  db = new Database(copy);
  db.prepare("UPDATE checklist_responses SET note = NULL, updated_at = NULL WHERE item_key = 'breadth'").run();
  db.close();
  assert.deepEqual(Object.fromEntries(findLocalOnly(local, copy).blocking.map((g) => [g.table, g.samples])), { checklist_responses: ['daily  2026-11-23  breadth'] });
  fs.copyFileSync(local, copy);
  db = new Database(local);
  db.prepare("UPDATE checklist_sessions SET locked_at = ?, updated_at = ? WHERE id = 1").run(T2, T2);
  db.prepare("UPDATE checklist_sessions SET updated_at = ? WHERE id = 2").run(T2); // a newer stamp alone isn't a change
  db.prepare("UPDATE checklist_responses SET user_value = 'A−D −1,600', updated_at = ? WHERE item_key = 'breadth'").run(T2);
  db.prepare("UPDATE checklist_items SET enabled = 0, updated_at = ? WHERE item_key = 'vol'").run(T2);
  db.prepare("UPDATE stocks_in_play SET stop = 184, updated_at = ? WHERE uid = 'sip-nvda'").run(T2);
  db.prepare("UPDATE stocks_in_play SET last = 101.5, auto_at = ? WHERE uid = 'sip-pgny'").run(T2);
  db.close();
  assert.deepEqual(Object.fromEntries(findLocalOnly(local, copy).blocking.map((g) => [g.table, g.samples])), {
    checklist_items: ['daily  vol  VIX, VIX/VIX3M, VVIX  (disabled)'],
    checklist_sessions: ['daily  2026-11-23  bias risk_off  locked'],
    checklist_responses: ['daily  2026-11-23  breadth  A−D −1,600'],
    stocks_in_play: ['2026-11-23  NVDA  active'],
  });
  // Edited later on the other computer instead: nothing here is newer.
  db = new Database(copy);
  for (const t of ['checklist_items', 'checklist_sessions', 'checklist_responses', 'stocks_in_play']) db.prepare(`UPDATE ${t} SET updated_at = '2026-11-23T15:00:00.000Z'`).run();
  db.close();
  assert.deepEqual(findLocalOnly(local, copy).blocking, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: the checklist\'s default theme baskets, untouched, only inform; an edited one or a theme of the owner\'s blocks', () => {
  const dir = tmp('contain-themes');
  const local = path.join(dir, 'local.db');
  const other = path.join(dir, 'other.db');
  const older = path.join(dir, 'older.db');
  const ddl = `CREATE TABLE jack_themes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, symbols TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`;
  const SEEDED = '2026-11-23 03:00:00';
  let db = new Database(local);
  db.exec(ddl);
  const ins = db.prepare('INSERT INTO jack_themes (name, symbols, created_at, updated_at) VALUES (?, ?, ?, ?)');
  ins.run('AI infra / neocloud', 'AVGO CRWV NBIS NVDA ORCL', SEEDED, SEEDED); // as seeded, on both computers
  ins.run('Power semis', 'ON STM WOLF', SEEDED, SEEDED);                      // as seeded, deleted on the other computer
  ins.run('Critical minerals', 'ALB LAC MP USAR', SEEDED, '2026-11-23 15:00:00'); // saved again here (an edit)
  ins.run('Semiconductors', 'AMD NVDA', '2026-10-01 10:00:00', '2026-10-01 10:00:00'); // JACK's own seed: as before
  ins.run('Nuclear', 'CCJ OKLO', SEEDED, SEEDED);                             // the owner's, made at the same time
  db.close();
  db = new Database(other);
  db.exec(ddl);
  db.prepare('INSERT INTO jack_themes (name, symbols, created_at, updated_at) VALUES (?, ?, ?, ?)').run('AI infra / neocloud', 'AVGO CRWV NBIS NVDA ORCL', SEEDED, SEEDED);
  db.close();
  db = new Database(older);
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  db.close();

  const rep = findLocalOnly(local, other);
  assert.deepEqual(rep.blocking.map((g) => [g.table, [...g.samples].sort()]), [['jack_themes', ['Critical minerals', 'Nuclear', 'Semiconductors']]]);
  assert.deepEqual(rep.info.map((g) => [g.table, g.samples]), [['jack_themes', ['Power semis']]]);
  assert.match(rep.info[0].label, /default theme baskets only here, untouched/);
  // A file from before JACK themes existed: the untouched seeds still only inform.
  const old = findLocalOnly(local, older);
  assert.deepEqual(old.blocking.map((g) => [g.table, [...g.samples].sort()]), [['jack_themes', ['Critical minerals', 'Nuclear', 'Semiconductors']]]);
  assert.deepEqual(old.info.map((g) => [g.table, [...g.samples].sort()]), [['jack_themes', ['AI infra / neocloud', 'Power semis']]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: a seed revived here blocks against a file from before the Playbook, whose first start here retires the unused seeds', () => {
  const dir = tmp('contain-seeds');
  const local = path.join(dir, 'local.db');
  const older = path.join(dir, 'older.db');
  const newer = path.join(dir, 'newer.db');
  const seeds = ['Breakout', 'Pullback', 'Reversal', 'News Catalyst', 'Range'];
  const T0 = '2026-11-22T14:00:00.000Z';
  const T1 = '2026-11-22T15:00:00.000Z';
  const setupsDdl = `CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
    timeframe TEXT, description TEXT, ideal_conditions TEXT, rules_entry TEXT, rules_stop TEXT, rules_target TEXT, invalidation TEXT,
    origin TEXT, created_at TEXT, updated_at TEXT)`;

  // This computer, on Playbook code: Breakout revived (the Report Card's "+ new…" or the Revive button: origin 'user',
  // active, no fields), Range revived and deleted again, the other seeds as the retirement left them.
  let db = new Database(local);
  db.exec(setupsDdl);
  const put = db.prepare('INSERT INTO rc_setups (name, active, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  put.run('Breakout', 1, 'user', T0, T1);
  put.run('Range', 0, 'user', T0, T1);
  for (const s of ['Pullback', 'Reversal', 'News Catalyst']) put.run(s, 0, 'seed', T0, T0);
  db.close();
  // The other computer, on code from before the Playbook: the seeds active and unmarked, nothing using them (no journal table at all).
  db = new Database(older);
  db.exec('CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1)');
  for (const s of seeds) db.prepare('INSERT INTO rc_setups (name) VALUES (?)').run(s);
  db.close();

  // Its first start here retires Breakout: the revival here would be lost. Range ends inactive either way.
  let rep = findLocalOnly(local, older);
  assert.deepEqual(rep.blocking.map((g) => [g.table, g.samples]), [['rc_setups', ['Breakout  (the incoming copy retires it on first start)']]]);

  // A seed its journal uses stays active there (case and spaces aside, as the retirement matches): the revived
  // Breakout is safe, and Range's deletion here is what would be lost.
  db = new Database(older);
  db.exec('CREATE TABLE trade_journal (trip_key TEXT PRIMARY KEY, setup TEXT)');
  db.prepare("INSERT INTO trade_journal VALUES ('TS-R|MU|2026-03-02', ' breakout'), ('TS-R|NVDA|2026-04-01', 'Range')").run();
  db.close();
  rep = findLocalOnly(local, older);
  assert.deepEqual(rep.blocking.map((g) => [g.table, g.samples]), [['rc_setups', ['Range  (inactive)']]]);

  // A file from Playbook code has its seeds marked already, so nothing is retired on its start: Breakout
  // blocks as a plain later change (active here, retired there), Range not at all.
  db = new Database(newer);
  db.exec(setupsDdl);
  for (const s of seeds) db.prepare("INSERT INTO rc_setups (name, active, origin, created_at, updated_at) VALUES (?, 0, 'seed', ?, ?)").run(s, T0, T0);
  db.close();
  rep = findLocalOnly(local, newer);
  assert.deepEqual(rep.blocking.map((g) => [g.table, g.samples]), [['rc_setups', ['Breakout']]]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('containment: first stops observed and a setup\'s JACK screen block against a file from before Phase 4; the nightly log only informs', async () => {
  // DDL only (no database of its own), loaded here like the tests' other src/ modules would be.
  const { ensurePlaybookSchema } = await import('../src/playbook/schema');
  const dir = tmp('contain-playbook-nightly');
  const local = path.join(dir, 'local.db');
  const older = path.join(dir, 'older.db');
  const copy = path.join(dir, 'copy.db');
  const T0 = '2026-11-22T14:00:00.000Z';
  const T1 = '2026-11-23T22:00:00.000Z';
  const T2 = '2026-11-23T23:00:00.000Z';
  const setupsDdl = `CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
    timeframe TEXT, description TEXT, ideal_conditions TEXT, rules_entry TEXT, rules_stop TEXT, rules_target TEXT, invalidation TEXT,
    origin TEXT, created_at TEXT, updated_at TEXT)`;
  const KEY = 'E|10000002|MSFT|long|tradestation-1005-0';

  // This computer, on Phase 4 code: ORB linked to a JACK screen later than the other copy, Gap fill touched
  // later with nothing changed, one nightly step logged and one first stop observed.
  let db = new Database(local);
  db.exec(`${setupsDdl}; ALTER TABLE rc_setups ADD COLUMN jack_screen TEXT;
           CREATE TABLE rc_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(name, kind));`);
  ensurePlaybookSchema(db);
  db.prepare("INSERT INTO rc_setups (name, timeframe, origin, created_at, updated_at, jack_screen) VALUES ('ORB', 'intraday', 'user', ?, ?, 'pullback_leaders')").run(T0, T1);
  db.prepare("INSERT INTO rc_setups (name, origin, created_at, updated_at) VALUES ('Gap fill', 'user', ?, ?)").run(T0, T1);
  db.prepare(`INSERT INTO playbook_runs (run_uid, job, run_date, trigger, step, status, started_at, finished_at, summary_json)
              VALUES ('run-1', 'post-close', '2026-11-23', 'cron', 'summary', 'ok', ?, ?, '{"sent":true}')`).run(T1, T1);
  db.prepare(`INSERT INTO playbook_observed_stops (leg_key, account_id, symbol, stop, source, quantity, seen_at)
              VALUES (?, '10000002', 'MSFT', 395.5, 'broker', 10, '2026-11-23T15:01:00.000Z')`).run(KEY);
  db.close();
  // The other computer, on Phase 3 code: the Playbook's earlier tables, none of Phase 4's, rc_setups without jack_screen.
  db = new Database(older);
  db.exec(`${setupsDdl}; CREATE TABLE rc_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, UNIQUE(name, kind));`);
  ensurePlaybookSchema(db);
  db.exec('DROP TABLE playbook_runs; DROP TABLE playbook_observed_stops;');
  db.prepare("INSERT INTO rc_setups (name, timeframe, origin, created_at, updated_at) VALUES ('ORB', 'intraday', 'user', ?, ?)").run(T0, T0);
  db.prepare("INSERT INTO rc_setups (name, origin, created_at, updated_at) VALUES ('Gap fill', 'user', ?, ?)").run(T0, T0);
  db.close();

  const rep = findLocalOnly(local, older);
  const by = Object.fromEntries(rep.blocking.map((g) => [g.table, g]));
  assert.deepEqual(Object.keys(by).sort(), ['playbook_observed_stops', 'rc_setups']);
  assert.deepEqual(by.playbook_observed_stops.samples, ['MSFT  stop 395.5000  broker  seen 2026-11-23T15:01:00.000Z']);
  assert.match(by.playbook_observed_stops.label, /no such table/);
  assert.deepEqual(by.rc_setups.samples, ['ORB']);
  assert.match(by.rc_setups.label, /without jack_screen/);
  assert.deepEqual(rep.info.map((g) => [g.table, g.samples]), [['playbook_runs', ['2026-11-23  post-close  summary  ok']]]);
  assert.match(rep.info[0].label, /no such table/);
  // The older computer taking over from this one has nothing of Phase 4's to lose.
  assert.deepEqual(findLocalOnly(older, local).blocking, []);

  // Against its own copy nothing blocks or informs. A screen link changed here later blocks; a step logged only here informs.
  fs.copyFileSync(local, copy);
  assert.deepEqual(findLocalOnly(local, copy), { blocking: [], info: [] });
  db = new Database(local);
  db.prepare("UPDATE rc_setups SET jack_screen = NULL, updated_at = ? WHERE name = 'ORB'").run(T2);
  db.prepare(`INSERT INTO playbook_runs (run_uid, job, run_date, trigger, step, status, started_at)
              VALUES ('run-2', 'evening', '2026-11-23', 'pipeline', 'candidates', 'running', ?)`).run(T2);
  db.close();
  const later = findLocalOnly(local, copy);
  assert.deepEqual(later.blocking.map((g) => [g.table, g.samples]), [['rc_setups', ['ORB']]]);
  assert.deepEqual(later.info.map((g) => [g.table, g.samples]), [['playbook_runs', ['2026-11-23  evening  candidates  running']]]);
  fs.rmSync(dir, { recursive: true, force: true });
});
