/**
 * The harness's fingerprint, the third pinned hash beside specHash and
 * codeHash (the confirm and holdout gates check all three): sha256 over every
 * file that decides what the study computes, other than the strategy folder
 * (codeHash) —
 *  - src/research/ten-ema/**  except report/ (rendering only: changing a
 *    table's layout never changes a number);
 *  - the bar plumbing: src/research/store/resample.ts and pack.ts;
 *  - the indicators the strategy and the context read:
 *    src/ideas/indicators.ts (xAverage, the EMA), src/jack/event-study.ts
 *    (clusterZ, quantile), src/factors/math.ts (the basket rule calibrate.ts
 *    reads), src/util/et-wall.ts and src/util/market-hours.ts (sessions),
 *    src/calendar/mechanics.ts (isEarlyClose: where an early-close session's
 *    bars end);
 *  - the universe's lists: src/research/fetch/tiers.ts (the leveraged and
 *    inverse funds, by symbol and by name);
 *  - the CLI, scripts/research/ten-ema.ts (its gates).
 * The data the harness reads besides bars (the theme baskets, the name map
 * the leveraged rule reads) is fingerprinted per run instead (run.ts
 * inputsFingerprint) and checked by the holdout gate.
 * Each file is hashed as its repo path, its byte length and its text with a
 * BOM dropped and line endings normalized to LF, in path order.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const REPO_ROOT = path.resolve(__dirname, '../../..');

export const HARNESS_FILES_FIXED = [
  'src/research/store/resample.ts',
  'src/research/store/pack.ts',
  'src/ideas/indicators.ts',
  'src/jack/event-study.ts',
  'src/factors/math.ts',
  'src/util/et-wall.ts',
  'src/util/market-hours.ts',
  'src/calendar/mechanics.ts',
  'src/research/fetch/tiers.ts',
  'scripts/research/ten-ema.ts',
];

/** The files the hash covers, as repo paths, sorted. */
export function harnessFiles(root: string = REPO_ROOT): string[] {
  const dir = path.join(root, 'src', 'research', 'ten-ema');
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) { if (f !== 'report') walk(p); } else if (f.endsWith('.ts')) out.push(path.relative(root, p).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  for (const f of HARNESS_FILES_FIXED) if (fs.existsSync(path.join(root, f))) out.push(f);
  return [...new Set(out)].sort();
}

export function harnessHash(root: string = REPO_ROOT): string {
  const h = crypto.createHash('sha256');
  for (const f of harnessFiles(root)) {
    const text = fs.readFileSync(path.join(root, f), 'utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    h.update(`${f}\n${Buffer.byteLength(text, 'utf8')}\n`);
    h.update(text);
    h.update('\n');
  }
  return h.digest('hex');
}
