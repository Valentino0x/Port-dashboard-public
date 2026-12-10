import type { RcEntry, RcTag, RcSetup, RcAutoStats, RcTrends } from '../../types';

async function req<T>(path: string, opts: RequestInit = {}): Promise<T | null> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

export const fetchEntry = (date: string) => req<RcEntry>(`/api/reportcard/entries/${date}`);
export const fetchAllEntries = () => req<RcEntry[]>('/api/reportcard/entries');
export const saveEntry = (body: Record<string, unknown>) =>
  req<RcEntry>('/api/reportcard/entries', { method: 'POST', body: JSON.stringify(body) });
export const deleteEntry = (date: string) =>
  req<{ deleted: number }>(`/api/reportcard/entries/${date}`, { method: 'DELETE' });

export const fetchTags = () => req<RcTag[]>('/api/reportcard/tags');
export const createTag = (name: string, kind: 'good' | 'bad') =>
  req<RcTag>('/api/reportcard/tags', { method: 'POST', body: JSON.stringify({ name, kind }) });

export const fetchSetups = () => req<RcSetup[]>('/api/reportcard/setups');
export const createSetup = (name: string) =>
  req<RcSetup>('/api/reportcard/setups', { method: 'POST', body: JSON.stringify({ name }) });

export const fetchAutoStats = (date: string) => req<RcAutoStats>(`/api/reportcard/auto/${date}`);
export const fetchTrends = () => req<RcTrends>('/api/reportcard/trends');
