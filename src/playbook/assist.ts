/**
 * Playbook Phase 4 (C6, D7): the entry's AI assist. One structured Claude
 * call drafts the Trade Management section from the linked trade's fills and
 * facts, and the setup's stop and target rules; nothing else from the entry
 * goes in (never its Trade Review, Intuition or Trade Idea). It writes
 * nothing to the entry: the draft comes back, and the trader inserts it (the
 * form's autosave then stores it as the trader's own edit). Similar past
 * entries come with it, free (similar.ts).
 *
 * Spend goes on the shared JACK caps (jack_llm_spend, purpose
 * 'playbook-assist'). No key, a cap or a refusal sends or keeps nothing and
 * says why; a timed-out call counts its estimate. Journaling only: nothing
 * here places, changes or cancels an order.
 */
import { env } from '../config/env';
import {
  callClaudeJson, estimateCostUsd, haveApiKey, type ClaudeJsonOptions, type ClaudeJsonResult,
} from '../ideas/anthropic';
import { capBlock, recordSpend } from '../jack/brief';
import { etWallOf } from '../util/et-wall';
import type { AssistResponse } from './assist-types';
import { getEntry } from './entries';
import { getSetup } from './setups';
import { similarEntries } from './similar';
import { fillTimelineMarkdown } from './trades';
import { getTrade } from './trades-data';
import { fmtPrice, type Trade } from './trade-types';
import { PlaybookError, type PlaybookEntry, type PlaybookSetup } from './types';

export const PLAYBOOK_AI_DEFAULT_MODEL = 'claude-sonnet-5-5';
export interface AssistReply { trade_management: string }

type CallFn = (o: ClaudeJsonOptions) => Promise<ClaudeJsonResult<AssistReply>>;

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['trade_management'], properties: {
    trade_management: { type: 'string', description: 'markdown, at most about 250 words' },
  },
};

const SYSTEM = "You write the Trade Management section of a trader's journal entry: what happened from the first entry to the last exit, in order (entries, adds, partial exits, the stop and where it sat), using only the fills and facts given. Plain past tense, short paragraphs or bullets. Never grade the trade, never give advice, never write about intuition, lessons or what to do next. Never invent a price, a time or an event. No order follows from this.";

/** Output allowance for the estimate (the JSON plus any thinking). */
const EST_OUTPUT_TOKENS = 1200;
const MAX_DRAFT = 6000;

const etTime = (iso: string | null) => (iso == null ? null : iso.includes('T') ? `${etWallOf(Date.parse(iso)).replace('T', ' ')} ET` : iso);

function money(n: number): string {
  const c = Math.round(n * 100) / 100;
  const s = `$${Math.abs(c).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return c < 0 ? `-${s}` : `+${s}`;
}

const STOP_SOURCES: Record<string, string> = {
  sip: "the morning's Stocks in Play stop", review: 'typed at review', observed: 'the first stop seen while open',
};

/** The prompt: the trade's facts, its fill timeline, the setup's stop and target rules, and the section as it stands. Exported for the test. */
export function assistPrompt(entry: PlaybookEntry, trade: Trade, setup: PlaybookSetup | null): string {
  const t = trade;
  const facts = [
    `- ${t.display} · ${t.account_tag} · ${t.direction} · ${t.timeframe}${t.leg_count > 1 ? ` · ${t.leg_count} legs` : ''}`,
    `- Opened ${etTime(t.opened_at)}; ${t.closed_at ? `closed ${etTime(t.closed_at)}` : 'still open'}`,
    t.leg_count === 1
      ? `- Largest position ${t.qty_max ?? '—'}; average entry ${t.avg_entry != null ? fmtPrice(t.avg_entry) : '—'}, average exit ${t.avg_exit != null ? fmtPrice(t.avg_exit) : '—'}`
      : '- Quantities and prices per leg: see the fills',
    `- Net ${money(t.net)} (fees in)${t.flags.includes('exercised') ? ', exercise not counted' : ''}`,
    `- R: ${t.r != null ? `${t.r < 0 ? '-' : '+'}${Math.abs(t.r).toFixed(2)}${t.r_provisional ? ' (provisional, open)' : ''}` : `none (${t.risk_note ?? 'no risk set'})`}`,
    `- Planned stop: ${t.planned_stop != null ? `${fmtPrice(t.planned_stop)} (${STOP_SOURCES[t.stop_source ?? ''] ?? t.stop_source})` : 'none recorded'}`,
  ];
  if (t.flags.length) facts.push(`- Flags: ${t.flags.join(', ')}`);
  const parts = ['The trade (computed from the broker fills):', ...facts, '', fillTimelineMarkdown(t)];
  if (setup) {
    parts.push('', `Setup: ${setup.name}`);
    if (setup.rules_stop) parts.push(`Stop rule: ${setup.rules_stop}`);
    if (setup.rules_target) parts.push(`Target rule: ${setup.rules_target}`);
  }
  if (entry.trade_management?.trim()) {
    parts.push('', 'The Trade Management section so far (extend it, not repeat it):', entry.trade_management.trim());
  }
  parts.push('', 'Write the Trade Management section from these fills and facts only.');
  return parts.join('\n');
}

const inflight = new Map<string, Promise<AssistResponse>>();

/**
 * Draft the entry's Trade Management. One call per entry at a time: a second
 * call while one runs gets the running one. 404 for an unknown entry, 409 for
 * one with no linked trade. Nothing is written but the spend row.
 */
export function assistEntry(
  uid: string,
  opts: { now?: Date; call?: CallFn; hasKey?: () => boolean } = {},
): Promise<AssistResponse> {
  const running = inflight.get(uid);
  if (running) return running;
  const p = runAssist(uid, opts).finally(() => inflight.delete(uid));
  inflight.set(uid, p);
  return p;
}

async function runAssist(uid: string, opts: { now?: Date; call?: CallFn; hasKey?: () => boolean }): Promise<AssistResponse> {
  const entry = getEntry(uid);
  if (!entry) throw new PlaybookError(404, 'entry not found');
  const trade = entry.trade_key && !entry.trade_missing ? getTrade(entry.trade_key) : null;
  if (!trade) throw new PlaybookError(409, 'link a trade to this entry first: the draft is written from its fills');
  const similar = similarEntries(uid);
  const none = (reason: string, model: string | null = null, cost: number | null = null): AssistResponse => {
    console.log(`[playbook] assist ${uid}: nothing drafted: ${reason}`);
    return { draft: null, similar, outcome: { drafted: false, reason, model, cost_usd: cost } };
  };

  if (!(opts.hasKey ?? haveApiKey)()) return none('No ANTHROPIC_API_KEY: nothing was sent.');
  const setup = trade.review?.setup_id != null ? getSetup(trade.review.setup_id) : null;
  const prompt = assistPrompt(entry, trade, setup);
  const model = env.PLAYBOOK_AI_MODEL.trim() || PLAYBOOK_AI_DEFAULT_MODEL;
  const estimate = estimateCostUsd(model, prompt.length / 3.5, EST_OUTPUT_TOKENS);
  const blocked = capBlock(estimate);
  if (blocked) return none(blocked);

  const call = opts.call ?? callClaudeJson<AssistReply>;
  let res: ClaudeJsonResult<AssistReply>;
  try {
    res = await call({ model, system: SYSTEM, prompt, schema: SCHEMA, maxTokens: 2000, fallback: true, timeoutMs: 60_000 });
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown };
    const msg = String(e?.message ?? err).slice(0, 160);
    // A timed-out request may still finish upstream and be billed: count the estimate against the caps.
    if (e?.code === 'ECONNABORTED' || /timeout/i.test(msg)) {
      try { recordSpend('playbook-assist', trade.ticker, model, 0, 0, estimate); } catch (spendErr) { console.warn('[playbook] assist spend not recorded:', String(spendErr)); }
      return none(`Claude call failed: ${msg} (timed out: the estimate was counted against the caps)`, model, estimate);
    }
    return none(`Claude call failed: ${msg}`, model);
  }
  const cost = res.usage.estimated_cost_usd;
  try {
    recordSpend('playbook-assist', trade.ticker, res.model, res.usage.input_tokens, res.usage.output_tokens, cost);
  } catch (err) {
    console.warn('[playbook] assist spend not recorded:', String(err));
  }
  if (!res.data) {
    return none(res.stopReason === 'refusal' ? `Claude declined (${res.refusal?.category ?? 'no category'})` : `no usable reply (${res.stopReason ?? 'no stop reason'})`, res.model, cost);
  }
  let text = typeof res.data.trade_management === 'string' ? res.data.trade_management.trim() : '';
  if (!text) return none('no usable reply (an empty draft)', res.model, cost);
  if (text.length > MAX_DRAFT) {
    const cut = text.slice(0, MAX_DRAFT);
    const nl = cut.lastIndexOf('\n');
    text = (nl > 0 ? cut.slice(0, nl) : cut).trimEnd();
  }
  console.log(`[playbook] assist ${uid}: drafted Trade Management (${res.model}, $${cost.toFixed(4)})`);
  return { draft: { trade_management: text }, similar, outcome: { drafted: true, reason: null, model: res.model, cost_usd: cost } };
}
