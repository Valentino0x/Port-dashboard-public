import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import: static imports are hoisted, so every
// src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-terminal-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import { COMMANDS, commandHints, parseInput, placeCommand, type JackCommand } from '../frontend/src/components/jack/commands';
import { allPanels, isLayout, type LayoutNode, type PanelNode } from '../frontend/src/components/jack/layout';

let L: typeof import('../src/jack/layouts');
let M: typeof import('../src/jack/macro');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  L = await import('../src/jack/layouts');
  M = await import('../src/jack/macro');
  ({ getDb } = await import('../src/db/schema'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
});

const cmd = (code: string) => COMMANDS.find((c) => c.code === code) as JackCommand;

// ── Parsing ──────────────────────────────────────────────────────────────────

test('a lone word is a ticker, even one that is also a code', () => {
  assert.deepEqual(parseInput('nvda'), { kind: 'symbol', symbol: 'NVDA' });
  assert.deepEqual(parseInput('GP'), { kind: 'symbol', symbol: 'GP' });
  assert.deepEqual(parseInput('brk.b'), { kind: 'symbol', symbol: 'BRK.B' });
  assert.deepEqual(parseInput('   '), { kind: 'empty' });
});

test('ticker + code, and a slash for the current symbol', () => {
  assert.deepEqual(parseInput('nvda omon'), { kind: 'command', symbol: 'NVDA', command: cmd('OMON') });
  assert.deepEqual(parseInput('  AAPL   GP '), { kind: 'command', symbol: 'AAPL', command: cmd('GP') });
  assert.deepEqual(parseInput('/gip'), { kind: 'command', symbol: null, command: cmd('GIP') });
  assert.deepEqual(parseInput('/ gp'), { kind: 'command', symbol: null, command: cmd('GP') });
});

test('a code that doesn\'t exist is reported, and selects nothing', () => {
  assert.deepEqual(parseInput('NVDA XYZ'), { kind: 'unknown', code: 'XYZ' });
  assert.deepEqual(parseInput('/XYZ'), { kind: 'unknown', code: 'XYZ' });
  assert.deepEqual(parseInput('/'), { kind: 'unknown', code: '/' });
  assert.deepEqual(parseInput('NVDA GP NOW'), { kind: 'unknown', code: 'GP NOW' });
});

test('every code is unique and upper case, so the input can reach it', () => {
  const codes = COMMANDS.map((c) => c.code);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.every((c) => /^[A-Z]+$/.test(c)));
});

test('hints appear only once the input can be a command, narrowed as it is typed', () => {
  assert.deepEqual(commandHints('NVD'), [], 'still typing a ticker');
  assert.equal(commandHints('NVDA ').length, COMMANDS.length);
  assert.deepEqual(commandHints('NVDA G').map((h) => h.input), ['NVDA GP', 'NVDA GPW', 'NVDA GIP']);
  assert.deepEqual(commandHints('/OM').map((h) => h.input), ['/OMON']);
  assert.deepEqual(commandHints('NVDA ZZ'), []);
  assert.deepEqual(commandHints('NVDA GP X'), []);
  for (const h of commandHints('NVDA ')) assert.equal(parseInput(h.input).kind, 'command', `${h.input} must run`);
});

// ── Placing ──────────────────────────────────────────────────────────────────

const p = (id: string, type: PanelNode['type'], link: PanelNode['link'] = 'window', state: PanelNode['state'] = {}): PanelNode =>
  ({ kind: 'panel', id, type, link, state });
const tree = (...panels: PanelNode[]): LayoutNode => ({ kind: 'split', id: 's', dir: 'h', children: panels, sizes: panels.map(() => 100 / panels.length) });
const opts = { activeId: null as string | null, windowGroup: 'A' as string | null, locked: false, symbol: 'NVDA' as string | null };
const panel = (l: LayoutNode, id: string) => allPanels(l).find((x) => x.id === id)!;

test('a code goes to the panel already showing that type, keeping its settings', () => {
  const l = tree(p('a', 'chart', 'window', { tf: 'D', studies: ['x'] }), p('b', 'news'));
  const r = placeCommand(l, cmd('GIP'), opts)!;
  assert.equal(r.panelId, 'a');
  assert.deepEqual(panel(r.layout, 'a').state, { tf: '5', studies: ['x'] });
  assert.equal(panel(r.layout, 'b').type, 'news');
  assert.equal(panel(l, 'a').state.tf, 'D', 'the old tree isn\'t mutated');
});

test('with two of a type, the last-clicked one wins', () => {
  const l = tree(p('a', 'chart'), p('b', 'chart'));
  assert.equal(placeCommand(l, cmd('GP'), { ...opts, activeId: 'b' })!.panelId, 'b');
  assert.equal(placeCommand(l, cmd('GP'), { ...opts, activeId: 'x' })!.panelId, 'a');
});

test('no panel of that type: the last-clicked panel turns into it and drops its old settings', () => {
  const l = tree(p('a', 'news', 'window', { market: true }), p('b', 'filings'));
  const r = placeCommand(l, cmd('OMON'), { ...opts, activeId: 'a' })!;
  assert.equal(r.panelId, 'a');
  assert.equal(panel(r.layout, 'a').type, 'options');
  assert.deepEqual(panel(r.layout, 'a').state, { mode: 'both' });
});

test('nothing clicked, or the layout locked: it opens in its own window instead', () => {
  const l = tree(p('a', 'news'), p('b', 'filings'));
  assert.equal(placeCommand(l, cmd('OMON'), opts), null);
  assert.equal(placeCommand(l, cmd('OMON'), { ...opts, activeId: 'a', locked: true }), null);
});

test('a locked layout can still re-point a panel that is already showing', () => {
  const l = tree(p('a', 'chart', 'window', { tf: 'D' }), p('b', 'news'));
  const r = placeCommand(l, cmd('GIP'), { ...opts, locked: true })!;
  assert.equal(panel(r.layout, 'a').state.tf, '5');
});

test('a lone panel doesn\'t need a click first', () => {
  const r = placeCommand(p('a', 'news'), cmd('GP'), opts)!;
  assert.equal(r.panelId, 'a');
  assert.equal(panel(r.layout, 'a').type, 'chart');
});

test('a panel on another group is left alone: the selection would never reach it', () => {
  const l = tree(p('a', 'chart', 'B'), p('b', 'news'));
  assert.equal(placeCommand(l, cmd('GP'), opts), null, 'not a target, and nothing clicked');
  const viaActive = placeCommand(l, cmd('GP'), { ...opts, activeId: 'b' })!;
  assert.equal(viaActive.panelId, 'b');
  assert.equal(panel(viaActive.layout, 'a').type, 'chart');
  assert.equal(placeCommand(l, cmd('GP'), { ...opts, activeId: 'a' })?.panelId, undefined, 'and it isn\'t turned over either');
  assert.equal(placeCommand(tree(p('a', 'chart', 'A')), cmd('GP'), opts)!.panelId, 'a', 'its own group is fine');
});

test('a panel with no group gets the symbol written to it, since nothing else can reach it', () => {
  const unlinked = tree(p('a', 'chart', 'none', { symbol: 'OLD' }), p('b', 'news'));
  assert.equal(panel(placeCommand(unlinked, cmd('GP'), opts)!.layout, 'a').state.symbol, 'NVDA');
  const noGroupWindow = tree(p('a', 'chart', 'window'), p('b', 'news'));
  assert.equal(panel(placeCommand(noGroupWindow, cmd('GP'), { ...opts, windowGroup: null })!.layout, 'a').state.symbol, 'NVDA');
  const grouped = tree(p('a', 'chart', 'window'), p('b', 'news'));
  assert.equal(panel(placeCommand(grouped, cmd('GP'), opts)!.layout, 'a').state.symbol, undefined, 'a group carries it instead');
  const current = tree(p('a', 'chart', 'none', { symbol: 'OLD' }), p('b', 'news'));
  assert.equal(panel(placeCommand(current, cmd('GP'), { ...opts, symbol: null })!.layout, 'a').state.symbol, 'OLD', '/GP keeps what it shows');
});

// ── Saved layouts ────────────────────────────────────────────────────────────

test('layouts save, overwrite by name, list in name order and delete', () => {
  const a = tree(p('a', 'chart'), p('b', 'news'));
  const saved = L.saveLayout('  my   morning ', a, new Date('2026-11-04T10:00:00Z'));
  assert.equal(saved.name, 'my morning');
  L.saveLayout('Afternoon', p('c', 'options'));
  assert.deepEqual(L.listLayouts().map((x) => x.name), ['Afternoon', 'my morning']);

  const b = tree(p('z', 'flow'), p('y', 'news'));
  L.saveLayout('my morning', b, new Date('2026-11-04T11:00:00Z'));
  const list = L.listLayouts();
  assert.equal(list.length, 2);
  assert.deepEqual(list[1].layout, b);
  assert.equal(list[1].updatedAt, '2026-11-04T11:00:00.000Z');
  assert.ok(isLayout(list[1].layout), 'what comes back is usable');

  assert.equal(L.deleteLayout('Afternoon'), true);
  assert.equal(L.deleteLayout('Afternoon'), false);
  assert.deepEqual(L.listLayouts().map((x) => x.name), ['my morning']);
});

test('a layout needs a name and a tree of a sensible size', () => {
  const a = p('a', 'chart');
  assert.throws(() => L.saveLayout('   ', a), L.LayoutError);
  assert.throws(() => L.saveLayout('x'.repeat(41), a), L.LayoutError);
  assert.throws(() => L.saveLayout('bad', { kind: 'nope' }), L.LayoutError);
  assert.throws(() => L.saveLayout('bad', null), L.LayoutError);
  assert.throws(() => L.saveLayout('big', { kind: 'panel', blob: 'x'.repeat(70 * 1024) }), L.LayoutError);
});

test('isLayout refuses a tree with a panel this build doesn\'t know', () => {
  assert.equal(isLayout(p('a', 'chart')), true);
  assert.equal(isLayout({ kind: 'panel', id: 'a', type: 'hologram', link: 'window', state: {} }), false);
  assert.equal(isLayout({ kind: 'split', id: 's', dir: 'h', children: [p('a', 'chart')], sizes: [] }), false);
});

// ── Macro strip ──────────────────────────────────────────────────────────────

test('regimeOf: the headline with its runner-up, and nothing when nothing scored', () => {
  const r = (name: string, probability: number | null) => ({ name, tagline: `${name} tag`, indicators: [], available: 8, confirming: 7, diverging: 1, strong: 2, strength: 1, probability, quality: 'High' as const });
  const out = M.regimeOf({ asOf: '2026-11-03', headline: 'B', regimes: [r('A', 0.2), r('B', 0.5), r('C', 0.3), r('D', null)] })!;
  assert.equal(out.name, 'B');
  assert.equal(out.probability, 0.5);
  assert.deepEqual(out.next, { name: 'C', probability: 0.3 });
  assert.equal(out.asOf, '2026-11-03');
  assert.equal(M.regimeOf({ asOf: null, headline: null, regimes: [] }), null);
  assert.equal(M.regimeOf({ asOf: null, headline: 'A', regimes: [r('A', null)] }), null);
  assert.equal(M.regimeOf({ asOf: null, headline: 'A', regimes: [r('A', 1)] })!.next, null);
});

test('volOf: VIX change in percent, and missing readings stay empty', () => {
  const idx = (key: string, last: number | null, changePct: number | null = null, pct1y: number | null = null) => ({ key, last, changePct, pct1y });
  const out = M.volOf({
    live: true,
    indices: [idx('vix', 18, 0.05, 0.6), idx('vvix', 95)] as never,
    term: { vixVix3m: 0.9, vix9dVix: null, front: null },
    skew: { rr25: -0.02 } as never,
  })!;
  assert.equal(out.vix, 18);
  assert.ok(Math.abs(out.vixChangePct! - 5) < 1e-9);
  assert.equal(out.vixPct1y, 0.6);
  assert.equal(out.vixVix3m, 0.9);
  assert.equal(out.vvix, 95);
  assert.equal(out.rr25, -0.02);

  const empty = M.volOf({ live: false, indices: [] as never, term: { vixVix3m: null, vix9dVix: null, front: null }, skew: null })!;
  assert.equal(empty.vix, null);
  assert.equal(empty.vixChangePct, null);
  assert.equal(empty.rr25, null);
});
