/**
 * Playbook routes (src/playbook/). Phase 1: setups, entries, tags and
 * screenshots. Phase 2: trades built from the stored fills, their reviews, the
 * Review Inbox, entry links and hand-made spread grouping (the trade charts
 * are src/server/playbook-charts.ts, mounted after this router). Phase 4:
 * setup stats and decay, similar entries, the entry's AI assist, the round
 * trip filter on trades and a setup's JACK screen (the nightly job's routes
 * are src/server/playbook-nightly.ts). Phase 5: the whole Playbook's
 * breakdowns and the setups ranked by expectancy × frequency. Research and
 * journaling only; nothing here places, changes or cancels an order.
 *
 *   GET    /api/playbook/setups?all=1          active setups (every one with all=1), by name
 *   GET    /api/playbook/setups/:id            { setup, images, entries, gallery, trades }
 *   POST   /api/playbook/setups                { name, …fields, jack_screen?, entry_uids? } create (or revive an inactive name)
 *   PUT    /api/playbook/setups/:id            partial fields (+ name, jack_screen: a JACK screen name or null)
 *   DELETE /api/playbook/setups/:id            soft delete; linked entries keep their setup
 *   GET    /api/playbook/stats                 StatsOverview: per setup, context, not a test (Phase 4)
 *   GET    /api/playbook/stats/:setupId        SetupStatsDetail: breakdowns, curve, observations
 *   GET    /api/playbook/analytics/breakdowns?scope=reviewed|setups&from=&to=   BreakdownsResponse (Phase 5)
 *   GET    /api/playbook/analytics/ranking?window=63|126|252|all&basis=r|usd   RankingResponse (Phase 5)
 *   GET    /api/playbook/entries?setup=&timeframe=&grade=&ticker=&from=&to=&q=&regime=   (regime: uptrend|downtrend|range|volatile|none, Phase 3)
 *   GET    /api/playbook/entries/:uid
 *   POST   /api/playbook/entries               any entry fields → 201
 *   PUT    /api/playbook/entries/:uid          partial entry fields
 *   DELETE /api/playbook/entries/:uid          with its images and tags
 *   PUT    /api/playbook/entries/:uid/tags     { tag_ids } replaces the set
 *   GET    /api/playbook/entries/:uid/similar?limit=   SimilarEntry[] (1–20, default 5; free, no AI)
 *   POST   /api/playbook/entries/:uid/assist   AssistResponse: a Trade Management draft, never stored (409 when unlinked)
 *   POST   /api/playbook/images?entry=<uid>|setup=<id>&section=&caption=&w=&h=   raw PNG/JPEG/WebP body → 201
 *   PUT    /api/playbook/images/order          { ids } one owner + section, in order
 *   GET    /api/playbook/images/:id            the bytes (served by numeric id only; ETag = sha256, 304 on a match)
 *   PUT    /api/playbook/images/:id            { caption?, section? }
 *   DELETE /api/playbook/images/:id
 *
 *   GET    /api/playbook/trades?from&to&status&state&account&ticker&setup&grade&timeframe&trip&linked&sort&limit&offset   TradeList (trip: a round trip's key)
 *   GET    /api/playbook/trades/unpaired       closes with no stored opening fill, newest first
 *   GET    /api/playbook/trades/:key           Trade (a leg key resolves to its trade)
 *   PUT    /api/playbook/trades/:key/review    partial review → Trade
 *   DELETE /api/playbook/trades/:key/review
 *   POST   /api/playbook/trades/:key/promote   { title? } → 201 PlaybookEntry
 *   POST   /api/playbook/trades/dismiss        { keys } | { closed_before } → { dismissed }
 *   GET    /api/playbook/inbox                 InboxResponse
 *   PUT    /api/playbook/entries/:uid/trade    { trade_key | null, prefer? } → PlaybookEntry
 *   POST   /api/playbook/legs/merge|split|reset
 *   POST   /api/playbook/reviews/:key/rekey    { trade_key } → Trade
 *
 * Keys hold '|', spaces and '/' (futures): clients send encodeURIComponent(key).
 * Marks (the dashboard snapshot) are loaded only when a response holds an open trade (sorted on R: when the
 * filtered set does, since the marks decide where it ranks), writes included.
 *
 * Errors are `{ error, ...extra }` with 400 / 404 / 409 / 413 / 415. The router
 * has its own error handler, so body-parser's 413 for an oversized image comes
 * back as JSON too.
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { cleanBreakdownQuery, cleanRankingQuery, playbookBreakdowns, playbookRanking } from '../playbook/analytics-data';
import { assistEntry } from '../playbook/assist';
import {
  cleanEntryFilter, createEntry, deleteEntry, getEntry, listEntries, setEntryTags, updateEntry,
} from '../playbook/entries';
import { bodyObject, cleanId } from '../playbook/fields';
import {
  addImage, aGradeGallery, blobData, deleteImage, imageHead, imagesOf, reorderImages, updateImage, type Owner,
} from '../playbook/images';
import {
  deleteReview, dismissTrades, linkEntryTrade, mergeLegs, promoteTrade, rekeyReview, resetLeg, splitLeg, upsertReview,
} from '../playbook/reviews';
import { cleanSetupFields, createSetup, deactivateSetup, getSetup, listSetups, updateSetup } from '../playbook/setups';
import { similarEntries } from '../playbook/similar';
import { setupStatsDetail, statsOverview } from '../playbook/stats-data';
import { cleanTradeQuery, getInbox, getTrade, listTrades, listUnpaired, loadMarks } from '../playbook/trades-data';
import type { Trade } from '../playbook/trade-types';
import { IMAGE_MIMES, PlaybookError, type PlaybookEntry } from '../playbook/types';

export const playbookRouter = Router();

const idParam = (req: Request) => cleanId('id', req.params.id);
const uidParam = (req: Request) => String(req.params.uid ?? '');

// ── Setups ──

playbookRouter.get('/api/playbook/setups', (req: Request, res: Response) => {
  res.json(listSetups({ all: req.query.all === '1' || req.query.all === 'true' }));
});

playbookRouter.get('/api/playbook/setups/:id', async (req: Request, res: Response) => {
  const id = idParam(req);
  const setup = getSetup(id);
  if (!setup) throw new PlaybookError(404, 'setup not found');
  // Trades whose review names it, newest first (the trade book is built only when there are some), an open
  // one with the dashboard's mark (its Open P&L and provisional R), as GET /trades and the trade detail show it.
  const q = { setup: id, sort: 'recent' as const, limit: 2000 };
  let trades = setup.trade_count ? listTrades(q).trades : [];
  if (trades.some((t) => t.status === 'open')) trades = listTrades(q, { marks: await loadMarks() }).trades;
  res.json({
    setup,
    images: imagesOf({ setup_id: id }, 'setup'),
    entries: listEntries({ setup: id }),
    gallery: aGradeGallery(id),
    trades,
  });
});

playbookRouter.post('/api/playbook/setups', (req: Request, res: Response) => {
  const fields = cleanSetupFields(req.body, { requireName: true });
  const rawUids = bodyObject(req.body).entry_uids;
  if (rawUids !== undefined && (!Array.isArray(rawUids) || rawUids.some((u) => typeof u !== 'string' || !u))) {
    throw new PlaybookError(400, 'entry_uids: a list of entry uids');
  }
  const entryUids = [...new Set((rawUids as string[] | undefined) ?? [])];
  const { row } = createSetup({ ...fields, name: fields.name! }, { ifActive: 'conflict', entryUids });
  res.json(getSetup(row.id));
});

playbookRouter.put('/api/playbook/setups/:id', (req: Request, res: Response) => {
  const id = idParam(req);
  res.json(updateSetup(id, cleanSetupFields(req.body, { requireName: false })));
});

playbookRouter.delete('/api/playbook/setups/:id', (req: Request, res: Response) => {
  if (!deactivateSetup(idParam(req))) throw new PlaybookError(404, 'setup not found');
  res.json({ ok: true });
});

// ── Setup stats (Phase 4): context, not a test ──

playbookRouter.get('/api/playbook/stats', (_req: Request, res: Response) => {
  res.json(statsOverview());
});

playbookRouter.get('/api/playbook/stats/:setupId', (req: Request, res: Response) => {
  const detail = setupStatsDetail(cleanId('setupId', req.params.setupId));
  if (!detail) throw new PlaybookError(404, 'setup not found');
  res.json(detail);
});

// ── The whole Playbook (Phase 5): context, not a test ──
playbookRouter.get('/api/playbook/analytics/breakdowns', (req: Request, res: Response) => {
  res.json(playbookBreakdowns(cleanBreakdownQuery(req.query as Record<string, unknown>)));
});
playbookRouter.get('/api/playbook/analytics/ranking', (req: Request, res: Response) => {
  res.json(playbookRanking(cleanRankingQuery(req.query as Record<string, unknown>)));
});

// ── Entries ──

/**
 * An entry with its open linked trade's mark, as GET /trades shows that trade:
 * getEntry builds the trade without marks, so the entry header's Net read "—"
 * and R nothing while the Trades table showed its Open P&L. Every route that
 * answers with the entry does this, since the form replaces its copy with
 * each autosave's answer.
 */
async function withEntryMark(entry: PlaybookEntry): Promise<PlaybookEntry> {
  if (entry.trade?.status !== 'open') return entry;
  const t = getTrade(entry.trade.key, { marks: await loadMarks() });
  if (!t) return entry;
  const { legs: _legs, fills: _fills, deliveries: _deliveries, ...trade } = t;
  return { ...entry, trade };
}

playbookRouter.get('/api/playbook/entries', (req: Request, res: Response) => {
  res.json(listEntries(cleanEntryFilter(req.query as Record<string, unknown>)));
});

playbookRouter.get('/api/playbook/entries/:uid', async (req: Request, res: Response) => {
  const entry = getEntry(uidParam(req));
  if (!entry) throw new PlaybookError(404, 'entry not found');
  res.json(await withEntryMark(entry));
});

playbookRouter.post('/api/playbook/entries', async (req: Request, res: Response) => {
  res.status(201).json(await withEntryMark(createEntry(req.body)));
});

playbookRouter.put('/api/playbook/entries/:uid', async (req: Request, res: Response) => {
  res.json(await withEntryMark(updateEntry(uidParam(req), req.body)));
});

playbookRouter.delete('/api/playbook/entries/:uid', (req: Request, res: Response) => {
  if (!deleteEntry(uidParam(req))) throw new PlaybookError(404, 'entry not found');
  res.json({ ok: true });
});

playbookRouter.put('/api/playbook/entries/:uid/tags', (req: Request, res: Response) => {
  res.json(setEntryTags(uidParam(req), req.body));
});

playbookRouter.put('/api/playbook/entries/:uid/trade', async (req: Request, res: Response) => {
  res.json(await withEntryMark(linkEntryTrade(uidParam(req), req.body)));
});

playbookRouter.get('/api/playbook/entries/:uid/similar', (req: Request, res: Response) => {
  const raw = req.query.limit;
  let limit = 5;
  if (raw !== undefined && raw !== '') {
    const n = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= 1 && n <= 20)) throw new PlaybookError(400, 'limit: a whole number from 1 to 20');
    limit = n;
  }
  res.json(similarEntries(uidParam(req), limit));
});

// A paid call on a click (up to about 60 s); the draft comes back and is never stored here.
playbookRouter.post('/api/playbook/entries/:uid/assist', async (req: Request, res: Response) => {
  res.json(await assistEntry(uidParam(req)));
});

// ── Trades (Phase 2): built from the stored fills, reviewed here ──

const keyParam = (req: Request) => String(req.params.key ?? '');

/**
 * Trades as a write returns them (marks null), with the dashboard's marks on
 * the open ones, as GET returns them: the trade detail replaces its state
 * with the answer, and an open trade would lose its Open P&L and provisional R.
 */
async function withMarks(trades: Trade[]): Promise<Trade[]> {
  if (!trades.some((t) => t.status === 'open')) return trades;
  const marks = await loadMarks();
  return trades.map((t) => (t.status === 'open' ? getTrade(t.key, { marks }) ?? t : t));
}
const withMark = async (t: Trade): Promise<Trade> => (await withMarks([t]))[0];

playbookRouter.get('/api/playbook/trades', async (req: Request, res: Response) => {
  const q = cleanTradeQuery(req.query as Record<string, unknown>);
  let list = listTrades(q);
  // Sorted on R, an open trade ranks by its provisional R, which needs the marks: whether the filtered set
  // holds an open trade decides, not this page (without marks its R is null, sorted last, off the page).
  const open = q.sort === 'r'
    ? q.status !== 'closed' && listTrades({ ...q, status: 'open', limit: 1, offset: 0 }).total > 0
    : list.trades.some((t) => t.status === 'open');
  if (open) list = listTrades(q, { marks: await loadMarks() });
  res.json(list);
});

// Before /trades/:key, which would otherwise take 'unpaired' as a key.
playbookRouter.get('/api/playbook/trades/unpaired', (_req: Request, res: Response) => {
  res.json(listUnpaired());
});

playbookRouter.post('/api/playbook/trades/dismiss', (req: Request, res: Response) => {
  res.json(dismissTrades(req.body));
});

playbookRouter.get('/api/playbook/trades/:key', async (req: Request, res: Response) => {
  const trade = getTrade(keyParam(req));
  if (!trade) throw new PlaybookError(404, 'trade not found');
  res.json(await withMark(trade));
});

playbookRouter.put('/api/playbook/trades/:key/review', async (req: Request, res: Response) => {
  res.json(await withMark(upsertReview(keyParam(req), req.body)));
});

playbookRouter.delete('/api/playbook/trades/:key/review', (req: Request, res: Response) => {
  if (!deleteReview(keyParam(req))) throw new PlaybookError(404, 'review not found');
  res.json({ ok: true });
});

playbookRouter.post('/api/playbook/trades/:key/promote', async (req: Request, res: Response) => {
  res.status(201).json(await withEntryMark(promoteTrade(keyParam(req), req.body)));
});

playbookRouter.get('/api/playbook/inbox', async (_req: Request, res: Response) => {
  let inbox = getInbox();
  if (inbox.open.length || inbox.items.some((t) => t.status === 'open')) inbox = getInbox({ marks: await loadMarks() });
  res.json(inbox);
});

playbookRouter.post('/api/playbook/legs/merge', async (req: Request, res: Response) => {
  res.json(await withMark(mergeLegs(req.body)));
});

playbookRouter.post('/api/playbook/legs/split', async (req: Request, res: Response) => {
  res.json({ trades: await withMarks(splitLeg(req.body).trades) });
});

playbookRouter.post('/api/playbook/legs/reset', async (req: Request, res: Response) => {
  res.json({ trade: await withMark(resetLeg(req.body).trade) });
});

playbookRouter.post('/api/playbook/reviews/:key/rekey', async (req: Request, res: Response) => {
  res.json(await withMark(rekeyReview(keyParam(req), req.body)));
});

// ── Images ──

/** The one owner named in the query: ?entry=<uid> or ?setup=<id>. */
function ownerQuery(req: Request): Owner {
  const entry = req.query.entry;
  const setup = req.query.setup;
  if ((entry === undefined) === (setup === undefined)) throw new PlaybookError(400, 'give entry=<uid> or setup=<id>');
  if (entry !== undefined) {
    if (typeof entry !== 'string' || !entry) throw new PlaybookError(400, 'entry: an entry uid');
    return { entry_uid: entry };
  }
  return { setup_id: cleanId('setup', setup) };
}

// Image bodies only: anything else is left unparsed here and refused as a 415 by addImage.
const rawImage = express.raw({ type: [...IMAGE_MIMES], limit: '8mb' });

playbookRouter.post('/api/playbook/images', rawImage, (req: Request, res: Response) => {
  const image = addImage({
    owner: ownerQuery(req),
    contentType: req.get('content-type'),
    data: req.body,
    section: req.query.section,
    caption: req.query.caption,
    width: req.query.w,
    height: req.query.h,
  });
  res.status(201).json(image);
});

// Before /:id, which would otherwise take 'order' as an id.
playbookRouter.put('/api/playbook/images/order', (req: Request, res: Response) => {
  res.json({ ok: true, images: reorderImages(bodyObject(req.body).ids) });
});

playbookRouter.get('/api/playbook/images/:id', (req: Request, res: Response) => {
  const head = imageHead(idParam(req));
  if (!head) throw new PlaybookError(404, 'image not found');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  // Cached, but checked against the bytes on every use, never "immutable":
  // an id is unique only within one database, and a takeover that discards
  // this computer's copy or a restored backup brings in another id space, so
  // id 41 can then be a different picture. The ETag is the content hash, so
  // the check is a 304 with no bytes read.
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', `"${head.sha256}"`);
  if (req.fresh) { res.status(304).end(); return; }
  const data = blobData(head.sha256);
  if (!data) throw new PlaybookError(404, 'image not found');
  res.setHeader('Content-Type', head.mime);
  res.setHeader('Content-Length', String(data.length));
  res.end(data);
});

playbookRouter.put('/api/playbook/images/:id', (req: Request, res: Response) => {
  res.json(updateImage(idParam(req), bodyObject(req.body)));
});

playbookRouter.delete('/api/playbook/images/:id', (req: Request, res: Response) => {
  if (!deleteImage(idParam(req))) throw new PlaybookError(404, 'image not found');
  res.json({ ok: true });
});

// ── Errors: JSON for everything under /api/playbook, body-parser's included ──

playbookRouter.use('/api/playbook', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(err); return; }
  if (err instanceof PlaybookError) { res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) }); return; }
  const e = err as { status?: number; statusCode?: number; type?: string; code?: string; message?: string };
  if (e?.type === 'entity.too.large') { res.status(413).json({ error: 'image is larger than 8 MB' }); return; }
  // Backstops for a constraint the cleaning above should already have caught.
  if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE') { res.status(409).json({ error: 'already exists' }); return; }
  if (e?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') { res.status(409).json({ error: 'still referenced, or refers to something missing' }); return; }
  if (e?.code === 'SQLITE_CONSTRAINT_CHECK') { res.status(400).json({ error: 'a value is out of range' }); return; }
  const status = e?.status ?? e?.statusCode;
  if (status && status >= 400 && status < 500) { res.status(status).json({ error: e.message ?? 'bad request' }); return; }
  console.error('[playbook]', err);
  res.status(500).json({ error: 'playbook request failed' });
});
