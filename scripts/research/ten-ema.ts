/**
 * The 10 EMA strat study (src/research/ten-ema/): run, report, publish.
 *
 *   npm run study:ten-ema -- --mode dev|confirm|holdout|report|publish|spec|calibration|audit|dryrun
 *       [--tf D,W …] [--symbols A,B …] [--limit N] [--out DIR] [--run ID] [--new]
 *       [--no-pdf] [--no-variants] [--no-report] [--research-db PATH] [--main-db PATH]
 *       [--study-db PATH] [--key PATH] [--seed S] [--override "reason"]
 *
 *  dev          the development split only (one symbol in five), for debugging:
 *               never evidence (its report says so); through 2025-06-30 until
 *               VERDICTS.md exists.
 *  confirm      runs once. Refuses unless docs/research/ten-ema/SPEC.json and
 *               PREREG.md hold today's specHash, codeHash and harnessHash; unless
 *               the run covers everything (no --symbols / --limit / --tf /
 *               --no-variants); unless every planned symbol in the store has
 *               finished downloading (rb_symbols: daily ok, 15-minute tier symbols
 *               ok and paged to their floor, or a listed failure); while
 *               VERDICTS.md, an earlier attempt in ATTEMPTS.json or an earlier
 *               confirm run in study.db exists, unless --override "<reason>"
 *               (recorded) or it is resuming that very run; with
 *               TEN_EMA_DOCS_DIR set; and in any study file but the configured
 *               one. Records the attempt in ATTEMPTS.json when it starts, runs
 *               the evaluation split through 2025-06-30, writes VERDICTS.md
 *               (before the report), then reports.
 *  holdout      runs once, under the same rules (complete, finished store, one
 *               attempt unless --override, official docs, configured study
 *               file), and only after a complete confirm run's VERDICTS.md in this
 *               study file under today's hashes, with today's theme baskets and
 *               name map unchanged; runs the evaluation split over every date and
 *               judges only the cells VERDICTS.md recorded, by the pre-registered
 *               holdout rule.
 *  report       renders a run from study.db (--run ID, else the latest finished
 *               one). Refuses a dryrun, an unfinished confirm or holdout run, a
 *               confirm run VERDICTS.md doesn't name, a holdout run that judged
 *               another record, and an evaluation run outside the configured
 *               study file or with TEN_EMA_DOCS_DIR set.
 *  publish      writes the recorded cells of the recorded confirm run (or of a
 *               holdout run that judged it) to study.db rt_records, under the
 *               same refusals (Phase 2 will read them; a stub for now).
 *  spec         writes docs/research/ten-ema/SPEC.json (the spec and the three hashes).
 *  calibration  writes docs/research/ten-ema/CALIBRATION.md from the calibration key.
 *  audit        20 seeded family trades of a DEVELOPMENT-split run charted with their
 *               numbers (through the run's as-of date), one HTML page
 *               (<out>/audit.html) for a hand check.
 *  dryrun       timing and memory only: --limit N evaluation symbols with 15-minute
 *               bars (or --symbols) through 2025-06-30 into a throwaway file that is
 *               deleted afterwards; no statistics, no report, nothing in study.db.
 *
 * Read-only on the research store (RESEARCH_DB_PATH, else data/research/bars.db)
 * and the main database (DB_PATH, else data/portfolio.db): both opened with the
 * readonly flag. Results go to STUDY_DB_PATH (else data/research/study.db);
 * --study-db names another file for dev, report, audit and publish of dev runs,
 * never for confirm or holdout. No broker or network call. A run resumes where
 * it stopped (--new starts over); Ctrl-C stops it after the current symbol.
 * Reports go to Documents\ten-ema-study\<ET date>-<mode>\ unless --out.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { TIMEFRAMES, type Timeframe } from '../../src/strategies/ten-ema';
import { isDevSymbol, openReadonlySource, type CalibrationKey } from '../../src/research/ten-ema/calibrate';
import { auditCards, auditHtml, drawAudit } from '../../src/research/ten-ema/audit';
import { calibrationMarkdown } from '../../src/research/ten-ema/calibration-review';
import { inputsFingerprint } from '../../src/research/ten-ema/inputs';
import { loadOwnerTrades } from '../../src/research/ten-ema/owner-trades';
import {
  confirmAttempts, confirmGate, docsDir, holdoutGate, officialDocsGate, readVerdicts, recordAttempt, reportGate, storeNotReady, storeReadiness,
  studyDbGate, studyFingerprint, VERDICTS_FILE, verdictsRecord, writeSpecJson, writeVerdicts, type EvalMode,
} from '../../src/research/ten-ema/prereg';
import { publishRecords } from '../../src/research/ten-ema/publish';
import { writeReport } from '../../src/research/ten-ema/report/pdf';
import { getRun, getStudyDb, latestRun, openStudyDb, studyDbPath } from '../../src/research/ten-ema/results-db';
import { buildResults } from '../../src/research/ten-ema/results';
import { evaluationCompleteness, runStudy, type RunMode } from '../../src/research/ten-ema/run';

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
const mode = str('mode');
const MODES = ['dev', 'confirm', 'holdout', 'report', 'publish', 'spec', 'calibration', 'audit', 'dryrun'];
if (!mode || !MODES.includes(mode)) {
  console.error(`--mode must be one of ${MODES.join(', ')}`);
  process.exit(2);
}
/** The configured study file (STUDY_DB_PATH or the default), before --study-db: the only home of confirm and holdout runs. */
const CONFIGURED_STUDY_DB = studyDbPath();
if (str('study-db')) process.env.STUDY_DB_PATH = str('study-db');

const etDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
/** The report folder: --out, else Documents\ten-ema-study\<ET date>-<mode>. */
const outDir = (runMode: string) => path.resolve(str('out') ?? path.join(os.homedir(), 'Documents', 'ten-ema-study', `${etDate()}-${runMode}`));

function openSource() {
  return openReadonlySource({ researchDb: str('research-db'), mainDb: str('main-db'), snapshot: false });
}

const refuse = (what: string, reason: string | null): never => {
  console.error(`${what} refused: ${reason}`);
  process.exit(3);
};

let stopRequested = false;
process.on('SIGINT', () => {
  if (stopRequested) process.exit(130);
  stopRequested = true;
  console.log('stopping after this symbol (Ctrl-C again to quit now; the run resumes either way)');
});

/** The report and publish gate for a run of this study file (prereg.ts reportGate). */
function gateRun(what: string, runId: number) {
  const db = getStudyDb();
  const run = getRun(db, runId);
  if (!run) refuse(what, `no run ${runId} in ${studyDbPath()}`);
  const g = reportGate(run!, { dbPath: studyDbPath(), configuredDbPath: CONFIGURED_STUDY_DB, verdicts: readVerdicts(docsDir()) });
  if (!g.ok) refuse(what, g.reason);
  return run!;
}

async function report(runId: number, extra: { beforeReport?: (r: Awaited<ReturnType<typeof buildResults>>) => void } = {}) {
  const run = gateRun('report', runId);
  const db = getStudyDb();
  const source = openSource();
  try {
    const owner = await loadOwnerTrades(source.mainDb?.() ?? null);
    const t0 = Date.now();
    const recorded = run.mode === 'confirm' || run.mode === 'holdout' ? readVerdicts(docsDir()) : null;
    const results = await buildResults(db, runId, { owner, source, recorded });
    extra.beforeReport?.(results);
    const dir = outDir(results.run.mode);
    fs.mkdirSync(dir, { recursive: true });
    const w = await writeReport(results, { outDir: dir, db, source, pdf: !flags['no-pdf'] });
    console.log(`report for run ${runId} (${results.run.mode}) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    console.log(`  ${w.md}`);
    console.log(`  ${w.pdf ?? `no PDF: ${w.pdfError ?? 'skipped (--no-pdf)'}`}`);
    if (w.csv) console.log(`  ${w.csv} (${w.csvRows} rows)`);
    console.log(`  number check: ${w.check.checked} numbers, ${w.check.unsupported.length} unsupported`);
    return results;
  } finally {
    source.close();
  }
}

async function dryrun() {
  // Timing and memory only: nothing reaches study.db, no statistic is computed or printed.
  const file = path.join(os.tmpdir(), `ten-ema-dryrun-${process.pid}.db`);
  const db = openStudyDb(file);
  const source = openSource();
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 250);
  const t0 = Date.now();
  try {
    const limit = Number(str('limit') ?? 100);
    const symbols = str('symbols')?.split(',').map((s) => s.trim())
      ?? source.symbols().filter((s) => !isDevSymbol(s.symbol) && s.hasM15 && s.kind !== 'index').slice(0, limit).map((s) => s.symbol);
    const m15Bars = (source.coverage?.() ?? []).filter((c) => symbols.includes(c.symbol)).reduce((a, c) => a + c.m15Count, 0);
    console.log(`dryrun: ${symbols.length} evaluation symbols with 15-minute bars (${m15Bars} 15m bars in the store), through 2025-06-30; nothing kept`);
    const out = await runStudy({ mode: 'dryrun', source, studyDb: db, symbols, variants: !flags['no-variants'], resume: false, shouldStop: () => stopRequested, log: (l) => { if (!/^ {2}(trades|c2) /.test(l)) console.log(l); } });
    db.close();
    const bytes = fs.statSync(file).size + (fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).size : 0);
    const secs = out.counts.seconds as { trades: number; c2: number } | undefined;
    console.log(`dryrun done in ${((Date.now() - t0) / 1000).toFixed(1)} s (trades ${secs?.trades.toFixed(1)} s, C2 ${secs?.c2.toFixed(1)} s); peak RSS ${(peak / 2 ** 20).toFixed(0)} MB; its throwaway study file reached ${(bytes / 2 ** 20).toFixed(0)} MB`);
  } finally {
    clearInterval(timer);
    source.close();
    for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
  }
}

async function main() {
  const fp = studyFingerprint();
  if (mode === 'spec') {
    const file = writeSpecJson();
    console.log(`wrote ${file}\n  specVersion ${fp.specVersion}\n  specHash ${fp.specHash}\n  codeHash ${fp.codeHash}\n  harnessHash ${fp.harnessHash}`);
    return;
  }
  if (mode === 'calibration') {
    const keyPath = path.resolve(str('key') ?? path.join(os.homedir(), 'Documents', 'ten-ema-study', 'calibration', 'calibration-key.json'));
    const key = JSON.parse(fs.readFileSync(keyPath, 'utf8')) as CalibrationKey;
    const file = path.join(docsDir(), 'CALIBRATION.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, calibrationMarkdown(key), 'utf8');
    console.log(`wrote ${file} from ${keyPath}`);
    return;
  }
  if (mode === 'dryrun') { await dryrun(); return; }
  if (mode === 'audit') {
    const db = getStudyDb();
    const id = str('run') ? Number(str('run')) : latestRun(db, ['dev'])?.id;
    if (!id) { console.error(`no finished dev run in ${studyDbPath()}`); process.exit(1); }
    const seed = str('seed') ?? 'ten-ema-audit-1';
    const trades = drawAudit(db, id, 20, seed);
    const source = openSource();
    try {
      const dir = path.resolve(str('out') ?? outDir('dev'));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'audit.html');
      fs.writeFileSync(file, auditHtml(auditCards(trades, source, getRun(db, id)?.as_of ?? null), { runId: id, seed, specHash: fp.specHash, codeHash: fp.codeHash }), 'utf8');
      console.log(`audit of ${trades.length} trades from run ${id} (dev): ${file}`);
    } finally {
      source.close();
    }
    return;
  }
  if (mode === 'report') {
    const db = getStudyDb();
    const id = str('run') ? Number(str('run')) : (db.prepare("SELECT id FROM rt_runs WHERE status = 'done' AND mode <> 'dryrun' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined)?.id;
    if (!id) { console.error(`no finished run in ${studyDbPath()}`); process.exit(1); }
    await report(id);
    return;
  }
  if (mode === 'publish') {
    const db = getStudyDb();
    const picked = str('run') ? getRun(db, Number(str('run'))) : latestRun(db, ['holdout', 'confirm']);
    if (!picked) { console.error('no finished confirm or holdout run to publish'); process.exit(1); }
    const run = gateRun('publish', picked!.id);
    const results = await buildResults(db, run.id, { recorded: readVerdicts(docsDir()) });
    console.log(`published ${publishRecords(db, results)} records of run ${run.id} to rt_records`);
    return;
  }
  // dev / confirm / holdout
  const tfs = str('tf') ? (str('tf') as string).split(',').map((x) => x.trim()) as Timeframe[] : undefined;
  if (tfs?.some((t) => !(TIMEFRAMES as readonly string[]).includes(t))) { console.error(`--tf takes ${TIMEFRAMES.join(',')}`); process.exit(2); }
  const runOpts = {
    timeframes: tfs, symbols: str('symbols')?.split(',').map((s) => s.trim()).filter(Boolean),
    limit: str('limit') ? Number(str('limit')) : undefined, variants: !flags['no-variants'],
  };
  const override = str('override') ?? null;
  const evaluation = mode === 'confirm' || mode === 'holdout';
  let verdictsRunId: number | null = null;
  if (evaluation) {
    const m = mode as EvalMode;
    // Before anything is opened: the official docs folder, the configured study file, a complete run.
    const docs = officialDocsGate();
    if (!docs.ok) refuse(m, docs.reason);
    const dbg = studyDbGate(studyDbPath(), CONFIGURED_STUDY_DB);
    if (!dbg.ok) refuse(m, dbg.reason);
    const partial = evaluationCompleteness(m, runOpts);
    if (partial) refuse(m, partial);
    const db = getStudyDb();
    const g = m === 'confirm'
      ? confirmGate(docsDir(), fp, { override, db, dbPath: studyDbPath(), resume: !flags.new })
      : holdoutGate(docsDir(), fp, { override, db, dbPath: studyDbPath(), resume: !flags.new });
    if (!g.ok) refuse(m, g.reason);
    if (m === 'holdout') verdictsRunId = (g as { record?: { runId: number } }).record?.runId ?? null;
  }
  const source = openSource();
  const readiness = storeReadiness(source.storeRows?.() ?? []);
  if (evaluation) {
    if (!readiness.ready) { source.close(); refuse(mode, storeNotReady(readiness)); }
    if (mode === 'holdout') {
      // The baskets and the name map must be the ones the verdicts were made on.
      const g = holdoutGate(docsDir(), fp, { override, db: getStudyDb(), dbPath: studyDbPath(), resume: !flags.new, inputs: inputsFingerprint(source) });
      if (!g.ok) { source.close(); refuse(mode, g.reason); }
    }
  }
  let outcome;
  try {
    outcome = await runStudy({
      mode: mode as RunMode, source, ...runOpts, resume: !flags.new, shouldStop: () => stopRequested,
      verdictsExist: fs.existsSync(path.join(docsDir(), VERDICTS_FILE)),
      verdictsRunId,
      // The attempt marker: written as the run starts, before any work.
      onStart: evaluation ? ({ runId, resumed, startedAt }) => {
        const file = recordAttempt(docsDir(), {
          mode: mode as EvalMode, runId, studyDb: studyDbPath(), startedAt, specHash: fp.specHash, codeHash: fp.codeHash, harnessHash: fp.harnessHash,
          override, verdictsRunId,
        }, { resumed });
        console.log(`  ${resumed ? 'resumed' : 'started'} ${mode} run ${runId}: recorded in ${file}`);
      } : undefined,
    });
  } finally {
    source.close();
  }
  if (outcome.status !== 'done') return;
  if (mode === 'confirm') {
    // The verdicts first: a report that fails afterwards never costs a re-run.
    const db = getStudyDb();
    const results = await buildResults(db, outcome.runId);
    const rec = verdictsRecord(results, readiness, { studyDb: studyDbPath(), attempts: confirmAttempts(docsDir(), db, studyDbPath()) });
    console.log(`  verdicts: ${writeVerdicts(rec, docsDir(), { override })}`);
  }
  if (flags['no-report']) return;
  await report(outcome.runId);
}

main().catch((e) => { console.error(e); process.exit(1); });
