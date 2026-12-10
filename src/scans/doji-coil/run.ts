/**
 * CLI: run the Doji & Coil scan and write the HTML report.
 *
 *   npm run scan:doji -- --source fixture --out data/doji-coil-sample.html
 *   npm run scan:doji -- --symbols SEI,IAG,CAT --out data/doji-coil.html
 *
 * The default source is TradeStation via the dashboard's saved OAuth token
 * (run the dashboard and authenticate once first). Without --symbols the
 * Idea Engine universe is scanned.
 */
import fs from 'fs';
import path from 'path';
import { env } from '../../config/env';
import { getDb } from '../../db/schema';
import { activeUniverseTickers } from '../../db/ideas';
import { restoreToken } from '../../brokers/tradestation/auth';
import { makeTradeStationSource } from './bars';
import { FIXTURE_SYMBOLS, makeFixtureBars } from './fixture';
import { defaultEarnings, defaultOptionsNotes } from './providers';
import { renderPage } from './render';
import { scan, ScanOptions } from './scan';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const source = arg('source') ?? 'tradestation';
  const out = path.resolve(arg('out') ?? `data/doji-coil${source === 'fixture' ? '-sample' : ''}.html`);
  const symbolsArg = arg('symbols');

  let opts: Pick<ScanOptions, 'symbols' | 'getBars' | 'prepare' | 'getEarnings' | 'getOptionsNotes'>;
  if (source === 'fixture') {
    opts = { symbols: symbolsArg ? symbolsArg.split(',') : FIXTURE_SYMBOLS, getBars: makeFixtureBars() };
  } else {
    getDb();
    if (!restoreToken()) throw new Error('TradeStation not authenticated — start the dashboard and sign in first');
    const src = makeTradeStationSource();
    opts = {
      symbols: symbolsArg ? symbolsArg.split(',') : activeUniverseTickers(),
      getBars: src.getBars,
      prepare: src.prepare,
      getEarnings: defaultEarnings(env.FINNHUB_TOKEN || undefined),
      getOptionsNotes: defaultOptionsNotes,
    };
  }
  if (!opts.symbols.length) throw new Error('no symbols — pass --symbols or populate the Idea Engine universe');

  const result = await scan({
    ...opts,
    log: (m) => console.log(`[doji-coil] ${m}`),
    onProgress: (done, total, symbol, phase) => {
      if (done === total || done % 10 === 0) console.log(`[doji-coil] ${phase} ${done}/${total} (${symbol})`);
    },
  });

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, renderPage(result));
  console.log(`[doji-coil] ${result.rows.length} candidates from ${result.scanned} symbols (as of ${result.asOf}) -> ${out}`);
  for (const r of result.rows) {
    const sig = [...r.doji.map((s) => `doji ${s.tf} ${s.state}`), ...r.coil.map((s) => `coil ${s.tf} ${s.state}`)].join('; ');
    console.log(`  ${r.symbol.padEnd(6)} ${sig}`);
  }
  if (result.errors.length) console.log(`[doji-coil] skipped: ${result.errors.map((e) => `${e.symbol} (${e.error})`).join(', ')}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
