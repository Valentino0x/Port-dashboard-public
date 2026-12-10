/**
 * HTML → PNG / PDF through Electron (electron/render-pages.cjs, a separate
 * process under the system's Electron binary — the backend itself is plain
 * Node). Extracted from src/daily-five/render.ts so the 10 EMA study's report
 * (src/research/ten-ema/report/pdf.ts) renders its PDF the same way; Daily
 * Five re-exports both names, unchanged.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

export type RenderJob =
  | { html: string; png: { path: string; width: number; height: number } }
  | { html: string; pdf: { path: string; footer: string } };

const RENDER_SCRIPT = path.resolve(__dirname, '../../electron/render-pages.cjs');

let rendering: Promise<unknown> = Promise.resolve();

/** Run render jobs in one Electron process (serialized: one at a time). */
export function runElectronJobs(jobs: RenderJob[], timeoutMs = 120_000): Promise<{ ok: boolean; error?: string }[]> {
  const run = async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bin = require('electron') as unknown as string;
    if (typeof bin !== 'string' || !fs.existsSync(bin)) throw new Error('Electron binary not found (npm install)');
    const jobFile = path.join(path.dirname((jobs[0] as { html: string }).html), 'jobs.json');
    fs.writeFileSync(jobFile, JSON.stringify({ jobs }), 'utf8');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // set inside VS Code; Electron would start as plain Node
    return new Promise<{ ok: boolean; error?: string }[]>((resolve, reject) => {
      const child = spawn(bin, [RENDER_SCRIPT, jobFile], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error(`render timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
      child.stdout.on('data', (d) => { out += String(d); });
      child.stderr.on('data', (d) => { err += String(d); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const line = out.split('\n').reverse().find((l) => l.startsWith('{"results"'));
        if (!line) { reject(new Error(`renderer exited ${code}: ${(err || out).trim().slice(-400)}`)); return; }
        try { resolve((JSON.parse(line) as { results: { ok: boolean; error?: string }[] }).results); } catch (e) { reject(e); }
      });
    });
  };
  const p = rendering.then(run, run);
  rendering = p.catch(() => undefined);
  return p;
}
