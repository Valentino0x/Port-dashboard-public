import axios from 'axios';
import { env } from '../../config/env';
import { RawWalletHolding } from './transform';
import { WRAPPED_SOL_MINT } from './solana-prices';

const ZERION_URL = 'https://api.zerion.io/v1';

// Zerion authenticates with the API key as the Basic-auth username (empty password).
function authHeader(): string {
  return 'Basic ' + Buffer.from(`${env.ZERION_API_KEY}:`).toString('base64');
}

interface ZerionPosition {
  attributes?: {
    quantity?: { float?: number };
    value?: number | null;
    price?: number;
    changes?: { absolute_1d?: number; percent_1d?: number } | null;
    fungible_info?: {
      symbol?: string;
      /** One entry per chain the asset exists on — must be matched to this position's chain. */
      implementations?: Array<{ chain_id?: string; address?: string | null }>;
    };
  };
  relationships?: { chain?: { data?: { id?: string } } };
}

/** Fetch one EVM address's priced multichain token positions from Zerion. */
export async function fetchZerionHoldings(address: string): Promise<RawWalletHolding[]> {
  const res = await axios.get<{ data?: ZerionPosition[] }>(
    `${ZERION_URL}/wallets/${address}/positions/`,
    {
      params: { 'filter[positions]': 'only_simple', currency: 'usd', 'filter[trash]': 'only_non_trash' },
      headers: { accept: 'application/json', authorization: authHeader() },
      timeout: 12_000,
    },
  );

  const out: RawWalletHolding[] = [];
  for (const p of res.data?.data ?? []) {
    const a = p.attributes ?? {};
    const value = typeof a.value === 'number' ? a.value : 0;
    if (!value) continue;
    const symbol = (a.fungible_info?.symbol ?? '').toUpperCase();
    if (!symbol) continue;
    const quantity = a.quantity?.float ?? 0;
    const chain = p.relationships?.chain?.data?.id ?? 'ethereum';
    // implementations spans every chain the symbol exists on, so pick this position's.
    // Native SOL is listed with a null address; Jupiter prices it as wrapped SOL.
    const impl = a.fungible_info?.implementations?.find((i) => i.chain_id === chain);
    const mint = chain === 'solana'
      ? (impl?.address ?? (symbol === 'SOL' ? WRAPPED_SOL_MINT : undefined))
      : undefined;
    const price = typeof a.price === 'number' ? a.price : (quantity ? value / quantity : 0);
    out.push({
      symbol,
      quantity,
      price,
      value,
      dayPnL: a.changes?.absolute_1d ?? 0,
      dayPnLPercent: a.changes?.percent_1d ?? 0,
      chain,
      mint,
    });
  }
  return out;
}
