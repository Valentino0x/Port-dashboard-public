/**
 * The checklist's AI-suggested bias (Playbook Phase 3, D7): one structured
 * Claude call over the session's own A–C auto readings, never the trader's
 * answers, so the user-vs-AI comparison stays independent. Spend goes on the
 * shared JACK caps (jack_llm_spend, purpose 'checklist-bias'). It writes only
 * the session's ai_* columns. Context for a person who decides; nothing here
 * places, changes or cancels an order.
 */
import { env } from '../config/env';
import { getDb } from '../db/schema';
import {
  callClaudeJson, estimateCostUsd, haveApiKey, type ClaudeJsonOptions, type ClaudeJsonResult,
} from '../ideas/anthropic';
import { capBlock, recordSpend } from '../jack/brief';
import { PlaybookError } from '../playbook/types';
import {
  broadcastChecklist, checklistNow, getSessionView, isCurrentSession, recordRun, sessionRow,
} from './sessions';
import { BIASES, isAutoError, type AiOutcome, type AutoReading, type Bias, type SessionView } from './types';

export const CHECKLIST_AI_DEFAULT_MODEL = 'claude-sonnet-5-5';
export interface AiBiasReply { bias: string; conviction: number; rationale: string[] }

type CallFn = (o: ClaudeJsonOptions) => Promise<ClaudeJsonResult<AiBiasReply>>;

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['bias', 'conviction', 'rationale'], properties: {
    bias: { type: 'string', enum: ['risk_on', 'neutral', 'risk_off'] },
    conviction: { type: 'integer', description: '1 = barely leaning … 5 = clear' },
    rationale: { type: 'array', items: { type: 'string' }, description: 'exactly three short reasons, each naming a reading given' },
  },
};

const SYSTEM = "You read a trader's pre-market checklist readings and suggest a market bias for the session: risk_on, neutral or risk_off, a conviction from 1 to 5, and exactly three short reasons that each cite one of the readings given. Use only the readings; never invent a number, a headline or an event. This is context for a person who decides; no order follows from it.";

/** Rough output allowance for the estimate (the JSON plus any thinking). */
const EST_OUTPUT_TOKENS = 900;

/**
 * Defaults for runAiBias's injected call and key check. Tests set them so a
 * job body (the 09:25 run) can't reach the network; null restores the real ones.
 */
let deps: { call: CallFn; hasKey: () => boolean } = { call: callClaudeJson<AiBiasReply>, hasKey: haveApiKey };
export function setAiBiasDepsForTests(d: { call?: CallFn; hasKey?: () => boolean } | null): void {
  deps = d ? { ...deps, ...d } : { call: callClaudeJson<AiBiasReply>, hasKey: haveApiKey };
}

interface PromptRow { section: string; label: string; auto_value_json: string | null }

/** The prompt from sections A–C's readings: labels, lines, basis and notes; never a value the trader typed. */
export function biasPrompt(sessionId: number): { prompt: string; rows: number } | null {
  const s = sessionRow(sessionId);
  if (!s) return null;
  const rows = getDb().prepare(`
    SELECT i.section, i.label, r.auto_value_json
    FROM checklist_responses r JOIN checklist_items i ON i.id = r.item_id
    WHERE r.session_id = ? AND i.section IN ('A', 'B', 'C') AND r.auto_value_json IS NOT NULL
    ORDER BY i.section, i.sort_order, i.id`).all(sessionId) as PromptRow[];
  const lines: string[] = [];
  for (const r of rows) {
    let a: AutoReading | null = null;
    try { a = JSON.parse(r.auto_value_json!) as AutoReading; } catch { a = null; }
    if (!a || isAutoError(a) || !Array.isArray(a.lines) || !a.lines.length) continue;
    const body = a.lines.map((l) => `${l.label} ${l.value}`).join('; ');
    const extra = [a.basis, a.stale ? 'stale' : '', ...(Array.isArray(a.notes) ? a.notes : [])].filter(Boolean).join('; ');
    lines.push(`- ${r.label}: ${body}${extra ? ` (${extra})` : ''}`);
  }
  if (!lines.length) return null;
  const when = s.kind === 'daily' ? `the session of ${s.session_date}` : `the week starting Monday ${s.session_date}`;
  const prompt = [
    `Pre-market checklist (${s.kind}) for ${when}.`,
    'Readings, each with what its numbers describe in brackets:',
    ...lines,
    '',
    'Suggest the bias for this session from these readings only.',
  ].join('\n');
  return { prompt, rows: lines.length };
}

const inflight = new Map<number, Promise<{ session: SessionView; outcome: AiOutcome }>>();

/**
 * Ask Claude for a suggested bias. One call per session at a time (a double
 * click or a click during the 09:25 auto run shares the running call). Today's
 * or this week's session only; a locked one is fine, since nothing here writes
 * a trader's field. Nothing is stored when no key, a cap, a refusal, a failed
 * call or an unusable reply stops it: `outcome.reason` says which.
 */
export function runAiBias(
  sessionId: number,
  opts: { now?: Date; call?: CallFn; hasKey?: () => boolean } = {},
): Promise<{ session: SessionView; outcome: AiOutcome }> {
  const running = inflight.get(sessionId);
  if (running) return running;
  const p = runOnce(sessionId, opts).finally(() => inflight.delete(sessionId));
  inflight.set(sessionId, p);
  return p;
}

async function runOnce(
  sessionId: number,
  opts: { now?: Date; call?: CallFn; hasKey?: () => boolean },
): Promise<{ session: SessionView; outcome: AiOutcome }> {
  const t0 = Date.now();
  const now = opts.now ?? checklistNow();
  const s = sessionRow(sessionId);
  if (!s) throw new PlaybookError(404, 'session not found');
  if (!isCurrentSession(s.kind, s.session_date, now)) throw new PlaybookError(409, 'past session');
  const done = (reason: string | null): { session: SessionView; outcome: AiOutcome } => {
    recordRun({ kind: s.kind, date: s.session_date, action: 'ai', by: 'ai-bias', at: new Date().toISOString(), ms: Date.now() - t0, errors: reason ? [reason] : [] });
    if (reason) console.log(`[checklist] ${s.kind} ${s.session_date} AI bias not stored: ${reason}`);
    return { session: getSessionView(sessionId, { now })!, outcome: { stored: reason == null, reason } };
  };

  if (!(opts.hasKey ?? deps.hasKey)()) return done('No ANTHROPIC_API_KEY: nothing was sent.');
  const built = biasPrompt(sessionId);
  if (!built) return done('no auto readings to read yet');
  const model = env.CHECKLIST_AI_MODEL.trim() || CHECKLIST_AI_DEFAULT_MODEL;
  const estimate = estimateCostUsd(model, (SYSTEM.length + built.prompt.length) / 3.5, EST_OUTPUT_TOKENS);
  const blocked = capBlock(estimate);
  if (blocked) return done(blocked);

  const call = opts.call ?? deps.call;
  let res: ClaudeJsonResult<AiBiasReply>;
  try {
    res = await call({ model, system: SYSTEM, prompt: built.prompt, schema: SCHEMA, maxTokens: 2000, fallback: true, timeoutMs: 60_000 });
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown };
    const msg = String(e?.message ?? err).slice(0, 160);
    // A timed-out request may still finish upstream and be billed: count the estimate against the caps.
    if (e?.code === 'ECONNABORTED' || /timeout/i.test(msg)) {
      try { recordSpend('checklist-bias', null, model, 0, 0, estimate); } catch (spendErr) { console.warn('[checklist] AI spend not recorded:', String(spendErr)); }
      return done(`Claude call failed: ${msg} (timed out: the estimate was counted against the caps)`);
    }
    return done(`Claude call failed: ${msg}`);
  }
  try {
    recordSpend('checklist-bias', null, res.model, res.usage.input_tokens, res.usage.output_tokens, res.usage.estimated_cost_usd);
  } catch (err) {
    console.warn('[checklist] AI spend not recorded:', String(err));
  }
  if (!res.data) {
    return done(res.stopReason === 'refusal' ? `Claude declined (${res.refusal?.category ?? 'no category'})` : `no usable reply (${res.stopReason ?? 'no stop reason'})`);
  }

  const d = res.data;
  if (typeof d.bias !== 'string' || !(BIASES as readonly string[]).includes(d.bias)) return done(`no usable reply (bias ${String(d.bias)})`);
  const conviction = Math.min(5, Math.max(1, Math.round(Number(d.conviction) || 1)));
  const rationale = (Array.isArray(d.rationale) ? d.rationale : [])
    .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    .slice(0, 3)
    .map((x) => x.trim().slice(0, 300));
  if (!rationale.length) return done('no usable reply (no reasons given)');

  // Stamped when the reply landed, not when the call started (up to 60 s earlier, more after the 09:25 read):
  // an edit made during the call must never look newer than the row that now holds the suggestion, and
  // updated_at never goes backwards (clients keep a session's fields from the copy with the newer stamp).
  const at = new Date(Math.max(checklistNow().getTime(), now.getTime())).toISOString();
  getDb().prepare(`
    UPDATE checklist_sessions SET ai_bias = ?, ai_conviction = ?, ai_rationale_json = ?, ai_model = ?, ai_at = ?, ai_cost_usd = ?,
                                  updated_at = MAX(updated_at, ?)
    WHERE id = ?`).run(d.bias as Bias, conviction, JSON.stringify(rationale), res.model, at, res.usage.estimated_cost_usd, at, sessionId);
  console.log(`[checklist] ${s.kind} ${s.session_date} AI bias ${d.bias} ${conviction}/5 (${res.model}, $${res.usage.estimated_cost_usd.toFixed(4)})`);
  broadcastChecklist(s, 'ai');
  return done(null);
}
