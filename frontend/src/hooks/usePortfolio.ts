import { usePortfolioSnapshot, usePortfolioConnected } from '../lib/portfolioStore';
import type {
  YtdPnLSummary, EquityCurvePoint, ClosedTrade,
  FuturesAdminData, ManualFuturesPosition, RecalibrateResult, CashFlow,
} from '../types';

export { usePortfolioSnapshot, usePortfolioConnected };

export function usePortfolio() {
  const snapshot = usePortfolioSnapshot();
  const connected = usePortfolioConnected();
  return { snapshot, connected };
}

export async function fetchYtdPnL(): Promise<YtdPnLSummary> {
  const res = await fetch('/api/history/ytd');
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function fetchEquityCurve(
  startDate?: string,
  endDate?: string
): Promise<EquityCurvePoint[]> {
  const params = new URLSearchParams();
  if (startDate) params.set('startDate', startDate);
  if (endDate) params.set('endDate', endDate);
  const res = await fetch(`/api/history/equity?${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function fetchClosedTrades(options?: {
  page?: number;
  pageSize?: number;
  accountTag?: string;
  assetType?: string;
}): Promise<{ trades: ClosedTrade[]; total: number }> {
  const params = new URLSearchParams();
  if (options?.page) params.set('page', String(options.page));
  if (options?.pageSize) params.set('pageSize', String(options.pageSize));
  if (options?.accountTag) params.set('accountTag', options.accountTag);
  if (options?.assetType) params.set('assetType', options.assetType);
  const res = await fetch(`/api/history/trades?${params}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

// ── Manual Cash Flows (deposits / withdrawals) ──

export async function fetchCashFlows(): Promise<CashFlow[]> {
  const res = await fetch('/api/history/cash-flows');
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function addCashFlow(data: {
  date: string;
  amount: number;
  note?: string;
  accountTag?: string;
}): Promise<CashFlow> {
  const res = await fetch('/api/history/cash-flows', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail ?? 'Failed to add entry');
  }
  return res.json();
}

export async function deleteCashFlow(id: number): Promise<void> {
  const res = await fetch(`/api/history/cash-flows/${id}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await res.text());
}

// ── Manual Futures Admin ──

export async function fetchFuturesAdmin(): Promise<FuturesAdminData> {
  const res = await fetch('/api/admin/futures');
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function addFuturesPosition(data: {
  accountId: string;
  symbol: string;
  quantity: number;
  averageCost: number;
}): Promise<ManualFuturesPosition> {
  const res = await fetch('/api/admin/futures', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function updateFuturesPosition(
  id: number,
  data: { quantity?: number; averageCost?: number }
): Promise<ManualFuturesPosition> {
  const res = await fetch(`/api/admin/futures/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function deleteFuturesPosition(id: number): Promise<void> {
  const res = await fetch(`/api/admin/futures/${id}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await res.text());
}

export async function recalibrateFutures(data: {
  accountId: string;
  accountTotal: number;
}): Promise<RecalibrateResult> {
  const res = await fetch('/api/admin/futures/recalibrate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
