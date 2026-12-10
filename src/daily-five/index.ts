/**
 * Daily Five — a nightly watchlist post: five Idea Engine setups with trade
 * plans that can still be worked from the close, written up (Claude, checked against
 * the facts), rendered (image card, chart per name, PDF one-pager, Substack
 * text) and left as a draft. Nothing goes to X until the owner approves it on
 * the Idea Engine tab → Daily Five; a phone push says when a draft is ready.
 *
 * Runs after the JACK pipeline finishes a session that the Idea Engine has
 * scanned (the pipeline itself runs after each scan), plus a startup catch-up
 * for the latest session. Research, never orders.
 */
import { hitsForDate, lastCompletedScanDate, parseHitPlans } from '../db/ideas';
import { emitAlert } from '../alerts/engine';
import { lastRun, allSymbolMeta } from '../jack/db';
import { nextEarnings } from '../jack/earnings';
import { onPipelineComplete, getPipelineProgress } from '../jack/pipeline';
import { BENCHMARKS, positionSymbols } from '../jack/universe';
import { xCanPost, xUser } from '../tweet-feed/xauth';
import { nextTradingDay } from '../util/market-hours';
import { getList, recentSymbols, saveList, updateList } from './db';
import { barsAsOf, barStats, marketLines } from './facts';
import { liveXPoster, postThread, threadProblems, XPoster } from './post';
import { listDir, renderList, threadMarkdown } from './render';
import { MIN_PICKS, REPEAT_LISTS, selectPicks, SetupCandidate } from './select';
import { DailyFiveFacts, DailyFiveRecord, Pick, ThreadPost } from './types';
import { buildThread, checkContent, cleanName, pickLabel, writeContent } from './write';
import fs from 'fs';
import path from 'path';

let building: Promise<DailyFiveRecord | null> | null = null;
let posting = false;
let startupTimer: NodeJS.Timeout | null = null;

/** The newest session both the Idea Engine and the JACK pipeline have finished. */
export function readySession(): string | null {
  const scanned = lastCompletedScanDate();
  const piped = lastRun('done')?.barDate ?? null;
  if (!scanned || !piped) return null;
  return scanned <= piped ? scanned : null;
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

/** Gather candidates and facts for `date`, choose the five. */
export async function gatherFacts(date: string): Promise<DailyFiveFacts> {
  const forDate = nextTradingDay(date);
  const held = new Set(await positionSymbols());
  const meta = allSymbolMeta();

  const setups: SetupCandidate[] = hitsForDate(date).map((h) => {
    const { stats, levels, levelsConfirm } = parseHitPlans(h.stats_json);
    return { hitId: h.id, symbol: h.ticker, setupKey: h.setup_key, setupName: h.setup_name, score: h.score, stats, levels, levelsConfirm };
  });

  const statsCache = new Map<string, ReturnType<typeof barStats>>();
  const statsOf = (s: string) => {
    if (!statsCache.has(s)) {
      const bars = barsAsOf(s, date, 300);
      statsCache.set(s, bars.length && bars[bars.length - 1].date === date ? barStats(bars) : null);
    }
    return statsCache.get(s)!;
  };
  const sel = selectPicks(setups, {
    liquidity: (s) => {
      const st = statsOf(s);
      return st && st.avgDollarVolM !== null && st.adrPct !== null ? { close: st.close, avgDollarVolM: st.avgDollarVolM, adrPct: st.adrPct } : null;
    },
    daysToEarnings: (s) => {
      const n = nextEarnings(s, forDate);
      return n ? daysBetween(date, n.date) : null;
    },
    recent: recentSymbols(date, REPEAT_LISTS),
    excluded: new Set(BENCHMARKS),
  });

  const earningsOf = (s: string) => {
    const n = nextEarnings(s, forDate);
    return n && daysBetween(date, n.date) <= 30 ? { date: n.date, time: n.time } : null;
  };
  const picks: Pick[] = [];
  for (const s of sel.setups) {
    picks.push({
      rank: picks.length + 1, symbol: s.candidate.symbol, name: cleanName(meta.get(s.candidate.symbol)?.name), kind: 'setup', label: '',
      held: held.has(s.candidate.symbol), stats: statsOf(s.candidate.symbol)!, setup: s.facts, earnings: earningsOf(s.candidate.symbol),
    });
  }
  for (const p of picks) p.label = pickLabel(p);
  const mkt = marketLines(date);
  return { date, forDate, market: mkt.lines, spyVsSma50: mkt.spyVsSma50, spyVsSma200: mkt.spyVsSma200, picks, skipped: sel.skipped };
}

function handle(): string | null {
  try { return xUser()?.username || null; } catch { return null; }
}

/** (Re)render a list's files and record the outcome. */
export async function renderRecord(date: string): Promise<DailyFiveRecord> {
  const rec = getList(date);
  if (!rec) throw new Error(`no Daily Five for ${date}`);
  if (rec.status === 'skipped') throw new Error(`the ${date} list was skipped`);
  const out = await renderList(rec.facts, rec.content, rec.posts, handle());
  updateList(date, { renderedAt: new Date().toISOString(), renderError: out.error });
  if (out.error) console.warn(`[daily-five] render for ${date}: ${out.error}`);
  return getList(date)!;
}

/**
 * Build the list for `date` (default: the newest ready session). An existing
 * draft is kept unless `force`; a posted list is never rebuilt.
 */
export function buildDailyFive(opts: { date?: string; trigger?: string; force?: boolean; notify?: boolean } = {}): Promise<DailyFiveRecord | null> {
  if (building) return building;
  building = (async () => {
    const date = opts.date ?? readySession();
    if (!date) throw new Error('no session has been through both the Idea Engine scan and the JACK pipeline yet');
    const existing = getList(date);
    if (existing && !opts.force) return existing;
    if (existing && (existing.status === 'posted' || existing.status === 'posting')) throw new Error(`the ${date} list is ${existing.status}`);

    const facts = await gatherFacts(date);
    const trigger = opts.trigger ?? 'manual';
    if (facts.picks.length < MIN_PICKS) {
      const reason = `only ${facts.picks.length} name${facts.picks.length === 1 ? '' : 's'} passed the filters`;
      saveList({ date, status: 'skipped', trigger, facts, content: { headline: '', intro: '', picks: [], source: 'template' }, posts: [], checks: [], model: null, costUsd: 0, skipReason: reason });
      console.log(`[daily-five] ${date}: skipped — ${reason}`);
      return getList(date);
    }
    const w = await writeContent(facts);
    const checks = checkContent(w.content, facts);
    const posts = buildThread(facts, w.content);
    saveList({ date, status: 'draft', trigger, facts, content: w.content, posts, checks, model: w.model, costUsd: w.costUsd });
    const rec = await renderRecord(date);
    console.log(`[daily-five] ${date}: draft ${facts.picks.map((p) => p.symbol).join(', ')} (${w.content.source}${w.content.note ? `: ${w.content.note}` : ''}, $${w.costUsd.toFixed(3)})`);
    if (opts.notify !== false) {
      const flags = [
        checks.length ? `${checks.reduce((n, c) => n + c.numbers.length, 0)} number(s) to check` : null,
        rec.renderError ? 'images failed to render' : null,
        w.content.source === 'template' ? `template text (${w.content.note ?? 'no Claude'})` : null,
      ].filter(Boolean);
      emitAlert({
        kind: 'daily-five',
        severity: 'info',
        title: `Daily Five ready to review — ${facts.forDate}`,
        body: `${facts.picks.map((p) => `${p.symbol} (${p.kind === 'setup' ? p.setup!.direction : 'mover'})`).join(', ')}${flags.length ? ` · ${flags.join(' · ')}` : ''}. Approve it on the Idea Engine tab → Daily Five.`,
        dedupeKey: `daily-five:${date}`,
      });
    }
    return rec;
  })().finally(() => { building = null; });
  return building;
}

export function isBuilding(): boolean {
  return building !== null;
}

/** Replace the thread text (draft / failed lists only); keeps media assignments by index. */
export function editPosts(date: string, texts: string[]): DailyFiveRecord {
  const rec = getList(date);
  if (!rec) throw new Error(`no Daily Five for ${date}`);
  if (rec.status !== 'draft' && rec.status !== 'failed') throw new Error(`the ${date} list is ${rec.status}`);
  if (texts.length !== rec.posts.length) throw new Error(`expected ${rec.posts.length} posts, got ${texts.length}`);
  rec.postedIds.forEach((id, i) => {
    if (id && texts[i] !== rec.posts[i].text) throw new Error(`post ${i + 1} is already on X — it can't be edited`);
  });
  const posts: ThreadPost[] = rec.posts.map((p, i) => ({ ...p, text: texts[i].replace(/\r\n/g, '\n') }));
  updateList(date, { posts });
  try {
    fs.mkdirSync(listDir(date), { recursive: true });
    fs.writeFileSync(path.join(listDir(date), 'thread.md'), threadMarkdown(rec.facts, posts), 'utf8');
  } catch { /* the DB is the record */ }
  return getList(date)!;
}

export function skipList(date: string, reason = 'skipped by owner'): DailyFiveRecord {
  const rec = getList(date);
  if (!rec) throw new Error(`no Daily Five for ${date}`);
  if (rec.status === 'posted' || rec.status === 'posting') throw new Error(`the ${date} list is ${rec.status}`);
  updateList(date, { status: 'skipped', skipReason: reason });
  return getList(date)!;
}

/** Back to draft after a skip (not posted, so nothing to undo on X). */
export function unskipList(date: string): DailyFiveRecord {
  const rec = getList(date);
  if (!rec) throw new Error(`no Daily Five for ${date}`);
  if (rec.status !== 'skipped') throw new Error(`the ${date} list is ${rec.status}`);
  if (rec.facts.picks.length < MIN_PICKS) throw new Error('this list had too few names to post — rebuild it instead');
  updateList(date, { status: 'draft', skipReason: null });
  return getList(date)!;
}

/** Problems that would stop `date` from posting right now. */
export function postBlockers(rec: DailyFiveRecord, opts: { checkX?: boolean } = {}): string[] {
  const out: string[] = [];
  if (rec.status !== 'draft' && rec.status !== 'failed') out.push(`the list is ${rec.status}`);
  if (opts.checkX !== false && !xCanPost()) out.push('X is not connected with posting rights — connect X (tweet.write + media.write)');
  out.push(...threadProblems(rec.posts, listDir(rec.date)));
  return out;
}

/** Approve and post the thread to X. Tests inject a fake `poster` (and skip the X login check). */
export async function approveAndPost(date: string, injected?: XPoster): Promise<DailyFiveRecord> {
  if (posting) throw new Error('a Daily Five thread is already being posted');
  posting = true;
  try {
    let rec = getList(date);
    if (!rec) throw new Error(`no Daily Five for ${date}`);
    // Images can be missing on another computer or after a cleanup: render first.
    if (rec.posts.some((p) => p.media && !fs.existsSync(path.join(listDir(date), p.media)))) rec = await renderRecord(date);
    const blockers = postBlockers(rec, { checkX: !injected });
    if (blockers.length) throw new Error(blockers.join('; '));
    const poster = injected ?? liveXPoster();
    updateList(date, { status: 'posting', postError: null });
    const res = await postThread(rec.posts, listDir(date), rec.postedIds, poster, (ids) => updateList(date, { postedIds: ids }));
    if (res.error) {
      updateList(date, { status: 'failed', postedIds: res.postedIds, postError: res.error });
      console.warn(`[daily-five] ${date}: posting stopped — ${res.error}`);
    } else {
      updateList(date, { status: 'posted', postedIds: res.postedIds, postedAt: new Date().toISOString(), postError: null });
      console.log(`[daily-five] ${date}: posted ${res.postedIds.length} posts to X`);
    }
    return getList(date)!;
  } finally {
    posting = false;
  }
}

function maybeBuild(trigger: string): void {
  if (building || getPipelineProgress().running) return;
  const date = readySession();
  if (!date || getList(date)) return;
  buildDailyFive({ date, trigger }).catch((err) => console.warn(`[daily-five] ${trigger} build failed:`, String(err)));
}

export function startDailyFive(): void {
  onPipelineComplete(() => maybeBuild('pipeline'));
  // After the scan / pipeline catch-ups have had their chance to run.
  startupTimer = setTimeout(() => maybeBuild('startup'), 3 * 60_000);
  console.log('[daily-five] drafts build after each JACK pipeline run; posting needs approval');
}

export function stopDailyFive(): void {
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
}

export { getList } from './db';
