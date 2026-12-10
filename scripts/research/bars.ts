/**
 * The research bar store's command line. It only calls the backend's routes
 * (src/server/research.ts) and polls: TradeStation rotates its refresh token
 * on every use and the 429 backoff is per process, so a second process that
 * fetched would log the backend out and fight its throttle. Nothing here
 * imports src/ or opens a database.
 *
 *   npm run research:bars -- status [--plan]
 *   npm run research:bars -- probe [--force] [--no-wait]
 *   npm run research:bars -- fetch --tier daily|t1|t2|all [--symbols A,B] [--force] [--t1-from YYYY-MM-DD] [--t2-years N] [--no-wait]
 *   npm run research:bars -- stop
 *   npm run research:bars -- coverage [--symbol NVDA]
 *
 * --url (default http://localhost:8080, or PCC_BACKEND_URL) points at another backend.
 * While watching a job it polls the status every 30 seconds (--every N seconds,
 * at least 10): a fetch runs for days, and the status route is cheap but the
 * backend has better things to do during market hours.
 */

type Json = Record<string, any>;

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | true> } {
  const [cmd = 'status', ...rest] = argv;
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const eq = key.indexOf('=');
    if (eq >= 0) { flags[key.slice(0, eq)] = key.slice(eq + 1); continue; }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++; } else flags[key] = true;
  }
  return { cmd, flags };
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
const BASE = String(flags.url ?? process.env.PCC_BACKEND_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const POLL_MS = Math.max(10, Number(flags.every) || 30) * 1000;

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`the backend at ${BASE} did not answer (${(e as Error).message}); is it running?`);
  }
  const text = await res.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;
const kv = (o: Record<string, unknown> | undefined) => Object.entries(o ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';

function printStatus(s: Json): void {
  console.log(`store      ${s.db?.path} (${mb(s.db?.bytes ?? 0)})`);
  const c = s.counts ?? {};
  console.log(`symbols    ${c.symbols ?? 0}  tiers: ${kv(c.byTier)}  kinds: ${kv(c.byKind)}`);
  console.log(`status     study ${kv(c.byStatus)}; daily fetch ${kv(c.byDailyStatus)}; 15m fetch ${kv(c.byM15Status)}`);
  console.log(`daily      ${c.daily?.symbols ?? 0} symbols, ${c.daily?.bars ?? 0} bars`);
  console.log(`15-minute  ${c.m15?.symbols ?? 0} symbols (${c.m15?.done ?? 0} done), ${c.m15?.bars ?? 0} bars in ${c.m15?.months ?? 0} months; ${c.heals ?? 0} series refetched (split / roll)`);
  const cov = c.coverage ?? {};
  console.log(`coverage   ${cov.checked ?? 0} checked: ${cov.closeMismatches ?? 0} close / ${cov.rangeViolations ?? 0} range / ${cov.volumeMismatches ?? 0} volume / ${cov.barCountMismatches ?? 0} bar-count mismatches, ${cov.dailyMissing ?? 0} daily sessions missing`);
  console.log(`429s (24h) ${s.throttled24h ?? 0}`);
  if (s.plan) console.log(`plan       daily ${s.plan.daily}, T1 ${s.plan.t1}, T2 ${s.plan.t2} (${kv(s.plan.byKind)}; ${s.plan.excluded} leveraged/inverse left out)`);
  if (s.probe) {
    const p = s.probe;
    console.log(`probe      ${p.ranAt}: ${p.requests} requests, template ${p.sessionTemplate?.found ? (p.sessionTemplate.value ?? '(none needed)') : 'NOT FOUND'}`);
    console.log(`           15m depth: stocks from ${p.depth?.stock?.oldest ?? '?'}${p.depth?.stock?.exhausted === false ? ' (more beyond)' : ''}, futures from ${p.depth?.future?.oldest ?? '?'}${p.depth?.future?.exhausted === false ? ' (more beyond)' : ''}`);
    if (p.lastdate) console.log(`           lastdate read: ${p.lastdate.reading} (${(p.lastdate.observations ?? []).length} older pages)`);
    for (const [k, n] of Object.entries<Json>(p.native ?? {})) {
      console.log(`           native ${k}: ${n.count} bars, matched ${n.matched ?? '-'}, unmatched ${n.unmatched ?? '-'}, mismatched ${n.mismatched ?? '-'}${n.error ? ` (${n.error})` : ''}`);
    }
    if (p.errors?.length) console.log(`           errors: ${p.errors.join('; ')}`);
  } else console.log('probe      not run yet');
  const r = s.running;
  if (r) {
    const pr = r.progress;
    console.log(`running    ${r.kind} ${r.state}${r.paused ? ` until ${r.paused.until} (${r.paused.reason})` : ''}; ${r.requests} requests, ${r.throttled} throttled, spacing ${r.gapMs ?? '?'} ms`);
    if (pr) console.log(`           phase ${pr.phase ?? '-'}: ${pr.done}/${pr.total} (ok ${pr.ok}, skipped ${pr.skipped}, failed ${pr.failed}, refused ${pr.refused}, empty ${pr.empty}), ${pr.bars} bars; now ${pr.current?.join(' ') || '-'}`);
  } else if (s.last) {
    console.log(`last run   ${s.last.kind} ${s.last.state} at ${s.last.finishedAt}${s.last.error ? `: ${s.last.error}` : ''}`);
  }
  if (s.lastErrors?.length) {
    console.log('last errors:');
    for (const e of s.lastErrors.slice(0, 8)) console.log(`  ${e.at} ${e.symbol} ${e.interval} ${e.status}${e.http ? ` ${e.http}` : ''}: ${e.error ?? ''}`);
  }
}

async function waitForIdle(): Promise<Json> {
  let lastLine = '';
  for (;;) {
    const { body } = await call('GET', '/api/research/bars/status');
    const r = body.running;
    if (!r) return body;
    const pr = r.progress;
    const line = pr
      ? `${r.state} ${pr.phase ?? ''} ${pr.done}/${pr.total} ok ${pr.ok} skip ${pr.skipped} fail ${pr.failed} bars ${pr.bars}${r.paused ? ` | paused until ${r.paused.until}: ${r.paused.reason}` : ''}`
      : `${r.kind} ${r.state}: ${r.requests} requests`;
    if (line !== lastLine) console.log(`[${new Date().toISOString()}] ${line}`);
    lastLine = line;
    await sleep(POLL_MS);
  }
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'status': {
      const { status, body } = await call('GET', `/api/research/bars/status${flags.plan ? '?plan=1' : ''}`);
      if (status !== 200) throw new Error(body.error ?? `HTTP ${status}`);
      printStatus(body);
      return;
    }
    case 'probe': {
      const { status, body } = await call('POST', '/api/research/bars/probe', flags.force ? { force: true } : {});
      if (status !== 202) throw new Error(body.error ?? `HTTP ${status}`);
      console.log('probe started');
      if (flags['no-wait']) return;
      printStatus(await waitForIdle());
      return;
    }
    case 'fetch': {
      const tier = flags.tier;
      if (typeof tier !== 'string') throw new Error('fetch needs --tier daily|t1|t2|all');
      const body: Json = { tier };
      if (typeof flags.symbols === 'string') body.symbols = flags.symbols.split(',').map((s) => s.trim()).filter(Boolean);
      if (flags.force) body.force = true;
      if (typeof flags['t1-from'] === 'string') body.t1From = flags['t1-from'];
      if (typeof flags['t2-years'] === 'string') body.t2Years = Number(flags['t2-years']);
      const r = await call('POST', '/api/research/bars/fetch', body);
      if (r.status !== 202) throw new Error(r.body.error ?? `HTTP ${r.status}`);
      console.log(`fetch started (tier ${tier}); Ctrl+C stops watching, not the job (npm run research:bars -- stop)`);
      if (flags['no-wait']) return;
      printStatus(await waitForIdle());
      return;
    }
    case 'stop': {
      const { body } = await call('POST', '/api/research/bars/stop');
      console.log(body.stopping ? 'stop requested; the job ends after its requests in flight' : 'nothing is running');
      return;
    }
    case 'coverage': {
      const sym = typeof flags.symbol === 'string' ? flags.symbol : '';
      const { status, body } = await call('GET', `/api/research/bars/coverage${sym ? `?symbol=${encodeURIComponent(sym)}` : ''}`);
      if (status !== 200) throw new Error(body.error ?? `HTTP ${status}`);
      if (!sym) {
        const rows = (body.symbols ?? []) as Json[];
        const gaps = rows.filter((r) => r.missing > 0);
        console.log(`${rows.length} symbols with daily bars; ${gaps.length} with sessions missing vs SPY`);
        for (const r of gaps.slice(0, 40)) console.log(`  ${r.symbol}: ${r.missing} missing from ${r.firstMissing} (${r.from}..${r.to})`);
        return;
      }
      console.log(JSON.stringify(body.summary, null, 2));
      for (const m of (body.months ?? []) as Json[]) {
        const n = m.closeMismatches.length + m.rangeViolations.length + m.volumeMismatches.length + m.noDaily.length + m.no15m.length;
        if (n) console.log(`  ${m.ym}: close ${m.closeMismatches.length}, range ${m.rangeViolations.length}, volume ${m.volumeMismatches.length}, no daily ${m.noDaily.length}, no 15m ${m.no15m.length}`);
      }
      return;
    }
    default:
      throw new Error(`unknown command "${cmd}" (status | probe | fetch | stop | coverage)`);
  }
}

main().catch((e) => {
  console.error(`research:bars: ${(e as Error).message}`);
  process.exit(1);
});
