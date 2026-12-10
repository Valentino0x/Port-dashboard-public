import axios from 'axios';
import { env } from '../../config/env';
import { RawWalletHolding, DUST_USD } from './transform';
import { WRAPPED_SOL_MINT } from './solana-prices';

interface HeliusAsset {
  id?: string;   // the SPL mint address
  interface?: string;
  token_info?: {
    symbol?: string;
    balance?: number;
    decimals?: number;
    price_info?: { price_per_token?: number; total_price?: number };
  };
  content?: { metadata?: { symbol?: string } };
}
interface HeliusResult {
  items?: HeliusAsset[];
  nativeBalance?: { lamports?: number; price_per_sol?: number; total_price?: number };
}

/** Fetch one Solana address's native SOL + priced SPL tokens via Helius DAS. */
export async function fetchHeliusHoldings(address: string): Promise<RawWalletHolding[]> {
  const res = await axios.post<{ result?: HeliusResult }>(
    `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`,
    {
      jsonrpc: '2.0',
      id: 'pd',
      method: 'getAssetsByOwner',
      params: {
        ownerAddress: address,
        page: 1,
        limit: 1000,
        displayOptions: { showFungible: true, showNativeBalance: true },
      },
    },
    { timeout: 12_000 },
  );

  const result = res.data?.result ?? {};
  const out: RawWalletHolding[] = [];

  // Native SOL
  const nb = result.nativeBalance;
  if (nb?.lamports) {
    const qty = nb.lamports / 1e9;
    const value = typeof nb.total_price === 'number' ? nb.total_price : (nb.price_per_sol ? qty * nb.price_per_sol : 0);
    if (value >= DUST_USD && qty > 0) {
      out.push({
        symbol: 'SOL', quantity: qty, price: value / qty, value,
        dayPnL: 0, dayPnLPercent: 0, chain: 'solana', mint: WRAPPED_SOL_MINT,
      });
    }
  }

  // SPL fungible tokens
  for (const it of result.items ?? []) {
    if (it.interface !== 'FungibleToken' && it.interface !== 'FungibleAsset') continue;
    const ti = it.token_info ?? {};
    const pi = ti.price_info ?? {};
    const qty = (ti.balance ?? 0) / Math.pow(10, ti.decimals ?? 0);
    const value = typeof pi.total_price === 'number' ? pi.total_price : (pi.price_per_token ? qty * pi.price_per_token : 0);
    if (value < DUST_USD || qty <= 0) continue;
    const symbol = (ti.symbol ?? it.content?.metadata?.symbol ?? '').toUpperCase();
    if (!symbol) continue;
    out.push({
      symbol,
      quantity: qty,
      price: pi.price_per_token ?? value / qty,
      value,
      dayPnL: 0,
      dayPnLPercent: 0,
      chain: 'solana',
      mint: it.id,
    });
  }
  return out;
}
