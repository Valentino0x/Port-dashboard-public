import { firstValueFrom, timeout, filter } from 'rxjs';
import { getConnection, isConnected } from './connection';
import { getAccountById } from '../../config/accounts';
import { transformPosition } from './transform';
import { UnifiedPosition } from '../types';

const REQUEST_TIMEOUT = 10_000;
const PNL_TIMEOUT = 5_000;

/**
 * Fetch all IBKR positions and transform to UnifiedPosition[].
 * Then enrich each position with live P&L data from reqPnLSingle.
 */
export async function fetchAllIBKRPositions(): Promise<UnifiedPosition[]> {
  if (!isConnected()) {
    throw new Error('IBKR: Not connected to TWS');
  }

  const api = getConnection();

  // getPositions() emits incrementally. Early emissions may have qty=0/avgCost=0
  // before the full snapshot arrives. Wait for an emission with real data.
  const update = await firstValueFrom(
    api.getPositions().pipe(
      filter((u) => {
        if (!u.all) return false;
        for (const [, list] of u.all) {
          for (const p of list) {
            if (p.pos !== 0 || (p.avgCost ?? 0) !== 0) return true;
          }
        }
        return false;
      }),
      timeout(REQUEST_TIMEOUT),
    ),
  ).catch(() => {
    // If timeout, take whatever we have (may be empty/zero — means no real positions)
    return firstValueFrom(api.getPositions().pipe(timeout(2000))).catch(() => ({ all: undefined }));
  });


  const positions: UnifiedPosition[] = [];
  // Track conId per position for P&L enrichment
  const conIdMap = new Map<string, { accountId: string; conId: number }>();

  if (update.all) {
    for (const [accountId, positionList] of update.all) {
      const account = getAccountById(accountId);
      if (!account) continue;

      for (const entry of positionList) {
        if (entry.pos === 0) continue;
        const pos = transformPosition(entry.contract, entry.pos, entry.avgCost ?? 0, account, {
          marketPrice: entry.marketPrice,
          marketValue: entry.marketValue,
          unrealizedPNL: entry.unrealizedPNL,
        });
        positions.push(pos);
        if (entry.contract.conId) {
          conIdMap.set(pos.id, { accountId, conId: entry.contract.conId });
        }
      }
    }
  }

  // Enrich with live P&L data (non-fatal — positions work without it)
  if (positions.length > 0) {
    await enrichWithPnL(positions, conIdMap).catch((err) => {
      console.warn('[ibkr] P&L enrichment failed:', String(err));
    });
  }

  return positions;
}

/**
 * Enrich positions with live dayPnL, unrealizedPnL, and marketValue
 * from TWS reqPnLSingle subscriptions.
 */
async function enrichWithPnL(
  positions: UnifiedPosition[],
  conIdMap: Map<string, { accountId: string; conId: number }>,
): Promise<void> {
  if (positions.length === 0 || !isConnected()) return;

  const api = getConnection();

  const promises = positions.map(async (pos) => {
    const info = conIdMap.get(pos.id);
    if (!info) return;

    try {
      const pnl = await firstValueFrom(
        api.getPnLSingle(info.accountId, '', info.conId).pipe(timeout(PNL_TIMEOUT)),
      );

      if (pnl.dailyPnL != null) pos.dayPnL = pnl.dailyPnL;
      if (pnl.unrealizedPnL != null) pos.openPnL = pnl.unrealizedPnL;
      if (pnl.marketValue != null) {
        // Derive currentPrice from marketValue
        const multiplier = pos.contractMultiplier ?? (pos.assetType === 'option' ? 100 : 1);
        const qty = Math.abs(pos.quantity) || 1;
        if (pos.assetType === 'future') {
          pos.currentPrice = Math.abs(pnl.marketValue) / (qty * multiplier);
          pos.notionalValue = Math.abs(pnl.marketValue);
          // Keep marketValue as initial margin for allocation (set by transform)
        } else if (pos.assetType === 'option') {
          pos.currentPrice = Math.abs(pnl.marketValue) / (qty * multiplier);
          pos.marketValue = Math.abs(pnl.marketValue);
        } else {
          pos.currentPrice = Math.abs(pnl.marketValue) / qty;
          pos.marketValue = Math.abs(pnl.marketValue);
        }
      }

      // Recompute percent fields
      if (pos.averageCost !== 0) {
        pos.openPnLPercent = ((pos.currentPrice - pos.averageCost) / pos.averageCost) * 100;
      }
      if (pos.marketValue !== 0 && pos.dayPnL !== 0) {
        pos.dayPnLPercent = (pos.dayPnL / (pos.marketValue - pos.dayPnL)) * 100;
      }
    } catch {
      // Timeout or error for this position — skip silently
    }
  });

  await Promise.all(promises);
}
