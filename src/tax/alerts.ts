/**
 * Alert 'tax-wash' (in-app only, never relayed to the phone): after a trade
 * sync, the new fills that wash a taxable loss in a way no 1099-B will show,
 * so the owner has to act on it:
 *   - an opening fill that replaces a loss sold within 30 days: in the Roth
 *     (lost for good), the 401k (possibly lost), another taxable account, or
 *     the same account but not identical (a call bought after a stock loss);
 *   - a losing sale in a taxable account that a purchase made in the 30 days
 *     before it washes, the Roth and the 401k first.
 * Identical washes in the same account are the broker's to report: no alert.
 * One alert per account, name, ET day and side (a 700-share entry placed as 7
 * orders is one alert), never twice (dedupe key).
 */
import { emitAlert, type AlertRow } from '../alerts/engine';
import { taxModel } from './data';
import { LOCATION_LABEL, type TaxModel } from './summary';
import type { WashMatch } from './wash';

export const TAX_WASH_KIND = 'tax-wash';

const usd = (v: number) => `$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;

export interface WashAlert {
  dedupeKey: string;
  title: string;
  body: string;
  severity: 'info' | 'warn';
  /** The fills it covers. */
  fillIds: string[];
}

/** A match the owner must act on: not an identical same-account wash (the broker's), not a mere possibility, not §1091(e). */
export const actionable = (m: WashMatch) => m.strength !== 'possible' && m.rule === 'acquisition' && m.location !== 'same-account';

const where = (ms: WashMatch[]) => {
  if (ms.some((m) => m.location === 'roth')) return ' (Roth: lost for good)';
  if (ms.some((m) => m.location === '401k')) return ' (401k: possibly lost for good)';
  return '';
};

/** The alerts these new fills raise (pure over the model). */
export function washAlerts(model: TaxModel, fillIds: string[]): WashAlert[] {
  const ids = new Set(fillIds);
  const underlyingOf = new Map<string, string>();
  for (const a of model.acquisitions) underlyingOf.set(a.id, a.underlying);
  for (const s of model.sales) underlyingOf.set(s.id, s.underlying);
  const groups = new Map<string, { role: 'buy' | 'sale'; account: string; name: string; date: string; matches: WashMatch[]; fills: Set<string> }>();
  const add = (role: 'buy' | 'sale', account: string, name: string, date: string, m: WashMatch, fill: string) => {
    const k = `${role}:${account}:${name}:${date}`;
    const g = groups.get(k) ?? groups.set(k, { role, account, name, date, matches: [], fills: new Set() }).get(k)!;
    g.matches.push(m);
    g.fills.add(fill);
  };
  for (const m of model.wash.matches) {
    if (!actionable(m)) continue;
    if (ids.has(m.acqId)) add('buy', m.acqAccountTag, underlyingOf.get(m.acqId) ?? m.acqSymbol, m.acqDate, m, m.acqId);
    const closeId = m.lossId.includes('|') ? m.lossId.slice(m.lossId.indexOf('|') + 1) : null;
    // The sale's side only when the buy isn't new too (its own alert covers the pair).
    if (closeId && ids.has(closeId) && !ids.has(m.acqId)) add('sale', m.lossAccountTag, underlyingOf.get(m.lossId) ?? m.lossSymbol, m.saleDate, m, closeId);
  }
  const out: WashAlert[] = [];
  for (const [k, g] of groups) {
    const total = g.matches.reduce((s, m) => s + m.disallowed, 0);
    if (total < 1) continue;
    const permanent = g.matches.some((m) => m.location === 'roth' || m.location === '401k');
    const lines = g.matches.map((m) => `${m.lossAccountTag} ${m.lossSymbol} sold ${m.saleDate} ← ${m.acqAccountTag} ${m.acqSide === 'sell' ? 'shorted' : 'bought'} ${m.acqSymbol} ${m.acqDate}: ${Math.round(m.shares).toLocaleString('en-US')} sh-eq, ${usd(m.disallowed)} disallowed (${m.strength}; ${LOCATION_LABEL[m.location]})`);
    const shown = lines.slice(0, 8).concat(lines.length > 8 ? [`… ${lines.length - 8} more`] : []);
    const losers = [...new Set(g.matches.map((m) => m.lossAccountTag))].join(', ');
    const title = g.role === 'buy'
      ? `Wash sale: ${g.account} bought ${g.name}, washing ${usd(total)} of ${losers} loss${where(g.matches)}`
      : `Wash sale: ${g.account} sold ${g.name} at a loss; ${usd(total)} washed by ${[...new Set(g.matches.map((m) => m.acqAccountTag))].join(', ')} buys${where(g.matches)}`;
    out.push({
      dedupeKey: `${TAX_WASH_KIND}:${k}`,
      title,
      body: `${shown.join('\n')}\nNot on any 1099-B: the owner/CPA adjusts. Facts for your CPA, not tax advice.`,
      severity: permanent ? 'warn' : 'info',
      fillIds: [...g.fills],
    });
  }
  return out;
}

/**
 * Raise 'tax-wash' for these new fills (opening and closing). Returns the
 * alerts raised; one already raised for the same account, name, day and side
 * is not raised again.
 */
export function checkWashFills(fillIds: string[]): AlertRow[] {
  if (!fillIds.length) return [];
  const model = taxModel(undefined, { fresh: true });
  const out: AlertRow[] = [];
  for (const a of washAlerts(model, fillIds)) {
    const row = emitAlert({ kind: TAX_WASH_KIND, title: a.title, body: a.body, severity: a.severity, dedupeKey: a.dedupeKey, relay: false });
    if (row) out.push(row);
  }
  return out;
}
