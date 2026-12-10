import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import express from 'express';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/daily-five.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-images-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let I: typeof import('../src/playbook/images');
let server: http.Server;
let base = '';

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  I = await import('../src/playbook/images');
  const { playbookRouter } = await import('../src/server/playbook');
  // As src/server/app.ts mounts it: the app-wide JSON parser first.
  const app = express();
  app.use(express.json({ limit: '25mb' }));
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

// ── Tiny images, real enough for their headers ──

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A width × height RGB PNG; `seed` varies the pixels so each call can be distinct bytes. */
function png(width: number, height: number, seed = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, seed & 0xff);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0; // filter byte
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** SOI, APP0 and a baseline SOF0 header (height 4, width 5), then EOI: enough to sniff and size. */
function jpeg(): Buffer {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x04, 0x00, 0x05, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

/** A lossless WebP header: 7 × 9. */
function webp(): Buffer {
  const vp8l = Buffer.alloc(5);
  vp8l[0] = 0x2f;
  vp8l.writeUInt32LE((7 - 1) | ((9 - 1) << 14), 1);
  const chunk = Buffer.concat([Buffer.from('VP8L', 'latin1'), Buffer.from([vp8l.length, 0, 0, 0]), vp8l, Buffer.alloc(1)]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(4 + chunk.length);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), size, Buffer.from('WEBP', 'latin1'), chunk]);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any; headers: Headers };

async function req(method: string, p: string, body?: unknown): Promise<Res> {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json(), headers: res.headers };
}

async function upload(query: string, body: Buffer | string, type: string): Promise<Res> {
  const res = await fetch(`${base}/api/playbook/images?${query}`, { method: 'POST', headers: { 'Content-Type': type }, body });
  return { status: res.status, json: await res.json(), headers: res.headers };
}

const newEntry = async (body: Record<string, unknown> = {}) => (await req('POST', '/api/playbook/entries', { title: 'shots', ...body })).json.uid as string;
const blobCount = () => getDb().prepare('SELECT COUNT(*) FROM playbook_image_data').pluck().get() as number;
const hasBlob = (sha: string) => getDb().prepare('SELECT 1 FROM playbook_image_data WHERE sha256 = ?').get(sha) !== undefined;
const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const shaOf = (id: number) => getDb().prepare('SELECT sha256 FROM playbook_images WHERE id = ?').pluck().get(id) as string;

// ── Upload ──

test('sniff and size: PNG, JPEG and WebP from their own bytes', () => {
  assert.equal(I.sniffImage(png(2, 3)), 'image/png');
  assert.equal(I.sniffImage(jpeg()), 'image/jpeg');
  assert.equal(I.sniffImage(webp()), 'image/webp');
  assert.equal(I.sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(I.sniffImage(Buffer.from('RIFF\0\0\0\0WAVE')), null);
  assert.deepEqual(I.imageSize(png(2, 3), 'image/png'), { width: 2, height: 3 });
  assert.deepEqual(I.imageSize(jpeg(), 'image/jpeg'), { width: 5, height: 4 });
  assert.deepEqual(I.imageSize(webp(), 'image/webp'), { width: 7, height: 9 });
  assert.equal(I.imageSize(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'), null);
});

test('upload: PNG, JPEG and WebP are taken, sized from their headers, each at the end of its section', async () => {
  const uid = await newEntry();
  const before = (await req('GET', `/api/playbook/entries/${uid}`)).json.updated_at;
  await new Promise((r) => setTimeout(r, 5));
  const a = await upload(`entry=${uid}&section=ta_short&caption=${encodeURIComponent(' opening  drive ')}&w=999&h=999`, png(2, 3, 1), 'image/png');
  assert.equal(a.status, 201);
  assert.deepEqual(
    [a.json.entry_uid, a.json.setup_id, a.json.section, a.json.caption, a.json.mime, a.json.width, a.json.height, a.json.sort_order],
    [uid, null, 'ta_short', 'opening drive', 'image/png', 2, 3, 0],
  );
  assert.equal(a.json.url, `/api/playbook/images/${a.json.id}`);
  assert.equal(a.json.bytes, png(2, 3, 1).length);
  assert.match(a.json.uid, /^[0-9a-f-]{36}$/);
  const b = await upload(`entry=${uid}&section=ta_short`, jpeg(), 'image/jpeg');
  const c = await upload(`entry=${uid}&section=ta_short`, webp(), 'image/webp');
  assert.deepEqual([b.status, b.json.mime, b.json.width, b.json.height, b.json.sort_order], [201, 'image/jpeg', 5, 4, 1]);
  assert.deepEqual([c.status, c.json.mime, c.json.width, c.json.height, c.json.sort_order], [201, 'image/webp', 7, 9, 2]);
  // A header that can't be read takes the client's size; a section starts its own order.
  const d = await upload(`entry=${uid}&section=big_picture&w=640&h=360`, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg');
  assert.deepEqual([d.status, d.json.width, d.json.height, d.json.sort_order], [201, 640, 360, 0]);

  const entry = (await req('GET', `/api/playbook/entries/${uid}`)).json;
  assert.ok(entry.updated_at > before, 'a screenshot is an edit of its entry');
  assert.deepEqual(entry.images.map((i: { id: number }) => i.id), [d.json.id, a.json.id, b.json.id, c.json.id]); // section order, then sort order
  assert.equal(entry.image_count, 4);
  assert.equal(entry.cover_image_url, d.json.url);
  const summary = (await req('GET', '/api/playbook/entries')).json.find((e: { uid: string }) => e.uid === uid);
  assert.deepEqual([summary.image_count, summary.cover_image_url], [4, d.json.url]);

  // A setup's own images use section 'setup' (the default for a setup).
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Shots setup' })).json;
  const s = await upload(`setup=${setup.id}`, png(4, 4), 'image/png');
  assert.deepEqual([s.status, s.json.section, s.json.setup_id, s.json.entry_uid], [201, 'setup', setup.id, null]);
  assert.equal((await req('GET', `/api/playbook/setups/${setup.id}`)).json.setup.image_count, 1);
});

test('upload: SVG, text and mislabelled bytes are 415; a bad owner or section is refused; over 8 MB is a JSON 413', async () => {
  const uid = await newEntry();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  for (const [body, type] of [
    [svg, 'image/svg+xml'], ['hello', 'text/plain'], ['<html></html>', 'text/html'], [JSON.stringify({ a: 1 }), 'application/json'],
    [svg, 'image/png'], [jpeg(), 'image/png'], [png(2, 2), 'image/webp'], [Buffer.from('GIF89a'), 'image/gif'],
  ] as const) {
    const r = await upload(`entry=${uid}&section=tape`, body, type);
    assert.equal(r.status, 415, `${type}: ${String(body).slice(0, 20)}`);
    assert.equal(typeof r.json.error, 'string');
  }
  assert.equal((await upload(`entry=${uid}&section=tape`, Buffer.alloc(0), 'image/png')).status, 400);
  assert.equal((await upload(`entry=${uid}`, png(2, 2), 'image/png')).status, 400); // an entry needs a section
  assert.equal((await upload(`entry=${uid}&section=setup`, png(2, 2), 'image/png')).status, 400);
  assert.equal((await upload(`entry=${uid}&section=charts`, png(2, 2), 'image/png')).status, 400);
  assert.equal((await upload('section=tape', png(2, 2), 'image/png')).status, 400);
  assert.equal((await upload(`entry=${uid}&setup=1&section=tape`, png(2, 2), 'image/png')).status, 400);
  assert.equal((await upload(`entry=${uid}&section=tape&w=-3`, png(2, 2), 'image/png')).status, 400);
  assert.equal((await upload('entry=nope&section=tape', png(2, 2), 'image/png')).status, 404);
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Refusals' })).json;
  assert.equal((await upload(`setup=${setup.id}&section=ta_long`, png(2, 2), 'image/png')).status, 400);
  assert.equal((await upload('setup=99999', png(2, 2), 'image/png')).status, 404);

  const huge = Buffer.alloc(8 * 1024 * 1024 + 1);
  png(2, 2).copy(huge);
  const big = await upload(`entry=${uid}&section=tape`, huge, 'image/png');
  assert.equal(big.status, 413);
  assert.match(big.headers.get('content-type') ?? '', /application\/json/);
  assert.match(big.json.error, /8 MB/);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_images WHERE entry_uid = ?').pluck().get(uid), 0);
});

// ── Blobs ──

test('blobs: identical bytes are stored once, and the last image using them frees them', async () => {
  const uid = await newEntry();
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Shared bytes' })).json;
  const bytes = png(3, 3, 77);
  const start = blobCount();
  const x = (await upload(`entry=${uid}&section=ta_long`, bytes, 'image/png')).json;
  const y = (await upload(`entry=${uid}&section=tape`, bytes, 'image/png')).json;
  const z = (await upload(`setup=${setup.id}`, bytes, 'image/png')).json;
  assert.equal(blobCount(), start + 1);
  const sha = shaOf(x.id);
  assert.equal(shaOf(y.id), sha);
  assert.equal(shaOf(z.id), sha);
  assert.equal(getDb().prepare('SELECT bytes FROM playbook_image_data WHERE sha256 = ?').pluck().get(sha), bytes.length);

  assert.deepEqual((await req('DELETE', `/api/playbook/images/${x.id}`)).json, { ok: true });
  assert.ok(hasBlob(sha));
  await req('DELETE', `/api/playbook/images/${z.id}`);
  assert.ok(hasBlob(sha));
  await req('DELETE', `/api/playbook/images/${y.id}`);
  assert.ok(!hasBlob(sha));
  assert.equal(blobCount(), start);
  assert.equal((await req('DELETE', `/api/playbook/images/${y.id}`)).status, 404);
  assert.equal((await req('GET', `/api/playbook/images/${y.id}`)).status, 404);
});

test('blobs: deleting an entry frees the blobs only it used', async () => {
  const gone = await newEntry();
  const kept = await newEntry();
  const shared = (await upload(`entry=${gone}&section=ta_long`, png(5, 5, 11), 'image/png')).json;
  const own = (await upload(`entry=${gone}&section=intuition`, png(5, 5, 12), 'image/png')).json;
  await upload(`entry=${kept}&section=tape`, png(5, 5, 11), 'image/png');
  const sharedSha = shaOf(shared.id);
  const ownSha = shaOf(own.id);
  assert.deepEqual((await req('DELETE', `/api/playbook/entries/${gone}`)).json, { ok: true });
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_images WHERE entry_uid = ?').pluck().get(gone), 0);
  assert.ok(hasBlob(sharedSha));
  assert.ok(!hasBlob(ownSha));
  assert.equal((await req('GET', `/api/playbook/entries/${kept}`)).json.image_count, 1);
});

// ── Serving ──

test('serve: the stored bytes with the row\'s type, nosniff and no scripts, revalidated by content hash; numeric ids only', async () => {
  const uid = await newEntry();
  const bytes = webp();
  const img = (await upload(`entry=${uid}&section=trade_review`, bytes, 'image/webp')).json;
  const res = await fetch(base + img.url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'");
  assert.equal(res.headers.get('cache-control'), 'private, no-cache');
  const etag = `"${shaOf(img.id)}"`;
  assert.equal(res.headers.get('etag'), etag);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));

  // A browser revalidating its cached copy. Cache-Control is given because fetch otherwise adds
  // 'no-cache' to a conditional request, which reads as a hard reload (that gets the bytes).
  const revalidate = (tag: string, cc = 'max-age=0') => fetch(base + img.url, { headers: { 'If-None-Match': tag, 'Cache-Control': cc } });
  // The cached copy is still these bytes: a 304 with no body, the same headers.
  const same = await revalidate(etag);
  assert.equal(same.status, 304);
  assert.equal(same.headers.get('etag'), etag);
  assert.equal(same.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await same.arrayBuffer()).byteLength, 0);
  assert.equal((await revalidate(`W/"other", ${etag}`)).status, 304);
  const hard = await revalidate(etag, 'no-cache');
  assert.equal(hard.status, 200);
  assert.ok(Buffer.from(await hard.arrayBuffer()).equals(bytes));
  // The same id holding other bytes (another database swapped in by a takeover or a backup
  // restore): the cached copy's tag no longer matches, so the new picture comes back.
  const other = png(3, 2, 7);
  getDb().prepare('INSERT OR IGNORE INTO playbook_image_data (sha256, data, bytes, created_at) VALUES (?, ?, ?, ?)')
    .run(sha256(other), other, other.length, new Date().toISOString());
  getDb().prepare("UPDATE playbook_images SET sha256 = ?, mime = 'image/png', bytes = ? WHERE id = ?").run(sha256(other), other.length, img.id);
  const swapped = await revalidate(etag);
  assert.equal(swapped.status, 200);
  assert.equal(swapped.headers.get('content-type'), 'image/png');
  assert.equal(swapped.headers.get('etag'), `"${sha256(other)}"`);
  assert.ok(Buffer.from(await swapped.arrayBuffer()).equals(other));
  for (const p of ['abc', '1.png', '0', '-1', '..%2F..%2Fdata%2Fportfolio.db', '1e3']) {
    const r = await fetch(`${base}/api/playbook/images/${p}`);
    assert.equal(r.status, 400, p);
    assert.equal(typeof ((await r.json()) as { error: string }).error, 'string');
  }
  assert.equal((await fetch(`${base}/api/playbook/images/99999`)).status, 404);
});

// ── Order and edits ──

test('order: one owner and one section, each id once; registered ahead of /:id', async () => {
  const uid = await newEntry();
  const other = await newEntry();
  const ids: number[] = [];
  for (let i = 0; i < 3; i++) ids.push((await upload(`entry=${uid}&section=ta_short`, png(2, 2, 30 + i), 'image/png')).json.id);
  const tape = (await upload(`entry=${uid}&section=tape`, png(2, 2, 40), 'image/png')).json.id;
  const elsewhere = (await upload(`entry=${other}&section=ta_short`, png(2, 2, 41), 'image/png')).json.id;

  const r = await req('PUT', '/api/playbook/images/order', { ids: [ids[2], ids[0], ids[1]] });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.images.map((i: { id: number; sort_order: number }) => [i.id, i.sort_order]), [[ids[2], 0], [ids[0], 1], [ids[1], 2]]);
  assert.deepEqual(
    (await req('GET', `/api/playbook/entries/${uid}`)).json.images.filter((i: { section: string }) => i.section === 'ta_short').map((i: { id: number }) => i.id),
    [ids[2], ids[0], ids[1]],
  );
  for (const body of [
    { ids: [ids[0], tape] }, { ids: [ids[0], elsewhere] }, { ids: [ids[0], ids[0]] }, { ids: [ids[0], 99999] },
    { ids: [] }, { ids: 'all' }, {}, { ids: ['x'] },
  ]) {
    const bad = await req('PUT', '/api/playbook/images/order', body);
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  // Nothing moved on a refusal.
  assert.deepEqual(
    (await req('GET', `/api/playbook/entries/${uid}`)).json.images.filter((i: { section: string }) => i.section === 'ta_short').map((i: { sort_order: number }) => i.sort_order),
    [0, 1, 2],
  );
});

test('update: a caption, or a move to another of the owner\'s sections (to its end)', async () => {
  const uid = await newEntry();
  const first = (await upload(`entry=${uid}&section=tape`, png(2, 2, 50), 'image/png')).json;
  const moved = (await upload(`entry=${uid}&section=ta_long`, png(2, 2, 51), 'image/png')).json;
  await new Promise((r) => setTimeout(r, 5));
  const cap = await req('PUT', `/api/playbook/images/${moved.id}`, { caption: '  daily  chart ' });
  assert.deepEqual([cap.status, cap.json.caption, cap.json.section], [200, 'daily chart', 'ta_long']);
  assert.ok(cap.json.updated_at > moved.updated_at);
  const mv = await req('PUT', `/api/playbook/images/${moved.id}`, { section: 'tape' });
  assert.deepEqual([mv.json.section, mv.json.sort_order], ['tape', first.sort_order + 1]);
  assert.equal((await req('PUT', `/api/playbook/images/${moved.id}`, { caption: '' })).json.caption, null);
  assert.equal((await req('PUT', `/api/playbook/images/${moved.id}`, { section: 'setup' })).status, 400);
  assert.equal((await req('PUT', `/api/playbook/images/${moved.id}`, { section: 'nowhere' })).status, 400);
  assert.equal((await req('PUT', '/api/playbook/images/99999', { caption: 'x' })).status, 404);
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Caption setup' })).json;
  const own = (await upload(`setup=${setup.id}`, png(2, 2, 52), 'image/png')).json;
  assert.equal((await req('PUT', `/api/playbook/images/${own.id}`, { section: 'ta_long' })).status, 400);
  assert.equal((await req('PUT', `/api/playbook/images/${own.id}`, { caption: 'the pattern' })).json.caption, 'the pattern');
  assert.ok(getDb().prepare('SELECT 1 FROM playbook_images WHERE id = ? AND setup_id = ?').get(own.id, setup.id));
});

test('setup page: its own images, linked entries, and an A-grade gallery with TA first', async () => {
  const setup = (await req('POST', '/api/playbook/setups', { name: 'Gallery setup', rules_entry: 'Reclaim of VWAP' })).json;
  const a1 = await newEntry({ setup_id: setup.id, grade: 'A', session_date: '2026-11-19' });
  const a2 = await newEntry({ setup_id: setup.id, grade: 'A', session_date: '2026-11-20' });
  const b1 = await newEntry({ setup_id: setup.id, grade: 'B', session_date: '2026-11-21' });
  const a1Tape = (await upload(`entry=${a1}&section=tape`, png(2, 2, 60), 'image/png')).json.id;
  const a1Ta = (await upload(`entry=${a1}&section=ta_long`, png(2, 2, 61), 'image/png')).json.id;
  const a2Ta = (await upload(`entry=${a2}&section=ta_short`, png(2, 2, 62), 'image/png')).json.id;
  await upload(`entry=${b1}&section=ta_long`, png(2, 2, 63), 'image/png');
  const own = (await upload(`setup=${setup.id}`, png(2, 2, 64), 'image/png')).json.id;

  const page = (await req('GET', `/api/playbook/setups/${setup.id}`)).json;
  assert.deepEqual(Object.keys(page).sort(), ['entries', 'gallery', 'images', 'setup', 'trades']);
  assert.equal(page.setup.rules_entry, 'Reclaim of VWAP');
  assert.equal(page.setup.entry_count, 3);
  assert.deepEqual(page.images.map((i: { id: number }) => i.id), [own]);
  assert.deepEqual(page.entries.map((e: { uid: string }) => e.uid), [b1, a2, a1]);
  assert.deepEqual(page.gallery.map((i: { id: number }) => i.id), [a2Ta, a1Ta, a1Tape]);
});
