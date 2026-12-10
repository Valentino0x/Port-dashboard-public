/**
 * AI briefs: a short, structured read of one symbol written by Claude from
 * the data JACK already holds — price/trend stats, detected events and their
 * historical base rates, screen memberships, recent headlines, SEC filings,
 * earnings dates and past reactions, options flow posted by followed X
 * accounts, and the trader's own note. Closed-book on purpose (no web search): the brief
 * says when the supplied data doesn't explain a move rather than guessing.
 *
 * Every paid call is recorded in jack_llm_spend and gated by the daily and
 * monthly caps in settings (jackLlmDailyCap / jackLlmMonthlyCap). A dry run
 * builds the exact prompt and an estimate without calling the API.
 */
import fs from 'fs';
import path from 'path';
import { getDb } from '../db/schema';
import { getSetting } from '../db/settings';
import { callClaudeJson, estimateCostUsd, haveApiKey } from '../ideas/anthropic';
import { getSymbolMeta, queryEvents } from './db';
import { baseRateLines } from './event-study';
import { filingsFor } from './filings';
import { newsFor } from './news';
import { etClock } from './quotes';
import { buildRows, listsOf, refreshAiScores, screensOf, symbolMeta } from './rows';
import { liveBars } from './series';
import { listScreens } from './db';
import { trackedSymbols } from './universe';
import { earningsView, reportLabel } from './earnings';
import { contractText, flowFor } from './flow';

export const BRIEF_MODEL = 'claude-opus-5-5';
const BRIEF_EFFORT = 'medium' as const;
/** Rough output allowance for estimates (visible JSON + thinking). */
const EST_OUTPUT_TOKENS = 2500;
export const BRIEF_DIR = path.resolve('./memos/jack-briefs');

export interface Brief {
  verdict: 'bullish' | 'mixed' | 'bearish';
  score: number;
  headline: string;
  cause: string;
  narrative: string;
  risks: string[];
  catalysts: string[];
  peers: string;
  next_check: string;
  dilution_risk: 'low' | 'medium' | 'high' | 'unknown';
}

const BRIEF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'score', 'headline', 'cause', 'narrative', 'risks', 'catalysts', 'peers', 'next_check', 'dilution_risk'],
  properties: {
    verdict: { type: 'string', enum: ['bullish', 'mixed', 'bearish'] },
    score: { type: 'integer', description: '1 = clearly bearish setup … 3 = mixed … 5 = clearly bullish setup' },
    headline: { type: 'string' },
    cause: { type: 'string' },
    narrative: { type: 'string' },
    risks: { type: 'array', items: { type: 'string' } },
    catalysts: { type: 'array', items: { type: 'string' } },
    peers: { type: 'string' },
    next_check: { type: 'string' },
    dilution_risk: { type: 'string', enum: ['low', 'medium', 'high', 'unknown'] },
  },
};

const SYSTEM = `You are JACK, the research assistant inside a discretionary swing trader's terminal. You write a short brief on one US-listed stock using only the data in the user message: price and trend statistics, detected events with their historical base rates, screen memberships, recent headlines, SEC filings, and the trader's own note.

Say plainly when the supplied data doesn't explain a move; never invent catalysts, numbers, dates or news. Prefer the specific figures in the data to adjectives. Keep each text field to one to three sentences; risks and catalysts are two to five short phrases each.

verdict and score read the evidence for the next few weeks (1–2 bearish, 3 mixed, 4–5 bullish); they are not a recommendation. cause: what the data says moved the stock recently. narrative: the story the tape and the news are telling. peers: what the data shows about related names or the sector (say if it shows nothing). next_check: the concrete thing to watch next that would confirm or invalidate the read. dilution_risk: judge from offering filings (S-1, S-3, 424B, FWP, 8-K item 3.02) and offering/convertible/ATM language in headlines; "unknown" if there is no filings data. If the trader's note asks a question, answer it inside the relevant field.`;

// ── Spend ledger ─────────────────────────────────────────────────────────────

export interface SpendSummary {
  todayUsd: number;
  monthUsd: number;
  callsToday: number;
  dailyCap: number | null;
  monthlyCap: number | null;
  apiKey: boolean;
}

export function spendSummary(): SpendSummary {
  const { ymd } = etClock();
  const db = getDb();
  const today = db.prepare('SELECT COALESCE(SUM(cost_usd),0) AS s, COUNT(*) AS n FROM jack_llm_spend WHERE et_date = ?').get(ymd) as { s: number; n: number };
  const month = db.prepare('SELECT COALESCE(SUM(cost_usd),0) AS s FROM jack_llm_spend WHERE et_date >= ?').get(`${ymd.slice(0, 7)}-01`) as { s: number };
  return {
    todayUsd: today.s,
    monthUsd: month.s,
    callsToday: today.n,
    dailyCap: getSetting('jackLlmDailyCap'),
    monthlyCap: getSetting('jackLlmMonthlyCap'),
    apiKey: haveApiKey(),
  };
}

/** Record a paid LLM call against the shared JACK caps (briefs, Daily Five). */
export function recordSpend(purpose: string, symbol: string | null, model: string, inTok: number, outTok: number, cost: number): void {
  getDb().prepare(`
    INSERT INTO jack_llm_spend (at, et_date, purpose, symbol, model, input_tokens, output_tokens, cost_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(new Date().toISOString(), etClock().ymd, purpose, symbol, model, inTok, outTok, cost);
}

/** Null when a call costing `estimate` fits under both caps, else why not. */
export function capBlock(estimate: number): string | null {
  const s = spendSummary();
  if (s.dailyCap !== null && s.todayUsd + estimate > s.dailyCap) {
    return `daily AI cap reached: $${s.todayUsd.toFixed(3)} spent of $${s.dailyCap.toFixed(2)} (this brief ≈ $${estimate.toFixed(3)})`;
  }
  if (s.monthlyCap !== null && s.monthUsd + estimate > s.monthlyCap) {
    return `monthly AI cap reached: $${s.monthUsd.toFixed(2)} spent of $${s.monthlyCap.toFixed(2)}`;
  }
  return null;
}

// ── Notes ────────────────────────────────────────────────────────────────────

export function getNote(symbol: string): { note: string; updatedAt: string } | null {
  const r = getDb().prepare('SELECT note, updated_at FROM jack_notes WHERE symbol = ?').get(symbol) as { note: string; updated_at: string } | undefined;
  return r ? { note: r.note, updatedAt: r.updated_at } : null;
}

export function setNote(symbol: string, note: string): void {
  const db = getDb();
  if (!note.trim()) { db.prepare('DELETE FROM jack_notes WHERE symbol = ?').run(symbol); return; }
  db.prepare(`
    INSERT INTO jack_notes (symbol, note, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at
  `).run(symbol, note.trim().slice(0, 2000), new Date().toISOString());
}

// ── Stored briefs ────────────────────────────────────────────────────────────

export interface BriefRecord {
  id: number;
  symbol: string;
  createdAt: string;
  model: string;
  verdict: string | null;
  score: number | null;
  brief: Brief | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  trigger: string;
  mdPath: string | null;
}

interface BriefRow {
  id: number; symbol: string; created_at: string; model: string; verdict: string | null; score: number | null;
  brief_json: string | null; input_tokens: number | null; output_tokens: number | null; cost_usd: number; trigger: string; md_path: string | null;
}

const toRecord = (r: BriefRow): BriefRecord => ({
  id: r.id, symbol: r.symbol, createdAt: r.created_at, model: r.model, verdict: r.verdict, score: r.score,
  brief: r.brief_json ? (JSON.parse(r.brief_json) as Brief) : null,
  inputTokens: r.input_tokens, outputTokens: r.output_tokens, costUsd: r.cost_usd, trigger: r.trigger, mdPath: r.md_path,
});

export function listBriefs(symbol: string, limit = 20): BriefRecord[] {
  return (getDb().prepare('SELECT * FROM jack_briefs WHERE symbol = ? ORDER BY created_at DESC LIMIT ?').all(symbol, limit) as BriefRow[]).map(toRecord);
}

// ── Prompt ───────────────────────────────────────────────────────────────────

const pct = (v: number | null | undefined, dp = 1) => (v === null || v === undefined ? 'n/a' : `${v > 0 ? '+' : ''}${v.toFixed(dp)}%`);
const num = (v: number | null | undefined, dp = 2) => (v === null || v === undefined ? 'n/a' : v.toFixed(dp));
const money = (v: number | null | undefined) => {
  if (v === null || v === undefined) return 'n/a';
  const a = Math.abs(v);
  return a >= 1e12 ? `$${(v / 1e12).toFixed(2)}T` : a >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : a >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${v.toFixed(0)}`;
};

export interface BriefContext {
  prompt: string;
  /** Newest event/headline timestamps the prompt includes (for "skip" checks). */
  newestEventAt: string | null;
  newestHeadlineAt: string | null;
}

export async function buildBriefContext(symbol: string): Promise<BriefContext> {
  const sym = symbol.toUpperCase();
  const meta = symbolMeta(sym) ?? getSymbolMeta(sym);
  const tracked = trackedSymbols();
  const row = tracked.includes(sym) ? buildRows(tracked).rows.find((r) => r.symbol === sym) ?? null : null;
  const { bars, live } = liveBars(sym);
  const lines: string[] = [];

  lines.push(`SYMBOL ${sym}${meta?.name ? ` — ${meta.name}` : ''}`);
  lines.push(`Sector: ${[meta?.sector, meta?.industry].filter(Boolean).join(' · ') || 'n/a'}; market cap ${money(meta?.marketCap)}`);
  lines.push(`As of: ${etClock().ymd} ET${live ? ' (today is a live, developing session)' : ''}`);

  if (row) {
    lines.push('', 'PRICE & TREND');
    lines.push(`Last ${num(row.last)}; 1D ${pct(row.chg1d, 2)}, 1W ${pct(row.chg1w)}, 1M ${pct(row.chg1m)}, 3M ${pct(row.chg3m)}, 6M ${pct(row.chg6m)}, YTD ${pct(row.ytd)}`);
    lines.push(`vs SMA20 ${pct(row.distSma20)}, SMA50 ${pct(row.distSma50)}, SMA200 ${pct(row.distSma200)}; from 52w high ${pct(row.distHigh52)}, from 52w low ${pct(row.distLow52)}`);
    lines.push(`RSI14 ${num(row.rsi14, 1)}; ATR ${num(row.atrPct)}% of price; RVOL ${num(row.rvol)}; avg dollar volume ${money(row.dollarVol)}; AlphaTrend ${row.atRegime === 1 ? 'rising' : row.atRegime === -1 ? 'falling' : 'n/a'} at ${num(row.atLine)}`);
    lines.push(`Relative strength vs SPY: 1M ${pct(row.rs1m)}, 3M ${pct(row.rs3m)}, 6M ${pct(row.rs6m)}; percentile ranks across ${tracked.length} tracked names: 1M ${row.rsRank1m ?? 'n/a'}, 3M ${row.rsRank3m ?? 'n/a'}, 6M ${row.rsRank ?? 'n/a'}`);
  }

  if (bars.length > 1) {
    lines.push('', 'LAST 10 SESSIONS (date close change volume×avg)');
    const avgVol = bars.slice(-31, -1).reduce((s, b) => s + b.volume, 0) / Math.max(1, Math.min(30, bars.length - 1));
    for (let i = Math.max(1, bars.length - 10); i < bars.length; i++) {
      const b = bars[i];
      lines.push(`${b.date} ${num(b.close)} ${pct((b.close / bars[i - 1].close - 1) * 100, 2)} ${avgVol ? (b.volume / avgVol).toFixed(1) : 'n/a'}×`);
    }
  }

  const screens = screensOf(sym);
  const defs = new Map(listScreens().map((s) => [s.name, s.description]));
  lines.push('', 'SCREENS & LISTS');
  lines.push(screens.length ? screens.map((s) => `${s} (${defs.get(s) ?? ''})`).join('; ') : 'in no screens');
  const lists = listsOf(sym);
  if (lists.length) lines.push(`lists: ${lists.join(', ')}`);

  const events = queryEvents({ symbol: sym, limit: 40 }).filter((e) => e.severity >= 1);
  lines.push('', 'DETECTED EVENTS (newest first; severity 0–3)');
  if (events.length === 0) lines.push('none in the last 60 sessions');
  for (const e of events.slice(0, 25)) lines.push(`${e.date} sev ${e.severity.toFixed(1)} ${e.type}: ${e.title}`);
  const recentTypes = [...new Set(events.slice(0, 8).map((e) => e.type))];
  const rates = baseRateLines(recentTypes);
  if (rates.length) {
    lines.push('', 'BASE RATES (all tracked names; each event vs the same day\'s stocks of similar volatility, entered at the next open; 50% = the event says nothing about direction)');
    lines.push(...rates);
  }

  let newestHeadlineAt: string | null = null;
  try {
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const news = (await newsFor(sym, 40)).items.filter((n) => n.publishedAt >= since).slice(0, 15);
    newestHeadlineAt = news[0]?.publishedAt ?? null;
    lines.push('', 'HEADLINES, LAST 14 DAYS (date publisher [feed sentiment for this ticker] title — summary)');
    if (news.length === 0) lines.push('none');
    for (const n of news) {
      const s = n.insights.find((i) => i.ticker.toUpperCase() === sym)?.sentiment;
      const summary = n.description ? ` — ${n.description.slice(0, 220)}` : '';
      lines.push(`${n.publishedAt.slice(0, 10)} ${n.publisher ?? ''}${s ? ` [${s}]` : ''} ${n.title}${summary}`);
    }
  } catch (err) {
    lines.push('', `HEADLINES: unavailable (${String(err)})`);
  }

  try {
    const f = await filingsFor(sym, 200);
    if (f.cik) {
      const since = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
      const recent = f.filings.filter((x) => x.filingDate >= since);
      const insider = recent.filter((x) => /^(3|4|5|144)(\/A)?$/.test(x.form));
      const main = recent.filter((x) => !/^(3|4|5|144)(\/A)?$/.test(x.form)).slice(0, 20);
      lines.push('', 'SEC FILINGS, LAST 120 DAYS (excluding insider forms)');
      if (main.length === 0) lines.push('none');
      for (const x of main) lines.push(`${x.filingDate} ${x.form}${x.items ? ` items ${x.items}` : ''}${x.description && x.description !== x.form ? ` (${x.description})` : ''}`);
      const c = (re: RegExp) => insider.filter((x) => re.test(x.form)).length;
      lines.push(`insider forms in the period: ${c(/^4/)} Form 4, ${c(/^144/)} Form 144, ${c(/^3/)} Form 3`);
    } else {
      lines.push('', 'SEC FILINGS: no SEC registrant found');
    }
  } catch (err) {
    lines.push('', `SEC FILINGS: unavailable (${String(err)})`);
  }

  try {
    const er = earningsView(sym, live ? bars[bars.length - 1] ?? null : null);
    lines.push('', 'EARNINGS (Nasdaq calendar; reaction = the session that gapped on the report, move vs the prior close)');
    lines.push(er.next
      ? `next: ${reportLabel(er.next.date, er.next.time)} (${er.next.days} calendar days)${er.next.epsForecast !== null ? `, EPS consensus ${er.next.epsForecast}` : ''}`
      : 'next: no date on the calendar');
    if (er.avgMove.mean !== null) lines.push(`average absolute reaction-day move: ${er.avgMove.mean.toFixed(1)}% over the last ${er.avgMove.n}`);
    for (const r of er.reactions.slice(0, 4)) {
      const eps = r.epsActual !== null ? ` EPS ${r.epsActual} vs ${r.epsForecast ?? 'n/a'} est${r.surprisePct !== null ? ` (${pct(r.surprisePct)} surprise)` : ''};` : '';
      lines.push(`${r.date} ${r.time ?? 'time n/a'}:${eps} gap ${pct(r.gapPct)}, day ${pct(r.movePct)}`);
    }
  } catch (err) {
    lines.push('', `EARNINGS: unavailable (${String(err)})`);
  }

  try {
    const flow = flowFor(sym, 15);
    const since = Date.now() - 14 * 86_400_000;
    const recent = flow.lines.filter((l) => Date.parse(l.postedAt) >= since);
    lines.push('', 'OPTIONS FLOW POSTED BY FOLLOWED X ACCOUNTS, LAST 14 DAYS (posted UTC, contract, side, read; [hedge] = probable protection)');
    if (recent.length === 0) lines.push('none');
    for (const l of recent) lines.push(`${l.postedAt.slice(0, 16)} ${contractText(l)} ${l.side} ${l.direction}${l.hedge ? ' [hedge]' : ''}`);
    const rec = flow.summary.record;
    if (rec.n) lines.push(`track record of this name's past flow lines: 5-session move beat SPY in the flow's direction ${Math.round((rec.beatRate ?? 0) * 100)}% of the time, mean excess ${pct(rec.meanExcess5d)} (n=${rec.n})`);
  } catch (err) {
    lines.push('', `OPTIONS FLOW: unavailable (${String(err)})`);
  }

  const note = getNote(sym);
  lines.push('', "TRADER'S NOTE");
  lines.push(note ? note.note : 'none');

  return { prompt: lines.join('\n'), newestEventAt: events[0]?.date ?? null, newestHeadlineAt };
}

// ── Skip check, dry run, paid brief ──────────────────────────────────────────

export interface SkipCheck { wouldSkip: boolean; reason: string; lastBriefAt: string | null }

/** Would an automatic brief be pointless — nothing new since the last one? */
export function skipCheck(symbol: string): SkipCheck {
  const last = listBriefs(symbol, 1)[0];
  if (!last) return { wouldSkip: false, reason: 'never briefed', lastBriefAt: null };
  const db = getDb();
  const ev = db.prepare('SELECT COUNT(*) AS c FROM jack_events WHERE symbol = ? AND created_at > ?')
    .get(symbol, last.createdAt.replace('T', ' ').slice(0, 19)) as { c: number };
  const hl = db.prepare('SELECT COUNT(*) AS c FROM jack_news n JOIN jack_news_tickers t ON t.news_id = n.id AND t.symbol = ? WHERE n.published_at > ?')
    .get(symbol, last.createdAt) as { c: number };
  if (ev.c === 0 && hl.c === 0) return { wouldSkip: true, reason: 'no new events or headlines since, so JACK would skip a brief', lastBriefAt: last.createdAt };
  return { wouldSkip: false, reason: `${ev.c} new event${ev.c === 1 ? '' : 's'}, ${hl.c} new headline${hl.c === 1 ? '' : 's'} since the last brief`, lastBriefAt: last.createdAt };
}

export interface DryRun {
  symbol: string;
  model: string;
  system: string;
  prompt: string;
  promptChars: number;
  estInputTokens: number;
  estCostUsd: number;
  skip: SkipCheck;
  capBlock: string | null;
}

export async function dryRunBrief(symbol: string): Promise<DryRun> {
  const sym = symbol.toUpperCase();
  const ctx = await buildBriefContext(sym);
  const estIn = Math.ceil((SYSTEM.length + ctx.prompt.length) / 3.6) + 400;
  const est = estimateCostUsd(BRIEF_MODEL, estIn, EST_OUTPUT_TOKENS);
  return {
    symbol: sym, model: BRIEF_MODEL, system: SYSTEM, prompt: ctx.prompt, promptChars: ctx.prompt.length,
    estInputTokens: estIn, estCostUsd: est, skip: skipCheck(sym), capBlock: capBlock(est),
  };
}

function briefMarkdown(sym: string, rec: { createdAt: string; model: string; costUsd: number }, b: Brief): string {
  const list = (xs: string[]) => xs.map((x) => `- ${x}`).join('\n');
  return [
    `# ${sym} — ${b.verdict.toUpperCase()} ${b.score}/5`,
    '',
    `_${rec.createdAt} · ${rec.model} · $${rec.costUsd.toFixed(4)} · dilution risk: ${b.dilution_risk}_`,
    '',
    `**${b.headline}**`,
    '',
    '## Cause', b.cause, '',
    '## Narrative', b.narrative, '',
    '## Risks', list(b.risks), '',
    '## Catalysts ahead', list(b.catalysts), '',
    '## Peers', b.peers, '',
    '## Next check', b.next_check, '',
  ].join('\n');
}

export class BriefError extends Error {}

export async function runBrief(symbol: string, trigger = 'manual'): Promise<BriefRecord> {
  const sym = symbol.toUpperCase();
  if (sym.startsWith('/')) throw new BriefError('briefs cover stocks; futures have no news, filings or events in JACK to brief from');
  if (!haveApiKey()) throw new BriefError('ANTHROPIC_API_KEY is not set');
  const dry = await dryRunBrief(sym);
  if (dry.capBlock) throw new BriefError(dry.capBlock);

  const res = await callClaudeJson<Brief>({
    model: BRIEF_MODEL,
    system: SYSTEM,
    prompt: dry.prompt,
    schema: BRIEF_SCHEMA,
    effort: BRIEF_EFFORT,
    fallback: true,
  });
  const cost = res.usage.estimated_cost_usd;
  recordSpend('brief', sym, res.model, res.usage.input_tokens, res.usage.output_tokens, cost);
  if (res.refusal) throw new BriefError(`the model declined (${res.refusal.category ?? 'no category'})${res.refusal.explanation ? `: ${res.refusal.explanation}` : ''}`);
  if (!res.data) throw new BriefError(`no usable brief (stop reason ${res.stopReason ?? 'unknown'})`);
  const b = res.data;
  b.score = Math.max(1, Math.min(5, Math.round(b.score)));

  const createdAt = new Date().toISOString();
  let mdPath: string | null = null;
  try {
    const dir = path.join(BRIEF_DIR, etClock().ymd);
    fs.mkdirSync(dir, { recursive: true });
    mdPath = path.join(dir, `${sym}-${createdAt.slice(11, 19).replace(/:/g, '')}.md`);
    fs.writeFileSync(mdPath, briefMarkdown(sym, { createdAt, model: res.model, costUsd: cost }, b));
  } catch (err) {
    console.warn('[jack] brief markdown write failed:', String(err));
    mdPath = null;
  }
  const id = Number(getDb().prepare(`
    INSERT INTO jack_briefs (symbol, created_at, model, verdict, score, brief_json, input_tokens, output_tokens, cost_usd, trigger, md_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(sym, createdAt, res.model, b.verdict, b.score, JSON.stringify(b), res.usage.input_tokens, res.usage.output_tokens, cost, trigger, mdPath).lastInsertRowid);
  refreshAiScores();
  return listBriefs(sym, 5).find((r) => r.id === id)!;
}
