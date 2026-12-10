import { useState, useEffect, useCallback } from 'react';
import type { PlaidItem, FinanceBalance, FinanceTransaction } from '../types';

export async function createLinkToken(): Promise<string> {
  const res = await fetch('/api/finance/link-token', { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.link_token;
}

export async function exchangeToken(publicToken: string, institutionName: string): Promise<void> {
  const res = await fetch('/api/finance/exchange-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicToken, institutionName }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
}

export async function fetchEnrollments(): Promise<PlaidItem[]> {
  const res = await fetch('/api/finance/enrollments');
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function removeEnrollmentApi(id: number): Promise<void> {
  const res = await fetch(`/api/finance/enrollments/${id}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
}

export async function fetchBalances(): Promise<FinanceBalance[]> {
  const res = await fetch('/api/finance/balances');
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

export async function fetchTransactions(accountId: string, count = 50): Promise<FinanceTransaction[]> {
  const res = await fetch(`/api/finance/transactions/${accountId}?count=${count}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

export function useFinanceOverview(enabled: boolean) {
  const [enrollments, setEnrollments] = useState<PlaidItem[]>([]);
  const [balances, setBalances] = useState<FinanceBalance[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [e, b] = await Promise.all([fetchEnrollments(), fetchBalances()]);
      setEnrollments(e);
      setBalances(b);
      setError(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (enabled) refresh();
  }, [enabled, refresh]);

  return { enrollments, balances, loading, error, refresh };
}
