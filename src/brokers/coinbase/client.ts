import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { buildJwt } from './auth';

const BASE_URL = 'https://api.coinbase.com';

let client: AxiosInstance | null = null;

function getClient(): AxiosInstance {
  if (!client) {
    client = axios.create({ baseURL: BASE_URL, timeout: 10_000 });
  }
  return client;
}

/**
 * GET a Coinbase Advanced Trade endpoint with a per-request CDP JWT.
 * `path` must be the bare API path (no query string) so the JWT `uri` claim
 * matches; pass query params via `config.params`.
 */
export async function cbGet<T>(path: string, config?: AxiosRequestConfig): Promise<T> {
  const jwt = await buildJwt('GET', path);
  const res = await getClient().get<T>(path, {
    ...config,
    headers: { ...(config?.headers ?? {}), Authorization: `Bearer ${jwt}` },
  });
  return res.data;
}
