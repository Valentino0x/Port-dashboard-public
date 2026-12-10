/**
 * Morning checklist routes (src/checklist/, Playbook Phase 3). Settings are
 * edited through PUT /api/settings (actionable.ts). Research and journaling
 * only; nothing here places, changes or cancels an order.
 *
 *   GET    /api/checklist/today?compact=1             TodayResponse
 *   GET    /api/checklist/status                      ChecklistStatus
 *   GET    /api/checklist/sessions?kind&from&to&limit SessionSummary[], newest first (limit 60, at most 400)
 *   POST   /api/checklist/sessions                    { kind, session_date } → 201 SessionView (reading) / 200 when it existed
 *   GET    /api/checklist/sessions/:id                SessionView
 *   PUT    /api/checklist/sessions/:id                bias, conviction, game plan (editable only); review fields (always)
 *   PUT    /api/checklist/sessions/:id/items/:itemKey { user_value?, note?, checked? } → ItemView
 *   POST   /api/checklist/sessions/:id/refresh        → 202 SessionView (409 locked or past)
 *   POST   /api/checklist/sessions/:id/lock
 *   POST   /api/checklist/sessions/:id/unlock         { confirm: true }
 *   POST   /api/checklist/sessions/:id/ai             → { session, outcome } (a paid call; up to about 60 s)
 *   PUT    /api/checklist/sessions/:id/sip/order      { uids } → SipRow[] (active, in order)
 *   POST   /api/checklist/sessions/:id/sip            { ticker, ...SipPatch } → 201 SipRow (200 when it turned a suggestion active)
 *   PUT    /api/checklist/sessions/:id/sip/:uid       SipPatch → SipRow
 *   POST   /api/checklist/sessions/:id/sip/:uid/accept|dismiss
 *   DELETE /api/checklist/sessions/:id/sip/:uid       → { ok, dismissed }
 *   GET    /api/checklist/templates/:kind             TemplateView
 *   PUT    /api/checklist/templates/:kind             { items } → TemplateView (409 { error, item_keys })
 *   GET    /api/checklist/bias-history?from&to   BiasHistoryResponse (Phase 5: your calls and the AI's, graded by you)
 *   GET    /api/checklist/weeks/:monday/review   WeekReview (Phase 5, computed on read)
 *
 * Errors are `{ error, ...extra }` with 400 / 404 / 409.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { bodyObject, cleanDate, cleanEnum, cleanId } from '../playbook/fields';
import { PlaybookError } from '../playbook/types';
import { etToday, isTradingDay } from '../util/market-hours';
import { runAiBias } from '../checklist/ai-bias';
import { biasHistory, weekReview } from '../checklist/history';
import { checklistStatus } from '../checklist/index';
import {
  addSip, checklistNow, createSession, getSessionView, listSessions, lockSession, refreshSession, removeSip, reorderSip,
  setSipStatus, todayResponse, unlockSession, updateItem, updateSession, updateSip, weekOf,
} from '../checklist/sessions';
import { ensureChecklistSeeded, getTemplate, KINDS, saveTemplate } from '../checklist/templates';
import type { ChecklistKind } from '../checklist/types';

export const checklistRouter = Router();

const idParam = (req: Request) => cleanId('id', req.params.id);
const uidParam = (req: Request) => String(req.params.uid ?? '');
function kindParam(req: Request): ChecklistKind {
  const k = req.params.kind;
  if (k !== 'daily' && k !== 'weekly') throw new PlaybookError(400, 'kind: must be daily or weekly');
  return k;
}

// The templates are written on the checklist's first use, so every route seeds first (once per connection).
checklistRouter.use('/api/checklist', (_req: Request, _res: Response, next: NextFunction) => {
  ensureChecklistSeeded();
  next();
});

checklistRouter.get('/api/checklist/today', async (req: Request, res: Response) => {
  res.json(await todayResponse({ compact: req.query.compact === '1' || req.query.compact === 'true' }));
});

checklistRouter.get('/api/checklist/status', (_req: Request, res: Response) => {
  res.json(checklistStatus());
});

checklistRouter.get('/api/checklist/sessions', (req: Request, res: Response) => {
  const q = req.query as Record<string, unknown>;
  let limit: number | undefined;
  if (q.limit !== undefined && q.limit !== '') {
    if (typeof q.limit !== 'string' || !/^\d+$/.test(q.limit) || Number(q.limit) < 1) throw new PlaybookError(400, 'limit: a whole number from 1');
    limit = Math.min(Number(q.limit), 400);
  }
  res.json(listSessions({
    kind: cleanEnum('kind', q.kind, KINDS) ?? undefined,
    from: cleanDate('from', q.from) ?? undefined,
    to: cleanDate('to', q.to) ?? undefined,
    limit,
  }));
});

checklistRouter.post('/api/checklist/sessions', async (req: Request, res: Response) => {
  const body = bodyObject(req.body);
  const kind = cleanEnum('kind', body.kind, KINDS);
  if (!kind) throw new PlaybookError(400, 'kind: daily or weekly');
  const date = cleanDate('session_date', body.session_date);
  if (!date) throw new PlaybookError(400, 'session_date: required');
  const now = checklistNow();
  if (kind === 'daily') {
    if (!isTradingDay(date)) throw new PlaybookError(400, `${date} is not a trading day: no daily checklist`);
    if (date !== etToday(now)) throw new PlaybookError(400, `a daily checklist is created for today only (${etToday(now)})`);
  } else {
    const w = weekOf(now);
    if (!w.due || date !== w.monday) throw new PlaybookError(400, 'the weekly opens Sunday 18:00 ET');
  }
  const { view, created } = await createSession(kind, date, { createdBy: 'manual', now, wait: false });
  res.status(created ? 201 : 200).json(view);
});

checklistRouter.get('/api/checklist/sessions/:id', (req: Request, res: Response) => {
  const view = getSessionView(idParam(req));
  if (!view) throw new PlaybookError(404, 'session not found');
  res.json(view);
});

checklistRouter.put('/api/checklist/sessions/:id', (req: Request, res: Response) => {
  res.json(updateSession(idParam(req), req.body));
});

checklistRouter.put('/api/checklist/sessions/:id/items/:itemKey', (req: Request, res: Response) => {
  res.json(updateItem(idParam(req), String(req.params.itemKey ?? ''), req.body));
});

checklistRouter.post('/api/checklist/sessions/:id/refresh', async (req: Request, res: Response) => {
  res.status(202).json(await refreshSession(idParam(req), { wait: false, by: 'manual' }));
});

checklistRouter.post('/api/checklist/sessions/:id/lock', (req: Request, res: Response) => {
  res.json(lockSession(idParam(req)));
});

checklistRouter.post('/api/checklist/sessions/:id/unlock', (req: Request, res: Response) => {
  res.json(unlockSession(idParam(req), req.body));
});

checklistRouter.post('/api/checklist/sessions/:id/ai', async (req: Request, res: Response) => {
  res.json(await runAiBias(idParam(req)));
});

// Before /sip/:uid, which would otherwise take 'order' as a uid.
checklistRouter.put('/api/checklist/sessions/:id/sip/order', (req: Request, res: Response) => {
  res.json(reorderSip(idParam(req), req.body));
});

checklistRouter.post('/api/checklist/sessions/:id/sip', (req: Request, res: Response) => {
  const { row, created } = addSip(idParam(req), req.body);
  res.status(created ? 201 : 200).json(row);
});

checklistRouter.put('/api/checklist/sessions/:id/sip/:uid', (req: Request, res: Response) => {
  res.json(updateSip(idParam(req), uidParam(req), req.body));
});

checklistRouter.post('/api/checklist/sessions/:id/sip/:uid/accept', (req: Request, res: Response) => {
  res.json(setSipStatus(idParam(req), uidParam(req), 'active'));
});

checklistRouter.post('/api/checklist/sessions/:id/sip/:uid/dismiss', (req: Request, res: Response) => {
  res.json(setSipStatus(idParam(req), uidParam(req), 'dismissed'));
});

checklistRouter.delete('/api/checklist/sessions/:id/sip/:uid', (req: Request, res: Response) => {
  res.json(removeSip(idParam(req), uidParam(req)));
});

checklistRouter.get('/api/checklist/templates/:kind', (req: Request, res: Response) => {
  res.json(getTemplate(kindParam(req)));
});

checklistRouter.put('/api/checklist/templates/:kind', (req: Request, res: Response) => {
  res.json(saveTemplate(kindParam(req), req.body));
});

checklistRouter.get('/api/checklist/bias-history', (req: Request, res: Response) => {
  res.json(biasHistory(req.query as Record<string, unknown>));
});
checklistRouter.get('/api/checklist/weeks/:monday/review', (req: Request, res: Response) => {
  res.json(weekReview(String(req.params.monday ?? '')));
});

// ── Errors: JSON for everything under /api/checklist ──

checklistRouter.use('/api/checklist', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(err); return; }
  if (err instanceof PlaybookError) { res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) }); return; }
  const e = err as { status?: number; statusCode?: number; code?: string; message?: string };
  // Backstops for a constraint the cleaning above should already have caught.
  if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE') { res.status(409).json({ error: 'already exists' }); return; }
  if (e?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') { res.status(409).json({ error: 'still referenced, or refers to something missing' }); return; }
  if (e?.code === 'SQLITE_CONSTRAINT_CHECK') { res.status(400).json({ error: 'a value is out of range' }); return; }
  const status = e?.status ?? e?.statusCode;
  if (status && status >= 400 && status < 500) { res.status(status).json({ error: e.message ?? 'bad request' }); return; }
  console.error('[checklist]', err);
  res.status(500).json({ error: 'checklist request failed' });
});
