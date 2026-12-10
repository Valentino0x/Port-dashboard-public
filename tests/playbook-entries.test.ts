import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import express from 'express';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/daily-five.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-entries-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

// An install from before the Playbook: rc_setups as it was, holding the five
// seeds and one name of the owner's, and a journal row that uses 'Pullback'.
const SEEDS = ['Breakout', 'Pullback', 'Reversal', 'News Catalyst', 'Range'];
{
  const db = new Database(process.env.DB_PATH);
  db.exec(`
    CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1);
    CREATE TABLE trade_journal (
      trip_key TEXT PRIMARY KEY, setup TEXT,
      grade TEXT CHECK(grade IN ('A','B','C','D') OR grade IS NULL),
      note TEXT, tags TEXT, risk_usd REAL, idea_hit_id INTEGER,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  for (const s of [...SEEDS, 'Opening drive']) db.prepare('INSERT INTO rc_setups (name) VALUES (?)').run(s);
  db.prepare("INSERT INTO trade_journal (trip_key, setup) VALUES ('TS-R|MU|2026-03-02', 'Pullback')").run();
  db.close();
}
// That install as it was, before this code's first start migrated it: a hand-off file from older code.
const BEFORE_PLAYBOOK = path.join(dir, 'before-playbook.db');
fs.copyFileSync(process.env.DB_PATH, BEFORE_PLAYBOOK);

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let server: http.Server;
let base = '';

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  const { reportCardRouter } = await import('../src/server/reportcard');
  const { playbookRouter } = await import('../src/server/playbook');
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/', reportCardRouter);
  app.use('/', playbookRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => {
  server?.close();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function req(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

type SetupRow = { id: number; name: string; active: number; origin: string | null; created_at: string | null; updated_at: string | null };
const setupRow = (name: string) => getDb().prepare('SELECT * FROM rc_setups WHERE name = ?').get(name) as SetupRow;

// ── Setups: the one-time seed retirement ──

test('setups: the seeds are retired once; a seed in use and the owner\'s own names stay', async () => {
  for (const s of ['Breakout', 'Reversal', 'News Catalyst', 'Range']) {
    const r = setupRow(s);
    assert.equal(r.active, 0, s);
    assert.equal(r.origin, 'seed', s);
  }
  assert.deepEqual([setupRow('Pullback').active, setupRow('Pullback').origin], [1, 'seed']); // the journal uses it
  assert.deepEqual([setupRow('Opening drive').active, setupRow('Opening drive').origin], [1, 'user']);
  for (const s of [...SEEDS, 'Opening drive']) {
    assert.match(setupRow(s).created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(setupRow(s).updated_at, setupRow(s).created_at);
  }

  const pb = await req('GET', '/api/playbook/setups');
  assert.equal(pb.status, 200);
  assert.deepEqual(pb.json.map((s: { name: string }) => s.name), ['Opening drive', 'Pullback']);
  assert.deepEqual(Object.keys(pb.json[0]).sort(), [
    'active', 'created_at', 'description', 'entry_count', 'id', 'ideal_conditions', 'image_count', 'invalidation',
    'jack_screen', 'name', 'origin', 'rules_entry', 'rules_stop', 'rules_target', 'timeframe', 'trade_count', 'updated_at',
  ]);
  assert.equal((await req('GET', '/api/playbook/setups?all=1')).json.length, 6);
  const rc = await req('GET', '/api/reportcard/setups');
  assert.deepEqual(rc.json.map((s: { name: string }) => s.name), ['Opening drive', 'Pullback']);
});

test('setups: the hand-off comparison predicts this retirement — what it says an older file\'s first start retires is what this start retired', async () => {
  // A computer that revived every name: each one the older file's first start retires would be lost in a takeover.
  const { findLocalOnly } = await import('../src/transfer/containment');
  const local = path.join(dir, 'revived-here.db');
  const T = '2026-11-22T15:00:00.000Z';
  const db = new Database(local);
  db.exec(`CREATE TABLE rc_setups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1,
    timeframe TEXT, description TEXT, ideal_conditions TEXT, rules_entry TEXT, rules_stop TEXT, rules_target TEXT, invalidation TEXT,
    origin TEXT, created_at TEXT, updated_at TEXT)`);
  for (const s of [...SEEDS, 'Opening drive']) {
    db.prepare("INSERT INTO rc_setups (name, active, origin, created_at, updated_at) VALUES (?, 1, 'user', ?, ?)").run(s, T, T);
  }
  db.close();
  const group = findLocalOnly(local, BEFORE_PLAYBOOK, { sampleLimit: 50 }).blocking.find((g) => g.table === 'rc_setups');
  const samples = group?.samples ?? [];
  assert.ok(samples.every((s) => s.endsWith('  (the incoming copy retires it on first start)')), samples.join(' | '));
  const retired = getDb().prepare('SELECT name FROM rc_setups WHERE active = 0 ORDER BY name').pluck().all();
  assert.deepEqual(samples.map((s) => s.split('  ')[0]).sort(), retired);
  assert.deepEqual(retired, ['Breakout', 'News Catalyst', 'Range', 'Reversal']);
});

test('setups: a revived seed stays active after the next start, through either router', async () => {
  const breakoutId = setupRow('Breakout').id;
  // Report Card: an existing name comes back as its row (revived), a new one as { id, name, active }.
  const rc = await req('POST', '/api/reportcard/setups', { name: ' Breakout ' });
  assert.equal(rc.status, 200);
  assert.equal(rc.json.id, breakoutId);
  assert.equal(rc.json.active, 1);
  assert.equal(rc.json.origin, 'user');
  const fresh = await req('POST', '/api/reportcard/setups', { name: 'Gap fill' });
  assert.deepEqual(Object.keys(fresh.json).sort(), ['active', 'id', 'name']);
  assert.equal(fresh.json.active, 1);
  assert.equal(setupRow('Gap fill').origin, 'user');
  assert.ok(setupRow('Gap fill').created_at);
  // An active name: the Report Card gets the row back, the Playbook a 409.
  assert.equal((await req('POST', '/api/reportcard/setups', { name: 'Pullback' })).json.id, setupRow('Pullback').id);
  const dup = await req('POST', '/api/playbook/setups', { name: 'Pullback' });
  assert.equal(dup.status, 409);
  assert.match(dup.json.error, /already exists/);
  assert.equal((await req('POST', '/api/reportcard/setups', { name: '  ' })).status, 400);

  // Playbook: reviving takes the fields given.
  const range = await req('POST', '/api/playbook/setups', { name: 'Range', timeframe: 'swing', description: '**fade** the edges' });
  assert.equal(range.status, 200);
  assert.equal(range.json.id, setupRow('Range').id);
  assert.deepEqual([range.json.active, range.json.origin, range.json.timeframe, range.json.description], [1, 'user', 'swing', '**fade** the edges']);

  // The Report Card's delete is a soft delete that sets updated_at.
  const before = setupRow('Gap fill').updated_at!;
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual((await req('DELETE', `/api/reportcard/setups/${setupRow('Gap fill').id}`)).json, { ok: true });
  assert.equal(setupRow('Gap fill').active, 0);
  assert.ok(setupRow('Gap fill').updated_at! > before);

  // The next start doesn't retire anything again.
  closeDb();
  getDb();
  assert.equal(setupRow('Breakout').active, 1);
  assert.equal(setupRow('Range').active, 1);
  assert.equal(setupRow('Reversal').active, 0);
  assert.equal(setupRow('Gap fill').active, 0);
  // Nor are setups seeded again.
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM rc_setups').pluck().get(), 7);
});

// ── Entries ──

test('entries: create, read, update and delete; bad values are 400s and write nothing', async () => {
  const created = await req('POST', '/api/playbook/entries', {});
  assert.equal(created.status, 201);
  const e = created.json;
  assert.equal(e.title, 'Untitled entry');
  assert.match(e.uid, /^[0-9a-f-]{36}$/);
  assert.equal(e.trade_key, null);
  assert.deepEqual([e.images, e.tags, e.image_count, e.cover_image_url, e.setup_id, e.setup_active], [[], [], 0, null, null, null]);
  assert.equal(e.created_at, e.updated_at);

  await new Promise((r) => setTimeout(r, 5));
  const put = await req('PUT', `/api/playbook/entries/${e.uid}`, {
    title: '  MU  opening drive ', grade: 'b', timeframe: 'intraday', session_date: '2026-11-20',
    big_picture: 'Risk-on, **tariff** headlines faded', ta_short: '', tape: '   ',
    manual_symbol: ' mu ', manual_direction: 'long', manual_opened_on: '2026-11-20T09:41', manual_closed_on: '2026-11-20',
    manual_net_pnl: '1250.5', manual_r: 1.8,
    // Read-only and echoed fields are ignored.
    uid: 'hijack', id: 999, trade_key: 'E|x', created_at: '2000-01-01T00:00:00.000Z', setup_name: 'nope', images: [],
  });
  assert.equal(put.status, 200);
  const p = put.json;
  assert.equal(p.uid, e.uid);
  assert.equal(p.id, e.id);
  assert.equal(p.trade_key, null);
  assert.equal(p.created_at, e.created_at);
  assert.ok(p.updated_at > e.updated_at);
  assert.deepEqual(
    [p.title, p.grade, p.timeframe, p.session_date, p.ta_short, p.tape, p.manual_symbol, p.symbol, p.direction, p.net_pnl, p.r],
    ['MU opening drive', 'B', 'intraday', '2026-11-20', null, null, 'MU', 'MU', 'long', 1250.5, 1.8],
  );
  assert.equal(p.big_picture, 'Risk-on, **tariff** headlines faded');
  assert.equal(p.manual_opened_on, '2026-11-20T09:41');
  assert.equal((await req('GET', `/api/playbook/entries/${e.uid}`)).json.title, 'MU opening drive');

  for (const [body, field] of [
    [{ grade: 'D' }, /grade/], [{ timeframe: 'weekly' }, /timeframe/], [{ manual_direction: 'up' }, /manual_direction/],
    [{ setup_id: 99999 }, /setup_id/], [{ setup_id: 'abc' }, /setup_id/], [{ session_date: '2026-13-45' }, /session_date/],
    [{ session_date: '2026-02-30' }, /session_date/], [{ manual_closed_on: '2026-04-31' }, /manual_closed_on/],
    [{ manual_net_pnl: 'lots' }, /manual_net_pnl/], [{ big_picture: 42 }, /big_picture/], [{ manual_opened_on: 'Tuesday' }, /manual_opened_on/],
  ] as const) {
    const r = await req('PUT', `/api/playbook/entries/${e.uid}`, { title: 'should not land', ...body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, field);
  }
  assert.equal((await req('POST', '/api/playbook/entries', { grade: 'E' })).status, 400);
  assert.equal((await req('GET', `/api/playbook/entries/${e.uid}`)).json.title, 'MU opening drive');
  // The CHECKs hold even past the API.
  assert.throws(() => getDb().prepare("UPDATE playbook_entries SET grade = 'D' WHERE uid = ?").run(e.uid), /CHECK/);
  assert.throws(() => getDb().prepare("UPDATE playbook_entries SET timeframe = 'weekly' WHERE uid = ?").run(e.uid), /CHECK/);

  // An emptied title falls back rather than failing an autosave.
  assert.equal((await req('PUT', `/api/playbook/entries/${e.uid}`, { title: '' })).json.title, 'Untitled entry');

  assert.equal((await req('PUT', '/api/playbook/entries/nope', { title: 'x' })).status, 404);
  assert.equal((await req('GET', '/api/playbook/entries/nope')).status, 404);
  assert.deepEqual((await req('DELETE', `/api/playbook/entries/${e.uid}`)).json, { ok: true });
  assert.equal((await req('GET', `/api/playbook/entries/${e.uid}`)).status, 404);
  assert.equal((await req('DELETE', `/api/playbook/entries/${e.uid}`)).status, 404);
});

test('entries: filters by setup, timeframe, grade, ticker, dates and text; newest session first', async () => {
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Filter setup' })).json;
  const make = async (body: Record<string, unknown>) => (await req('POST', '/api/playbook/entries', body)).json.uid as string;
  const a = await make({ title: 'A', setup_id: setup.id, timeframe: 'intraday', grade: 'A', manual_symbol: 'MU', session_date: '2026-11-20', big_picture: 'tariff fade' });
  const b = await make({ title: 'B', timeframe: 'swing', grade: 'B', manual_symbol: 'NVDA', session_date: '2026-11-18', trade_idea: '100% of the time' });
  const c = await make({ title: 'C', setup_id: setup.id, timeframe: 'swing', grade: 'a', manual_symbol: 'mu', session_date: '2026-11-19' });
  const d = await make({ title: 'D' });
  const uids = async (q: string) => {
    const r = await req('GET', `/api/playbook/entries${q}`);
    assert.equal(r.status, 200, q);
    return (r.json as Array<{ uid: string }>).map((x) => x.uid).filter((u) => [a, b, c, d].includes(u));
  };
  assert.deepEqual(await uids(''), [a, c, b, d]);
  assert.deepEqual(await uids(`?setup=${setup.id}`), [a, c]);
  assert.deepEqual(await uids('?setup=none'), [b, d]);
  assert.deepEqual(await uids('?timeframe=swing'), [c, b]);
  assert.deepEqual(await uids('?grade=A'), [a, c]);
  assert.deepEqual(await uids('?ticker=Mu'), [a, c]);
  assert.deepEqual(await uids('?from=2026-11-19'), [a, c]);
  assert.deepEqual(await uids('?from=2026-11-18&to=2026-11-19'), [c, b]);
  assert.deepEqual(await uids('?q=TARIFF'), [a]);
  assert.deepEqual(await uids('?q=C'), [c]);
  assert.deepEqual(await uids(`?q=${encodeURIComponent('100%')}`), [b]);
  assert.deepEqual(await uids(`?q=${encodeURIComponent('0_')}`), []); // _ is literal, not a wildcard
  assert.deepEqual(await uids(`?setup=${setup.id}&grade=A&ticker=MU&timeframe=intraday`), [a]);
  for (const q of ['?grade=Z', '?setup=abc', '?from=2026-1-1', '?timeframe=day', '?grade=A&grade=B']) {
    assert.equal((await req('GET', `/api/playbook/entries${q}`)).status, 400, q);
  }
  const first = (await req('GET', `/api/playbook/entries?setup=${setup.id}`)).json[0];
  assert.deepEqual([first.setup_name, first.setup_active, first.symbol, first.grade], ['Filter setup', 1, 'MU', 'A']);
});

test('entries: a link to a setup survives the setup being deleted (made inactive)', async () => {
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Soon gone' })).json;
  const uid = (await req('POST', '/api/playbook/entries', { title: 'Linked' })).json.uid;
  assert.equal((await req('PUT', `/api/playbook/entries/${uid}`, { setup_id: setup.id })).json.setup_id, setup.id);
  assert.equal((await req('GET', `/api/playbook/setups/${setup.id}`)).json.setup.entry_count, 1);

  assert.deepEqual((await req('DELETE', `/api/playbook/setups/${setup.id}`)).json, { ok: true });
  const entry = (await req('GET', `/api/playbook/entries/${uid}`)).json;
  assert.deepEqual([entry.setup_id, entry.setup_name, entry.setup_active], [setup.id, 'Soon gone', 0]);
  assert.ok(!(await req('GET', '/api/playbook/setups')).json.some((s: { id: number }) => s.id === setup.id));
  assert.ok((await req('GET', '/api/playbook/setups?all=1')).json.some((s: { id: number; active: number }) => s.id === setup.id && s.active === 0));
  const page = (await req('GET', `/api/playbook/setups/${setup.id}`)).json;
  assert.equal(page.setup.active, 0);
  assert.deepEqual(page.entries.map((x: { uid: string }) => x.uid), [uid]);
  assert.deepEqual((await req('GET', `/api/playbook/entries?setup=${setup.id}`)).json.map((x: { uid: string }) => x.uid), [uid]);
  // Unlinking is a null setup.
  assert.equal((await req('PUT', `/api/playbook/entries/${uid}`, { setup_id: null })).json.setup_id, null);
  assert.equal((await req('DELETE', '/api/playbook/setups/99999')).status, 404);
  assert.equal((await req('GET', '/api/playbook/setups/99999')).status, 404);
  assert.equal((await req('GET', '/api/playbook/setups/abc')).status, 400);
});

test('setups: create from a selection of entries; an unknown entry writes nothing; renames can\'t collide', async () => {
  const e1 = (await req('POST', '/api/playbook/entries', { title: 'one' })).json.uid;
  const e2 = (await req('POST', '/api/playbook/entries', { title: 'two' })).json.uid;
  const before = (await req('GET', `/api/playbook/entries/${e1}`)).json.updated_at;
  await new Promise((r) => setTimeout(r, 5));

  const bad = await req('POST', '/api/playbook/setups', { name: 'Never made', entry_uids: [e1, 'not-an-entry'] });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /not-an-entry/);
  assert.equal(setupRow('Never made'), undefined);
  assert.equal((await req('GET', `/api/playbook/entries/${e1}`)).json.setup_id, null);
  assert.equal((await req('POST', '/api/playbook/setups', { name: 'x', entry_uids: 'e1' })).status, 400);

  const made = await req('POST', '/api/playbook/setups', {
    name: 'Opening range break', timeframe: 'intraday', rules_entry: 'Break of the 5-min high', entry_uids: [e1, e2, e1],
  });
  assert.equal(made.status, 200);
  assert.deepEqual([made.json.entry_count, made.json.origin, made.json.active, made.json.timeframe], [2, 'user', 1, 'intraday']);
  const linked = (await req('GET', `/api/playbook/entries/${e1}`)).json;
  assert.equal(linked.setup_id, made.json.id);
  assert.ok(linked.updated_at > before, 'linking is an edit of the entry');
  assert.equal((await req('POST', '/api/playbook/setups', { name: 'Opening range break' })).status, 409);
  assert.equal((await req('POST', '/api/playbook/setups', { name: '' })).status, 400);
  assert.equal((await req('POST', '/api/playbook/setups', { name: 'tf', timeframe: 'monthly' })).status, 400);

  const put = await req('PUT', `/api/playbook/setups/${made.json.id}`, { rules_stop: 'Below the range low', description: '' });
  assert.equal(put.status, 200);
  assert.deepEqual([put.json.rules_stop, put.json.description, put.json.rules_entry], ['Below the range low', null, 'Break of the 5-min high']);
  assert.ok(put.json.updated_at > made.json.updated_at);
  assert.equal((await req('PUT', `/api/playbook/setups/${made.json.id}`, { name: 'Pullback' })).status, 409);
  assert.equal((await req('PUT', `/api/playbook/setups/${made.json.id}`, { name: 'ORB' })).json.name, 'ORB');
  assert.equal((await req('PUT', '/api/playbook/setups/99999', { name: 'ghost' })).status, 404);
});

// ── Tags ──

test('tags: an entry\'s set is replaced, names copied; a tag in use can\'t be deleted; usage counts both joins', async () => {
  const tags = (await req('GET', '/api/reportcard/tags')).json as Array<{ id: number; name: string; kind: string; usage_count: number }>;
  const byName = (n: string) => tags.find((t) => t.name === n)!;
  const chased = byName('chased entry');
  const stop = byName('respected stop');
  const tilted = byName('traded tilted');
  const uid = (await req('POST', '/api/playbook/entries', { title: 'Tagged' })).json.uid;

  const set = await req('PUT', `/api/playbook/entries/${uid}/tags`, { tag_ids: [chased.id, stop.id, chased.id] });
  assert.equal(set.status, 200);
  assert.deepEqual(set.json, [{ id: chased.id, name: 'chased entry', kind: 'bad' }, { id: stop.id, name: 'respected stop', kind: 'good' }]);
  assert.deepEqual(
    getDb().prepare('SELECT tag_name, tag_kind FROM playbook_entry_tags WHERE entry_uid = ? ORDER BY tag_name').all(uid),
    [{ tag_name: 'chased entry', tag_kind: 'bad' }, { tag_name: 'respected stop', tag_kind: 'good' }],
  );
  assert.deepEqual((await req('GET', `/api/playbook/entries/${uid}`)).json.tags.map((t: { name: string }) => t.name), ['chased entry', 'respected stop']);
  assert.deepEqual((await req('PUT', `/api/playbook/entries/${uid}/tags`, { tag_ids: [chased.id] })).json.map((t: { id: number }) => t.id), [chased.id]);
  assert.equal((await req('PUT', `/api/playbook/entries/${uid}/tags`, { tag_ids: [chased.id, 99999] })).status, 400);
  assert.equal((await req('PUT', `/api/playbook/entries/${uid}/tags`, { tag_ids: 'chased' })).status, 400);
  assert.equal((await req('PUT', '/api/playbook/entries/nope/tags', { tag_ids: [] })).status, 404);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_entry_tags WHERE entry_uid = ?').pluck().get(uid), 1);

  // A Report Card day using the same tag: usage counts both joins.
  assert.equal((await req('POST', '/api/reportcard/entries', { date: '2026-11-20', tagIds: [chased.id, tilted.id] })).status, 200);
  const usage = (await req('GET', '/api/reportcard/tags')).json as typeof tags;
  assert.equal(usage.find((t) => t.id === chased.id)!.usage_count, 2);
  assert.equal(usage.find((t) => t.id === tilted.id)!.usage_count, 1);

  const refused = await req('DELETE', `/api/reportcard/tags/${chased.id}`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /Playbook/);
  assert.ok(getDb().prepare('SELECT 1 FROM rc_tags WHERE id = ?').get(chased.id));
  // A tag only a Report Card day uses still deletes (its day tags cascade, as before).
  assert.deepEqual((await req('DELETE', `/api/reportcard/tags/${tilted.id}`)).json, { deleted: 1 });

  // Once no entry uses it, it can go; deleting the entry takes its tags.
  assert.deepEqual((await req('PUT', `/api/playbook/entries/${uid}/tags`, { tag_ids: [] })).json, []);
  await req('PUT', `/api/playbook/entries/${uid}/tags`, { tag_ids: [stop.id] });
  await req('DELETE', `/api/playbook/entries/${uid}`);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_entry_tags WHERE entry_uid = ?').pluck().get(uid), 0);
  assert.deepEqual((await req('DELETE', `/api/reportcard/tags/${chased.id}`)).json, { deleted: 1 });
});
