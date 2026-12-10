/**
 * Nightly scan runner: refresh bars → run every setup over the universe →
 * rank + persist hits → generate technical memos for the top N → write
 * markdown files under memos/<date>/. Exposes in-memory progress for the
 * dashboard to poll while a scan runs.
 */
import fs from 'fs';
import path from 'path';
import {
  activeUniverseTickers,
  addScanCost,
  createScan,
  finishScan,
  getBars,
  getHit,
  hitsForScan,
  latestBarDate,
  saveMemo,
  upsertHit,
  HitRow,
} from '../db/ideas';
import { barsVerifyIdle, barsVerifyStatus, finishNightlyVerify, lastTradingDay, nightlyVerifyPlan, refreshBars } from './bars';
import { generateTechnicalMemo } from './memo';
import { SETUPS } from './setups';
import { ScanProgress, SetupHit } from './types';

/** How many top-ranked hits get an LLM memo each night (rest keep stats only). */
const MEMO_TOP_N = 6;
/** Enough daily bars for the monthly streak context (~5 years). */
const BARS_FOR_SCAN = 1400;

export const MEMO_DIR = path.resolve('./memos');

let progress: ScanProgress = { running: false, scanId: null, phase: 'idle', done: 0, total: 0, detail: '' };

export function getScanProgress(): ScanProgress {
  return { ...progress };
}

export interface ScanSummary {
  scanId: number;
  scanDate: string;
  universeCount: number;
  hitCount: number;
  memoCount: number;
  costUsd: number;
  staleSymbols: string[];
  failedSymbols: { symbol: string; error: string }[];
}

type ScanCompleteHook = (summary: ScanSummary) => void;
const scanCompleteHooks: ScanCompleteHook[] = [];

/**
 * Register a callback fired after every completed scan — covers all three
 * trigger paths (cron/startup scheduler, manual POST, CLI) since they all
 * funnel through runIdeaScan. Hook errors are logged, never thrown.
 */
export function onScanComplete(hook: ScanCompleteHook): void {
  scanCompleteHooks.push(hook);
}

export async function runIdeaScan(
  trigger: 'cron' | 'manual' | 'startup',
  opts: { memos?: boolean } = {},
): Promise<ScanSummary> {
  if (progress.running) throw new Error('A scan is already running');
  progress = { running: true, scanId: null, phase: 'bars', done: 0, total: 0, detail: 'refreshing daily bars' };
  let scanId: number | null = null;

  try {
    // One pool on TradeStation's barcharts at a time: a manual bar verify
    // (POST /api/ideas/bars/verify) runs to the end first (that route refuses
    // while a scan runs), since two 3-worker pools trip its 429s.
    if (barsVerifyStatus().running) {
      progress = { ...progress, detail: 'waiting for the bar verify to finish' };
      await barsVerifyIdle();
      progress = { ...progress, detail: 'refreshing daily bars' };
    }
    const tickers = activeUniverseTickers();
    if (tickers.length === 0) {
      scanId = createScan(lastTradingDay(), trigger);
      finishScan(scanId, { status: 'done', universeCount: 0, hitCount: 0 });
      progress = { running: false, scanId, phase: 'done', done: 0, total: 0, detail: 'universe is empty' };
      return { scanId, scanDate: lastTradingDay(), universeCount: 0, hitCount: 0, memoCount: 0, costUsd: 0, staleSymbols: [], failedSymbols: [] };
    }

    // Tonight's slice of the rolling full compare (every stored symbol on the
    // first scan after the split heal shipped); see src/ideas/bars.ts.
    const verifyPlan = nightlyVerifyPlan(tickers);
    const refresh = await refreshBars(tickers, (done, total, symbol) => {
      progress = { ...progress, done, total, detail: symbol };
    }, { verify: verifyPlan.symbols, verifySource: verifyPlan.full ? 'first-pass' : 'rolling' });
    const verifyNote = finishNightlyVerify(verifyPlan, refresh);
    if (verifyNote) console.log(`[ideas] ${verifyNote}`);

    // Effective scan date = newest bar we actually have. Self-corrects for
    // market holidays (Monday holiday resolves to Friday's data).
    let scanDate = '';
    for (const t of tickers) {
      const d = latestBarDate(t);
      if (d && d > scanDate) scanDate = d;
    }
    if (!scanDate) throw new Error('No bar data for any symbol — check TradeStation credentials');

    scanId = createScan(scanDate, trigger);
    progress = { running: true, scanId, phase: 'scanning', done: 0, total: tickers.length, detail: '' };

    const hits: SetupHit[] = [];
    const stale: string[] = [];

    // Market regime for 10 EMA empirical filter: SPY > 50d SMA (prior/latest close).
    const spyBars = getBars('SPY', 60);
    let spyAbove50: boolean | null = null;
    if (spyBars.length >= 50) {
      const tail50 = spyBars.slice(-50);
      const sma50 = tail50.reduce((s, b) => s + b.close, 0) / 50;
      spyAbove50 = tail50[tail50.length - 1].close > sma50;
    }

    let scanned = 0;
    for (const t of tickers) {
      const bars = getBars(t, BARS_FOR_SCAN);
      const latest = bars.length > 0 ? bars[bars.length - 1].date : null;
      if (latest === scanDate) {
        for (const setup of SETUPS) {
          if (bars.length < setup.minBars) continue;
          try {
            const hit = setup.scan(t, bars);
            if (hit) {
              if (spyAbove50 !== null && hit.setupKey.startsWith('ten-ema')) {
                hit.stats['market regime'] = spyAbove50 ? 'SPY > 50d (Favorable)' : 'SPY < 50d (Headwind)';
                if (!spyAbove50 && hit.setupKey === 'ten-ema-tag' && hit.stats['side'] === 'above') {
                  hit.score = Math.max(1, Math.round((hit.score - 15) * 10) / 10);
                }
              }
              hits.push(hit);
            }
          } catch (e) {
            console.error(`[ideas] ${setup.key} failed on ${t}: ${(e as Error).message}`);
          }
        }
      } else if (latest) {
        stale.push(t); // bars exist but didn't refresh to the scan date
      }
      scanned++;
      progress = { ...progress, done: scanned, detail: t };
    }

    hits.sort((a, b) => b.score - a.score);
    const hitIds = new Map<SetupHit, number>();
    for (const h of hits) hitIds.set(h, upsertHit(scanId, scanDate, h));

    // Memos for the top N (skip hits that already have one from an earlier
    // scan tonight — they cost tokens).
    let memoCount = 0;
    let costUsd = 0;
    if (opts.memos !== false) {
      const top = hits.slice(0, MEMO_TOP_N);
      progress = { running: true, scanId, phase: 'memos', done: 0, total: top.length, detail: '' };
      let done = 0;
      for (const h of top) {
        const id = hitIds.get(h)!;
        const row = getHit(id);
        // Template fallbacks (bad/missing API key at the time) don't count as
        // memos — retry them so a later run with a working key upgrades them.
        const hasRealMemo = Boolean(row?.memo_md) && !row!.memo_model?.startsWith('template');
        if (row && !hasRealMemo) {
          const memo = await generateTechnicalMemo(h, scanDate);
          saveMemo(id, memo.memoMd, memo.threadMd, memo.model);
          addScanCost(scanId, memo.usage?.estimated_cost_usd);
          costUsd += memo.usage?.estimated_cost_usd ?? 0;
          memoCount++;
        }
        done++;
        progress = { ...progress, done, detail: h.ticker };
      }
    }

    writeMemoFiles(scanId, scanDate);
    finishScan(scanId, { status: 'done', universeCount: tickers.length, hitCount: hits.length });
    progress = { running: false, scanId, phase: 'done', done: 0, total: 0, detail: `${hits.length} hits` };

    const summary: ScanSummary = {
      scanId,
      scanDate,
      universeCount: tickers.length,
      hitCount: hits.length,
      memoCount,
      costUsd,
      staleSymbols: stale,
      failedSymbols: refresh.failed,
    };
    for (const hook of scanCompleteHooks) {
      try {
        hook(summary);
      } catch (e) {
        console.error('[ideas] scan-complete hook failed:', String(e));
      }
    }
    return summary;
  } catch (e) {
    if (scanId !== null) {
      finishScan(scanId, { status: 'error', error: (e as Error).message });
    }
    progress = { running: false, scanId, phase: 'error', done: 0, total: 0, detail: (e as Error).message };
    throw e;
  }
}

function safeFileName(s: string): string {
  return s.replace(/[^A-Za-z0-9.\-]/g, '-');
}

/** Write per-hit memo files plus a ranked digest README for the night. */
function writeMemoFiles(scanId: number, scanDate: string): void {
  const rows = hitsForScan(scanId);
  if (rows.length === 0) return;
  const dir = path.join(MEMO_DIR, scanDate);
  fs.mkdirSync(dir, { recursive: true });

  const digest: string[] = [
    `# Idea scan — ${scanDate}`,
    '',
    '| # | Ticker | Setup | Score | Memo |',
    '|---|--------|-------|-------|------|',
  ];
  rows.forEach((row, i) => {
    const file = writeHitMemoFile(row);
    digest.push(
      `| ${i + 1} | ${row.ticker} | ${row.setup_name} | ${row.score} | ${file ? `[${file}](./${file})` : '—'} |`,
    );
  });
  fs.writeFileSync(path.join(dir, 'README.md'), digest.join('\n') + '\n', 'utf8');
}

/** Where a hit's memo and workup files live: memos/<scan date>/<ticker>-<setup>[-workup].md. */
export function hitFilePaths(row: Pick<HitRow, 'scan_date' | 'ticker' | 'setup_key'>): { dir: string; memo: string; workup: string } {
  const dir = path.join(MEMO_DIR, row.scan_date);
  const base = `${safeFileName(row.ticker)}-${safeFileName(row.setup_key)}`;
  return { dir, memo: path.join(dir, `${base}.md`), workup: path.join(dir, `${base}-workup.md`) };
}

/** Write (or refresh) a hit's memo file, memo + X thread; returns the file name, '' when it has no memo. */
export function writeHitMemoFile(row: HitRow): string {
  if (!row.memo_md) return '';
  const { dir, memo } = hitFilePaths(row);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memo, `${row.memo_md}\n\n---\n\n## X Thread\n\n${row.thread_md ?? ''}\n`, 'utf8');
  return path.basename(memo);
}

/** Write (or refresh) the workup file for a hit; returns the path. */
export function writeWorkupFile(row: HitRow): string {
  const { dir, workup } = hitFilePaths(row);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(workup, (row.workup_md ?? '') + '\n', 'utf8');
  return workup;
}
