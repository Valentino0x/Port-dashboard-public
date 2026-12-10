import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-filing-events-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { Filing } from '../src/jack/filings';

let FE: typeof import('../src/jack/filing-events');
let MB: typeof import('../src/jack/morning-briefs');
let insertEvents: typeof import('../src/jack/db').insertEvents;
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  FE = await import('../src/jack/filing-events');
  MB = await import('../src/jack/morning-briefs');
  ({ insertEvents } = await import('../src/jack/db'));
  ({ getDb } = await import('../src/db/schema'));
  getDb();
});

const CAL = ['2026-11-12', '2026-11-13', '2026-11-16', '2026-11-17'];
const filing = (form: string, filingDate: string, items: string | null = null, accession = `0000000000-26-${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`): Filing => ({
  accession, form, filingDate, reportDate: null, acceptedAt: null, items, primaryDocument: 'doc.htm', description: null, size: null,
});
const ev = (f: Filing, marketCap: number | null = 1e9) => FE.filingEvent('ABC', 123, f, { marketCap, calendar: CAL, latest: '2026-11-17' });

test('filing events: 8-Ks only with a meaningful item; bearish items lean down', () => {
  assert.equal(ev(filing('8-K', '2026-11-17', '2.02,9.01')), null, 'results 8-Ks are the earnings feed\'s');
  assert.equal(ev(filing('8-K', '2026-11-17', '7.01')), null);
  const deal = ev(filing('8-K', '2026-11-17', '1.01,9.01'))!;
  assert.equal(deal.type, 'filing_8k');
  assert.equal(deal.severity, 1.5);
  assert.equal(deal.data!.dir, 0);
  assert.match(deal.title, /material agreement/);
  const bk = ev(filing('8-K', '2026-11-17', '1.03'))!;
  assert.equal(bk.severity, 2.5);
  assert.equal(bk.data!.dir, -1);
  assert.equal(ev(filing('8-K', '2026-11-17', '3.02'))!.data!.dir, -1, 'unregistered equity sale = dilution');
});

test('filing events: offerings under $10B are bearish, large caps skipped; 13D up; late notices down; reports skipped', () => {
  const s3 = ev(filing('S-3', '2026-11-16'))!;
  assert.equal(s3.type, 'filing_offering');
  assert.equal(s3.data!.dir, -1);
  assert.equal(ev(filing('424B5', '2026-11-16'))!.severity, 2.0);
  assert.equal(ev(filing('424B5', '2026-11-16'), 2e12), null, 'mega-cap 424B5 = notes');
  assert.equal(ev(filing('424B2', '2026-11-16')), null, 'structured notes');
  assert.equal(ev(filing('424B3', '2026-11-16')), null, 'resale / fund supplements');
  assert.equal(ev(filing('SC 13D', '2026-11-16'))!.data!.dir, 1);
  assert.equal(ev(filing('NT 10-Q', '2026-11-16'))!.type, 'filing_late');
  assert.equal(ev(filing('10-Q', '2026-11-16')), null);
  assert.equal(ev(filing('SC 13G', '2026-11-16')), null);
  assert.equal(ev(filing('4', '2026-11-16')), null);
});

test('filing events: dated by acceptance time in ET; after-hours stays on its day, pre-market joins the session before, intraday waits', () => {
  const at = (iso: string, filingDate: string) => ({ filingDate, acceptedAt: iso });
  // 8:11 PM ET Monday: EDGAR dates it Tuesday; it belongs to Monday.
  assert.equal(FE.filingSessionFor(at('2026-11-17T01:11:19.000Z', '2026-11-17'), CAL, '2026-11-17'), '2026-11-16');
  // Wednesday 7:00 AM ET with Tuesday the newest bar: pre-market, so Tuesday.
  assert.equal(FE.filingSessionFor(at('2026-11-18T12:00:00.000Z', '2026-11-18'), CAL, '2026-11-17'), '2026-11-17');
  // Wednesday 11:00 AM ET, no Wednesday bar yet: waits.
  assert.equal(FE.filingSessionFor(at('2026-11-18T16:00:00.000Z', '2026-11-18'), CAL, '2026-11-17'), null);
  // Saturday: Friday.
  assert.equal(FE.filingSessionFor(at('2026-11-14T15:00:00.000Z', '2026-11-14'), CAL, '2026-11-17'), '2026-11-13');
  // No acceptance time: the filing date.
  assert.equal(FE.filingSessionFor({ filingDate: '2026-11-16', acceptedAt: null }, CAL, '2026-11-17'), '2026-11-16');
});

test('filing events: a weekend filing belongs to Friday; nothing lands past the latest session', () => {
  assert.equal(FE.filingSession('2026-11-15', CAL, '2026-11-17'), '2026-11-13', 'Sunday → Friday');
  assert.equal(FE.filingSession('2026-11-17', CAL, '2026-11-17'), '2026-11-17');
  assert.equal(FE.filingSession('2026-11-18', CAL, '2026-11-17'), '2026-11-17', 'filed after the last bar → that session');
  assert.equal(FE.filingSession('2026-11-01', CAL, '2026-11-17'), null, 'before the calendar');
  assert.equal(ev(filing('S-1', '2026-11-14'))!.date, '2026-11-13');
});

test('filing events: two filings the same day are two events (keyed by accession), re-reads are idempotent', () => {
  const a = ev(filing('8-K', '2026-11-17', '1.01', '0000000001-26-000001'))!;
  const b = ev(filing('8-K', '2026-11-17', '5.02', '0000000001-26-000002'))!;
  assert.equal(insertEvents([a, b]), 2);
  assert.equal(insertEvents([a, b]), 0);
  const keys = (getDb().prepare("SELECT key FROM jack_events WHERE type = 'filing_8k' ORDER BY key").all() as { key: string }[]).map((r) => r.key);
  assert.deepEqual(keys, ['0000000001-26-000001', '0000000001-26-000002']);
  // Several offerings the same session collapse into one event.
  const o1 = ev(filing('424B5', '2026-11-16', null, '0000000002-26-000001'))!;
  const o2 = ev(filing('424B5', '2026-11-16', null, '0000000002-26-000002'))!;
  assert.equal(insertEvents([o1, o2]), 1);
});

test('morning briefs: held names with events first (two at most), then the top, five in all; nothing-new names skipped', () => {
  const digest = {
    positions: [{ symbol: 'MU', score: 3 }, { symbol: 'NVDA', score: 2 }, { symbol: 'AMD', score: 1 }],
    top: [{ symbol: 'CGON', score: 6 }, { symbol: 'MU', score: 5 }, { symbol: 'TU', score: 4 }, { symbol: 'X', score: 3 }, { symbol: 'Y', score: 2 }],
  };
  const picks = MB.pickMorning(digest, (s) => s === 'TU');
  assert.deepEqual(picks.map((p) => `${p.symbol}${p.held ? '*' : ''}`), ['MU*', 'NVDA*', 'CGON', 'X', 'Y']);
  assert.deepEqual(MB.pickMorning({ positions: [], top: digest.top }, () => false, { max: 2 }).map((p) => p.symbol), ['CGON', 'MU']);
});
