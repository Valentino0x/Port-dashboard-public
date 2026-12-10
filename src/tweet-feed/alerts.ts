/**
 * Phase 5 — alerts, in two tiers so 250 posts a day don't become phone noise.
 *
 *   Tier 1  every new post is a toast in the Flow Feed panel (the SSE stream,
 *           stream.ts). Nothing here.
 *   Tier 2  a post matching an enabled rule becomes a dashboard alert through
 *           src/alerts/engine.ts — stored in `alerts`, a toast in every
 *           window — and, when a matched rule says push, a phone push via the
 *           relay (kind 'tweet-feed', which must be in ALERT_WEBHOOK_KINDS).
 *
 * At most one alert per post, naming every matched rule; never twice, even
 * across restarts (`alert_log`). A post older than an hour — a reader
 * backfill, a reparse — never alerts. Rules are seeded once (`tweet_feed_meta`
 * remembers), so deleting them all is respected.
 */
import { emitAlert } from '../alerts/engine';
import { getDb } from '../db/schema';
import { highlightContext, HighlightContext } from './context';
import type { FlowRow, SourceRow, TweetRow } from './db';
import { extractCashtags } from './parser/cashtags';
import { SourceError, tweetFeedEvents, TweetNewEvent } from './poller';
import { confirmFlows } from './queries';

export const ALERT_KIND = 'tweet-feed';
export const RULE_KINDS = ['watchlist', 'positions', 'min_premium', 'ticker', 'keyword', 'source_all', 'confirmed'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
/** A post older than this when it arrives is history, not news. */
export const FRESH_WINDOW_MS = 60 * 60_000;
/** Premium at or above this pushes at high priority. */
export const HIGH_PRIORITY_PREMIUM_USD = 5_000_000;

export interface RuleRow {
  id: number;
  name: string;
  enabled: number;
  kind: RuleKind;
  value: string | null;
  /** NULL = every source. */
  source_id: number | null;
  push: number;
  created_at: string;
}

export interface AlertLogRow {
  id: number;
  tweet_id: string;
  rule_id: number | null;
  channel: 'toast' | 'ntfy';
  payload: string | null;
  sent_at: string;
  error: string | null;
}

export const RULE_KIND_HELP: Record<RuleKind, string> = {
  watchlist: 'a flow ticker or $cashtag is on the watchlist (Playbook → Checklist)',
  positions: 'a flow ticker or $cashtag is a held name',
  min_premium: 'a flow line\'s premium is at least this many dollars',
  ticker: 'a flow ticker or $cashtag equals this symbol',
  keyword: 'the post contains this text (case-insensitive)',
  source_all: 'every post from one source',
  confirmed: 'another source posted the same ticker/right/direction within 30 min',
};

// ── Rules: seed and CRUD ───────────────────────────────────────────────────

const SEED: { name: string; kind: RuleKind; value: string | null }[] = [
  { name: 'Watchlist name', kind: 'watchlist', value: null },
  { name: 'Held position', kind: 'positions', value: null },
  { name: 'Premium ≥ $1M', kind: 'min_premium', value: '1000000' },
];

/** Insert the spec's default rules the first time ever; later runs leave the table alone. */
export function seedRulesOnce(): boolean {
  const db = getDb();
  if (db.prepare("SELECT 1 FROM tweet_feed_meta WHERE key = 'rules_seeded'").get()) return false;
  db.transaction(() => {
    const ins = db.prepare('INSERT INTO alert_rules (name, kind, value, source_id, push) VALUES (?, ?, ?, NULL, 1)');
    for (const r of SEED) ins.run(r.name, r.kind, r.value);
    db.prepare("INSERT OR REPLACE INTO tweet_feed_meta (key, value) VALUES ('rules_seeded', ?)").run(new Date().toISOString());
  })();
  return true;
}

export function listRules(): RuleRow[] {
  return getDb().prepare('SELECT * FROM alert_rules ORDER BY id').all() as RuleRow[];
}

export function getRule(id: number): RuleRow | null {
  return (getDb().prepare('SELECT * FROM alert_rules WHERE id = ?').get(id) as RuleRow | undefined) ?? null;
}

export interface RuleInput {
  name?: unknown;
  kind?: unknown;
  value?: unknown;
  source_id?: unknown;
  push?: unknown;
  enabled?: unknown;
}

const SYMBOL = /^[A-Z0-9.\-]{1,10}$/;

function parseBool(v: unknown, field: string, fallback: number): number {
  if (v === undefined) return fallback;
  if (v === true || v === 1 || v === '1' || v === 'true') return 1;
  if (v === false || v === 0 || v === '0' || v === 'false') return 0;
  throw new SourceError(400, `${field} must be true or false`);
}

function defaultName(kind: RuleKind, value: string | null, sourceHandle: string | null): string {
  switch (kind) {
    case 'watchlist': return 'Watchlist name';
    case 'positions': return 'Held position';
    case 'min_premium': return `Premium ≥ ${fmtPremium(Number(value))}`;
    case 'ticker': return `$${value}`;
    case 'keyword': return `"${value}"`;
    case 'source_all': return `Everything from @${sourceHandle ?? '?'}`;
    case 'confirmed': return 'Confirmed across sources';
  }
}

/** Validate a create/update body against the rule grammar; throws SourceError(400). */
export function normalizeRule(input: RuleInput, existing: RuleRow | null = null): Omit<RuleRow, 'id' | 'created_at'> {
  const kindRaw = input.kind === undefined ? existing?.kind : input.kind;
  if (typeof kindRaw !== 'string' || !RULE_KINDS.includes(kindRaw as RuleKind)) {
    throw new SourceError(400, `kind must be one of ${RULE_KINDS.join(', ')}`);
  }
  const kind = kindRaw as RuleKind;

  let value: string | null = input.value === undefined ? existing?.value ?? null : input.value === null ? null : String(input.value).trim();
  switch (kind) {
    case 'min_premium': {
      const n = value === null ? NaN : Number(value.replace(/[$,_]/g, ''));
      if (!Number.isFinite(n) || n < 0) throw new SourceError(400, 'min_premium needs a dollar amount as value');
      value = String(Math.round(n));
      break;
    }
    case 'ticker':
      value = (value ?? '').replace(/^\$/, '').toUpperCase();
      if (!SYMBOL.test(value)) throw new SourceError(400, 'ticker needs a symbol as value');
      break;
    case 'keyword':
      if (!value) throw new SourceError(400, 'keyword needs text as value');
      break;
    default:
      value = null;
  }

  let source_id: number | null;
  if (input.source_id === undefined) source_id = existing?.source_id ?? null;
  else if (input.source_id === null || input.source_id === '' ) source_id = null;
  else {
    const n = Number(input.source_id);
    if (!Number.isInteger(n) || n <= 0) throw new SourceError(400, 'source_id must be a source id or null');
    source_id = n;
  }
  let sourceHandle: string | null = null;
  if (source_id !== null) {
    const s = getDb().prepare('SELECT handle FROM feed_sources WHERE id = ?').get(source_id) as { handle: string } | undefined;
    if (!s) throw new SourceError(400, `no source with id ${source_id}`);
    sourceHandle = s.handle;
  }
  if (kind === 'source_all' && source_id === null) throw new SourceError(400, 'source_all needs a source_id (it means "everything from this one account")');

  const push = parseBool(input.push, 'push', existing?.push ?? 1);
  const enabled = parseBool(input.enabled, 'enabled', existing?.enabled ?? 1);
  const nameRaw = input.name === undefined ? existing?.name : input.name;
  const name = typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim().slice(0, 80) : defaultName(kind, value, sourceHandle);
  return { name, enabled, kind, value, source_id, push };
}

export function createRule(input: RuleInput): RuleRow {
  const r = normalizeRule(input);
  const info = getDb().prepare(`
    INSERT INTO alert_rules (name, enabled, kind, value, source_id, push) VALUES (@name, @enabled, @kind, @value, @source_id, @push)
  `).run(r);
  return getRule(Number(info.lastInsertRowid))!;
}

export function updateRule(id: number, input: RuleInput): RuleRow | null {
  const existing = getRule(id);
  if (!existing) return null;
  const r = normalizeRule(input, existing);
  getDb().prepare(`
    UPDATE alert_rules SET name = @name, enabled = @enabled, kind = @kind, value = @value, source_id = @source_id, push = @push WHERE id = @id
  `).run({ ...r, id });
  return getRule(id);
}

export function deleteRule(id: number): boolean {
  return getDb().prepare('DELETE FROM alert_rules WHERE id = ?').run(id).changes > 0;
}

// ── Matching (pure) ────────────────────────────────────────────────────────

export interface MatchContext {
  watchlist: Set<string>;
  positions: Set<string>;
  /** Another source posted the same ticker/right/direction within 30 min. */
  confirmed: boolean;
}

export interface MatchInput {
  tweet: Pick<TweetRow, 'id' | 'text' | 'kind'>;
  flows: Pick<FlowRow, 'ticker' | 'premium_usd' | 'right' | 'side' | 'direction' | 'raw_line'>[];
  source: Pick<SourceRow, 'id' | 'handle'>;
}

/** Flow tickers plus every $cashtag in the text, upper-cased. */
export function tweetTickers(text: string, flows: { ticker: string }[]): Set<string> {
  const out = new Set<string>(flows.map((f) => f.ticker.toUpperCase()));
  for (const c of extractCashtags(text)) out.add(c.toUpperCase());
  return out;
}

export function ruleMatches(rule: RuleRow, input: MatchInput, ctx: MatchContext): boolean {
  if (!rule.enabled) return false;
  if (rule.source_id !== null && rule.source_id !== input.source.id) return false;
  const tickers = tweetTickers(input.tweet.text, input.flows);
  switch (rule.kind) {
    case 'watchlist': return [...tickers].some((t) => ctx.watchlist.has(t));
    case 'positions': return [...tickers].some((t) => ctx.positions.has(t));
    case 'min_premium': {
      const min = Number(rule.value);
      return Number.isFinite(min) && input.flows.some((f) => f.premium_usd !== null && f.premium_usd >= min);
    }
    case 'ticker': return rule.value !== null && tickers.has(rule.value.toUpperCase());
    case 'keyword': return rule.value !== null && input.tweet.text.toLowerCase().includes(rule.value.toLowerCase());
    case 'source_all': return true; // the source check above is the rule
    case 'confirmed': return ctx.confirmed;
  }
}

export function matchRules(rules: RuleRow[], input: MatchInput, ctx: MatchContext): RuleRow[] {
  return rules.filter((r) => ruleMatches(r, input, ctx));
}

// ── The push message (pure) ────────────────────────────────────────────────

/** '$1.32M', '$420K', '$9M'; '—' when unknown (the same shape the panel uses). */
export function fmtPremium(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  const trim = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));
  if (usd >= 1e9) return `$${trim(Math.round(usd / 1e7) / 100)}B`;
  if (usd >= 1e6) return `$${trim(Math.round(usd / 1e4) / 100)}M`;
  if (usd >= 1e3) return `$${trim(Math.round(usd / 1e3))}K`;
  return `$${Math.round(usd)}`;
}

export interface PushMessage {
  title: string;
  body: string;
  severity: 'info' | 'warn';
  /** ntfy tag: chart_with_upwards_trend / chart_with_downwards_trend / newspaper. */
  tags: string;
  url: string;
  dedupeKey: string;
}

export function buildPush(input: { tweet: Pick<TweetRow, 'id' | 'text' | 'kind' | 'url'>; flows: MatchInput['flows']; source: Pick<SourceRow, 'handle'> }, matched: RuleRow[], confirmed: boolean): PushMessage {
  const flows = [...input.flows].sort((a, b) => (b.premium_usd ?? -1) - (a.premium_usd ?? -1));
  const top = flows[0];
  const handle = `@${input.source.handle}`;
  let title: string;
  let tags: string;
  if (top) {
    const more = flows.length > 1 ? ` +${flows.length - 1}` : '';
    title = `${handle} flow: $${top.ticker} · ${fmtPremium(top.premium_usd)} · ${top.right === 'C' ? 'call' : 'put'} ${top.side}${more}`;
    tags = top.direction === 'bullish' ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend';
  } else {
    title = `${handle} ${input.tweet.kind === 'chart' ? 'chart' : 'news'}`;
    tags = 'newspaper';
  }
  const lines = top
    ? input.flows.map((f) => f.raw_line)
    : [input.tweet.text.replace(/https?:\/\/\S+/g, '').trim().slice(0, 240) || '(media)'];
  if (confirmed) lines.push('Confirmed by another source.');
  lines.push(`Rules: ${matched.map((r) => r.name).join(', ')}`);
  const big = flows.some((f) => f.premium_usd !== null && f.premium_usd >= HIGH_PRIORITY_PREMIUM_USD);
  return { title, body: lines.join('\n'), severity: big ? 'warn' : 'info', tags, url: input.tweet.url, dedupeKey: `${ALERT_KIND}:${input.tweet.id}` };
}

// ── Evaluation ─────────────────────────────────────────────────────────────

export interface EvalDeps {
  now?: () => number;
  emit?: typeof emitAlert;
  context?: () => Promise<HighlightContext>;
}

export interface EvalResult {
  tweetId: string;
  matched: string[];
  /** 'ntfy' when a matched rule pushed, 'toast' when the alert stayed in-app, null when nothing fired. */
  channel: 'ntfy' | 'toast' | null;
  skipped: 'stale' | 'no-rules' | 'no-match' | 'already-alerted' | null;
  error: string | null;
}

/** Already alerted for this post? (The log is the memory that survives restarts.) */
export function alreadyAlerted(tweetId: string): boolean {
  return getDb().prepare('SELECT 1 FROM alert_log WHERE tweet_id = ? LIMIT 1').get(tweetId) !== undefined;
}

export async function evaluateTweet(e: TweetNewEvent, deps: EvalDeps = {}): Promise<EvalResult> {
  const now = deps.now ?? Date.now;
  const result: EvalResult = { tweetId: e.tweet.id, matched: [], channel: null, skipped: null, error: null };
  const posted = Date.parse(e.tweet.created_at);
  if (Number.isNaN(posted) || now() - posted > FRESH_WINDOW_MS) { result.skipped = 'stale'; return result; }

  const rules = listRules().filter((r) => r.enabled && (r.source_id === null || r.source_id === e.source.id));
  if (!rules.length) { result.skipped = 'no-rules'; return result; }

  const needsContext = rules.some((r) => r.kind === 'watchlist' || r.kind === 'positions');
  const needsConfirm = rules.some((r) => r.kind === 'confirmed');
  const hc = needsContext ? await (deps.context ?? highlightContext)() : { watchlist: new Set<string>(), positions: new Set<string>() };
  const confirmed = needsConfirm && e.flows.length > 0 ? confirmFlows(e.flows).size > 0 : false;
  const matched = matchRules(rules, e, { watchlist: hc.watchlist, positions: hc.positions, confirmed });
  result.matched = matched.map((r) => r.name);
  if (!matched.length) { result.skipped = 'no-match'; return result; }
  if (alreadyAlerted(e.tweet.id)) { result.skipped = 'already-alerted'; return result; }

  const push = buildPush(e, matched, confirmed);
  const relay = matched.some((r) => r.push === 1);
  result.channel = relay ? 'ntfy' : 'toast';
  let error: string | null = null;
  try {
    const row = (deps.emit ?? emitAlert)({
      kind: ALERT_KIND, title: push.title, body: push.body, severity: push.severity, dedupeKey: push.dedupeKey,
      url: push.url, tags: push.tags, relay,
    });
    if (!row) error = 'alert dedupe key already used';
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  result.error = error;

  const db = getDb();
  const payload = JSON.stringify({ title: push.title, body: push.body, severity: push.severity, url: push.url, tags: push.tags });
  db.transaction(() => {
    const ins = db.prepare('INSERT INTO alert_log (tweet_id, rule_id, channel, payload, error) VALUES (?, ?, ?, ?, ?)');
    for (const r of matched) ins.run(e.tweet.id, r.id, r.push ? 'ntfy' : 'toast', payload, error);
  })();
  if (!error) console.log(`[tweet-feed] alert (${result.channel}) ${push.title} — ${result.matched.join(', ')}`);
  else console.warn(`[tweet-feed] alert for ${e.tweet.id} failed: ${error}`);
  return result;
}

// ── The log (for the panel) ────────────────────────────────────────────────

export interface AlertLogView {
  id: number;
  tweet_id: string;
  rule_id: number | null;
  rule_name: string | null;
  channel: 'toast' | 'ntfy';
  title: string | null;
  body: string | null;
  severity: string | null;
  sent_at: string;
  error: string | null;
  handle: string | null;
  url: string | null;
}

export function alertLog(limit = 100): AlertLogView[] {
  const rows = getDb().prepare(`
    SELECT l.id, l.tweet_id, l.rule_id, r.name AS rule_name, l.channel, l.payload, l.sent_at, l.error, s.handle, t.url
    FROM alert_log l
    LEFT JOIN alert_rules r ON r.id = l.rule_id
    LEFT JOIN tweets t ON t.id = l.tweet_id
    LEFT JOIN feed_sources s ON s.id = t.source_id
    ORDER BY l.id DESC LIMIT ?
  `).all(Math.max(1, Math.min(limit, 1000))) as (Omit<AlertLogView, 'title' | 'body' | 'severity'> & { payload: string | null })[];
  return rows.map(({ payload, ...r }) => {
    let title: string | null = null; let body: string | null = null; let severity: string | null = null;
    if (payload) {
      try {
        const p = JSON.parse(payload) as { title?: string; body?: string; severity?: string };
        title = p.title ?? null; body = p.body ?? null; severity = p.severity ?? null;
      } catch { /* old payload */ }
    }
    return { ...r, title, body, severity };
  });
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

let listener: ((e: TweetNewEvent) => void) | null = null;

export function startTweetAlerts(): void {
  try {
    if (seedRulesOnce()) console.log('[tweet-feed] seeded the default alert rules (watchlist, held position, premium ≥ $1M)');
  } catch (err) {
    console.warn('[tweet-feed] could not seed alert rules:', String(err));
  }
  if (listener) return;
  listener = (e) => {
    evaluateTweet(e).catch((err) => console.warn('[tweet-feed] alert evaluation failed:', String(err)));
  };
  tweetFeedEvents.on('tweet:new', listener);
}

export function stopTweetAlerts(): void {
  if (listener) tweetFeedEvents.off('tweet:new', listener);
  listener = null;
}
