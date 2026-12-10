/**
 * Alert engine — the dashboard's only "interrupt" path. Rules evaluate a
 * fresh DashboardSnapshot (called from the WS push loop) and other modules
 * call emitAlert() directly (shadow bracket fills, etc.). Every alert is:
 *   1. persisted to `alerts` (deduped by key, so a breached cap fires once/day),
 *   2. broadcast to dashboard clients as a typed WS message {type:'alert'},
 *   3. POSTed to ALERT_WEBHOOK_URL if configured (ntfy / Pushover-style relay),
 *      limited to the kinds in ALERT_WEBHOOK_KINDS when that's set.
 */
import { getDb } from '../db/schema';
import { getSetting } from '../db/settings';
import type { DashboardSnapshot } from '../brokers/types';
import { broadcastMessage } from '../server/ws';
import { etToday } from '../util/market-hours';
import { computeHeat, type HeatData } from '../risk/heat';

export type AlertSeverity = 'info' | 'warn' | 'critical';

export interface AlertRow {
  id: number;
  kind: string;
  dedupe_key: string | null;
  severity: AlertSeverity;
  title: string;
  body: string | null;
  created_at: string;
  acknowledged_at: string | null;
}

const WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL ?? '';
/**
 * Alert kinds relayed to the webhook (ALERT_WEBHOOK_KINDS, comma-separated);
 * empty = every kind. The rest stay in-app. Test alerts always go through.
 */
const WEBHOOK_KINDS = new Set((process.env.ALERT_WEBHOOK_KINDS ?? '').split(',').map((k) => k.trim()).filter(Boolean));

export function relaysToWebhook(kind: string, kinds: Set<string> = WEBHOOK_KINDS): boolean {
  return kinds.size === 0 || kind === 'test' || kinds.has(kind);
}

/** Delivery options that ride along to the webhook but are not stored. */
export interface AlertDelivery {
  /** ntfy Click action: opening the notification goes here. */
  url?: string;
  /** ntfy Tags (emoji short codes); the default is a rising chart. */
  tags?: string;
  /** false keeps the alert in-app (DB row + WS toast) without relaying it, whatever the kind. */
  relay?: boolean;
}

/** Raise an alert. Returns the stored row, or null if the dedupe key already fired. */
export function emitAlert(input: {
  kind: string;
  title: string;
  body?: string;
  severity?: AlertSeverity;
  dedupeKey?: string;
} & AlertDelivery): AlertRow | null {
  const db = getDb();
  const severity = input.severity ?? 'warn';
  if (input.dedupeKey) {
    const exists = db.prepare('SELECT 1 FROM alerts WHERE dedupe_key = ?').get(input.dedupeKey);
    if (exists) return null;
  }
  const info = db.prepare(`
    INSERT INTO alerts (kind, dedupe_key, severity, title, body) VALUES (?, ?, ?, ?, ?)
  `).run(input.kind, input.dedupeKey ?? null, severity, input.title, input.body ?? null);
  const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(info.lastInsertRowid) as AlertRow;

  console.log(`[alert] ${severity.toUpperCase()} ${input.kind}: ${input.title}`);
  broadcastMessage({ type: 'alert', alert: row });
  void pushWebhook(row, { url: input.url, tags: input.tags, relay: input.relay });
  return row;
}

/**
 * A header value safe to send. HTTP headers are Latin-1 at best: fetch throws
 * on any character above U+00FF (`—`, `≥`) before sending, and ntfy stores
 * Latin-1 bytes like `·` as U+FFFD. ntfy decodes RFC 2047 encoded words, so
 * anything outside printable ASCII goes as one UTF-8 base64 word.
 */
export function headerValue(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/** The relay request for an alert; exported so the headers can be tested without a network. */
export function webhookRequest(row: AlertRow, delivery: AlertDelivery = {}, url = WEBHOOK_URL): { url: string; init: RequestInit } | null {
  if (delivery.relay === false || !url || !relaysToWebhook(row.kind)) return null;
  // ntfy accepts a plain-text body with Title/Priority headers; anything
  // else gets the JSON payload. Both are sent so either relay style works.
  const isNtfy = /ntfy/i.test(url);
  if (isNtfy) {
    const headers: Record<string, string> = {
      'Title': headerValue(row.title),
      'Priority': row.severity === 'critical' ? '5' : row.severity === 'warn' ? '4' : '3',
      'Tags': delivery.tags ?? 'chart_with_upwards_trend',
    };
    if (delivery.url) headers['Click'] = delivery.url;
    return { url, init: { method: 'POST', headers, body: row.body ?? row.title } };
  }
  return {
    url,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: row.title, body: row.body, severity: row.severity, kind: row.kind, url: delivery.url ?? null }),
    },
  };
}

/** The last relay failure, for /api/alerts/relay; null once a push succeeds. */
let lastRelayError: { at: string; kind: string; title: string; error: string } | null = null;
let lastRelayOk: string | null = null;

export function relayStatus(): { configured: boolean; kinds: string[]; lastOk: string | null; lastError: typeof lastRelayError } {
  return { configured: !!WEBHOOK_URL, kinds: [...WEBHOOK_KINDS], lastOk: lastRelayOk, lastError: lastRelayError };
}

async function pushWebhook(row: AlertRow, delivery: AlertDelivery = {}): Promise<void> {
  const req = webhookRequest(row, delivery);
  if (!req) return;
  let error: string | null = null;
  try {
    const res = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(15_000) });
    // A rejection (quota, bad header, oversized body) used to vanish: the
    // response was never read. Say so, with the relay's own reason.
    if (!res.ok) error = `HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim();
  } catch (err) {
    error = String(err);
  }
  if (error) {
    lastRelayError = { at: new Date().toISOString(), kind: row.kind, title: row.title, error };
    console.warn(`[alert] webhook push failed for ${row.kind} "${row.title}": ${error}`);
  } else {
    lastRelayOk = new Date().toISOString();
    lastRelayError = null;
  }
}

export function listAlerts(limit = 50, unackedOnly = false): AlertRow[] {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM alerts ${unackedOnly ? 'WHERE acknowledged_at IS NULL' : ''}
    ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(limit) as AlertRow[];
}

export function acknowledgeAlert(id: number): boolean {
  const db = getDb();
  return db.prepare(`UPDATE alerts SET acknowledged_at = datetime('now') WHERE id = ? AND acknowledged_at IS NULL`).run(id).changes > 0;
}

export function acknowledgeAll(): number {
  const db = getDb();
  return db.prepare(`UPDATE alerts SET acknowledged_at = datetime('now') WHERE acknowledged_at IS NULL`).run().changes;
}

// ── Snapshot rules ──

const fmt = (n: number) => (n < 0 ? '-' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-US');

/**
 * Rules that read the live snapshot. Each is idempotent via dedupe keys keyed
 * on the ET date, so a breach raises once per session and a fresh session
 * re-arms it automatically.
 */
export function evaluateSnapshotAlerts(snapshot: DashboardSnapshot): void {
  const today = etToday();

  // Daytrade loss cap: the largest measured leak in this book is sub-1-day
  // equity round trips. When today's intraday realized loss reaches the cap,
  // say so loudly — the tile turns red and the phone buzzes.
  const cap = getSetting('daytradeLossCap');
  const dt = snapshot.daytrade;
  if (cap != null && cap > 0 && dt && dt.pnl <= -cap) {
    emitAlert({
      kind: 'daytrade-loss-cap',
      severity: 'critical',
      dedupeKey: `daytrade-loss-cap:${today}`,
      title: `Daytrade loss cap hit: ${fmt(dt.pnl)}`,
      body: `${dt.tradeCount} intraday round trips today. Cap is ${fmt(cap)}. Stop day-trading for the session.`,
    });
  } else if (cap != null && cap > 0 && dt && dt.pnl <= -cap * 0.75) {
    emitAlert({
      kind: 'daytrade-loss-warn',
      severity: 'warn',
      dedupeKey: `daytrade-loss-warn:${today}`,
      title: `Daytrade losses at 75% of cap: ${fmt(dt.pnl)}`,
      body: `Cap is ${fmt(cap)}. One more average loser breaches it.`,
    });
  }

  // The daily (whole-book) stop lives in src/discipline/monitor.ts: it runs
  // whether or not a window is open, and measures only accounts that are
  // reporting — here a logged-out Schwab read as a −$120k day.
}

// ── Heat rules (async: needs broker working orders) ──

let lastHeatEval = 0;

type HeatHook = (heat: HeatData, now: Date) => void;
const heatHooks = new Set<HeatHook>();

/**
 * Run `hook` after each heat pass (at most once a minute, the throttle below),
 * with the heat it computed: the Playbook records the first stop it sees on
 * each open leg (src/playbook/observed-stops.ts). Returns an unsubscribe.
 */
export function onHeatComputed(hook: HeatHook): () => void {
  heatHooks.add(hook);
  return () => { heatHooks.delete(hook); };
}

/**
 * Limit checks on open risk. Throttled to once a minute — the snapshot loop
 * runs every 2s and the working-orders fetch is a real API call. Each breach
 * fires once per ET day per subject.
 */
export async function evaluateHeatAlerts(snapshot: DashboardSnapshot): Promise<void> {
  const now = Date.now();
  if (now - lastHeatEval < 60_000) return;
  lastHeatEval = now;
  const today = etToday();
  const heat = await computeHeat(snapshot);
  const at = new Date();
  for (const hook of heatHooks) {
    try { hook(heat, at); } catch (err) { console.warn('[alerts] heat hook failed:', String(err)); }
  }

  for (const b of heat.breaches) {
    const subject = b.symbol ?? 'portfolio';
    const pct = (v: number) => `${v.toFixed(2)}%`;
    switch (b.kind) {
      case 'open-risk':
        emitAlert({
          kind: 'open-risk-limit', severity: 'critical', dedupeKey: `open-risk-limit:${today}`,
          title: `Open risk ${pct(b.value)} of NAV — limit ${pct(b.limit)}`,
          body: `${fmt(heat.totals.openRisk)} at risk if every stop is hit. Trim or tighten before adding.`,
        });
        break;
      case 'single-name':
        emitAlert({
          kind: 'single-name-limit', severity: 'warn', dedupeKey: `single-name-limit:${subject}:${today}`,
          title: `${subject} is ${b.value.toFixed(1)}% of NAV — limit ${b.limit}%`,
          body: 'Concentration limit breached. Top-5 names produced more than 100% of this year\'s P&L; the flip side is that one of them can take it back.',
        });
        break;
      case 'unstopped-count':
        emitAlert({
          kind: 'unstopped-limit', severity: 'warn', dedupeKey: `unstopped-limit:${today}`,
          title: `${b.value} positions have no stop (limit ${b.limit})`,
          body: `${fmt(heat.totals.unstoppedExposure)} of exposure has no defined exit. Set a plan stop on each row in All Positions.`,
        });
        break;
      case 'position-risk':
        emitAlert({
          kind: 'position-risk-limit', severity: 'warn', dedupeKey: `position-risk-limit:${subject}:${today}`,
          title: `${subject} risks ${pct(b.value)} of NAV to its stop — limit ${pct(b.limit)}`,
          body: 'Either the stop is too wide or the size is too big for the risk budget.',
        });
        break;
      default:
        break;
    }
  }
}
