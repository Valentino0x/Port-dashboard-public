/**
 * The strategy's fingerprint for the pre-registration and the confirm-mode
 * check: specHash() (spec.ts) covers every parameter and its prose, and
 * codeHash() the code that applies them, so a change to either shows.
 *
 * codeHash = sha256 over SPEC_VERSION and every src/strategies/ten-ema/*.ts
 * (that folder only, not below it), sorted by file name, each as its name, its
 * byte length and its text with a BOM dropped and line endings normalized to
 * LF (a checkout with CRLF hashes the same). This file reads the disk; the
 * rest of the folder stays pure.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { SPEC_VERSION, specHash } from './spec';

/** src/strategies/ten-ema from the repo root: the same folder whether this runs from src/ (tsx) or dist/. */
export const STRATEGY_SOURCE_DIR = path.resolve(__dirname, '../../..', 'src', 'strategies', 'ten-ema');

/** The source text as hashed: no BOM, LF line endings. */
export const normalizeSource = (text: string): string => text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');

export function codeHash(dir: string = STRATEGY_SOURCE_DIR): string {
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && fs.statSync(path.join(dir, f)).isFile())
    .sort();
  if (!files.length) throw new Error(`codeHash: no .ts files in ${dir}`);
  const h = crypto.createHash('sha256');
  h.update(`ten-ema spec v${SPEC_VERSION}\n`);
  for (const f of files) {
    const text = normalizeSource(fs.readFileSync(path.join(dir, f), 'utf8'));
    h.update(`${f}\n${Buffer.byteLength(text, 'utf8')}\n`);
    h.update(text);
    h.update('\n');
  }
  return h.digest('hex');
}

export interface Fingerprint { specVersion: number; specHash: string; codeHash: string }

/** Both hashes and the version, for PREREG and the confirm mode's check. */
export const fingerprint = (dir?: string): Fingerprint => ({ specVersion: SPEC_VERSION, specHash: specHash(), codeHash: codeHash(dir) });
