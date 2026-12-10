/**
 * Alert texts for the calendar (pure; calendar/index.ts emits them):
 *   futures-expiry  a held contract is 5 sessions or fewer from its first
 *                   notice day (or, without one, its last trade day); once
 *                   per contract per milestone. Relayed by kind like any
 *                   other (add it to ALERT_WEBHOOK_KINDS for the phone).
 *   econ-event      a major US release before the next session's close while
 *                   index / metals futures are held; once per release per ET
 *                   day; in-app only (relay: false).
 */
import type { UnifiedPosition } from '../brokers/types';
import { contractDates, expiryAlertsDue, type ContractDates } from './mechanics';
import type { EconHeatLine } from './heat-lines';
import { clock12 } from './econ';

export interface AlertInput {
  kind: string;
  title: string;
  body?: string;
  severity?: 'info' | 'warn' | 'critical';
  dedupeKey?: string;
  relay?: boolean;
}

export interface HeldContract extends ContractDates {
  accountTag: string;
  quantity: number;
}

/** Held futures with known FND/LTD rules (net quantity per contract symbol). */
export function heldContracts(positions: UnifiedPosition[], refYear?: number): HeldContract[] {
  const byContract = new Map<string, HeldContract>();
  for (const p of positions) {
    if (p.assetType !== 'future') continue;
    const dates = contractDates(p.symbol, refYear);
    if (!dates) continue;
    const prev = byContract.get(dates.contract);
    if (prev) {
      prev.quantity += p.quantity;
      if (!prev.accountTag.split(',').includes(p.accountTag)) prev.accountTag += `,${p.accountTag}`;
    } else {
      byContract.set(dates.contract, { ...dates, accountTag: p.accountTag, quantity: p.quantity });
    }
  }
  return [...byContract.values()].filter((c) => c.quantity !== 0);
}

const MILESTONE_TEXT = { fnd: 'first notice', ltd: 'last trade' } as const;
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayText = (d: string) => `${WEEKDAY[new Date(`${d}T12:00:00Z`).getUTCDay()]} ${d}`;

export function futuresExpiryAlerts(positions: UnifiedPosition[], today: string, lead = 5): AlertInput[] {
  const out: AlertInput[] = [];
  for (const c of heldContracts(positions, Number(today.slice(0, 4)))) {
    for (const due of expiryAlertsDue(c, today, lead)) {
      const what = MILESTONE_TEXT[due.milestone];
      const other = due.milestone === 'fnd' ? `Last trade ${c.ltd}.` : c.fnd ? `First notice was ${c.fnd}.` : 'Cash-settled.';
      out.push({
        kind: 'futures-expiry',
        severity: 'warn',
        title: `${c.contract} ${what} in ${due.sessionsLeft} session${due.sessionsLeft === 1 ? '' : 's'} (${dayText(due.date)})`,
        body: [
          `Holding ${c.quantity > 0 ? '+' : ''}${c.quantity} (${c.accountTag}).`,
          other,
          c.roll ? `Roll date ${c.roll}.` : '',
          due.milestone === 'fnd' ? 'Roll or close before first notice to stay out of delivery.' : 'Roll or close before trading ends.',
        ].filter(Boolean).join(' '),
        dedupeKey: `futures-expiry:${c.contract}:${due.milestone}:${due.date}`,
      });
    }
  }
  return out;
}

/** One in-app alert per release occurrence per day, naming every held family. */
export function econEventAlerts(lines: EconHeatLine[], today: string): AlertInput[] {
  const byRelease = new Map<string, EconHeatLine[]>();
  for (const l of lines) {
    const k = `${l.release}:${l.date}`;
    (byRelease.get(k) ?? byRelease.set(k, []).get(k)!).push(l);
  }
  const out: AlertInput[] = [];
  for (const [k, ls] of byRelease) {
    const first = ls[0];
    out.push({
      kind: 'econ-event',
      severity: 'info',
      title: `${first.label} ${first.when} ${clock12(first.time_et)} ET — futures held through it`,
      body: ls.map((l) => l.text).join('\n'),
      dedupeKey: `econ-event:${k}:${today}`,
      relay: false,
    });
  }
  return out;
}
