/**
 * Full workup — the on-demand deep dive for the best ideas. Three stages:
 *
 *   1. Catalyst research: Claude + web search (news, earnings date, analyst
 *      actions, bear case) — one web-search call, raw HTTP like the rest.
 *   2. AI hedge fund signals (optional): runs the ticker through the vendored
 *      ai-hedge-fund sidecar's analysts if the Docker service is up.
 *   3. Synthesis: one publication-ready longform memo + refreshed X thread,
 *      technical numbers authoritative from the scan, news only from stage 1.
 *
 * Each stage degrades gracefully — a dead sidecar or failed search shrinks
 * the memo instead of failing the workup.
 */
import { getHit, parseHitPlans, saveWorkup, HitRow } from '../db/ideas';
import { analyze, listAgents, ping, AnalystSignal, HedgeFundResult } from '../services/hedgeFund';
import { callClaude, emptyUsage, extractSection, haveApiKey, parseJsonLoose, CallUsage, MODEL_WORKUP } from './anthropic';
import { writeWorkupFile } from './scanner';
import { TradeLevels } from './types';

/** Preferred sidecar analysts, first-listed wins; intersected with what the
 *  sidecar actually exposes so key drift can't break the workup. */
const PREFERRED_ANALYSTS = [
  'technical_analyst', 'technicals',
  'fundamentals_analyst', 'fundamentals',
  'sentiment_analyst', 'sentiment',
  'valuation_analyst', 'valuation',
  'stanley_druckenmiller',
  'warren_buffett',
];
const MAX_ANALYSTS = 4;
const SIDECAR_TIMEOUT_MS = 300_000;

interface CatalystResearch {
  company_name?: string;
  next_earnings_date?: string | null;
  recent_news?: Array<{ date: string; headline: string; source_url: string; why_it_matters: string }>;
  analyst_actions?: Array<{ date: string; firm: string; action: string; source_url?: string }>;
  upcoming_catalysts?: string[];
  bear_case?: string[];
  error?: string;
}

interface AgentSignalSummary {
  decision?: { action: string; confidence: number; reasoning: string };
  signals?: Record<string, { signal: string; confidence: number }>;
  analysts_used?: string[];
  error?: string;
}

export interface WorkupResult {
  workupMd: string;
  usage: CallUsage;
  catalysts: CatalystResearch | null;
  agents: AgentSignalSummary | null;
  file: string;
}

function catalystPrompt(ticker: string, scanDate: string): string {
  return `Research the US-listed stock $${ticker} as of ${scanDate}. Use web search to find:
1. The next scheduled earnings report date (or last reported, if none scheduled)
2. Notable news from the last 2 weeks (with dates and source URLs)
3. Analyst rating/price-target actions from the last 4 weeks
4. Upcoming catalysts (product launches, investor days, macro prints that matter for this name)
5. A 2-3 point bear case

Respond with ONLY a JSON object, no prose:
{"company_name": "...", "next_earnings_date": "YYYY-MM-DD or null", "recent_news": [{"date": "...", "headline": "...", "source_url": "...", "why_it_matters": "..."}], "analyst_actions": [{"date": "...", "firm": "...", "action": "...", "source_url": "..."}], "upcoming_catalysts": ["..."], "bear_case": ["..."]}
Only include items you actually found via search — empty arrays are fine.`;
}

/** Compress the sidecar result to what the synthesis prompt needs. */
function summarizeAgents(res: HedgeFundResult, ticker: string, analysts: string[]): AgentSignalSummary {
  const signals: Record<string, { signal: string; confidence: number }> = {};
  for (const [agent, byTicker] of Object.entries(res.analyst_signals ?? {})) {
    const s = byTicker?.[ticker] as AnalystSignal | undefined;
    if (s && typeof (s as AnalystSignal).signal === 'string') {
      signals[agent.replace(/_agent$/, '')] = { signal: s.signal, confidence: s.confidence };
    }
  }
  const d = res.decisions?.[ticker];
  return {
    decision: d ? { action: d.action, confidence: d.confidence, reasoning: String(d.reasoning).slice(0, 500) } : undefined,
    signals,
    analysts_used: analysts,
  };
}

async function runAgents(ticker: string): Promise<AgentSignalSummary | null> {
  try {
    if (!(await ping())) return null; // sidecar not running — skip silently
    const available = new Set((await listAgents()).map((a) => a.key));
    const analysts: string[] = [];
    for (const key of PREFERRED_ANALYSTS) {
      if (available.has(key) && analysts.length < MAX_ANALYSTS) analysts.push(key);
    }
    if (analysts.length === 0) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SIDECAR_TIMEOUT_MS);
    try {
      const res = await analyze({ tickers: [ticker], selectedAnalysts: analysts, signal: controller.signal });
      return summarizeAgents(res, ticker, analysts);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return { error: (e as Error).message.slice(0, 200) };
  }
}

function planLine(l: TradeLevels | null): string {
  if (!l || (l.entry === null && l.stop === null && l.target === null)) return 'none';
  return `entry ${l.entry ?? 'n/a'}, stop ${l.stop ?? 'n/a'}, target ${l.target ?? 'n/a'}, R:R ${l.riskReward ?? 'n/a'}`;
}

function synthesisPrompt(row: HitRow, catalysts: CatalystResearch | null, agents: AgentSignalSummary | null): string {
  const parsed = parseHitPlans(row.stats_json);
  const statsBlock = Object.entries(parsed.stats)
    .map(([k, v]) => `- ${k}: ${v ?? 'n/a'}`)
    .join('\n');
  const l = parsed.levels;

  return `You are an experienced swing trader writing a deep-dive idea memo for your Substack and X audience. Combine the technical scan, catalyst research, and AI analyst signals below into one publication-ready piece.

[TECHNICAL SCAN — these numbers are authoritative; data as of the ${row.scan_date} close]
Ticker: $${row.ticker}
Setup: ${row.setup_name} (ranking score ${row.score}/100)
${statsBlock}
Trade plan: ${planLine(l)}${parsed.levelsConfirm ? `\nConfirmation entry (stop order past the retest bar): ${planLine(parsed.levelsConfirm)}` : ''}

[CATALYST RESEARCH — from web search; when you use an item, cite its source URL inline as a markdown link]
${catalysts ? JSON.stringify(catalysts, null, 2) : 'unavailable — skip the news section'}

[AI HEDGE FUND ANALYST SIGNALS — model opinions, not facts; attribute them as such]
${agents && !agents.error ? JSON.stringify(agents, null, 2) : 'not run — skip this section'}

Produce exactly two deliverables with these delimiters:

<<<MEMO>>>
(the longform memo)
<<<END MEMO>>>

<<<THREAD>>>
(the X thread)
<<<END THREAD>>>

Memo requirements:
- 500–800 words of markdown
- '# ' title: $${row.ticker} plus a sharp hook
- Sections: "### TL;DR" (3 bullets), "### The Setup" (the technicals), "### The Story" (news/catalysts with dates and inline source links — only if research is available), "### What the Models Say" (only if signals are present: where they agree and disagree with the chart), "### Trade Plan", "### What Kills It"
- Professional buy-side voice: direct, concrete, zero hype
- Close with exactly: *Not investment advice. Do your own research.*

Thread requirements:
- 4 to 6 posts, each ≤270 characters, separated by a line containing only ---
- Post 1: $${row.ticker} cashtag + thesis. Final post: risk + "Not investment advice."
- No emojis, no hashtags beyond the cashtag

Hard rules: prices and levels ONLY from the technical scan block. News, dates, and analyst actions ONLY from the catalyst research block, with sources. Model signals only from the signals block. Never invent facts. Skip sections whose inputs are unavailable.`;
}

/** Run the full workup for a hit and persist it. */
export async function runFullWorkup(hitId: number): Promise<WorkupResult> {
  const row = getHit(hitId);
  if (!row) throw new Error(`hit ${hitId} not found`);
  if (!haveApiKey()) throw new Error('ANTHROPIC_API_KEY not configured — full workup needs the API');

  const usage = emptyUsage();

  // Stage 1 + 2 in parallel: web research and sidecar agents are independent.
  const [catalysts, agents] = await Promise.all([
    (async (): Promise<CatalystResearch | null> => {
      try {
        const raw = await callClaude({
          prompt: catalystPrompt(row.ticker, row.scan_date),
          model: MODEL_WORKUP,
          maxTokens: 8000,
          webSearch: { maxUses: 5 },
          usage,
          timeoutMs: 240_000,
        });
        return parseJsonLoose<CatalystResearch>(raw);
      } catch (e) {
        return { error: (e as Error).message.slice(0, 200) };
      }
    })(),
    runAgents(row.ticker),
  ]);

  // Stage 3: synthesis.
  const raw = await callClaude({
    prompt: synthesisPrompt(row, catalysts, agents),
    model: MODEL_WORKUP,
    maxTokens: 12000,
    usage,
    timeoutMs: 240_000,
  });
  const memoMd = extractSection(raw, 'MEMO') ?? raw.trim();
  const threadMd = extractSection(raw, 'THREAD');
  const workupMd = threadMd ? `${memoMd}\n\n---\n\n## X Thread\n\n${threadMd}` : memoMd;

  const workupJson = JSON.stringify({
    catalysts,
    agents,
    usage,
    model: MODEL_WORKUP,
    generated_at: new Date().toISOString(),
  });
  saveWorkup(hitId, workupMd, workupJson);

  const fresh = getHit(hitId)!;
  const file = writeWorkupFile(fresh);
  return { workupMd, usage, catalysts, agents, file };
}
