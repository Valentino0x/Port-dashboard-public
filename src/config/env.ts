import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const env = {
  // TradeStation
  TS_API_KEY: process.env.TS_API_KEY ?? '',
  TS_API_SECRET: process.env.TS_API_SECRET ?? '',
  // Bare origin of the always-on HTTP listener; the root route exchanges ?code=.
  // Not :3000 — that port is HTTPS once data/server.cert exists (Schwab).
  TS_REDIRECT_URI: process.env.TS_REDIRECT_URI ?? 'http://localhost:8080',
  // Basket builder (staging-only trade-list generator at /basket). Use the SIM
  // account id first. TS_TRADELIST_DIR is the TradeStation TradeLists folder the
  // generated .txt is written to for manual loading into the Basket Order window.
  TS_ACCOUNT_ID: process.env.TS_ACCOUNT_ID ?? '',
  TS_TRADELIST_DIR: process.env.TS_TRADELIST_DIR ?? '',

  // Schwab
  SCHWAB_APP_KEY: process.env.SCHWAB_APP_KEY ?? '',
  SCHWAB_APP_SECRET: process.env.SCHWAB_APP_SECRET ?? '',
  SCHWAB_REDIRECT_URI: process.env.SCHWAB_REDIRECT_URI ?? 'https://127.0.0.1:3000/auth/schwab/callback',

  // Server
  PORT: parseInt(process.env.PORT ?? '3000', 10),
  WS_PORT: parseInt(process.env.WS_PORT ?? '3001', 10),

  // Database
  DB_PATH: process.env.DB_PATH ?? './data/portfolio.db',

  // Plaid
  PLAID_CLIENT_ID: process.env.PLAID_CLIENT_ID ?? '',
  PLAID_SECRET: process.env.PLAID_SECRET ?? '',
  PLAID_ENV: process.env.PLAID_ENV ?? 'sandbox',

  // FRED (Federal Reserve Economic Data)
  FRED_API_KEY: process.env.FRED_API_KEY ?? '',

  // Finnhub (optional) — fills the Doji & Coil scan's next-earnings column
  // for symbols missing from data/earnings.json and Idea Engine workups.
  FINNHUB_TOKEN: process.env.FINNHUB_TOKEN ?? '',

  // Anthropic (Idea Engine memos, JACK briefs, the checklist AI bias, Playbook assist)
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? '',

  // Interactive Brokers (TWS API)
  IBKR_HOST: process.env.IBKR_HOST ?? '127.0.0.1',
  IBKR_PORT: parseInt(process.env.IBKR_PORT ?? '7497', 10),
  IBKR_CLIENT_ID: parseInt(process.env.IBKR_CLIENT_ID ?? '1', 10),

  // AI Hedge Fund sidecar (FastAPI in services/ai-hedge-fund via Docker compose)
  // Use 127.0.0.1 not 'localhost' — Node fetch prefers IPv6, and on Windows
  // Docker Desktop's [::1] proxy can hang. Force IPv4.
  HEDGE_FUND_URL: process.env.HEDGE_FUND_URL ?? 'http://127.0.0.1:8001',

  // ── Crypto: Coinbase (read-only CDP API key) ──
  // Create at portal.cdp.coinbase.com with "View" permission only.
  COINBASE_API_KEY_NAME: process.env.COINBASE_API_KEY_NAME ?? '',
  COINBASE_API_PRIVATE_KEY: process.env.COINBASE_API_PRIVATE_KEY ?? '', // EC private key PEM (\n-escaped ok)

  // ── Crypto: on-chain wallets ──
  // Zerion covers EVM chains (one priced multichain call); Helius covers Solana.
  ZERION_API_KEY: process.env.ZERION_API_KEY ?? '',
  HELIUS_API_KEY: process.env.HELIUS_API_KEY ?? '',
  // Comma-separated public addresses (read-only).
  EVM_WALLET_ADDRESSES: process.env.EVM_WALLET_ADDRESSES ?? '',
  SOL_WALLET_ADDRESSES: process.env.SOL_WALLET_ADDRESSES ?? '',

  // ── Tweet feed (src/tweet-feed/) ──
  // Raw strings; defaults and validation live in src/tweet-feed/config.ts.
  // Push alerts reuse ALERT_WEBHOOK_URL (src/alerts/engine.ts) — no ntfy keys here.
  TWEET_FEED_POLL_SEC: process.env.TWEET_FEED_POLL_SEC ?? '',
  TWEET_FEED_ENABLED: process.env.TWEET_FEED_ENABLED ?? '',
  FXTWITTER_BASE_URL: process.env.FXTWITTER_BASE_URL ?? '',
  X_BEARER_TOKEN: process.env.X_BEARER_TOKEN ?? '',
  // Phase 7: news / chart posts → tickers, sentiment, summary (needs ANTHROPIC_API_KEY).
  TWEET_FEED_NEWS_EXTRACTION: process.env.TWEET_FEED_NEWS_EXTRACTION ?? '',
  TWEET_FEED_NEWS_MODEL: process.env.TWEET_FEED_NEWS_MODEL ?? '',
  // Morning checklist's suggested bias (src/checklist/ai-bias.ts); empty = its default model.
  CHECKLIST_AI_MODEL: process.env.CHECKLIST_AI_MODEL ?? '',
  // The Playbook entry's AI assist (src/playbook/assist.ts); empty = its default model.
  PLAYBOOK_AI_MODEL: process.env.PLAYBOOK_AI_MODEL ?? '',
  // The X API as a second reader for protected accounts (OAuth 2.0 user context, src/tweet-feed/xauth.ts).
  X_CLIENT_ID: process.env.X_CLIENT_ID ?? '',
  X_CLIENT_SECRET: process.env.X_CLIENT_SECRET ?? '',
  X_REDIRECT_URI: process.env.X_REDIRECT_URI ?? '',
};

/** Parse a comma/space-separated address list from env into a clean array. */
export function parseAddresses(raw: string): string[] {
  return raw.split(/[\s,]+/).map((a) => a.trim()).filter(Boolean);
}
