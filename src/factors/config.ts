/**
 * Factor and regime definitions, read from config/factors.json
 * ([{name, category, tickers}]) and config/regimes.json (indicators name a
 * factor by its "name") at the repo root on every snapshot so edits apply
 * without a restart. Resolved from __dirname, which is two levels below the
 * root under both tsx (src/factors) and node dist (dist/factors).
 *
 * Structural errors throw (the panel shows the message). An indicator naming
 * a factor that isn't defined is dropped and reported as a problem, so one
 * typo doesn't take the whole panel down.
 */
import fs from 'fs';
import path from 'path';
import { RegimeDef, RegimeIndicator } from './score';

const CONFIG_DIR = path.resolve(__dirname, '../../config');
export const FACTORS_JSON = path.join(CONFIG_DIR, 'factors.json');
export const REGIMES_JSON = path.join(CONFIG_DIR, 'regimes.json');

export interface FactorDef {
  name: string;
  category: string;
  tickers: string[];
}

export interface FactorConfig {
  factors: FactorDef[];
  regimes: RegimeDef[];
  problems: string[];
}

function readArray(file: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${path.basename(file)}: ${(e as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${path.basename(file)}: expected a JSON array`);
  return parsed;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function parseFactors(raw: unknown[]): FactorDef[] {
  const seen = new Set<string>();
  return raw.map((f, i) => {
    const where = `factors.json[${i}]`;
    if (!isObj(f) || !str(f.name)) throw new Error(`${where}: needs a "name"`);
    const name = str(f.name);
    if (seen.has(name)) throw new Error(`${where}: duplicate name "${name}"`);
    seen.add(name);
    const { tickers } = f;
    if (!Array.isArray(tickers) || tickers.length === 0 || tickers.some((t) => !str(t))) {
      throw new Error(`${where} (${name}): "tickers" needs at least one symbol`);
    }
    return { name, category: str(f.category) || 'Other', tickers: [...new Set(tickers.map((t) => str(t).toUpperCase()))] };
  });
}

export function parseRegimes(raw: unknown[], factorNames: Set<string>, problems: string[]): RegimeDef[] {
  const seen = new Set<string>();
  return raw.map((r, i) => {
    const where = `regimes.json[${i}]`;
    if (!isObj(r) || !str(r.name)) throw new Error(`${where}: needs a "name"`);
    const name = str(r.name);
    if (seen.has(name)) throw new Error(`${where}: duplicate name "${name}"`);
    seen.add(name);
    if (!Array.isArray(r.indicators)) throw new Error(`${where} (${name}): "indicators" must be an array`);

    const indicators: RegimeIndicator[] = [];
    r.indicators.forEach((ind: unknown, j: number) => {
      const at = `${name} indicator ${j + 1}`;
      if (!isObj(ind) || !str(ind.factor)) throw new Error(`${at}: needs a "factor"`);
      if (ind.direction !== 1 && ind.direction !== -1) throw new Error(`${at}: "direction" must be 1 or -1`);
      const factor = str(ind.factor);
      if (!factorNames.has(factor)) {
        problems.push(`${at}: unknown factor "${factor}" — ignored`);
        return;
      }
      indicators.push({ factor, direction: ind.direction, core: ind.core === true, label: str(ind.label) || factor });
    });
    return { name, tagline: str(r.tagline), indicators };
  });
}

export function loadFactorConfig(): FactorConfig {
  const factors = parseFactors(readArray(FACTORS_JSON));
  const problems: string[] = [];
  const regimes = parseRegimes(readArray(REGIMES_JSON), new Set(factors.map((f) => f.name)), problems);
  return { factors, regimes, problems };
}
