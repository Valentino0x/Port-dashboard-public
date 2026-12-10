/**
 * Daily Five routes (src/daily-five/):
 *   GET  /api/daily-five                     recent lists, the ready session, X posting status
 *   GET  /api/daily-five/scorecard           private scorecard (1/5/20-session excess vs SPY)
 *   GET  /api/daily-five/:date               one list: facts, text, thread, checks, files, what blocks posting
 *   POST /api/daily-five/build               { date?, force? } build (or rebuild) a draft
 *   POST /api/daily-five/:date/render        re-render the card / charts / PDF / Substack files
 *   PUT  /api/daily-five/:date/posts         { texts: string[] } edit the thread
 *   POST /api/daily-five/:date/post          { confirm: true } approve and post the thread to X
 *   POST /api/daily-five/:date/skip|unskip   set aside / bring back a draft
 *   GET  /api/daily-five/:date/file/:name    a rendered file (?download=1 to save it)
 */
import fs from 'fs';
import path from 'path';
import { Router, Request, Response } from 'express';
import {
  approveAndPost, buildDailyFive, editPosts, getList, isBuilding, postBlockers, readySession, renderRecord, skipList, unskipList,
} from '../daily-five';
import { listRecent } from '../daily-five/db';
import { listDir, pdfName } from '../daily-five/render';
import { scorecard } from '../daily-five/scorecard';
import { xUserStatus } from '../tweet-feed/xauth';

export const dailyFiveRouter = Router();

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*\.(png|pdf|md|html)$/;
const TYPES: Record<string, string> = { png: 'image/png', pdf: 'application/pdf', md: 'text/markdown; charset=utf-8', html: 'text/html; charset=utf-8' };

function fail(res: Response, err: unknown, status = 400): void {
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

function dateParam(req: Request, res: Response): string | null {
  const d = String(req.params.date ?? '');
  if (!DATE.test(d)) { fail(res, new Error('date must be YYYY-MM-DD')); return null; }
  return d;
}

function xPosting() {
  const x = xUserStatus();
  return { configured: x.configured, connected: x.connected, canPost: x.canPost, user: x.user?.username ?? null, grantedScopes: x.grantedScopes };
}

function view(date: string) {
  const rec = getList(date);
  if (!rec) return null;
  const dir = listDir(date);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => FILE.test(n)) : [];
  return { ...rec, files, pdf: pdfName(date), blockers: rec.status === 'skipped' || rec.status === 'posted' ? [] : postBlockers(rec) };
}

dailyFiveRouter.get('/api/daily-five', (_req, res) => {
  try {
    res.json({ lists: listRecent(30), ready: readySession(), building: isBuilding(), x: xPosting() });
  } catch (err) {
    fail(res, err, 500);
  }
});

dailyFiveRouter.get('/api/daily-five/scorecard', (_req, res) => {
  try { res.json(scorecard()); } catch (err) { fail(res, err, 500); }
});

dailyFiveRouter.post('/api/daily-five/build', async (req, res) => {
  try {
    const body = (req.body ?? {}) as { date?: string; force?: boolean };
    if (body.date !== undefined && !DATE.test(body.date)) { fail(res, new Error('date must be YYYY-MM-DD')); return; }
    const rec = await buildDailyFive({ date: body.date, force: body.force === true, trigger: 'manual', notify: false });
    res.json(rec ? view(rec.date) : null);
  } catch (err) {
    fail(res, err);
  }
});

dailyFiveRouter.get('/api/daily-five/:date', (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  try {
    const v = view(date);
    if (!v) { fail(res, new Error(`no Daily Five for ${date}`), 404); return; }
    res.json({ ...v, x: xPosting() });
  } catch (err) {
    fail(res, err, 500);
  }
});

dailyFiveRouter.post('/api/daily-five/:date/render', async (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  try { await renderRecord(date); res.json(view(date)); } catch (err) { fail(res, err); }
});

dailyFiveRouter.put('/api/daily-five/:date/posts', (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  try {
    const texts = (req.body as { texts?: unknown })?.texts;
    if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) { fail(res, new Error('texts must be an array of strings')); return; }
    editPosts(date, texts as string[]);
    res.json(view(date));
  } catch (err) {
    fail(res, err);
  }
});

dailyFiveRouter.post('/api/daily-five/:date/post', async (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  if ((req.body as { confirm?: unknown })?.confirm !== true) { fail(res, new Error('posting needs { confirm: true }')); return; }
  try {
    await approveAndPost(date);
    res.json(view(date));
  } catch (err) {
    fail(res, err);
  }
});

dailyFiveRouter.post('/api/daily-five/:date/skip', (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  try {
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim().slice(0, 200) : undefined;
    skipList(date, reason);
    res.json(view(date));
  } catch (err) {
    fail(res, err);
  }
});

dailyFiveRouter.post('/api/daily-five/:date/unskip', (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  try { unskipList(date); res.json(view(date)); } catch (err) { fail(res, err); }
});

dailyFiveRouter.get('/api/daily-five/:date/file/:name', (req, res) => {
  const date = dateParam(req, res);
  if (!date) return;
  const name = String(req.params.name ?? '');
  if (!FILE.test(name) || name.includes('..')) { fail(res, new Error('bad file name')); return; }
  const file = path.join(listDir(date), name);
  if (!fs.existsSync(file)) { fail(res, new Error(`${name} hasn't been rendered`), 404); return; }
  const ext = name.slice(name.lastIndexOf('.') + 1);
  res.setHeader('Content-Type', TYPES[ext] ?? 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.download === '1') res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/"/g, '')}"`);
  fs.createReadStream(file).pipe(res);
});
