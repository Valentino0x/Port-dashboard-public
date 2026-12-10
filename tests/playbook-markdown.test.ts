/**
 * The Playbook frontend's testable parts: the markdown sanitizer, and below
 * it the list rules (lists.ts) and the form hooks (useDraft, useImages) run
 * through React on a jsdom window. The frontend has no test runner of its own.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { JSDOM } from 'jsdom';

// No src/ module is loaded here, but a scratch DB keeps that true if one ever is.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-md-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

// DOMPurify is a frontend dependency: load the exact copy the app ships.
const frontendRequire = createRequire(path.join(__dirname, '..', 'frontend', 'package.json'));

let render: (md: string) => string;
let doc: (html: string) => Document;

before(async () => {
  const { createMarkdownRenderer } = await import('../frontend/src/lib/markdown');
  const createDOMPurify = frontendRequire('dompurify') as typeof import('dompurify').default;
  const window = new JSDOM('').window;
  render = createMarkdownRenderer(createDOMPurify(window as unknown as Parameters<typeof createDOMPurify>[0]));
  doc = (html) => new JSDOM(`<body>${html}</body>`).window.document;
});

test('script tags and inline event handlers are stripped', () => {
  const html = render('hello <script>alert(1)</script>\n\n<img src="/api/playbook/images/3" onerror="alert(2)">\n\n<p onclick="alert(3)">x</p>');
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /alert/);
  assert.doesNotMatch(html, /onerror|onclick/i);
  assert.match(html, /hello/);
});

test('javascript: and other non-http links lose their href; http links open outside', () => {
  const html = render('[bad](javascript:alert(1)) [vb](vbscript:x) [rel](/api/x) [good](https://example.com/a) [mail](mailto:a@b.c)');
  const d = doc(html);
  const links = Array.from(d.querySelectorAll('a'));
  assert.equal(links.length, 5);
  assert.doesNotMatch(html, /javascript:|vbscript:/i);
  const byText = Object.fromEntries(links.map((a) => [a.textContent, a]));
  assert.equal(byText.bad.getAttribute('href'), null);
  assert.equal(byText.vb.getAttribute('href'), null);
  assert.equal(byText.rel.getAttribute('href'), null);
  assert.equal(byText.good.getAttribute('href'), 'https://example.com/a');
  assert.equal(byText.good.getAttribute('target'), '_blank');
  assert.equal(byText.good.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(byText.mail.getAttribute('href'), 'mailto:a@b.c');
});

test('style attributes and style/iframe/form tags are stripped', () => {
  const html = render('<span style="position:fixed">a</span>\n\n<style>body{display:none}</style>\n\n<iframe src="https://x"></iframe>\n\n<form><input value="x"><button>go</button></form>');
  assert.doesNotMatch(html, /style/i);
  assert.doesNotMatch(html, /<iframe|<form|<input|<button/i);
  assert.match(html, /<span>a<\/span>/);
});

test('images: only the Playbook image route survives', () => {
  const html = render([
    '![ok](/api/playbook/images/12)',
    '![foreign](https://evil.example/pixel.png)',
    '![data](data:image/png;base64,iVBORw0KGgo=)',
    '![sneaky](/api/playbook/images/12?x=1)',
    '![rel](/api/playbook/images/../../x)',
    '<img src="/api/playbook/images/7" srcset="https://evil.example/a.png 1x">',
    '<svg><image href="https://evil.example/b.png"></image></svg>',
    '<video src="https://evil.example/v.mp4" poster="https://evil.example/p.png"></video>',
  ].join('\n\n'));
  const d = doc(html);
  const srcs = Array.from(d.querySelectorAll('img')).map((i) => i.getAttribute('src'));
  assert.deepEqual(srcs, ['/api/playbook/images/12', '/api/playbook/images/7']);
  assert.doesNotMatch(html, /evil\.example|data:/);
  assert.doesNotMatch(html, /srcset|<svg|<image|<video/i);
  assert.equal(d.querySelector('img')!.getAttribute('alt'), 'ok');
});

test('GFM tables, lists, code and line breaks render', () => {
  const html = render([
    '| Sym | R |',
    '|:----|--:|',
    '| NVDA | 2.1 |',
    '',
    '- one',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '```',
    'const x = 1 < 2;',
    '```',
    '',
    'inline `code` and **bold**',
    'next line',
  ].join('\n'));
  const d = doc(html);
  assert.ok(d.querySelector('table thead th'));
  assert.equal(d.querySelectorAll('table tbody td').length, 2);
  assert.equal(d.querySelector('td')!.textContent, 'NVDA');
  assert.equal(d.querySelectorAll('ul li').length, 2);
  assert.equal(d.querySelectorAll('ol li').length, 2);
  assert.equal(d.querySelector('pre code')!.textContent, 'const x = 1 < 2;\n');
  assert.ok(d.querySelector('p code'));
  assert.ok(d.querySelector('strong'));
  assert.ok(d.querySelector('p br'), 'breaks: a single newline is a <br>');
});

test('empty input renders nothing', () => {
  assert.equal(render(''), '');
});

// ── Lists (lists.ts) ──

type SetupRow = import('../frontend/src/components/playbook/types').PlaybookSetup;
type SummaryRow = import('../frontend/src/components/playbook/types').PlaybookEntrySummary;

function setupRow(id: number, name: string, over: Partial<SetupRow> = {}): SetupRow {
  return {
    id, name, active: 1, timeframe: null, description: null, ideal_conditions: null, rules_entry: null,
    rules_stop: null, rules_target: null, invalidation: null, jack_screen: null, origin: 'user', created_at: null, updated_at: null,
    entry_count: 0, image_count: 0, trade_count: 0, ...over,
  };
}

describe('Playbook lists', () => {
  let lists: typeof import('../frontend/src/components/playbook/lists');
  before(async () => { lists = await import('../frontend/src/components/playbook/lists'); });

  // As the one-time migration leaves them: retired, origin 'seed', nothing linked.
  const seeds = ['Breakout', 'News Catalyst', 'Pullback', 'Range', 'Reversal']
    .map((n, i) => setupRow(i + 1, n, { active: 0, origin: 'seed' }));

  test('the five retired seeds show nowhere: not in the grid filter, not as "retired"', () => {
    assert.deepEqual(lists.retiredWorthListing(seeds), []);
    assert.deepEqual(lists.setupFilterOptions(seeds), []);
  });

  test('a retired setup that holds entries, screenshots or rules is still listed', () => {
    const all = [
      ...seeds,
      setupRow(6, 'ORB', { active: 0, entry_count: 2 }),
      setupRow(7, 'Gap fill', { active: 0, image_count: 1 }),
      setupRow(8, 'VWAP reclaim', { active: 0, rules_entry: 'reclaim and hold' }),
      setupRow(9, 'Blank', { active: 0, description: '   ' }),
      setupRow(10, 'Live'),
    ];
    assert.deepEqual(lists.retiredWorthListing(all).map((s) => s.name), ['ORB', 'Gap fill', 'VWAP reclaim']);
    // The grid filters entries, so only setups with entries to find are offered (plus the live ones).
    assert.deepEqual(lists.setupFilterOptions(all).map((s) => s.name), ['ORB', 'Live']);
    // The setup the filter is set to stays an option, so the select can show it.
    assert.deepEqual(lists.setupFilterOptions(all, '8').map((s) => s.name), ['ORB', 'VWAP reclaim', 'Live']);
  });

  test('a selection survives a filtered refetch; only the unfiltered list prunes it', () => {
    const entry = (uid: string) => ({ uid } as SummaryRow);
    const sel = new Set(['nvda-1', 'nvda-2', 'amd-1']);
    // Ticker=AMD shows only amd-1: the NVDA ticks stay.
    assert.equal(lists.pruneSelection(sel, [entry('amd-1')], true), sel);
    // Everything listed, one gone (deleted in another window): it drops out.
    assert.deepEqual([...lists.pruneSelection(sel, [entry('nvda-1'), entry('amd-1')], false)], ['nvda-1', 'amd-1']);
    // Nothing gone: the same Set, so React doesn't re-render for nothing.
    assert.equal(lists.pruneSelection(sel, [entry('nvda-1'), entry('nvda-2'), entry('amd-1')], false), sel);
  });
});

// ── Form hooks, through React on a jsdom window ──

describe('Playbook form hooks', () => {
  type ReactNS = typeof import('react');
  let React: ReactNS;
  let createRoot: typeof import('react-dom/client').createRoot;
  let draftMod: typeof import('../frontend/src/components/playbook/useDraft');
  let imagesMod: typeof import('../frontend/src/components/playbook/useImages');

  before(async () => {
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
    const g = globalThis as Record<string, unknown>;
    g.window = dom.window;
    g.document = dom.window.document;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    // The app's own React (frontend/node_modules), the one its hooks import.
    React = frontendRequire('react') as ReactNS;
    createRoot = (frontendRequire('react-dom/client') as typeof import('react-dom/client')).createRoot;
    draftMod = await import('../frontend/src/components/playbook/useDraft');
    imagesMod = await import('../frontend/src/components/playbook/useImages');
  });

  /** Mounts a hook; `current()` is its latest return value. */
  async function mount<T>(hook: () => T) {
    let value: T;
    function Harness() { value = hook(); return null; }
    const root = createRoot(document.createElement('div'));
    await React.act(async () => { root.render(React.createElement(Harness)); });
    return {
      current: () => value,
      unmount: () => React.act(async () => { root.unmount(); }),
    };
  }
  const act = (fn: () => unknown) => React.act(async () => { await fn(); });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  type F = { title: string; body: string };

  test('a delete in flight holds the autosave; if it fails, resume() still sends the edits', async () => {
    const sent: Partial<F>[] = [];
    const h = await mount(() => draftMod.useDraft<F, null>({ save: async (p) => { sent.push(p); return null; }, delay: 20 }));
    await act(() => h.current().reset({ title: 'Untitled entry', body: '' }));
    await act(() => { h.current().set('body', 'a paragraph typed just before Delete'); h.current().pause(); });
    // Typing while the DELETE is in flight doesn't start an autosave either.
    await act(() => h.current().set('title', 'NVDA ORB'));
    await act(() => sleep(60));
    assert.deepEqual(sent, [], 'no autosave while paused');
    assert.equal(h.current().hasUnsaved(), true, 'the edits are still unsaved, not dropped');
    // The DELETE failed: the form goes on as before.
    await act(async () => { h.current().resume(); await sleep(60); });
    assert.deepEqual(sent, [{ body: 'a paragraph typed just before Delete', title: 'NVDA ORB' }]);
    assert.equal(h.current().hasUnsaved(), false);
    await h.unmount();
  });

  test('after a delete succeeds, abandon() leaves nothing to send as the form closes', async () => {
    const sent: Partial<F>[] = [];
    const h = await mount(() => draftMod.useDraft<F, null>({ save: async (p) => { sent.push(p); return null; }, delay: 20 }));
    await act(() => h.current().reset({ title: 'x', body: '' }));
    await act(() => { h.current().set('body', 'typed'); h.current().pause(); h.current().abandon(); });
    await h.unmount();
    await sleep(40);
    assert.deepEqual(sent, []);
  });

  test('adopt() fills only fields nobody typed into, and never marks them unsaved', async () => {
    type S = { name: string; timeframe: string; rules_entry: string };
    const sent: Partial<S>[] = [];
    const h = await mount(() => draftMod.useDraft<S, null>({ save: async (p) => { sent.push(p); return null; }, autosave: false }));
    await act(() => h.current().reset({ name: '', timeframe: '', rules_entry: '' }));
    await act(() => h.current().set('name', 'ORB'));
    // The create revived a retired "ORB" with its old rules and timeframe.
    let changed: (keyof S)[] = [];
    await act(() => { changed = h.current().adopt({ name: 'ORB (old spelling)', timeframe: 'swing', rules_entry: 'break of the 5-min range' }); });
    assert.deepEqual(changed, ['timeframe', 'rules_entry']);
    assert.deepEqual(h.current().form, { name: 'ORB', timeframe: 'swing', rules_entry: 'break of the 5-min range' });
    await act(async () => { await h.current().flush(); });
    assert.deepEqual(sent, [{ name: 'ORB' }], 'adopted values are the stored ones: nothing to send');
    // Typing into an adopted field makes it the user's again.
    await act(() => h.current().set('rules_entry', 'mine'));
    await act(() => { changed = h.current().adopt({ rules_entry: 'server' }); });
    assert.deepEqual(changed, []);
    assert.equal(h.current().form?.rules_entry, 'mine');
    await h.unmount();
  });

  /** createImageBitmap that decodes nothing until the test lets it fail. */
  function gatedDecoder() {
    const gates: { fail: () => void }[] = [];
    (globalThis as Record<string, unknown>).createImageBitmap = () => new Promise((_resolve, reject) => {
      gates.push({ fail: () => reject(new Error('corrupt')) });
    });
    return gates;
  }
  const png = (name: string) => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
  const owner = async () => ({ entry: 'e1' });

  test('idle() waits for every queued upload and returns the ones that failed meanwhile', async () => {
    const gates = gatedDecoder();
    const h = await mount(() => imagesMod.useImages(owner));
    await act(() => h.current().upload('ta_short', [png('one.png'), png('two.png')]));
    assert.equal(h.current().busy, true);
    let result: { name: string; error: string | null }[] | null = null;
    const waiting = h.current().idle().then((r) => { result = r; });
    await act(() => sleep(10));
    assert.equal(result, null, 'still waiting while an upload is in flight');
    await act(async () => { gates[0].fail(); await sleep(10); });
    assert.equal(result, null, 'the second upload is still queued');
    await act(async () => { gates[1].fail(); await waiting; });
    assert.deepEqual(result!.map((u) => u.name), ['one.png', 'two.png']);
    assert.match(result![0].error ?? '', /not an image this browser can read/);
    // A later wait doesn't report failures already on screen.
    assert.deepEqual(await h.current().idle(), []);
    assert.equal(h.current().busy, false);
    await h.unmount();
  });

  test('an upload that fails after its view closed is reported to the Playbook tab', async () => {
    const gates = gatedDecoder();
    const tab = await mount(() => imagesMod.useLateUploadFailures());
    const h = await mount(() => imagesMod.useImages(owner));
    await act(() => h.current().upload('ta_short', [png('chart.png')]));
    const idle = h.current().idle;
    await h.unmount();
    await act(async () => { gates[0].fail(); await idle(); });
    const late = tab.current();
    assert.equal(late.length, 1);
    assert.match(late[0].message, /chart\.png was not added to Technical Analysis: short term .*not an image this browser can read/);
    await act(() => imagesMod.dismissLateFailure(late[0].key));
    assert.deepEqual(tab.current(), []);
    await tab.unmount();
  });

  test('an upload that fails while its view is open stays in its tile, not the late list', async () => {
    const gates = gatedDecoder();
    const tab = await mount(() => imagesMod.useLateUploadFailures());
    const h = await mount(() => imagesMod.useImages(owner));
    await act(() => h.current().upload('tape', [png('tape.png')]));
    await act(async () => { gates[0].fail(); await h.current().idle(); });
    assert.equal(h.current().uploads.length, 1);
    assert.ok(h.current().uploads[0].error);
    assert.deepEqual(tab.current(), []);
    await h.unmount();
    await tab.unmount();
  });
});
