import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { forceRefreshAccessToken, getAccessToken } from './auth';

const BASE_URL = 'https://api.schwabapi.com';

let client: AxiosInstance | null = null;

function getClient(): AxiosInstance {
  if (!client) {
    // 8s timeout prevents one rate-limited/hung Schwab call from stalling the WS
    // push loop, which calls enrichWithGreeks → fetchOptionChain in parallel.
    client = axios.create({ baseURL: BASE_URL, timeout: 8_000 });

    client.interceptors.request.use(async (config) => {
      const token = await getAccessToken();
      config.headers.Authorization = `Bearer ${token}`;
      return config;
    });

    // Retry once on unexpected 401 (e.g. clock skew or early server-side rotation)
    client.interceptors.response.use(
      (res) => res,
      async (err) => {
        const cfg = err?.config as (AxiosRequestConfig & { _retried401?: boolean }) | undefined;
        if (err?.response?.status === 401 && cfg && !cfg._retried401) {
          cfg._retried401 = true;
          const token = await forceRefreshAccessToken();
          cfg.headers = { ...cfg.headers, Authorization: `Bearer ${token}` };
          return client!(cfg);
        }
        throw err;
      },
    );
  }
  return client;
}

export async function schwabGet<T>(path: string, config?: AxiosRequestConfig): Promise<T> {
  const response = await getClient().get<T>(path, config);
  return response.data;
}
