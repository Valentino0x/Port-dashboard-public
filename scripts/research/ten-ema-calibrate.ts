/**
 * The 10 EMA study's outcome-blind calibration page (src/research/ten-ema/calibrate.ts).
 *
 *   npm run research:calibrate -- [--out DIR] [--seed S] [--n 30] [--touch-bar at-touch|full] [--research-db PATH] [--main-db PATH] [--factors PATH]
 *
 * Writes DIR/calibration.html (charts without symbols or dates: open it, mark
 * Take / Skip / Unsure, press "Copy my answers" and paste the text back to
 * Claude) and DIR/calibration-key.json (each chart's symbol, date and filter
 * readings, for comparing the answers afterwards; no outcomes). DIR defaults
 * to Documents\ten-ema-study\calibration in the home folder. The touch bar
 * is drawn only from its open to the fill (the default, at-touch: its close,
 * on W/M/Q a whole period's, is outcome information); --touch-bar full draws
 * it whole, for a look only, never for the owner's answers.
 *
 * Read-only: the research store (RESEARCH_DB_PATH, else data/research/bars.db)
 * and the main database (DB_PATH, else data/portfolio.db) are opened with the
 * readonly flag; nothing else is touched, no broker is called. The store may
 * still be downloading; the sample is drawn from what it holds now, and the
 * same seed over the same store gives the same sample.
 */
import os from 'os';
import path from 'path';
import { openReadonlySource, runCalibration } from '../../src/research/ten-ema/calibrate';

function parseFlags(argv: string[]): Record<string, string | true> {
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const eq = key.indexOf('=');
    if (eq >= 0) { flags[key.slice(0, eq)] = key.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; } else flags[key] = true;
  }
  return flags;
}

const flags = parseFlags(process.argv.slice(2));
const str = (k: string): string | undefined => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);
const out = path.resolve(str('out') ?? path.join(os.homedir(), 'Documents', 'ten-ema-study', 'calibration'));
const seed = str('seed') ?? 'ten-ema-calibration-1';
const n = Number(str('n') ?? 30);
const touchBar = str('touch-bar') ?? 'at-touch';
if (touchBar !== 'full' && touchBar !== 'at-touch') {
  console.error('--touch-bar must be full or at-touch');
  process.exit(2);
}
if (!(Number.isInteger(n) && n > 0 && n <= 200)) {
  console.error('--n must be a whole number from 1 to 200');
  process.exit(2);
}

const source = openReadonlySource({ researchDb: str('research-db'), mainDb: str('main-db'), factorsPath: str('factors') });
try {
  const t0 = Date.now();
  const r = runCalibration({ source, seed, n, outDir: out, touchBar });
  const k = r.key;
  console.log(`10 EMA calibration ${k.sampleId}: ${k.sampling.drawn} of ${k.sampling.requested} charts drawn (seed "${seed}", touch bar ${touchBar}, spec v${k.spec.version} ${k.spec.hash.slice(0, 12)}).`);
  console.log(`  pool: ${k.sampling.pool} trade-opening tags from ${k.split.devSymbols} development-split symbols of ${k.split.symbols} in the store`);
  console.log(`  pool by cell: ${Object.entries(k.sampling.poolByCell).map(([c, v]) => `${c} ${v}`).join(', ') || 'none'}`);
  console.log(`  drawn by cell: ${Object.entries(k.sampling.drawnByCell).map(([c, v]) => `${c} ${v}`).join(', ') || 'none'}`);
  if (Object.keys(k.sampling.skipped).length) console.log(`  left out: ${Object.entries(k.sampling.skipped).map(([c, v]) => `${c} ${v}`).join(', ')}`);
  console.log(`  SPY: ${String(k.source.spy)}`);
  console.log(`  page: ${r.files?.html}`);
  console.log(`  key:  ${r.files?.key}  (symbols and dates: don't open it before answering)`);
  console.log(`  ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} finally {
  source.close();
}
