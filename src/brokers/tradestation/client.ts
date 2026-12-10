import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { forceRefreshAccessToken, getAccessToken } from './auth';

const BASE_URL = 'https://api.tradestation.com/v3';

let client: AxiosInstance | null = null;

function getClient(): AxiosInstance {
  if (!client) {
    // 8s timeout: matches Schwab client. Prevents one stalled TS account fetch
    // from holding up the dashboard snapshot when the API gets flaky.
    client = axios.create({ baseURL: BASE_URL, timeout: 8_000 });

    // Attach access token to every request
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

export async function tsGet<T>(path: string, config?: AxiosRequestConfig): Promise<T> {
  const response = await getClient().get<T>(path, config);
  return response.data;
}

export async function tsGetStream(path: string): Promise<NodeJS.ReadableStream> {
  const token = await getAccessToken();
  const response = await axios.get(`${BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    responseType: 'stream',
  });
  return response.data;
}
