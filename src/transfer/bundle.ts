/**
 * Encrypted transfer file (.pccx): one file that carries the database, .env and
 * the other per-computer files from the computer being left to the next one.
 *
 * Layout:
 *   "PCCX" | version u8 | publicLen u32BE | public header JSON
 *   | salt (16) | iv (12) | AES-256-GCM ciphertext | auth tag (16)
 *
 * The public header (id, created time, source computer name, key-derivation
 * settings) is readable without the passphrase so the folder can be listed. It
 * is bound into the GCM tag as additional data, so a changed header fails to
 * decrypt — but until a file decrypts, nothing in its header is trustworthy:
 * readPublicHeader() validates the shape strictly and callers must never build
 * paths from it. The key is scrypt(passphrase, salt). The plaintext is a gzip
 * stream of records:
 *   u32BE jsonLen | JSON {path, size, sha256, mtimeMs} | size bytes
 * first the manifest (which lists every file), then each file exactly once in
 * manifest order, then an end marker. Each record is checked against the
 * manifest and its sha256 as it streams; callers must only use extracted files
 * after readBundle resolves (the GCM tag is verified at the very end).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { once } from 'events';
import { Transform, Writable } from 'stream';
import { pipeline } from 'stream/promises';

const MAGIC = Buffer.from('PCCX', 'ascii');
const VERSION = 1;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
/** ~128 MB and a few hundred ms per guess: makes brute-forcing a stolen file expensive. */
export const DEFAULT_KDF: KdfParams = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 };
const MAX_HEADER = 16 * 1024;
const MAX_MANIFEST = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 ** 3;

export const MANIFEST_PATH = '__manifest__.json';

/** A hand-off file (.pccx), the only kind takeover uses. */
export const TRANSFER_FORMAT = 'pcc-transfer' as const;
/**
 * A nightly backup (.pccbak, src/backup/): same layout and encryption, but
 * takeover refuses it. Code from before 2026-11-24 accepts only 'pcc-transfer'
 * in validateHeader, so it rejects a backup as "not a valid transfer file"
 * rather than taking it for a hand-off. The header is bound into the GCM tag,
 * so the field can't be changed without the file failing to decrypt.
 */
export const BACKUP_FORMAT = 'pcc-backup' as const;
export type BundleFormat = typeof TRANSFER_FORMAT | typeof BACKUP_FORMAT;
const END_PATH = '__end__';

export interface KdfParams {
  name: 'scrypt';
  N: number;
  r: number;
  p: number;
}

export interface PublicHeader {
  format: BundleFormat;
  version: number;
  bundleId: string;
  createdAt: string;
  machineName: string;
  kdf: KdfParams;
}

export interface BundleFile {
  /** Path inside the bundle (forward slashes, relative). */
  path: string;
  /** Absolute path of the file on disk. */
  source: string;
  mtimeMs?: number;
}

export interface BundleEntry {
  path: string;
  size: number;
  sha256: string;
  mtimeMs?: number;
}

export class BundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundleError';
  }
}

export const WRONG_PASSPHRASE =
  'Could not open the transfer file: wrong passphrase, or the file is damaged or still syncing.';

export const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._()'-]{0,63}$/u;

export function deriveKey(passphrase: string, salt: Buffer, kdf: KdfParams = DEFAULT_KDF): Buffer {
  return crypto.scryptSync(passphrase.normalize('NFC'), salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r * kdf.p });
}

/** Strict check of everything in a public header (which is not authenticated until decryption). */
export function validateHeader(h: unknown): PublicHeader {
  const x = h as Partial<PublicHeader>;
  const k = x?.kdf as Partial<KdfParams> | undefined;
  const ok = !!x && (x.format === TRANSFER_FORMAT || x.format === BACKUP_FORMAT) && x.version === VERSION
    && typeof x.bundleId === 'string' && ID_RE.test(x.bundleId)
    && typeof x.createdAt === 'string' && x.createdAt.length <= 40 && !Number.isNaN(Date.parse(x.createdAt))
    && typeof x.machineName === 'string' && NAME_RE.test(x.machineName)
    && !!k && k.name === 'scrypt'
    && Number.isInteger(k.N) && k.N! >= 2 ** 14 && k.N! <= 2 ** 18 && (k.N! & (k.N! - 1)) === 0
    && Number.isInteger(k.r) && k.r! >= 1 && k.r! <= 16 && Number.isInteger(k.p) && k.p! >= 1 && k.p! <= 4;
  if (!ok) throw new BundleError('not a valid transfer file (bad header)');
  return { format: x.format!, version: VERSION, bundleId: x.bundleId!, createdAt: x.createdAt!, machineName: x.machineName!, kdf: { name: 'scrypt', N: k!.N!, r: k!.r!, p: k!.p! } };
}

/** A name usable in a transfer file header (the computer's name, sanitized). */
export function headerName(s: string): string {
  const n = s.normalize('NFC').replace(/[^\p{L}\p{N} ._()'-]/gu, '-').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 64);
  return n || 'computer';
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Bundle paths must be plain relative paths that are safe on Windows too. */
export function safeEntryPath(p: string): string {
  const norm = p.replace(/\\/g, '/');
  const segs = norm.split('/');
  const bad = !norm || norm.startsWith('/') || segs.some((s) =>
    s === '' || s === '.' || s === '..' || /[<>:"|?*\u0000-\u001f]/.test(s) || /[ .]$/.test(s) || RESERVED.test(s));
  if (bad) throw new BundleError(`unsafe path in transfer file: ${JSON.stringify(p)}`);
  return norm;
}

export async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

const RETRYABLE_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * fs.renameSync, retried a few times with short waits on the errors Windows
 * gives while a sync client (OneDrive) or a virus scanner briefly holds a
 * file that was just written.
 */
export async function renameWithRetry(from: string, to: string, tries = 6, waitMs = 400): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= tries || !RETRYABLE_RENAME.has(String((e as NodeJS.ErrnoException).code ?? ''))) throw e;
      await new Promise((r) => setTimeout(r, waitMs * i));
    }
  }
}

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const EMPTY_SHA = sha256(Buffer.alloc(0));

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function recordHeader(e: BundleEntry): Buffer {
  const json = Buffer.from(JSON.stringify(e), 'utf8');
  return Buffer.concat([u32(json.length), json]);
}

async function* records(manifest: Buffer, files: BundleFile[], entries: BundleEntry[]): AsyncGenerator<Buffer> {
  yield recordHeader({ path: MANIFEST_PATH, size: manifest.length, sha256: sha256(manifest) });
  yield manifest;
  for (let i = 0; i < files.length; i++) {
    const e = entries[i];
    yield recordHeader(e);
    const h = crypto.createHash('sha256');
    let n = 0;
    for await (const chunk of fs.createReadStream(files[i].source)) {
      const buf = chunk as Buffer;
      n += buf.length;
      h.update(buf);
      yield buf;
    }
    if (n !== e.size || h.digest('hex') !== e.sha256) {
      throw new BundleError(`${e.path} changed while it was being packed`);
    }
  }
  yield recordHeader({ path: END_PATH, size: 0, sha256: EMPTY_SHA });
}

function encryptStream(cipher: crypto.CipherGCM): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      cb(null, cipher.update(chunk));
    },
    flush(cb) {
      try {
        this.push(cipher.final());
        this.push(cipher.getAuthTag());
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
}

function decryptStream(decipher: crypto.DecipherGCM): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      cb(null, decipher.update(chunk));
    },
    flush(cb) {
      try {
        this.push(decipher.final()); // throws when the tag does not match
        cb();
      } catch {
        cb(new BundleError(WRONG_PASSPHRASE));
      }
    },
  });
}

/**
 * Write a transfer file. It appears under its final name only when complete
 * (written as <name>.partial, then renamed, retrying while a sync client holds
 * it), so a synced folder never shows a half-written file under the real name.
 */
export async function writeBundle(
  outFile: string,
  passphrase: string,
  header: Omit<PublicHeader, 'kdf'> & { kdf?: KdfParams },
  manifest: Record<string, unknown>,
  files: BundleFile[],
): Promise<{ bytes: number; entries: BundleEntry[] }> {
  const full = validateHeader({ ...header, kdf: header.kdf ?? DEFAULT_KDF });
  const entries: BundleEntry[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const p = safeEntryPath(f.path);
    if (seen.has(p.toLowerCase()) || p === MANIFEST_PATH || p === END_PATH) throw new BundleError(`duplicate or reserved path in transfer file: ${p}`);
    seen.add(p.toLowerCase());
    const st = fs.statSync(f.source);
    entries.push({ path: p, size: st.size, sha256: await sha256File(f.source), mtimeMs: f.mtimeMs ?? st.mtimeMs });
  }
  const manifestBuf = Buffer.from(JSON.stringify({ ...manifest, entries }, null, 2), 'utf8');
  const pub = Buffer.from(JSON.stringify(full), 'utf8');
  if (pub.length > MAX_HEADER) throw new BundleError('public header too large');
  const prefix = Buffer.concat([MAGIC, Buffer.from([VERSION]), u32(pub.length), pub]);
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt, full.kdf), iv);
  cipher.setAAD(prefix);

  const tmp = `${outFile}.partial`;
  fs.writeFileSync(tmp, Buffer.concat([prefix, salt, iv]), { flag: 'w', mode: 0o600 });
  try {
    await pipeline(
      records(manifestBuf, files, entries),
      zlib.createGzip({ level: 6 }),
      encryptStream(cipher),
      // flush: fsync before close, so the bytes are on disk (not only in the OS cache) before the
      // file gets its real name, and before a backup's read-back counts as proof (Node 20.10+; older ignores it).
      fs.createWriteStream(tmp, { flags: 'a', flush: true }),
    );
    await renameWithRetry(tmp, outFile);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return { bytes: fs.statSync(outFile).size, entries };
}

interface Layout {
  header: PublicHeader;
  prefix: Buffer;
  salt: Buffer;
  iv: Buffer;
  tag: Buffer;
  cipherStart: number;
  cipherEnd: number; // inclusive, for createReadStream
}

function readLayout(file: string): Layout {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (pos: number, len: number) => {
      const b = Buffer.alloc(len);
      const n = fs.readSync(fd, b, 0, len, pos);
      if (n !== len) throw new BundleError('the transfer file is truncated (still syncing?)');
      return b;
    };
    if (size < 9) throw new BundleError('not a transfer file (too small)');
    const head = read(0, 9);
    if (!head.subarray(0, 4).equals(MAGIC)) throw new BundleError('not a transfer file');
    if (head[4] !== VERSION) throw new BundleError(`this transfer file has format version ${head[4]}; this computer reads version ${VERSION} (pull the latest code)`);
    const pubLen = head.readUInt32BE(5);
    if (pubLen > MAX_HEADER) throw new BundleError('not a valid transfer file (bad header)');
    const prefixLen = 9 + pubLen;
    const cipherStart = prefixLen + SALT_LEN + IV_LEN;
    if (size < cipherStart + TAG_LEN) throw new BundleError('the transfer file is truncated (still syncing?)');
    const pub = read(9, pubLen);
    let parsed: unknown;
    try {
      parsed = JSON.parse(pub.toString('utf8'));
    } catch {
      throw new BundleError('not a valid transfer file (bad header)');
    }
    return {
      header: validateHeader(parsed),
      prefix: Buffer.concat([head, pub]),
      salt: read(prefixLen, SALT_LEN),
      iv: read(prefixLen + SALT_LEN, IV_LEN),
      tag: read(size - TAG_LEN, TAG_LEN),
      cipherStart,
      cipherEnd: size - TAG_LEN - 1,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Header only — no passphrase needed. Validated, but not proof of authenticity until readBundle succeeds. */
export function readPublicHeader(file: string): PublicHeader {
  return readLayout(file).header;
}

function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

class RecordSink extends Writable {
  private buf = Buffer.alloc(0);
  private state: 'len' | 'json' | 'data' = 'len';
  private need = 4;
  private cur: { e: BundleEntry; hash: crypto.Hash; remaining: number; out?: fs.WriteStream; chunks?: Buffer[] } | null = null;
  private listed: BundleEntry[] = [];
  manifest: Record<string, unknown> | null = null;
  received: BundleEntry[] = [];
  ended = false;

  constructor(private readonly outDir: string | null) {
    super();
  }

  _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    this.consume(chunk).then(() => cb(), (e) => cb(e as Error));
  }

  _final(cb: (e?: Error | null) => void): void {
    if (!this.ended || !this.manifest || this.state !== 'len' || this.buf.length || this.received.length !== this.listed.length) {
      cb(new BundleError('the transfer file is incomplete (still syncing?)'));
    } else cb();
  }

  _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    this.cur?.out?.destroy();
    cb(err);
  }

  private async consume(chunk: Buffer): Promise<void> {
    let off = 0;
    while (off < chunk.length) {
      if (this.state === 'data' && this.cur) {
        const take = Math.min(this.cur.remaining, chunk.length - off);
        const part = chunk.subarray(off, off + take);
        off += take;
        this.cur.hash.update(part);
        this.cur.remaining -= take;
        if (this.cur.out) {
          if (!this.cur.out.write(Buffer.from(part))) await once(this.cur.out, 'drain');
        } else if (this.cur.chunks) {
          this.cur.chunks.push(Buffer.from(part));
        }
        if (this.cur.remaining === 0) await this.finishRecord();
        continue;
      }
      const take = Math.min(this.need - this.buf.length, chunk.length - off);
      this.buf = Buffer.concat([this.buf, chunk.subarray(off, off + take)]);
      off += take;
      if (this.buf.length < this.need) continue;
      if (this.state === 'len') {
        const n = this.buf.readUInt32BE(0);
        if (n === 0 || n > MAX_HEADER) throw new BundleError('corrupt record in transfer file');
        this.state = 'json';
        this.need = n;
        this.buf = Buffer.alloc(0);
        continue;
      }
      let e: BundleEntry;
      try {
        e = JSON.parse(this.buf.toString('utf8')) as BundleEntry;
      } catch {
        throw new BundleError('corrupt record in transfer file');
      }
      this.buf = Buffer.alloc(0);
      this.state = 'len';
      this.need = 4;
      if (this.ended) throw new BundleError('data after the end of the transfer file');
      if (e.path === END_PATH) {
        this.ended = true;
        continue;
      }
      await this.startRecord(e);
    }
  }

  private async startRecord(e: BundleEntry): Promise<void> {
    if (!Number.isSafeInteger(e.size) || e.size < 0 || typeof e.sha256 !== 'string' || typeof e.path !== 'string') {
      throw new BundleError('corrupt record in transfer file');
    }
    const isManifest = e.path === MANIFEST_PATH;
    if (isManifest) {
      if (this.manifest || this.received.length) throw new BundleError('manifest out of place');
      if (e.size > MAX_MANIFEST) throw new BundleError('manifest too large');
    } else {
      // Every file must be the next one the manifest lists, with the same size and checksum.
      const want = this.listed[this.received.length];
      if (!this.manifest || !want || want.path !== e.path || want.size !== e.size || want.sha256 !== e.sha256) {
        throw new BundleError('transfer file contents do not match its manifest');
      }
    }
    let out: fs.WriteStream | undefined;
    if (!isManifest && this.outDir) {
      const dest = path.join(this.outDir, ...safeEntryPath(e.path).split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 });
    }
    this.cur = { e, hash: crypto.createHash('sha256'), remaining: e.size, out, chunks: isManifest ? [] : undefined };
    this.state = 'data';
    if (e.size === 0) await this.finishRecord();
  }

  private acceptManifest(m: Record<string, unknown>): void {
    const entries = m.entries;
    if (!Array.isArray(entries)) throw new BundleError('corrupt manifest in transfer file');
    const seen = new Set<string>();
    let total = 0;
    for (const x of entries as BundleEntry[]) {
      if (!x || typeof x.path !== 'string' || !Number.isSafeInteger(x.size) || x.size < 0 || typeof x.sha256 !== 'string') {
        throw new BundleError('corrupt manifest in transfer file');
      }
      const p = safeEntryPath(x.path);
      if (p !== x.path || seen.has(p.toLowerCase()) || p === MANIFEST_PATH || p === END_PATH) throw new BundleError('corrupt manifest in transfer file');
      seen.add(p.toLowerCase());
      total += x.size;
    }
    if (total > MAX_TOTAL_BYTES) throw new BundleError('transfer file is implausibly large');
    if (this.outDir) {
      const free = freeBytes(this.outDir);
      if (free !== null && free < total + 256 * 1024 * 1024) {
        throw new BundleError(`not enough free disk space to unpack (${Math.ceil(total / 1024 / 1024)} MB needed)`);
      }
    }
    this.listed = entries as BundleEntry[];
    this.manifest = m;
  }

  private async finishRecord(): Promise<void> {
    const cur = this.cur!;
    this.cur = null;
    this.state = 'len';
    this.need = 4;
    if (cur.out) {
      cur.out.end();
      await once(cur.out, 'close');
    }
    if (cur.hash.digest('hex') !== cur.e.sha256) throw new BundleError(`${cur.e.path} is damaged inside the transfer file (checksum mismatch)`);
    if (cur.e.path === MANIFEST_PATH) {
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(Buffer.concat(cur.chunks ?? []).toString('utf8')) as Record<string, unknown>;
      } catch {
        throw new BundleError('corrupt manifest in transfer file');
      }
      this.acceptManifest(m);
    } else {
      this.received.push(cur.e);
    }
  }
}

/**
 * Decrypt and verify a transfer file. With outDir, every file is extracted
 * beneath it (outDir must be empty or absent); without, it is only verified.
 * On any failure the caller should delete outDir: files streamed out before the
 * authentication tag was checked are not trustworthy.
 */
export async function readBundle(
  file: string,
  passphrase: string,
  outDir: string | null,
): Promise<{ header: PublicHeader; manifest: Record<string, unknown>; entries: BundleEntry[] }> {
  const lay = readLayout(file);
  if (outDir) fs.mkdirSync(outDir, { recursive: true });
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, lay.salt, lay.header.kdf), lay.iv);
  decipher.setAAD(lay.prefix);
  decipher.setAuthTag(lay.tag);
  const sink = new RecordSink(outDir);
  try {
    await pipeline(
      fs.createReadStream(file, { start: lay.cipherStart, end: lay.cipherEnd }),
      decryptStream(decipher),
      zlib.createGunzip(),
      sink,
    );
  } catch (e) {
    if (e instanceof BundleError) throw e; // incl. WRONG_PASSPHRASE from the tag check
    // A wrong key (or a damaged file) decrypts to garbage that gzip rejects before
    // the tag is checked; report it the same way as a failed tag.
    const code = String((e as NodeJS.ErrnoException).code ?? '');
    if (code.startsWith('Z_') || /incorrect header check|unexpected end of file|invalid (stored|block|distance|code)/i.test(String((e as Error).message))) {
      throw new BundleError(WRONG_PASSPHRASE);
    }
    throw e;
  }
  return { header: lay.header, manifest: sink.manifest!, entries: sink.received };
}
