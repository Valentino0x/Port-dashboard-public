import { getDb } from './schema';

/**
 * Generic key/value settings. Values are stored as JSON text so callers get
 * typed numbers/booleans/objects back. Known keys and their defaults live in
 * SETTING_DEFAULTS so the UI can render a setting before it has been saved.
 */
export const SETTING_DEFAULTS = {
  /** Daily cap on realized intraday (same-day round trip) losses, USD. null = off. */
  daytradeLossCap: 15000 as number | null,
  /** Portfolio heat limit: total open risk-if-stopped as % of NAV. */
  maxOpenRiskPct: 6 as number,
  /** Per-position risk-if-stopped as % of NAV. */
  maxPositionRiskPct: 1.5 as number,
  /** Single-name exposure (market value or futures notional) as % of NAV. */
  maxSingleNamePct: 15 as number,
  /** Daily NAV-delta loss cap, USD. null = off. */
  dailyLossCap: null as number | null,
  /** Max number of open positions carrying no stop before a warning. */
  maxUnstoppedPositions: 5 as number,
  /** JACK AI-brief spend caps (USD, ET calendar day / month). null = no cap. */
  jackLlmDailyCap: 1 as number | null,
  jackLlmMonthlyCap: 10 as number | null,

  // ── Discipline rules (src/discipline/, from the 2026-11-05 strategy review) ──
  /** Stock + option dollars traded per month (Σ |cost basis| of lots closed that month), USD. null = off. */
  monthlyTurnoverCap: 10_000_000 as number | null,
  /** A trip's first fill above this, USD, alerts (the review's target is about $35k). null = off. */
  maxFirstFill: 50_000 as number | null,
  /** Underlyings allowed to round-trip the same day; every other same-day trip alerts. */
  sameDayAllowed: ['MU'] as string[],
  /** Alert when a trip starts on a daily chart whose 50/200 trend is mixed. */
  flagMixedTrend: true as boolean,
  /** Book QQQ-equivalent exposure (Σ delta $ × beta vs QQQ) / NAV above this alerts. null = off. */
  maxBookBeta: 1.2 as number | null,
  /** Commodity futures notional (metals, energy, ags) as % of NAV above this alerts. null = off. */
  maxCommodityFuturesPct: 20 as number | null,

  // ── The 2026-11-19 money map's rules 2–4, as alerts at entry ──
  /** Rule 2: alert on an add priced against the position's average entry (stocks and options). */
  flagAveragingDown: true as boolean,
  /** Rule 3: alert on a call bought with 60+ days to expiry struck within 10% of the prior close. */
  flagNearMoneyCalls: true as boolean,
  /** Rule 4: futures notional per instrument (micros included) as a multiple of NAV above this alerts. null = off. */
  maxFuturesNotionalNw: 1 as number | null,
  /** Rule 4: alert on a futures entry in an instrument that has lost money that week. */
  flagFuturesAfterLoss: true as boolean,

  // ── Morning checklist (src/checklist/, Playbook Phase 3) ──
  /** Giveback rule: stop trading after giving back this % of the day's peak realized P&L (closed trades, never open marks). null = off. */
  givebackPct: 30 as number | null,
  /** The giveback rule arms once the day's peak realized P&L reaches this, USD. */
  givebackMinPeak: 2000 as number,
  /** Playbook trades opened in a session before an alert. null = off. */
  maxTradesPerDay: null as number | null,
  /** Stocks in Play: more A-list names than this shows a soft warning. */
  aListMax: 5 as number,
  /** Portfolio check: a position within this % of its stop or target is listed. */
  nearStopPct: 2 as number,
  /** One R in dollars, to show limits in R. null = R is shown as —. */
  riskUnitUsd: null as number | null,
  /** Ask Claude for a suggested bias after the 9:25 refresh (about $0.02 a day, under the JACK AI caps). */
  checklistAutoAiBias: false as boolean,

  /** Playbook Review Inbox: trades closed before this ET date are history, not inbox (2026-11-22, Phase 2 ship). */
  playbookInboxFrom: '2026-11-23' as string,
};

export type SettingKey = keyof typeof SETTING_DEFAULTS;
export type Settings = { [K in SettingKey]: (typeof SETTING_DEFAULTS)[K] };

export function getSetting<K extends SettingKey>(key: K): Settings[K] {
  const db = getDb();
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return SETTING_DEFAULTS[key];
  try {
    return JSON.parse(row.value) as Settings[K];
  } catch {
    return SETTING_DEFAULTS[key];
  }
}

export function getAllSettings(): Settings {
  const out = { ...SETTING_DEFAULTS } as Settings;
  for (const key of Object.keys(SETTING_DEFAULTS) as SettingKey[]) {
    (out as Record<string, unknown>)[key] = getSetting(key);
  }
  return out;
}

export function setSetting<K extends SettingKey>(key: K, value: Settings[K]): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value));
}

/** YYYY-MM-DD and a real calendar day (the Playbook's cleanDate rule: 02-30 doesn't survive the round trip). */
function isRealDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

/** Number settings that can be switched off with null besides the *Cap ones. */
const NULLABLE = new Set(['maxFirstFill', 'maxBookBeta', 'maxCommodityFuturesPct', 'maxFuturesNotionalNw', 'givebackPct']);

/** The morning checklist's number settings (Playbook Phase 3) and their bounds; `int` = whole numbers only. */
const RANGES: Record<string, { min: number; max: number; int?: boolean }> = {
  givebackPct: { min: 1, max: 100 },
  givebackMinPeak: { min: 0, max: 10_000_000 },
  aListMax: { min: 1, max: 20, int: true },
  nearStopPct: { min: 0.1, max: 50 },
  maxTradesPerDay: { min: 1, max: 200, int: true },
  riskUnitUsd: { min: 1, max: 10_000_000 },
};

/** Validate + apply a partial settings patch from the API. Returns the merged settings. */
export function applySettingsPatch(patch: Record<string, unknown>): Settings {
  for (const [key, raw] of Object.entries(patch)) {
    if (!(key in SETTING_DEFAULTS)) throw new Error(`Unknown setting: ${key}`);
    const def = SETTING_DEFAULTS[key as SettingKey] as unknown;
    if (Array.isArray(def)) {
      const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
      if (!list) throw new Error(`${key} must be a list`);
      const clean = [...new Set(list.map((s) => String(s).trim().toUpperCase()).filter((s) => /^[A-Z0-9./]{1,10}$/.test(s)))];
      setSetting(key as SettingKey, clean as never);
      continue;
    }
    if (typeof def === 'boolean') {
      if (typeof raw !== 'boolean') throw new Error(`${key} must be true or false`);
      setSetting(key as SettingKey, raw as never);
      continue;
    }
    // The only string settings are dates (playbookInboxFrom).
    if (typeof def === 'string') {
      if (typeof raw !== 'string' || !isRealDay(raw)) throw new Error(`${key} must be a date, YYYY-MM-DD`);
      setSetting(key as SettingKey, raw as never);
      continue;
    }
    if (raw === null) {
      if (def === null || key.endsWith('Cap') || NULLABLE.has(key)) { setSetting(key as SettingKey, null as never); continue; }
      throw new Error(`${key} cannot be null`);
    }
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative number`);
    const range = RANGES[key];
    if (range && (n < range.min || n > range.max || (range.int && !Number.isInteger(n)))) {
      const span = `${range.min.toLocaleString('en-US')} to ${range.max.toLocaleString('en-US')}`;
      throw new Error(`${key} must be ${range.int ? 'a whole number' : 'a number'} from ${span}`);
    }
    setSetting(key as SettingKey, n as never);
  }
  return getAllSettings();
}
