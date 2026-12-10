/**
 * The pre-registration's gates and files (docs/research/ten-ema/):
 *  - SPEC.json: the canonical spec (spec.ts SPEC) with the three pinned
 *    hashes: specHash, codeHash (the strategy folder, fingerprint.ts) and
 *    harnessHash (the harness and the code it leans on, harness-hash.ts);
 *    writeSpecJson writes it.
 *  - PREREG.md: the plan in words, which records the same three hashes.
 *  - ATTEMPTS.json: one entry per confirm or holdout run started (run id,
 *    study file, time, hashes, the override reason if any, each resume),
 *    written when the run starts, before any work. A confirm or a holdout is
 *    made once: a second one refuses while any earlier attempt (in this file
 *    or in study.db) exists, unless given an override reason, which is kept
 *    with the attempt. The one exception is resuming the very run an attempt
 *    names (stopped or interrupted, same hashes): that is the same attempt.
 *  - VERDICTS.md: written by the confirm run (before its report), with a JSON
 *    record of the run id, the study file, its parameters, the store's state,
 *    the fingerprint of the baskets and name map it read, every confirm
 *    attempt and every family cell's verdict: the holdout's key. A second
 *    confirm run over it needs an override reason, appended with a timestamp;
 *    every earlier verdicts section is carried forward, superseded.
 * confirmGate refuses unless SPEC.json and PREREG.md both carry today's three
 * hashes (and no VERDICTS.md and no earlier attempt, without an override);
 * holdoutGate refuses unless VERDICTS.md exists, was written under the same
 * hashes, records a complete confirm run over a complete store in this study
 * file, the baskets and name map are unchanged, and no earlier holdout
 * attempt exists (without an override). reportGate keeps a confirm or holdout
 * run that isn't the recorded, finished one from ever being reported or
 * published. Evaluation modes run only on the official docs folder (no
 * TEN_EMA_DOCS_DIR) and the configured study file; tests point
 * TEN_EMA_DOCS_DIR at a scratch folder and call the gates directly.
 */
import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { fingerprint, SPEC, SPEC_VERSION, specJson, TIMEFRAMES } from '../../strategies/ten-ema';
import type { StoreRow } from './calibrate';
import { harnessHash } from './harness-hash';
import { inputsDiffer, type InputsFingerprint } from './inputs';
import type { StudyResults } from './results';

export const DEFAULT_DOCS_DIR = path.resolve(__dirname, '../../../docs/research/ten-ema');
export const docsDir = (): string => path.resolve(process.env.TEN_EMA_DOCS_DIR || DEFAULT_DOCS_DIR);

export const SPEC_FILE = 'SPEC.json';
export const PREREG_FILE = 'PREREG.md';
export const VERDICTS_FILE = 'VERDICTS.md';
export const ATTEMPTS_FILE = 'ATTEMPTS.json';

export interface StudyFingerprint { specVersion: number; specHash: string; codeHash: string; harnessHash: string }

/** Today's three hashes. */
export const studyFingerprint = (): StudyFingerprint => ({ ...fingerprint(), harnessHash: harnessHash() });

export interface SpecDoc { format: 'ten-ema-spec/2'; specVersion: number; specHash: string; codeHash: string; harnessHash: string; spec: unknown }

export function specDoc(fp: StudyFingerprint = studyFingerprint()): SpecDoc {
  return { format: 'ten-ema-spec/2', specVersion: fp.specVersion, specHash: fp.specHash, codeHash: fp.codeHash, harnessHash: fp.harnessHash, spec: JSON.parse(specJson()) };
}

export function writeSpecJson(dir: string = docsDir(), fp: StudyFingerprint = studyFingerprint()): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SPEC_FILE);
  fs.writeFileSync(file, `${JSON.stringify(specDoc(fp), null, 2)}\n`, 'utf8');
  return file;
}

const HEX = /[0-9a-f]{64}/;
/** The hashes a Markdown file records ("specHash: `…`", "codeHash: `…`", "harnessHash: `…`"). */
export function hashesIn(text: string): { specHash: string | null; codeHash: string | null; harnessHash: string | null } {
  const find = (k: string) => new RegExp(`${k}\\W{0,6}(${HEX.source})`).exec(text)?.[1] ?? null;
  return { specHash: find('specHash'), codeHash: find('codeHash'), harnessHash: find('harnessHash') };
}

export interface Gate { ok: boolean; reason: string | null }
const OK: Gate = { ok: true, reason: null };
const no = (reason: string): Gate => ({ ok: false, reason });

/** Paths compare resolved and, on Windows, without case. */
export const samePath = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

/** Evaluation modes read and write only the committed docs folder: TEN_EMA_DOCS_DIR (tests, dev) is refused for them. */
export function officialDocsGate(): Gate {
  const env = process.env.TEN_EMA_DOCS_DIR;
  if (env && !samePath(env, DEFAULT_DOCS_DIR)) return no(`TEN_EMA_DOCS_DIR points at ${path.resolve(env)}: confirm and holdout runs, and their reports, use only ${DEFAULT_DOCS_DIR}`);
  return OK;
}

/** Evaluation modes use only the configured study file (STUDY_DB_PATH, else data/research/study.db), never one named for this command. */
export function studyDbGate(inUse: string, configured: string): Gate {
  return samePath(inUse, configured) ? OK : no(`the study file in use (${path.resolve(inUse)}) is not the configured one (${path.resolve(configured)}): confirm and holdout runs, and their reports, live only there`);
}

/** The three pins in SPEC.json and PREREG.md against today's code. */
export function pinsGate(dir: string, fp: StudyFingerprint): Gate {
  const specFile = path.join(dir, SPEC_FILE);
  const preFile = path.join(dir, PREREG_FILE);
  if (!fs.existsSync(specFile)) return no(`${specFile} is missing: write it with --mode spec`);
  if (!fs.existsSync(preFile)) return no(`${preFile} is missing`);
  let doc: Partial<SpecDoc>;
  try { doc = JSON.parse(fs.readFileSync(specFile, 'utf8')) as Partial<SpecDoc>; } catch (e) { return no(`${specFile} doesn't parse: ${(e as Error).message}`); }
  const pre = hashesIn(fs.readFileSync(preFile, 'utf8'));
  const bad: string[] = [];
  for (const k of ['specHash', 'codeHash', 'harnessHash'] as const) {
    if (doc[k] !== fp[k]) bad.push(`SPEC.json ${k} ${doc[k] ?? 'none'} is not today's ${fp[k]}`);
    if (pre[k] !== fp[k]) bad.push(`PREREG.md ${k} ${pre[k] ?? 'none'} is not today's ${fp[k]}`);
  }
  return bad.length ? no(`the code or the spec differs from the pre-registration: ${bad.join('; ')}`) : OK;
}

// ── Attempts (ATTEMPTS.json): each confirm or holdout run, recorded when it starts ──

export type EvalMode = 'confirm' | 'holdout';

export interface Attempt {
  mode: EvalMode;
  runId: number;
  studyDb: string;
  startedAt: string;
  specHash: string;
  codeHash: string;
  harnessHash: string;
  /** The --override reason this attempt was started with (null: none was needed). */
  override: string | null;
  /** Holdout attempts: the confirm run whose record they judge. */
  verdictsRunId: number | null;
  /** Each time the same run was resumed. */
  resumedAt: string[];
}

export function readAttempts(dir: string = docsDir()): Attempt[] {
  const file = path.join(dir, ATTEMPTS_FILE);
  if (!fs.existsSync(file)) return [];
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { format?: string; attempts?: Attempt[] };
  if (doc.format !== 'ten-ema-attempts/1' || !Array.isArray(doc.attempts)) throw new Error(`${file} is not a ten-ema-attempts/1 file`);
  return doc.attempts;
}

/**
 * Record a confirm or holdout run as it starts: a new entry, or, when the
 * same run (study file, id, mode) is resumed, the resume's time on its entry.
 */
export function recordAttempt(dir: string, a: Omit<Attempt, 'resumedAt'>, opts: { resumed: boolean; now?: Date }): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ATTEMPTS_FILE);
  const all = readAttempts(dir);
  const same = all.find((x) => x.mode === a.mode && x.runId === a.runId && samePath(x.studyDb, a.studyDb));
  if (same && opts.resumed) same.resumedAt.push((opts.now ?? new Date()).toISOString());
  else if (!same) all.push({ ...a, resumedAt: [] });
  fs.writeFileSync(file, `${JSON.stringify({ format: 'ten-ema-attempts/1', attempts: all }, null, 2)}\n`, 'utf8');
  return file;
}

interface PriorRun { id: number; status: string; started_at: string; spec_hash: string; code_hash: string; harness_hash: string | null }

/** Every earlier attempt of a mode: ATTEMPTS.json's, and the study file's runs of that mode. */
export function earlierAttempts(mode: EvalMode, dir: string, db?: Database.Database | null): { file: Attempt[]; runs: PriorRun[] } {
  const file = readAttempts(dir).filter((a) => a.mode === mode);
  const runs = db ? (db.prepare('SELECT id, status, started_at, spec_hash, code_hash, harness_hash FROM rt_runs WHERE mode = ? ORDER BY id').all(mode) as PriorRun[]) : [];
  return { file, runs };
}

/**
 * A confirm or a holdout is run once. Refuses while an earlier attempt of the
 * mode exists (ATTEMPTS.json, or a run of the mode in the study file) unless
 * given an override reason; the one exception is resuming the very run every
 * attempt names: in this study file, not finished, not failed, under today's
 * hashes (`resumes` names it).
 */
export function onceGate(mode: EvalMode, dir: string, fp: StudyFingerprint, opts: { override?: string | null; db?: Database.Database | null; dbPath?: string | null; resume?: boolean } = {}): Gate & { resumes?: number } {
  const { file, runs } = earlierAttempts(mode, dir, opts.db);
  if (!file.length && !runs.length) return OK;
  if (opts.override?.trim()) return OK;
  if (opts.resume !== false && opts.dbPath) {
    const ids = new Set([...file.filter((a) => samePath(a.studyDb, opts.dbPath)).map((a) => a.runId), ...runs.map((r) => r.id)]);
    const elsewhere = file.some((a) => !samePath(a.studyDb, opts.dbPath));
    if (ids.size === 1 && !elsewhere) {
      const id = [...ids][0];
      const r = runs.find((x) => x.id === id);
      if (r && (r.status === 'stopped' || r.status === 'running') && r.spec_hash === fp.specHash && r.code_hash === fp.codeHash && r.harness_hash === fp.harnessHash) {
        return { ok: true, reason: null, resumes: id };
      }
    }
  }
  const list = [
    ...file.map((a) => `run ${a.runId} in ${a.studyDb}, started ${a.startedAt}${a.override ? ` (override: ${a.override})` : ''}`),
    ...runs.filter((r) => !file.some((a) => a.runId === r.id && samePath(a.studyDb, opts.dbPath))).map((r) => `run ${r.id} in this study file, started ${r.started_at}, ${r.status}`),
  ];
  return no(`a ${mode} run is made once, and earlier attempts exist: ${list.join('; ')}. Running another needs --override "<reason>", which is recorded`);
}

/** confirm runs only when the pins hold, and never over an existing VERDICTS.md or an earlier attempt without an override reason. */
export function confirmGate(dir: string = docsDir(), fp: StudyFingerprint = studyFingerprint(), opts: { override?: string | null; db?: Database.Database | null; dbPath?: string | null; resume?: boolean } = {}): Gate & { resumes?: number } {
  const pins = pinsGate(dir, fp);
  if (!pins.ok) return pins;
  if (fs.existsSync(path.join(dir, VERDICTS_FILE)) && !opts.override?.trim()) {
    return no(`${path.join(dir, VERDICTS_FILE)} already exists: a confirm run is made once. Re-running needs --override "<reason>", which is recorded in the file`);
  }
  return onceGate('confirm', dir, fp, opts);
}

// ── The store's readiness (rb_symbols, read directly) ──

export interface StoreReadiness {
  ready: boolean;
  /** Planned symbols whose download isn't finished (listed in `incomplete`). */
  pending: number;
  /** Each unfinished symbol and why: its daily series not fetched, or a 15-minute tier symbol not paged to its floor. */
  incomplete: string[];
  /** Planned symbols whose fetch failed, was refused or came back empty: allowed, listed in VERDICTS.md. */
  failed: string[];
  byStatus: Record<string, number>;
}

const LISTED = new Set(['refused', 'failed', 'empty']);

/**
 * Every symbol in rb_symbols is planned for daily bars, and every 15-minute
 * tier symbol (t1 / t2) for 15-minute bars. A daily series is done at 'ok'; a
 * 15-minute one at 'ok' with m15_done = 1 (paged back to its floor): 'ok'
 * with m15_done = 0 is still downloading. 'refused', 'failed' and 'empty' are
 * final and listed ('daily-only' too, for a tier symbol). Anything else
 * ('pending') is unfinished. No rows at all is not ready.
 */
export function storeReadiness(rows: StoreRow[]): StoreReadiness {
  const byStatus: Record<string, number> = {};
  const bump = (k: string) => { byStatus[k] = (byStatus[k] ?? 0) + 1; };
  const incomplete: string[] = [];
  const failed = new Set<string>();
  for (const r of rows) {
    bump(`daily ${r.dailyStatus}`);
    if (r.dailyStatus === 'ok') { /* done */ } else if (LISTED.has(r.dailyStatus)) failed.add(`${r.symbol} (daily ${r.dailyStatus})`);
    else incomplete.push(`${r.symbol} (daily ${r.dailyStatus})`);
    if (r.tier !== 't1' && r.tier !== 't2') continue;
    const m15 = r.m15Status === 'ok' && !r.m15Done ? 'ok, not paged to its floor' : r.m15Status;
    bump(`15m ${m15}`);
    if (r.m15Status === 'ok' && r.m15Done) { /* done */ } else if (LISTED.has(r.m15Status) || r.m15Status === 'daily-only') failed.add(`${r.symbol} (15m ${r.m15Status})`);
    else incomplete.push(`${r.symbol} (15m ${m15})`);
  }
  if (!rows.length) incomplete.push('(the store lists no symbols)');
  return { ready: incomplete.length === 0, pending: incomplete.length, incomplete, failed: [...failed].sort(), byStatus };
}

/** The refusal text for an unfinished store: the count, the first names, the statuses. */
export const storeNotReady = (s: StoreReadiness): string =>
  `the store is still downloading: ${s.pending} planned symbols unfinished (${s.incomplete.slice(0, 20).join(', ')}${s.incomplete.length > 20 ? `, and ${s.incomplete.length - 20} more` : ''}); statuses ${JSON.stringify(s.byStatus)}; failed, refused or empty: ${s.failed.join(', ') || 'none'}`;

// ── VERDICTS.md ──

export interface VerdictsRecord {
  format: 'ten-ema-verdicts/2';
  runId: number;
  /** The study file the confirm run lives in (the holdout and the report gates check it). */
  studyDb: string | null;
  writtenAt: string;
  specHash: string;
  codeHash: string;
  harnessHash: string | null;
  params: Record<string, unknown>;
  store: StoreReadiness | null;
  /** The baskets and name map the run read (inputs.ts); the holdout gate compares today's. */
  inputs: InputsFingerprint | null;
  /** Every confirm attempt (this one included), from ATTEMPTS.json and the study file. */
  attempts: { runId: number; studyDb: string | null; startedAt: string; status: string; override: string | null }[];
  /** pool|tf|side|set of every family cell that holds up (discovery AND confirm). */
  holdsUp: string[];
  cells: { pool: string; tf: string; side: string; set: string; discovery: string; confirm: string; verdict: string }[];
}

const RECORD_START = '<!-- ten-ema-verdicts-record';
const RECORD_END = 'ten-ema-verdicts-record -->';

export function verdictsRecord(r: StudyResults, store: StoreReadiness | null, opts: { now?: Date; studyDb?: string | null; attempts?: VerdictsRecord['attempts'] } = {}): VerdictsRecord {
  const cells: VerdictsRecord['cells'] = [];
  for (const g of r.stats.groups) {
    for (const set of SPEC.study.family.sets) {
      const f = g.family[set];
      cells.push({ pool: g.pool, tf: g.tf, side: g.side, set, discovery: f.discovery.verdict, confirm: f.confirm.verdict, verdict: g.combined[set] });
    }
  }
  return {
    format: 'ten-ema-verdicts/2', runId: r.run.id, studyDb: opts.studyDb ?? null, writtenAt: (opts.now ?? new Date()).toISOString(),
    specHash: r.run.specHash, codeHash: r.run.codeHash, harnessHash: r.run.harnessHash,
    params: r.run.params, store,
    inputs: ((r.run.store ?? {}) as { inputs?: InputsFingerprint }).inputs ?? null,
    attempts: opts.attempts ?? [],
    holdsUp: cells.filter((c) => c.pool === SPEC.study.familyPool && c.verdict === 'holds up').map((c) => `${c.pool}|${c.tf}|${c.side}|${c.set}`),
    cells,
  };
}

/** Every confirm attempt, for the record: ATTEMPTS.json's, and the study file's confirm runs, with their status. */
export function confirmAttempts(dir: string, db: Database.Database | null, dbPath: string | null): VerdictsRecord['attempts'] {
  const { file, runs } = earlierAttempts('confirm', dir, db);
  const out: VerdictsRecord['attempts'] = file.map((a) => ({
    runId: a.runId, studyDb: a.studyDb, startedAt: a.startedAt, override: a.override,
    status: samePath(a.studyDb, dbPath) ? (runs.find((r) => r.id === a.runId)?.status ?? 'not in the study file') : 'in another study file',
  }));
  for (const r of runs) if (!file.some((a) => a.runId === r.id && samePath(a.studyDb, dbPath))) out.push({ runId: r.id, studyDb: dbPath, startedAt: r.started_at, status: r.status, override: null });
  return out;
}

/** The confirm run's verdicts, one line per family cell, and the machine-readable record. */
export function verdictsMarkdown(rec: VerdictsRecord): string {
  const lines = [
    '# 10 EMA study: the confirm verdicts',
    '',
    `Written by the confirm run ${rec.runId} at ${rec.writtenAt}, before its report. The holdout (from ${SPEC.study.samples.holdout.from}) opens only after this file exists, and judges only the cells it names.`,
    '',
    `- specVersion: ${SPEC_VERSION}`,
    `- specHash: \`${rec.specHash}\``,
    `- codeHash: \`${rec.codeHash}\``,
    `- harnessHash: \`${rec.harnessHash ?? 'unknown'}\``,
    `- study file: ${rec.studyDb ?? 'not recorded'}`,
    `- run parameters: \`${JSON.stringify(rec.params)}\``,
    `- the store: ${rec.store ? `${rec.store.pending} planned symbols unfinished; failed, refused or empty: ${rec.store.failed.join(', ') || 'none'}` : 'not recorded'}`,
    `- inputs: ${rec.inputs ? `${rec.inputs.basketCount} theme baskets (sha256 \`${rec.inputs.baskets}\`), ${rec.inputs.nameCount} names for the leveraged / inverse rule (sha256 \`${rec.inputs.names}\`)` : 'not recorded'}`,
    `- confirm attempts: ${rec.attempts.length ? rec.attempts.map((a) => `run ${a.runId} (${a.studyDb ?? 'study file not recorded'}), started ${a.startedAt}, ${a.status}${a.override ? `, override: ${a.override}` : ''}`).join('; ') : 'none recorded'}`,
    '',
    `Holds up (discovery AND confirm): ${rec.holdsUp.length ? rec.holdsUp.join('; ') : 'none'}.`,
    '',
    '| Pool | Timeframe | Side | Rule set | Discovery | Confirm | Verdict |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rec.cells.map((c) => `| ${c.pool} | ${c.tf} | ${c.side} | ${c.set} | ${c.discovery} | ${c.confirm} | ${c.verdict}${c.pool === SPEC.study.familyPool ? '' : ' (exploratory pool)'} |`),
    '',
    RECORD_START,
    JSON.stringify(rec),
    RECORD_END,
  ];
  return `${lines.join('\n')}\n`;
}

/** The record of the current verdicts (the first record in the file), or null. */
export function readVerdicts(dir: string = docsDir()): VerdictsRecord | null {
  const file = path.join(dir, VERDICTS_FILE);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const a = text.indexOf(RECORD_START);
  const b = text.indexOf(RECORD_END, a);
  if (a < 0 || b < 0) return null;
  try { return JSON.parse(text.slice(a + RECORD_START.length, b).trim()) as VerdictsRecord; } catch { return null; }
}

const OVERRIDES = '\n## Overrides\n';
const SUPERSEDED = '\n## Superseded\n';

/**
 * Write VERDICTS.md. Over an existing file only with an override reason: the
 * new verdicts go first, then every override so far (this one appended, with
 * its time), then every earlier verdicts section, newest first: the one this
 * replaces (its record blanked, so readVerdicts only finds the current one,
 * its headings moved under its own) followed by the file's earlier
 * superseded sections, carried forward unchanged.
 */
export function writeVerdicts(rec: VerdictsRecord, dir: string = docsDir(), opts: { override?: string | null; now?: Date } = {}): string {
  if (rec.params.mode !== 'confirm') throw new Error(`only a confirm run writes ${VERDICTS_FILE} (this is ${String(rec.params.mode)})`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, VERDICTS_FILE);
  let body = verdictsMarkdown(rec);
  if (fs.existsSync(file)) {
    const reason = opts.override?.trim();
    if (!reason) throw new Error(`${file} exists: overwriting it needs an override reason`);
    const now = (opts.now ?? new Date()).toISOString();
    const old = fs.readFileSync(file, 'utf8');
    const oldRec = readVerdicts(dir);
    const iO = old.indexOf(OVERRIDES);
    const iS = old.indexOf(SUPERSEDED);
    const endCurrent = Math.min(...[iO, iS, old.length].filter((i) => i >= 0));
    const current = old.slice(0, endCurrent);
    const overrides = iO >= 0 ? old.slice(iO + OVERRIDES.length, iS > iO ? iS : old.length).trim() : '';
    const superseded = iS >= 0 ? old.slice(iS + SUPERSEDED.length).trim() : '';
    const demoted = current
      .replace(new RegExp(`${RECORD_START}[\\s\\S]*?${RECORD_END}`), '(record superseded)')
      .replace(/^# .*\n/, '')
      .replace(/^(#{1,3}) /gm, '$1### ')
      .trim();
    const head = `### The verdicts of run ${oldRec?.runId ?? '?'}, written ${oldRec?.writtenAt ?? 'at an unknown time'}, superseded ${now} by run ${rec.runId}`;
    body += `${OVERRIDES}\n${overrides ? `${overrides}\n` : ''}- ${now}: run ${rec.runId} replaced the verdicts above. Reason: ${reason}\n${SUPERSEDED}\n${head}\n\n${demoted}\n${superseded ? `\n${superseded}\n` : ''}`;
  }
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

/** The parameters a complete confirm (or holdout) run has: the evaluation split, every timeframe, symbol and variant. */
export function completeParams(params: Record<string, unknown>, mode: EvalMode = 'confirm'): boolean {
  const tfs = params.timeframes as string[] | undefined;
  return params.mode === mode && params.split === 'eval' && !params.symbols && !params.limit && params.variants === true
    && !!tfs && TIMEFRAMES.every((t) => tfs.includes(t));
}

/**
 * holdout runs only after a complete confirm run wrote VERDICTS.md under
 * today's hashes over a complete store, in this study file (`dbPath`, `db`:
 * the run must be there, done), with the same baskets and name map today
 * (`inputs`, once the caller has read them), and only once (an earlier
 * holdout attempt needs an override reason). `record` is the VERDICTS.md
 * record it opens on.
 */
export function holdoutGate(dir: string = docsDir(), fp: StudyFingerprint = studyFingerprint(), opts: { override?: string | null; db?: Database.Database | null; dbPath?: string | null; resume?: boolean; inputs?: InputsFingerprint | null } = {}): Gate & { resumes?: number; record?: VerdictsRecord } {
  const pins = pinsGate(dir, fp);
  if (!pins.ok) return pins;
  const file = path.join(dir, VERDICTS_FILE);
  if (!fs.existsSync(file)) return no(`${file} is missing: the holdout opens only after the confirm run has written the verdicts`);
  const rec = readVerdicts(dir);
  if (!rec) return no(`${file} holds no verdicts record`);
  if (rec.specHash !== fp.specHash || rec.codeHash !== fp.codeHash || rec.harnessHash !== fp.harnessHash) {
    return no(`${file} was written under other hashes (spec ${rec.specHash}, code ${rec.codeHash}, harness ${rec.harnessHash ?? 'none'})`);
  }
  if (!completeParams(rec.params, 'confirm')) return no(`${file} records a partial confirm run (${JSON.stringify(rec.params)}): the holdout needs a complete one`);
  if (!rec.store?.ready) return no(`${file} records a store still downloading (${rec.store?.pending ?? '?'} planned symbols unfinished)`);
  if (opts.dbPath && !samePath(rec.studyDb, opts.dbPath)) return no(`${file} records confirm run ${rec.runId} in ${rec.studyDb ?? 'an unrecorded study file'}, not in ${opts.dbPath}`);
  if (opts.db) {
    const r = opts.db.prepare('SELECT status FROM rt_runs WHERE id = ? AND mode = ?').get(rec.runId, 'confirm') as { status: string } | undefined;
    if (r?.status !== 'done') return no(`${file} records confirm run ${rec.runId}, which this study file holds as ${r?.status ?? 'missing'}`);
  }
  if (opts.inputs) {
    const changed = inputsDiffer(rec.inputs, opts.inputs);
    if (changed) return no(`the confirm run's theme baskets or name map ${changed}: the holdout must read what the verdicts were made on`);
  }
  const once = onceGate('holdout', dir, fp, opts);
  return once.ok ? { ...once, record: rec } : once;
}

/**
 * May this run be reported or published? Dev and synthetic runs always (they
 * say they aren't evidence). A dryrun never (it computes nothing). A confirm
 * or holdout run only when it is done, lives in the configured study file,
 * the docs folder is the official one, and it is the run VERDICTS.md names
 * (a holdout: the run that judged the record VERDICTS.md holds now), so a
 * partial or a replaced attempt is never shown.
 */
export function reportGate(run: { id: number; mode: string; status: string; params: string | Record<string, unknown> }, ctx: { dbPath: string; configuredDbPath: string; verdicts: VerdictsRecord | null; docs?: Gate }): Gate {
  if (run.mode === 'dryrun') return no(`run ${run.id} is a dryrun: it computes no statistics and is never reported or published`);
  if (run.mode !== 'confirm' && run.mode !== 'holdout') return OK;
  if (run.status !== 'done') return no(`${run.mode} run ${run.id} is ${run.status}: a confirm or holdout run is reported only once it is done, and a partial one never`);
  const docs = ctx.docs ?? officialDocsGate();
  if (!docs.ok) return docs;
  const dbg = studyDbGate(ctx.dbPath, ctx.configuredDbPath);
  if (!dbg.ok) return dbg;
  const v = ctx.verdicts;
  if (!v) return no(`there is no VERDICTS.md record: no ${run.mode} run is reported before the confirm verdicts exist`);
  if (run.mode === 'confirm') {
    if (v.runId !== run.id || (v.studyDb && !samePath(v.studyDb, ctx.dbPath))) return no(`VERDICTS.md records confirm run ${v.runId}${v.studyDb ? ` in ${v.studyDb}` : ''}, not run ${run.id}: only the recorded confirm run is reported`);
    return OK;
  }
  const params = typeof run.params === 'string' ? (JSON.parse(run.params) as Record<string, unknown>) : run.params;
  if (Number(params.verdictsRunId) !== v.runId) return no(`holdout run ${run.id} judged confirm run ${String(params.verdictsRunId ?? 'none')}, but VERDICTS.md now records run ${v.runId}`);
  return OK;
}
