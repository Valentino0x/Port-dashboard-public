/**
 * Minimal Anthropic Messages API helper for the Idea Engine — same
 * axios-direct pattern as the rest of the repo (this project deliberately
 * carries no Anthropic SDK dependency). Memo prose and workup synthesis run
 * on Opus 5.5; swap the MODEL_* constants to trade quality for cost.
 */
import axios from 'axios';
import { env } from '../config/env';

// Model per stage — kept as constants so they're one-line swaps.
export const MODEL_MEMO = 'claude-opus-5-5';
export const MODEL_WORKUP = 'claude-opus-5-5';
/**
 * Opus 5.5 always thinks; effort is the only control (its API default is
 * medium, where Opus 4.8's was high). Set explicitly so a default change
 * upstream can't move it.
 */
const DEFAULT_EFFORT = 'medium';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
// Web search with dynamic filtering (Opus 5.5 supports it).
const WEB_SEARCH_TOOL_TYPE = 'web_search_20260209';
// Server-side refusal fallback: a safety-classifier decline is re-run on
// Anthropic's recommended fallback model inside the same call.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

// Per-1M-token pricing (USD) for cost estimation, plus per-search fee.
const PRICING: Record<string, { in: number; out: number }> = {
  'claude-opus-4-8': { in: 5, out: 25 },
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-opus-5': { in: 5, out: 25 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-4-5': { in: 1, out: 5 },
  // Prompts up to 100K tokens; the tweet feed's news extraction (small prompts) runs here.
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
};

/** Estimated USD for a token count on `model` (0 when the model isn't priced here). */
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const p = PRICING[model];
  return p ? (inputTokens / 1e6) * p.in + (outputTokens / 1e6) * p.out : 0;
}
const WEB_SEARCH_COST_USD = 0.01;

export interface CallUsage {
  input_tokens: number;
  output_tokens: number;
  web_searches: number;
  estimated_cost_usd: number;
}

export function emptyUsage(): CallUsage {
  return { input_tokens: 0, output_tokens: 0, web_searches: 0, estimated_cost_usd: 0 };
}

export function haveApiKey(): boolean {
  return Boolean(env.ANTHROPIC_API_KEY);
}

function accrueUsage(usage: CallUsage, model: string, apiUsage: unknown): void {
  const u = (apiUsage ?? {}) as {
    input_tokens?: number;
    output_tokens?: number;
    server_tool_use?: { web_search_requests?: number };
  };
  const inTok = u.input_tokens ?? 0;
  const outTok = u.output_tokens ?? 0;
  const searches = u.server_tool_use?.web_search_requests ?? 0;
  usage.input_tokens += inTok;
  usage.output_tokens += outTok;
  usage.web_searches += searches;
  const p = PRICING[model];
  if (p) usage.estimated_cost_usd += (inTok / 1e6) * p.in + (outTok / 1e6) * p.out;
  usage.estimated_cost_usd += searches * WEB_SEARCH_COST_USD;
}

/** Concatenate all text blocks from an Anthropic response content array. */
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: string; text: string } =>
      Boolean(b) && typeof b === 'object' &&
      (b as { type?: string }).type === 'text' &&
      typeof (b as { text?: string }).text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** Remove Anthropic web-search citation markup from model text. */
function stripCiteTags(s: string): string {
  return s.replace(/<\/?cite[^>]*>/gi, '');
}

export interface ClaudeCallOptions {
  prompt: string;
  model?: string;
  maxTokens?: number;
  /** Enable the server-side web search tool with a search cap. */
  webSearch?: { maxUses: number };
  /** How much the model thinks (default medium). Thinking counts toward maxTokens. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Optional accumulator — token/search usage is folded in. */
  usage?: CallUsage;
  timeoutMs?: number;
}

/**
 * One Messages API call; returns the concatenated text output. A safety
 * decline that the fallback model also declines, or a reply cut off before
 * any text, throws instead of returning an empty string.
 */
export async function callClaude(opts: ClaudeCallOptions): Promise<string> {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured');
  const model = opts.model ?? MODEL_MEMO;
  const body: Record<string, unknown> = {
    model,
    max_tokens: opts.maxTokens ?? 4000,
    thinking: { type: 'adaptive' },
    output_config: { effort: opts.effort ?? DEFAULT_EFFORT },
    fallbacks: 'default',
    messages: [{ role: 'user', content: opts.prompt }],
  };
  if (opts.webSearch) {
    body.tools = [{ type: WEB_SEARCH_TOOL_TYPE, name: 'web_search', max_uses: opts.webSearch.maxUses }];
  }

  let data: {
    content?: unknown;
    usage?: unknown;
    model?: string;
    stop_reason?: string;
    stop_details?: { category?: string | null } | null;
  };
  try {
    ({ data } = await axios.post(ANTHROPIC_URL, body, {
      headers: {
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': FALLBACK_BETA,
        'content-type': 'application/json',
      },
      timeout: opts.timeoutMs ?? 180_000,
    }));
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) {
      throw new Error(
        `Anthropic model "${model}" not found (404) — it may be retired. Update MODEL_MEMO/MODEL_WORKUP in src/ideas/anthropic.ts.`,
      );
    }
    throw err;
  }
  // After a fallback the reply comes from another model; price it as that one when known.
  const servedBy = data.model && PRICING[data.model] ? data.model : model;
  if (opts.usage) accrueUsage(opts.usage, servedBy, data.usage);
  if (data.stop_reason === 'refusal') {
    throw new Error(`Claude declined the request (${data.stop_details?.category ?? 'no category'})`);
  }
  const text = stripCiteTags(extractText(data.content));
  if (data.stop_reason === 'max_tokens' && !text.trim()) {
    throw new Error(`Claude ran out of tokens before writing (max_tokens ${body.max_tokens})`);
  }
  return text;
}

export interface ClaudeJsonOptions {
  prompt: string;
  system?: string;
  model: string;
  /** JSON Schema the reply must match (output_config.format, json_schema). */
  schema: Record<string, unknown>;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  maxTokens?: number;
  /**
   * Server-side refusal fallback: a safety-classifier decline is re-run on
   * Anthropic's recommended fallback model inside the same call
   * (`fallbacks: "default"`, beta server-side-fallback-2026-07-01).
   */
  fallback?: boolean;
  timeoutMs?: number;
}

export interface ClaudeJsonResult<T> {
  data: T | null;
  /** end_turn, max_tokens, refusal, … */
  stopReason: string | null;
  refusal: { category: string | null; explanation: string | null } | null;
  /** The model that produced the reply (differs from the request after a fallback). */
  model: string;
  usage: CallUsage;
}

/**
 * One structured-output Messages API call: the reply is constrained to
 * `schema` and parsed. Refusals and truncation come back as data: null with
 * the stop reason, never as a half-parsed object.
 */
export async function callClaudeJson<T>(opts: ClaudeJsonOptions): Promise<ClaudeJsonResult<T>> {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured');
  const body: Record<string, unknown> = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 16000,
    messages: [{ role: 'user', content: opts.prompt }],
    output_config: {
      ...(opts.effort ? { effort: opts.effort } : {}),
      format: { type: 'json_schema', schema: opts.schema },
    },
  };
  if (opts.system) body.system = opts.system;
  const headers: Record<string, string> = {
    'x-api-key': env.ANTHROPIC_API_KEY,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  };
  if (opts.fallback) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  const { data } = await axios.post<{
    content?: unknown;
    usage?: unknown;
    model?: string;
    stop_reason?: string;
    stop_details?: { category?: string | null; explanation?: string | null } | null;
  }>(ANTHROPIC_URL, body, { headers, timeout: opts.timeoutMs ?? 180_000 });

  const model = data.model ?? opts.model;
  const usage = emptyUsage();
  accrueUsage(usage, PRICING[model] ? model : opts.model, data.usage);
  const stopReason = data.stop_reason ?? null;
  if (stopReason === 'refusal') {
    return {
      data: null, stopReason, model, usage,
      refusal: { category: data.stop_details?.category ?? null, explanation: data.stop_details?.explanation ?? null },
    };
  }
  let parsed: T | null = null;
  if (stopReason !== 'max_tokens') {
    try { parsed = JSON.parse(extractText(data.content)) as T; } catch { parsed = null; }
  }
  return { data: parsed, stopReason, model, usage, refusal: null };
}

/** Extract the text between <<<NAME>>> and <<<END NAME>>> delimiters. */
export function extractSection(raw: string, name: string): string | null {
  const re = new RegExp(`<<<${name}>>>([\\s\\S]*?)<<<END ${name}>>>`);
  const m = raw.match(re);
  return m ? m[1].trim() : null;
}

/** Strip ```json fences / surrounding prose, then JSON.parse. */
export function parseJsonLoose<T>(raw: string): T {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  if (!s.startsWith('{')) {
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first !== -1 && last > first) s = s.slice(first, last + 1);
  }
  return JSON.parse(s) as T;
}
