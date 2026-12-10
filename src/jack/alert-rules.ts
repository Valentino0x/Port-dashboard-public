/**
 * Formula alert rules: any screener formula over any JACK list, evaluated
 * after every quote poll while the market is open, delivered through the
 * dashboard's alert engine (toast, browser notification, ALERT_WEBHOOK_URL).
 *
 * Edge-triggered, deliberately: a rule fires when a symbol NEWLY starts
 * matching, not while it keeps matching. Enabling "rvol > 2" over the
 * universe would otherwise dump every current match on you at once. So:
 *  - a rule arms silently on its first evaluation — and again after an edit
 *    or a backend restart — recording what already matches;
 *  - after that, each symbol that joins the match set alerts, at most once
 *    per rule per day;
 *  - a burst is capped at MAX_PER_TICK alerts per rule per poll, with the
 *    rest rolled into one summary alert.
 * To see what matches right now, run the same formula in the screener.
 */
import { getDb } from '../db/schema';
import { emitAlert, AlertSeverity } from '../alerts/engine';
import { compileFormula } from './formula';
import { etClock, onQuotePoll, sessionPhase, setBackgroundDemand } from './quotes';
import { filterList, rowsFor } from './service';

const MAX_PER_TICK = 6;

export interface AlertRule {
  id: number;
  name: string;
  formula: string;
  list: string;
  severity: AlertSeverity;
  enabled: boolean;
  fireCount: number;
  lastFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RuleRow {
  id: number; name: string; formula: string; list: string; severity: string; enabled: number;
  fire_count: number; last_fired_at: string | null; created_at: string; updated_at: string;
}

const toRule = (r: RuleRow): AlertRule => ({
  id: r.id, name: r.name, formula: r.formula, list: r.list, severity: r.severity as AlertSeverity, enabled: r.enabled === 1,
  fireCount: r.fire_count, lastFiredAt: r.last_fired_at, createdAt: r.created_at, updatedAt: r.updated_at,
});

const LIST_RE = /^(tracked|positions|(list|screen|setup):[A-Za-z0-9_:\-.]{1,60})$/;

// ── Edge detection (pure) ────────────────────────────────────────────────────

export interface RuleState { version: string; matches: Set<string> }

/**
 * Given the previous state and this poll's matches: whether this is an
 * arming pass (no state, or the rule changed since), and which symbols
 * newly match.
 */
export function diffMatches(prev: RuleState | undefined, version: string, now: string[]): { arming: boolean; fresh: string[] } {
  if (!prev || prev.version !== version) return { arming: true, fresh: [] };
  return { arming: false, fresh: now.filter((s) => !prev.matches.has(s)) };
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

let enabledCount = 0;
const refreshEnabledCount = () => {
  enabledCount = (getDb().prepare('SELECT COUNT(*) AS n FROM jack_alert_rules WHERE enabled = 1').get() as { n: number }).n;
};

export function listRules(): AlertRule[] {
  return (getDb().prepare('SELECT * FROM jack_alert_rules ORDER BY id').all() as RuleRow[]).map(toRule);
}

function validate(input: { name?: string; formula?: string; list?: string; severity?: string }): string | null {
  if (input.name !== undefined && !input.name.trim()) return 'name is required';
  if (input.formula !== undefined) {
    const c = compileFormula(input.formula);
    if (!c.ok) return `formula: ${c.error} (at ${c.pos})`;
  }
  if (input.list !== undefined && !LIST_RE.test(input.list)) return 'list must be tracked, positions, list:…, screen:… or setup:…';
  if (input.severity !== undefined && !['info', 'warn', 'critical'].includes(input.severity)) return 'severity must be info, warn or critical';
  return null;
}

export function createRule(input: { name: string; formula: string; list?: string; severity?: string }): AlertRule {
  const list = input.list ?? 'tracked';
  const err = validate({ ...input, list });
  if (err) throw new RuleError(err);
  const id = Number(getDb().prepare('INSERT INTO jack_alert_rules (name, formula, list, severity) VALUES (?, ?, ?, ?)')
    .run(input.name.trim().slice(0, 80), input.formula.trim(), list, input.severity ?? 'warn').lastInsertRowid);
  refreshEnabledCount();
  return toRule(getDb().prepare('SELECT * FROM jack_alert_rules WHERE id = ?').get(id) as RuleRow);
}

export function updateRule(id: number, patch: { name?: string; formula?: string; list?: string; severity?: string; enabled?: boolean }): AlertRule {
  const err = validate(patch);
  if (err) throw new RuleError(err);
  const cur = getDb().prepare('SELECT * FROM jack_alert_rules WHERE id = ?').get(id) as RuleRow | undefined;
  if (!cur) throw new RuleError('no such rule');
  getDb().prepare(`
    UPDATE jack_alert_rules SET name = ?, formula = ?, list = ?, severity = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?
  `).run(
    patch.name?.trim().slice(0, 80) ?? cur.name, patch.formula?.trim() ?? cur.formula, patch.list ?? cur.list,
    patch.severity ?? cur.severity, patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0, id,
  );
  state.delete(id); // edited or toggled: re-arm on the next evaluation
  refreshEnabledCount();
  return toRule(getDb().prepare('SELECT * FROM jack_alert_rules WHERE id = ?').get(id) as RuleRow);
}

export function deleteRule(id: number): boolean {
  const ok = getDb().prepare('DELETE FROM jack_alert_rules WHERE id = ?').run(id).changes > 0;
  state.delete(id);
  refreshEnabledCount();
  return ok;
}

export class RuleError extends Error {}

// ── Evaluation ───────────────────────────────────────────────────────────────

const state = new Map<number, RuleState>();
const lastEval = new Map<number, { at: string; matches: number; error: string | null; armed: boolean }>();
let evaluating = false;

const fmtPct = (v: number | null) => (v === null ? '' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);

async function evaluateRule(rule: AlertRule, today: string): Promise<void> {
  const res = await filterList(rule.formula, rule.list);
  if (!res.ok) {
    lastEval.set(rule.id, { at: new Date().toISOString(), matches: 0, error: res.error, armed: false });
    return;
  }
  const { arming, fresh } = diffMatches(state.get(rule.id), rule.updatedAt, res.symbols);
  state.set(rule.id, { version: rule.updatedAt, matches: new Set(res.symbols) });
  lastEval.set(rule.id, { at: new Date().toISOString(), matches: res.symbols.length, error: null, armed: !arming });
  if (arming || fresh.length === 0) return;

  const rows = new Map((await rowsFor(rule.list)).map((r) => [r.symbol, r]));
  let raised = 0;
  const overflow: string[] = [];
  for (const sym of fresh) {
    if (raised >= MAX_PER_TICK) { overflow.push(sym); continue; }
    const r = rows.get(sym);
    const facts = r ? [r.last !== null ? `last ${r.last}` : '', fmtPct(r.chg1d), r.rvol !== null ? `rvol ${r.rvol.toFixed(1)}` : ''].filter(Boolean).join(' · ') : '';
    const row = emitAlert({
      kind: 'jack-rule',
      severity: rule.severity,
      title: `${sym} — ${rule.name}`,
      body: `${facts}${facts ? '\n' : ''}${rule.formula}  [${rule.list}]`,
      dedupeKey: `jackrule:${rule.id}:${sym}:${today}`,
    });
    if (row) raised++;
  }
  if (overflow.length) {
    const row = emitAlert({
      kind: 'jack-rule',
      severity: 'info',
      title: `${rule.name}: ${overflow.length} more new match${overflow.length === 1 ? '' : 'es'}`,
      body: overflow.slice(0, 40).join(' '),
      dedupeKey: `jackrule:${rule.id}:overflow:${Date.now()}`,
    });
    if (row) raised++;
  }
  if (raised) {
    getDb().prepare("UPDATE jack_alert_rules SET fire_count = fire_count + ?, last_fired_at = datetime('now') WHERE id = ?").run(raised, rule.id);
  }
}

async function evaluateAll(): Promise<void> {
  if (evaluating || enabledCount === 0 || sessionPhase() === 'closed') return;
  evaluating = true;
  try {
    const today = etClock().ymd;
    for (const rule of listRules().filter((r) => r.enabled)) {
      try {
        await evaluateRule(rule, today);
      } catch (err) {
        lastEval.set(rule.id, { at: new Date().toISOString(), matches: 0, error: String(err), armed: false });
      }
    }
  } finally {
    evaluating = false;
  }
}

/** Rules plus their latest evaluation (matches now, armed, error). */
export function rulesWithStatus() {
  return listRules().map((r) => ({ ...r, status: lastEval.get(r.id) ?? null }));
}

export function startAlertRules(): void {
  refreshEnabledCount();
  setBackgroundDemand(() => enabledCount > 0);
  onQuotePoll(() => { void evaluateAll(); });
}
