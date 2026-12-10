/**
 * The words around a Daily Five list. Claude (one structured-output call)
 * writes a headline, an intro and, per name, a short take (X post + image
 * card) and a paragraph (PDF + Substack) — from the fact sheet only. Every
 * number in what it writes is then checked against the facts (`checkNumbers`)
 * and anything unsupported is flagged on the review screen before posting.
 * Levels, tickers and disclosures in the posts are filled in by code, never
 * by the model. Without an API key, under the AI spend cap, or on a refusal,
 * a plain template writes the same fields.
 */
import { callClaudeJson, haveApiKey } from '../ideas/anthropic';
import { capBlock, recordSpend } from '../jack/brief';
import { fmtLevel } from './chart';
import { orderType } from './select';
import { DailyFiveContent, DailyFiveFacts, NumberCheck, Pick, PickText, ThreadPost } from './types';

export const WRITE_MODEL = 'claude-opus-5-5';
/** Rough upper bound for the cap check (≈ 6k in / 2.5k out on Opus 5.5). */
const ESTIMATE_USD = 0.08;
export const TAKE_MAX = 200;
export const PARAGRAPH_MAX = 520;
export const HEADLINE_MAX = 80;
export const INTRO_MAX = 260;
export const POST_MAX = 280;

export const DISCLAIMER = 'Watchlist for research, not investment advice. Levels are plans, not predictions.';

// ── Labels ───────────────────────────────────────────────────────────────────

const TF_WORD = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' } as const;

export function pickLabel(p: Pick): string {
  if (p.kind === 'setup' && p.setup) {
    return `10 EMA tag · ${TF_WORD[p.setup.timeframe]} · ${p.setup.direction === 'long' ? 'Long' : 'Short'}`;
  }
  const d = p.mover?.dir ?? 0;
  return `On the move${d > 0 ? ' · Up' : d < 0 ? ' · Down' : ''}`;
}

/** "Buy stop 15.12 (close 14.93) · Stop 14.32 · Target 16.42 (1.63R)" — the order says how to enter. */
export function planLine(p: Pick): string | null {
  const s = p.setup;
  if (!s) return null;
  const rr = s.plan.riskReward !== null ? ` (${s.plan.riskReward}R)` : '';
  return `${orderType(s.direction, s.planKind)} ${fmtLevel(s.plan.entry)} (close ${fmtLevel(p.stats.close)}) · Stop ${fmtLevel(s.plan.stop)} · Target ${fmtLevel(s.plan.target)}${rr}`;
}

/** A JACK event title in a few words, for headers, the card and the PDF (Claude gets the full title). */
export function shortEvent(e: { type?: string; title: string }): string {
  const t = e.title;
  const num = (re: RegExp) => t.match(re)?.[1];
  const screen = t.match(/^(joined|left) screen '([^']+)'/);
  if (screen) return `${screen[1] === 'joined' ? 'Joined' : 'Left'} the ${screen[2].replace(/_/g, ' ')} screen`;
  switch (e.type) {
    case 'new_high_52w': return 'New 52-week high';
    case 'new_low_52w': return 'New 52-week low';
    case 'golden_cross': return 'Golden cross';
    case 'death_cross': return 'Death cross';
    case 'volume_surge': return `Volume ${num(/volume (\S+?)×/) ?? ''}× average`.replace('  ', ' ');
    case 'gap_up': return `Gapped up ${num(/up ([\d.]+%)/) ?? ''}${/faded/.test(t) ? ', faded' : ''}`;
    case 'gap_down': return `Gapped down ${num(/down ([\d.]+%)/) ?? ''}`;
    case 'rsi_overbought': return 'RSI crossed above 70';
    case 'rsi_oversold': return 'RSI crossed below 30';
    case 'at_flip_up': return 'AlphaTrend turned up';
    case 'at_flip_down': return 'AlphaTrend turned down';
    default: break;
  }
  const sma = t.match(/^(closed back above|closed below) (\d+)d SMA/);
  if (sma) return `${sma[1] === 'closed below' ? 'Lost' : 'Reclaimed'} the ${sma[2]}-day`;
  const cut = t.split(/ \(|: /)[0];
  const out = cut.length > 40 ? `${cut.slice(0, 39)}…` : cut;
  return out.charAt(0).toUpperCase() + out.slice(1);
}

export function eventsLine(p: Pick, max = 3): string | null {
  const ev = p.mover?.events ?? [];
  // Screen entries restate a bar event ("new_highs" on a new high): last.
  const ordered = [...ev.filter((e) => !/screen/.test(e.type ?? e.title)), ...ev.filter((e) => /screen/.test(e.type ?? e.title))];
  const seen = new Set<string>();
  const labels = ordered.map(shortEvent).filter((l) => (seen.has(l) ? false : (seen.add(l), true)));
  return labels.length ? labels.slice(0, max).join(' · ') : null;
}

/** "Ecopetrol S.A. American Depositary Shares" → "Ecopetrol S.A."; share-class boilerplate off. */
export function cleanName(name: string | null | undefined): string | null {
  if (!name) return null;
  const out = name
    .replace(/\s+(American Depositary (Shares?|Receipts?)|Sponsored ADRs?|ADRs?|ADS)\b.*$/i, '')
    .replace(/\s+(Class [A-Z]\b.*|Common Stock.*|Common Shares.*|Ordinary Shares.*|Units?\b.*|Depositary Shares.*)$/i, '')
    .replace(/[\s,]+$/, '')
    .trim();
  return out || name;
}

const fmtPct = (v: number | null) => (v === null ? 'n/a' : `${v > 0 ? '+' : ''}${v}%`);

// ── Prompt ───────────────────────────────────────────────────────────────────

const SYSTEM = `You write the "Daily Five" for a discretionary swing trader's X account and newsletter: five technical setups, each with a trade plan a reader could place as an order for the next session.

Hard rules:
- Use ONLY the numbers in the fact sheet, written exactly as given (you may drop a minus sign when you say "down" or "below"). Never compute new numbers, never round differently, never add dates, prices, percentages, targets, multiples or counts that aren't there.
- Don't restate the entry/stop/target/R — the post prints them separately. Explain the setup and what would invalidate it in words.
- Paraphrase headlines only as given; never add facts about a company, its business, earnings or news from your own knowledge.
- This is a watchlist, not advice: no "buy", "sell", "load up", "can't miss", no price predictions, no hype, no emojis, no hashtags, no cashtags (the post adds the ticker).
- Plain, confident trader voice. Short sentences. Vary the wording from name to name; don't reuse one sentence frame for every setup.`;

function pickFactLines(p: Pick): string {
  const st = p.stats;
  const lines = [
    `#${p.rank} ${p.symbol}${p.name ? ` (${p.name})` : ''} — ${p.kind === 'setup' ? 'SETUP' : 'MOVER'}${p.held ? ' — the author holds a position (disclosed by the post itself; do not mention it)' : ''}`,
    `  close ${st.close} · day ${fmtPct(st.chg1d)} · 5d ${fmtPct(st.chg5d)} · 20d ${fmtPct(st.chg20d)} · volume vs 20d avg ${st.volVsAvg ?? 'n/a'}x`,
    `  vs 50-day ${fmtPct(st.vsSma50)} · vs 200-day ${fmtPct(st.vsSma200)} · off 52-week closing high ${fmtPct(st.off52wHigh)} · avg daily range ${st.adrPct ?? 'n/a'}%`,
  ];
  if (p.setup) {
    const s = p.setup;
    lines.push(`  setup: ${s.setupName}, ${s.direction}. How it works: price ran away from its ${s.timeframe} 10 EMA for a streak of bars without touching a ±0.5% band around it, and has now come back to tag the band; the trade follows the EMA's slope (the side the streak ran on).`);
    const order = orderType(s.direction, s.planKind).toLowerCase();
    lines.push(`  entry order: ${order} — ${s.planKind === 'band' ? `a limit resting at the band edge, ${s.direction === 'long' ? 'below' : 'above'} the close, filled if price pulls back into the band` : s.planKind === 'confirm' ? `a stop past the daily retest bar, ${s.direction === 'long' ? 'above' : 'below'} the close, triggered only if price confirms` : `a stop past the tag bar, ${s.direction === 'long' ? 'above' : 'below'} the close, triggered only if price turns back with the trend`}; invalidation = the stop. Describe the entry consistently with this order type.`);
    for (const [k, v] of Object.entries(s.context)) lines.push(`  ${k}: ${v}`);
  }
  if (p.mover) {
    lines.push(`  today's events (${p.mover.dir > 0 ? 'net bullish' : p.mover.dir < 0 ? 'net bearish' : 'mixed'}): ${p.mover.events.map((e) => e.title).join('; ') || 'none'}`);
    for (const h of p.mover.headlines) lines.push(`  headline: "${h.title}"${h.publisher ? ` (${h.publisher})` : ''}`);
  }
  if (p.earnings) lines.push(`  next earnings report: ${p.earnings.date}${p.earnings.time ? ` ${p.earnings.time}` : ''}`);
  return lines.join('\n');
}

export function buildPrompt(f: DailyFiveFacts): string {
  const mkt = f.market.map((m) => `${m.symbol} ${m.close} (${fmtPct(m.chg1d)})`).join(' · ');
  return `Fact sheet — session ${f.date} (the list is for ${f.forDate}).

Market: ${mkt || 'n/a'}${f.spyVsSma50 !== null ? ` · SPY vs 50-day ${fmtPct(f.spyVsSma50)}` : ''}${f.spyVsSma200 !== null ? ` · vs 200-day ${fmtPct(f.spyVsSma200)}` : ''}

${f.picks.map(pickFactLines).join('\n\n')}

Write:
- headline: ≤ ${HEADLINE_MAX} characters, the list's common thread (or the most notable name) in plain words.
- intro: ≤ ${INTRO_MAX} characters, one or two sentences framing tonight's list, market context only from the market line.
- picks: one entry per name above, same order, symbol exactly as given:
  - take: ≤ ${TAKE_MAX} characters — for a setup, the setup in words and what invalidates it; for a mover, what happened and why it's worth watching.
  - paragraph: ≤ ${PARAGRAPH_MAX} characters — the same, with more of the fact sheet's context.`;
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'intro', 'picks'],
  properties: {
    headline: { type: 'string' },
    intro: { type: 'string' },
    picks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['symbol', 'take', 'paragraph'],
        properties: { symbol: { type: 'string' }, take: { type: 'string' }, paragraph: { type: 'string' } },
      },
    },
  },
} as const;

// ── Template ─────────────────────────────────────────────────────────────────

function templatePick(p: Pick): PickText {
  if (p.setup) {
    const s = p.setup;
    const side = s.direction === 'long' ? 'above' : 'below';
    const streak = s.context[`${s.timeframe} streak just ended`] ?? s.context['streak (days since last touch)'];
    const take = `${TF_WORD[s.timeframe]} 10 EMA tag after a run ${side} the band${streak !== undefined ? ` (${streak}-bar streak)` : ''}. Trade follows the slope; the stop is the line in the sand.`;
    return {
      symbol: p.symbol,
      take,
      paragraph: `${take} Close ${p.stats.close}, ${fmtPct(p.stats.chg20d)} over 20 sessions, ${fmtPct(p.stats.vsSma50)} vs the 50-day.`,
    };
  }
  const ev = eventsLine(p) ?? 'An unusual session';
  return {
    symbol: p.symbol,
    take: `Day ${fmtPct(p.stats.chg1d)} on ${p.stats.volVsAvg ?? 'n/a'}x average volume; ${fmtPct(p.stats.chg20d)} over 20 sessions, ${fmtPct(p.stats.vsSma50)} vs the 50-day.`,
    paragraph: `${ev}. Day ${fmtPct(p.stats.chg1d)} on ${p.stats.volVsAvg ?? 'n/a'}x average volume; ${fmtPct(p.stats.chg20d)} over 20 sessions.${p.mover?.headlines[0] ? ` In the news: "${p.mover.headlines[0].title}".` : ''}`,
  };
}

export function templateContent(f: DailyFiveFacts, note?: string): DailyFiveContent {
  const nSetups = f.picks.filter((p) => p.kind === 'setup').length;
  const nMovers = f.picks.length - nSetups;
  const setups = `${nSetups} setup${nSetups === 1 ? '' : 's'} with levels`;
  const movers = `${nMovers} name${nMovers === 1 ? '' : 's'} on the move`;
  return {
    headline: nSetups && nMovers ? `${setups} and ${movers}` : nSetups ? setups : movers,
    intro: nMovers
      ? `Tonight's watchlist from the ${f.date} close: setups with levels first, then the session's most unusual movers.`
      : `Tonight's watchlist from the ${f.date} close: 10 EMA setups, each with an entry order, a stop and a target.`,
    picks: f.picks.map(templatePick),
    source: 'template',
    ...(note ? { note } : {}),
  };
}

// ── Claude ───────────────────────────────────────────────────────────────────

const clip = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return end > max * 0.5 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, '')}…`;
};

export interface WriteResult {
  content: DailyFiveContent;
  model: string | null;
  costUsd: number;
}

export async function writeContent(f: DailyFiveFacts): Promise<WriteResult> {
  if (!haveApiKey()) return { content: templateContent(f, 'no ANTHROPIC_API_KEY'), model: null, costUsd: 0 };
  const blocked = capBlock(ESTIMATE_USD);
  if (blocked) return { content: templateContent(f, blocked), model: null, costUsd: 0 };
  try {
    const res = await callClaudeJson<{ headline: string; intro: string; picks: PickText[] }>({
      model: WRITE_MODEL,
      system: SYSTEM,
      prompt: buildPrompt(f),
      schema: SCHEMA as unknown as Record<string, unknown>,
      effort: 'medium',
      maxTokens: 6000,
      fallback: true,
    });
    const cost = res.usage.estimated_cost_usd;
    try {
      recordSpend('daily-five', null, res.model, res.usage.input_tokens, res.usage.output_tokens, cost);
    } catch (err) {
      console.warn('[daily-five] spend not recorded:', String(err));
    }
    if (!res.data) {
      const why = res.refusal ? `declined (${res.refusal.category ?? 'refusal'})` : `no usable reply (${res.stopReason ?? 'unknown'})`;
      return { content: templateContent(f, `Claude ${why}`), model: res.model, costUsd: cost };
    }
    const bySym = new Map(res.data.picks.map((p) => [p.symbol.replace(/^\$/, '').toUpperCase(), p]));
    const fallback = templateContent(f);
    const picks = f.picks.map((p, i) => {
      const w = bySym.get(p.symbol) ?? res.data!.picks[i];
      const t = fallback.picks[i];
      return {
        symbol: p.symbol,
        take: w?.take ? clip(w.take, TAKE_MAX) : t.take,
        paragraph: w?.paragraph ? clip(w.paragraph, PARAGRAPH_MAX) : t.paragraph,
      };
    });
    return {
      content: {
        headline: clip(res.data.headline || fallback.headline, HEADLINE_MAX),
        intro: clip(res.data.intro || fallback.intro, INTRO_MAX),
        picks,
        source: 'claude',
      },
      model: res.model,
      costUsd: cost,
    };
  } catch (err) {
    return { content: templateContent(f, `Claude call failed: ${String(err).slice(0, 160)}`), model: null, costUsd: 0 };
  }
}

// ── Number check ─────────────────────────────────────────────────────────────

/** Ordinary chart vocabulary ("10 EMA", "50-day", "52-week", "0.5%", "2R"). */
const VOCAB = new Set([0.5, 1, 2, 3, 4, 5, 10, 20, 50, 52, 100, 200]);

function collectNumbers(v: unknown, out: Set<number>): void {
  if (typeof v === 'number' && Number.isFinite(v)) { out.add(Math.abs(v)); return; }
  if (typeof v === 'string') {
    for (const m of v.matchAll(/\d[\d,]*(?:\.\d+)?/g)) out.add(parseFloat(m[0].replace(/,/g, '')));
    return;
  }
  if (Array.isArray(v)) { for (const x of v) collectNumbers(x, out); return; }
  if (v && typeof v === 'object') for (const x of Object.values(v)) collectNumbers(x, out);
}

/** Every number a post may use: the facts' values (and the day/year parts of their dates). */
export function factNumbers(f: DailyFiveFacts): Set<number> {
  const out = new Set<number>(VOCAB);
  collectNumbers(f, out);
  return out;
}

function supported(n: number, facts: Set<number>): boolean {
  if (facts.has(n)) return true;
  for (const f of facts) {
    if (Math.abs(f - n) < 0.0051) return true;
    // "30%" for 29.7, "$198" for 197.8 — rounding a fact is fine, inventing one isn't.
    if (Number.isInteger(n) && Math.round(f) === n && Math.abs(f - n) < 0.5 && f >= 10) return true;
    if (Math.round(f * 10) / 10 === n) return true;
  }
  return false;
}

/** Numbers in `text` the facts don't support. */
export function unsupportedNumbers(text: string, facts: Set<number>): string[] {
  const bad: string[] = [];
  for (const m of text.matchAll(/(?<![A-Za-z])\d[\d,]*(?:\.\d+)?/g)) {
    const n = parseFloat(m[0].replace(/,/g, ''));
    if (!supported(n, facts) && !bad.includes(m[0])) bad.push(m[0]);
  }
  return bad;
}

export function checkContent(c: DailyFiveContent, f: DailyFiveFacts): NumberCheck[] {
  const facts = factNumbers(f);
  const out: NumberCheck[] = [];
  const add = (field: string, text: string) => {
    const numbers = unsupportedNumbers(text, facts);
    if (numbers.length) out.push({ field, numbers });
  };
  add('headline', c.headline);
  add('intro', c.intro);
  for (const p of c.picks) {
    add(`${p.symbol} take`, p.take);
    add(`${p.symbol} paragraph`, p.paragraph);
  }
  return out;
}

// ── X thread ─────────────────────────────────────────────────────────────────

/**
 * X's weighted length: most Latin, punctuation and general symbols count 1,
 * everything else (CJK, emoji) 2; links always 23.
 */
export function xLength(text: string): number {
  let n = 0;
  const noUrls = text.replace(/https?:\/\/\S+/g, () => { n += 23; return ''; });
  for (const ch of noUrls) {
    const cp = ch.codePointAt(0)!;
    const light = (cp >= 0 && cp <= 4351) || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247);
    n += light ? 1 : 2;
  }
  return n;
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function longDate(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  return `${DOW[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** Fit `take` into a post whose fixed parts are `head` and `tail`. */
function fit(head: string, take: string, tail: string): string {
  const join = (t: string) => [head, t, tail].filter(Boolean).join('\n\n');
  if (xLength(join(take)) <= POST_MAX) return join(take);
  let t = take;
  while (t.length > 20 && xLength(join(`${t}…`)) > POST_MAX) {
    const cut = t.lastIndexOf(' ', t.length - 2);
    t = cut > 0 ? t.slice(0, cut) : t.slice(0, -10);
  }
  return join(`${t.replace(/[,;:.\s]+$/, '')}…`);
}

export function chartFile(p: Pick): string {
  return `chart-${p.rank}-${p.symbol.replace(/[^A-Za-z0-9.-]/g, '-')}.png`;
}
export const CARD_FILE = 'card.png';

/** The thread: opener with the card, one post per name with its chart, closer. */
export function buildThread(f: DailyFiveFacts, c: DailyFiveContent): ThreadPost[] {
  const total = f.picks.length + 2;
  const names = f.picks.map((p) => p.symbol).join(' · ');
  const blurb = f.picks.some((p) => p.kind === 'mover') ? 'Setups with levels, then names on the move.' : 'Each with an entry order, stop and target.';
  const posts: ThreadPost[] = [{
    text: fit(`Daily Five · ${longDate(f.forDate)}`, c.headline, `${names}\n\n${blurb} 1/${total} 🧵`),
    media: CARD_FILE,
  }];
  f.picks.forEach((p, i) => {
    const take = c.picks[i]?.take ?? '';
    const head = p.kind === 'setup'
      ? `${i + 2}/ $${p.symbol} · ${pickLabel(p)}\n${planLine(p)}`
      : `${i + 2}/ $${p.symbol} · ${pickLabel(p)}${eventsLine(p, 2) ? `\n${eventsLine(p, 2)}` : ''}`;
    posts.push({ text: fit(head, take, p.held ? `Disclosure: I hold $${p.symbol}.` : ''), media: chartFile(p) });
  });
  const held = f.picks.filter((p) => p.held).map((p) => `$${p.symbol}`);
  posts.push({
    text: `${total}/${total} ${DISCLAIMER}${held.length ? ` I hold positions in ${held.join(', ')}.` : ''} Charts: daily/weekly/monthly as labeled, data through the ${longDate(f.date)} close.`,
    media: null,
  });
  return posts;
}
