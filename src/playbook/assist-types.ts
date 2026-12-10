/**
 * Playbook Phase 4 (C6): the entry's AI assist and its similar past entries,
 * as POST /api/playbook/entries/:uid/assist and GET …/similar return them.
 * FROZEN by the Phase 4 contract; frontend/src/components/playbook/statsTypes.ts
 * mirrors it. The assist drafts Trade Management only; nothing it returns is
 * stored on the entry.
 */
import type { Grade } from './types';

export interface SimilarEntry {
  uid: string;
  title: string;
  session_date: string | null;
  symbol: string | null;
  setup_name: string | null;
  grade: Grade | null;
  net_pnl: number | null;
  r: number | null;
  score: number;
  /** What matched: 'same setup', 'same ticker', 'tag "respected stop"', 'same timeframe', 'same direction', 'same regime'. */
  why: string[];
}

export interface AssistOutcome {
  /** A draft came back. Nothing is stored on the entry either way: the trader inserts it. */
  drafted: boolean;
  /** Why not: 'No ANTHROPIC_API_KEY: nothing was sent.', a cap, a refusal, a failure; null when drafted. */
  reason: string | null;
  model: string | null;
  cost_usd: number | null;
}

export interface AssistResponse {
  /** Trade Management only, markdown; null when not drafted. */
  draft: { trade_management: string } | null;
  similar: SimilarEntry[];
  outcome: AssistOutcome;
}
