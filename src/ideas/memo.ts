/**
 * Technical memo generation — the cheap nightly pass. All numbers are
 * computed deterministically by the scanner; Claude only writes prose around
 * them and is hard-instructed not to invent figures, fundamentals, or news
 * (that's what the on-demand full workup is for). Falls back to a plain
 * template when no API key is configured or the call fails, so the nightly
 * scan never blocks on the API.
 */
import { callClaude, emptyUsage, extractSection, haveApiKey, CallUsage, MODEL_MEMO } from './anthropic';
import { getSetup } from './setups';
import { SetupHit } from './types';

export interface GeneratedMemo {
  memoMd: string;
  threadMd: string;
  model: string;
  usage?: CallUsage;
}

function statsLines(hit: SetupHit): string {
  return Object.entries(hit.stats)
    .map(([k, v]) => `- ${k}: ${v === null || v === undefined ? 'n/a' : v}`)
    .join('\n');
}

function levelsLines(hit: SetupHit): string {
  const { entry, stop, target, riskReward } = hit.levels;
  const unclear = hit.stats['direction ambiguous'];
  if (unclear) return `- No trade plan: the direction is ambiguous (${unclear}).`;
  // Weekly/monthly tags can also carry a confirmation entry off the daily
  // retest bar, alongside the band-edge limit or instead of it.
  const c = hit.levelsConfirm;
  const confirm = c && c.entry !== null && c.stop !== null && c.target !== null
    ? `- confirmation entry (stop order past the retest bar): ${c.entry}, stop ${c.stop}, target ${c.target}, risk/reward ${c.riskReward ?? 'n/a'}R`
    : null;
  if (stop === null && target === null) {
    if (entry !== null) {
      return `- No trigger yet — the actionable level is the band tag at ~${entry}. A trade plan forms when the tag prints.`;
    }
    if (!hit.setupKey.startsWith('ten-ema-tag-')) return '- No trigger yet.';
    // A weekly/monthly tag whose close is already past the band-edge plan's stop.
    return confirm
      ? `- No band-edge limit: the close is already past where its stop would sit.\n${confirm}`
      : '- No trade plan tonight: the close is past the band-edge stop and the daily bar is not back in the band, so there is no retest to confirm off.';
  }
  return [
    `- entry: ${entry ?? 'n/a'}`,
    `- stop: ${stop ?? 'n/a'}`,
    `- target: ${target ?? 'n/a'}`,
    `- risk/reward: ${riskReward ?? 'n/a'}R`,
    ...(confirm ? [confirm] : []),
  ].join('\n');
}

function buildMemoPrompt(hit: SetupHit, scanDate: string): string {
  const setup = getSetup(hit.setupKey);
  return `You are an experienced swing trader who publishes a nightly ideas letter on Substack and X. Write tonight's entry for this scan hit. All data is from the ${scanDate} daily close.

Ticker: $${hit.ticker}
Setup: ${hit.setupName}
How this setup works: ${setup?.description ?? ''}
Scanner ranking score: ${hit.score}/100

Scan statistics (the ONLY numbers you may use — computed from daily OHLCV):
${statsLines(hit)}

Scanner-suggested trade plan:
${levelsLines(hit)}

Produce exactly two deliverables with these delimiters:

<<<MEMO>>>
(the longform memo)
<<<END MEMO>>>

<<<THREAD>>>
(the X thread)
<<<END THREAD>>>

Memo requirements:
- 300–450 words of markdown
- Start with a '# ' title line: $${hit.ticker} plus a sharp one-line hook about the setup
- Sections with '###' headings: "The Setup" (what the scan found, in plain chart language a reader can verify), "The Numbers" (walk the stats — regime strength, liquidity, character of the move), "Trade Plan" (levels and management in R terms), "What Kills It" (invalidation and specific risks)
- Professional buy-side voice: direct, concrete, zero hype, no exclamation points
- Close with exactly this line: *Not investment advice. Do your own research.*

Thread requirements:
- 3 to 5 posts, each ≤270 characters, separated by a line containing only ---
- Post 1: $${hit.ticker} cashtag and the one-line thesis. Middle posts: the numbers and the plan. Final post: the risk plus "Not investment advice."
- No emojis, no hashtags beyond the cashtag

Hard rules: use ONLY the numbers provided above — never invent, estimate, or recall prices, fundamentals, earnings dates, or news. Skip any stat marked n/a. No catalyst speculation — this is a technicals-only memo.`;
}

/** Deterministic fallback — used when the API is unavailable. */
function templateMemo(hit: SetupHit, scanDate: string): GeneratedMemo {
  const rows = Object.entries(hit.stats)
    .map(([k, v]) => `| ${k} | ${v === null || v === undefined ? 'n/a' : v} |`)
    .join('\n');
  const memoMd = `# $${hit.ticker} — ${hit.setupName} (${scanDate})

*Score ${hit.score}/100 · template memo (LLM unavailable)*

### The Numbers

| Stat | Value |
|---|---|
${rows}

### Trade Plan

${levelsLines(hit)}

*Not investment advice. Do your own research.*`;

  const s = hit.stats;
  const threadMd = [
    `$${hit.ticker} hit tonight's scan: ${hit.setupName}. Score ${hit.score}/100.`,
    `Close ${s['close'] ?? 'n/a'}, 10 EMA ${s['10 EMA'] ?? 'n/a'}, streak ${s['streak (days since last touch)'] ?? 'n/a'} days, ADR ${s['ADR %'] ?? 'n/a'}%.`,
    `Plan: ${levelsLines(hit).replace(/\n?- /g, ' ').trim()} Not investment advice.`,
  ].join('\n---\n');

  return { memoMd, threadMd, model: 'template' };
}

/** Generate the nightly technical memo for one hit (LLM with template fallback). */
export async function generateTechnicalMemo(hit: SetupHit, scanDate: string): Promise<GeneratedMemo> {
  if (!haveApiKey()) {
    return { ...templateMemo(hit, scanDate), model: 'template (no ANTHROPIC_API_KEY)' };
  }
  try {
    const usage = emptyUsage();
    const raw = await callClaude({
      prompt: buildMemoPrompt(hit, scanDate),
      model: MODEL_MEMO,
      maxTokens: 8000,
      usage,
    });
    const memoMd = extractSection(raw, 'MEMO');
    const threadMd = extractSection(raw, 'THREAD');
    if (!memoMd || !threadMd) throw new Error('memo/thread sections missing from model output');
    return { memoMd, threadMd, model: MODEL_MEMO, usage };
  } catch (e) {
    // Fall back to the template but record why, so the dashboard's
    // "written by …" line surfaces a bad key or model id instead of
    // silently shipping template memos forever.
    const reason = axiosErrorSummary(e);
    console.error(`[ideas] memo generation failed for ${hit.ticker}: ${reason}`);
    return { ...templateMemo(hit, scanDate), model: `template (API failed: ${reason.slice(0, 80)})` };
  }
}

function axiosErrorSummary(e: unknown): string {
  const err = e as { response?: { status?: number; data?: { error?: { message?: string } } }; message?: string };
  if (err.response?.status) {
    return `HTTP ${err.response.status} ${err.response.data?.error?.message ?? ''}`.trim();
  }
  return err.message ?? String(e);
}
