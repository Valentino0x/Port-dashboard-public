import axios from 'axios';
import { env } from '../config/env';
import { Cache } from '../engine/cache';

const BASE_URL = 'https://api.stlouisfed.org/fred/series/observations';
const cache = new Cache<FredObservation[]>();
const CACHE_TTL = 3_600_000; // 1 hour

export interface FredObservation {
  date: string;
  value: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fetchOnce(seriesId: string, limit: number, sortOrder: 'asc' | 'desc') {
  return axios.get(BASE_URL, {
    params: {
      series_id: seriesId,
      api_key: env.FRED_API_KEY,
      file_type: 'json',
      limit,
      sort_order: sortOrder,
      observation_start: '2020-01-01',
    },
    timeout: 15_000,
  });
}

export async function fetchFredSeries(
  seriesId: string,
  limit = 120,
  sortOrder: 'asc' | 'desc' = 'desc',
): Promise<FredObservation[]> {
  if (!env.FRED_API_KEY) {
    console.warn('[fred] FRED_API_KEY not set — skipping', seriesId);
    return [];
  }

  const cacheKey = `${seriesId}:${limit}:${sortOrder}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  // Retry on 429 (rate-limited) with exponential backoff.
  // FRED's docs say 120 req/min but in practice bursty parallel calls trip it.
  const backoffs = [400, 1_200, 3_000];
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      const { data } = await fetchOnce(seriesId, limit, sortOrder);
      const observations: FredObservation[] = (data.observations ?? [])
        .filter((o: { value: string }) => o.value !== '.')
        .map((o: { date: string; value: string }) => ({
          date: o.date,
          value: parseFloat(o.value),
        }));
      if (sortOrder === 'desc') observations.reverse();
      cache.set(cacheKey, observations, CACHE_TTL);
      return observations;
    } catch (err) {
      lastErr = err;
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status !== 429 || attempt === backoffs.length) break;
      await sleep(backoffs[attempt]);
    }
  }
  console.error('[fred] Failed to fetch', seriesId, String(lastErr));
  return [];
}

export async function fetchMultipleFredSeries(
  seriesIds: string[],
  limit = 120,
): Promise<Map<string, FredObservation[]>> {
  // Serialize: a single bursty parallel call to ~10 series reliably trips
  // FRED's rate limit. Fetching one at a time with a tiny gap keeps us
  // well under 120 req/min and is bounded by network latency (~2-3 s total
  // cold; instant from cache on subsequent calls within the hour).
  const map = new Map<string, FredObservation[]>();
  for (const id of seriesIds) {
    map.set(id, await fetchFredSeries(id, limit, 'desc'));
  }
  return map;
}
