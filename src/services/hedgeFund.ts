/**
 * Thin typed client over the ai-hedge-fund sidecar FastAPI (default :8001).
 * Handles request construction (including the React-Flow-style graph) and SSE parsing.
 */
import { env } from '../config/env';

// ── SSE event types from upstream app/backend/models/events.py ──

export type SsePingEvent = { type: 'ping'; timestamp?: string };
export type SseStartEvent = { type: 'start'; timestamp?: string };
export type SseProgressEvent = {
  type: 'progress';
  agent: string;
  ticker?: string | null;
  status: string;
  analysis?: string | null;
  timestamp?: string;
};
export type SseErrorEvent = { type: 'error'; message: string; timestamp?: string };
export type SseCompleteEvent = { type: 'complete'; data: HedgeFundResult; timestamp?: string };
export type SseEvent = SsePingEvent | SseStartEvent | SseProgressEvent | SseErrorEvent | SseCompleteEvent;

// ── Final result shape ──

export type Ticker = string;
export type AgentId = string;
export type Signal = 'bullish' | 'bearish' | 'neutral';
export type Action = 'buy' | 'sell' | 'short' | 'cover' | 'hold';

export interface AnalystSignal {
  signal: Signal;
  confidence: number;
  reasoning: string | object;
}

export interface RiskManagerOutput {
  remaining_position_limit: number;
  current_price: number;
  volatility_metrics?: {
    daily: number;
    annualized: number;
    percentile: number;
    data_points: number;
  };
  correlation_metrics?: {
    avg_correlation: number;
    max_correlation: number;
    top_correlated: string[];
  };
  reasoning: string;
}

export interface PortfolioDecision {
  action: Action;
  quantity: number;
  confidence: number;
  reasoning: string;
}

export interface HedgeFundResult {
  decisions: Record<Ticker, PortfolioDecision>;
  analyst_signals: Record<AgentId, Record<Ticker, AnalystSignal | RiskManagerOutput>>;
  current_prices?: Record<Ticker, number>;
}

// ── Request shapes ──

export type ModelProvider =
  | 'OpenAI' | 'Anthropic' | 'Groq' | 'DeepSeek' | 'Google'
  | 'xAI' | 'Ollama' | 'Azure' | 'OpenRouter' | 'Mistral'
  | 'Moonshot' | 'GigaChat' | 'Meta' | 'Alibaba';

export interface GraphNode {
  id: string;
  type?: string;
  data?: Record<string, unknown>;
  position?: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type?: string;
  data?: Record<string, unknown>;
}

export interface AnalyzeInput {
  tickers: string[];
  startDate?: string;
  endDate?: string;
  selectedAnalysts: string[];   // e.g. ['warren_buffett', 'charlie_munger', 'fundamentals_analyst']
  modelName?: string;
  modelProvider?: ModelProvider;
  initialCash?: number;
  marginRequirement?: number;
  portfolioPositions?: Array<{ ticker: string; quantity: number; trade_price: number }>;
  apiKeys?: Record<string, string>;
  onEvent?: (event: SseEvent) => void;
  signal?: AbortSignal;
}

export interface BacktestInput extends AnalyzeInput {
  startDate: string;   // required for backtest
  endDate: string;
  initialCapital?: number;
}

export interface AgentDescriptor {
  key: string;
  display_name: string;
  description: string;
  investing_style: string;
  order: number;
}

export interface LanguageModel {
  display_name: string;
  model_name: string;
  provider: string;
}

export interface FlowSummary {
  id: number;
  name: string;
  description: string | null;
  is_template: boolean;
  tags: string[] | null;
  created_at: string;
  updated_at: string | null;
}

export interface Flow extends FlowSummary {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  viewport: Record<string, unknown> | null;
  data: Record<string, unknown> | null;
}

// ── SSE parser ──

const SSE_DECODER = new TextDecoder('utf-8');

/**
 * Parse a Response body as an SSE event stream and dispatch each parsed event.
 * The upstream emits events as: `event: <type>\ndata: <json>\n\n`.
 */
async function consumeSseStream(
  response: Response,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal,
): Promise<HedgeFundResult> {
  if (!response.body) throw new Error('Streaming not supported by environment');
  const reader = response.body.getReader();
  let buffer = '';
  let finalResult: HedgeFundResult | null = null;
  let streamError: string | null = null;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        throw new DOMException('Aborted', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += SSE_DECODER.decode(value, { stream: true });

      // SSE events are separated by blank lines (\n\n or \r\n\r\n)
      let idx: number;
      while (true) {
        const a = buffer.indexOf('\n\n');
        const b = buffer.indexOf('\r\n\r\n');
        idx = a < 0 ? b : (b < 0 ? a : Math.min(a, b));
        if (idx < 0) break;
        const sep = idx === b ? 4 : 2;
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + sep);
        const parsed = parseSseChunk(rawEvent);
        if (!parsed) continue;
        onEvent(parsed);
        if (parsed.type === 'complete') finalResult = parsed.data;
        if (parsed.type === 'error') streamError = parsed.message;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  if (streamError) throw new Error(streamError);
  if (!finalResult) throw new Error('SSE stream ended without complete event');
  return finalResult;
}

function parseSseChunk(chunk: string): SseEvent | null {
  // Each chunk has lines like:
  //   event: progress
  //   data: {"...":"..."}
  // We don't need the event line because the JSON itself includes `type`.
  const lines = chunk.split('\n');
  let dataPayload = '';
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataPayload += line.slice(5).trimStart();
    }
  }
  if (!dataPayload) return null;
  try {
    return JSON.parse(dataPayload) as SseEvent;
  } catch {
    return null;
  }
}

// ── Graph builder for the simple "fan into portfolio_manager" topology ──

function shortId(): string {
  return Math.random().toString(36).slice(2, 8);
}

interface BuiltGraph { nodes: GraphNode[]; edges: GraphEdge[]; }

/**
 * Build the minimal React-Flow-style graph required by /hedge-fund/run:
 * every analyst -> portfolio_manager. Upstream's create_graph() will auto-insert
 * the risk_manager between analysts and the portfolio manager.
 */
export function buildSimpleGraph(selectedAnalysts: string[]): BuiltGraph {
  const pmId = `portfolio_manager_${shortId()}`;
  const nodes: GraphNode[] = [
    { id: pmId, type: 'portfolio_manager' },
    ...selectedAnalysts.map((a) => ({ id: `${a}_${shortId()}`, type: a })),
  ];
  const edges: GraphEdge[] = nodes
    .filter((n) => n.id !== pmId)
    .map((n) => ({ id: `edge_${n.id}_to_${pmId}`, source: n.id, target: pmId }));
  return { nodes, edges };
}

// ── HTTP helpers ──

function baseUrl(): string { return env.HEDGE_FUND_URL.replace(/\/$/, ''); }

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`);
  return (await res.json()) as T;
}

async function jsonRequest<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

// ── Public API ──

export async function ping(): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl()}/ping`);
    return res.ok;
  } catch {
    return false;
  }
}

export async function listAgents(): Promise<AgentDescriptor[]> {
  const res = await getJson<{ agents: AgentDescriptor[] }>('/hedge-fund/agents');
  return res.agents;
}

export async function listLanguageModels(): Promise<LanguageModel[]> {
  const res = await getJson<{ models: LanguageModel[] }>('/language-models/');
  return res.models ?? [];
}

interface ProvidersResponse {
  providers: Array<{ name: string; models: Array<{ display_name: string; model_name: string }> }>;
}

export async function listLanguageModelProviders(): Promise<string[]> {
  const res = await getJson<ProvidersResponse>('/language-models/providers');
  return (res.providers ?? []).map((p) => p.name);
}

export async function analyze(input: AnalyzeInput): Promise<HedgeFundResult> {
  const { nodes, edges } = buildSimpleGraph(input.selectedAnalysts);
  const body = {
    tickers: input.tickers,
    start_date: input.startDate ?? null,
    end_date: input.endDate ?? null,
    initial_cash: input.initialCash ?? 100_000,
    margin_requirement: input.marginRequirement ?? 0,
    portfolio_positions: input.portfolioPositions ?? null,
    graph_nodes: nodes,
    graph_edges: edges,
    model_name: input.modelName ?? 'gpt-4.1',
    model_provider: input.modelProvider ?? 'OpenAI',
    api_keys: input.apiKeys ?? null,
  };

  const res = await fetch(`${baseUrl()}/hedge-fund/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
    body: JSON.stringify(body),
    signal: input.signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  return consumeSseStream(res, input.onEvent ?? (() => {}), input.signal);
}

export async function backtest(input: BacktestInput): Promise<HedgeFundResult> {
  const { nodes, edges } = buildSimpleGraph(input.selectedAnalysts);
  const body = {
    tickers: input.tickers,
    start_date: input.startDate,
    end_date: input.endDate,
    initial_capital: input.initialCapital ?? 100_000,
    margin_requirement: input.marginRequirement ?? 0,
    portfolio_positions: input.portfolioPositions ?? null,
    graph_nodes: nodes,
    graph_edges: edges,
    model_name: input.modelName ?? 'gpt-4.1',
    model_provider: input.modelProvider ?? 'OpenAI',
    api_keys: input.apiKeys ?? null,
  };

  const res = await fetch(`${baseUrl()}/hedge-fund/backtest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
    body: JSON.stringify(body),
    signal: input.signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  return consumeSseStream(res, input.onEvent ?? (() => {}), input.signal);
}

// ── Flows CRUD ──

export async function listFlows(): Promise<FlowSummary[]> {
  return getJson<FlowSummary[]>('/flows/');
}

export async function getFlow(id: number): Promise<Flow> {
  return getJson<Flow>(`/flows/${id}`);
}

export async function createFlow(payload: {
  name: string; description?: string;
  nodes: GraphNode[]; edges: GraphEdge[];
  viewport?: Record<string, unknown>; data?: Record<string, unknown>;
  is_template?: boolean; tags?: string[];
}): Promise<Flow> {
  return jsonRequest<Flow>('POST', '/flows/', payload);
}

export async function updateFlow(id: number, patch: Partial<Flow>): Promise<Flow> {
  return jsonRequest<Flow>('PUT', `/flows/${id}`, patch);
}

export async function duplicateFlow(id: number, name?: string): Promise<Flow> {
  return jsonRequest<Flow>('POST', `/flows/${id}/duplicate`, name ? { name } : undefined);
}

export async function deleteFlow(id: number): Promise<{ deleted: boolean }> {
  return jsonRequest<{ deleted: boolean }>('DELETE', `/flows/${id}`);
}
