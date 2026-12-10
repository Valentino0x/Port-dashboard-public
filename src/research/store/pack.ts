/**
 * Columnar bar packing for the research store (pure). A blob is gzip of:
 *
 *   'RBP1'  magic (4 bytes)
 *   u8      format version (1)
 *   u8      time kind: 0 = epoch ms (15-minute bars: the bar START), 1 = session date as a YYYYMMDD int (daily)
 *   u16     reserved (0)
 *   u32     n, the bar count (little-endian)
 *   six columns of n Float64 each, in order t, open, high, low, close, volume
 *
 * Times are stored as deltas (the first absolute), which are exact because
 * every time is a safe integer. Each column is byte-shuffled before gzip: every
 * value's big-endian byte 0 (sign and exponent), then every byte 1, …, so the
 * slowly changing high bytes of prices and times sit together and compress. Prices stay Float64: Float32
 * holds ~7 significant digits, which loses cents above about $100,000 and
 * drifts on every high-priced name's fourth decimal. A round trip returns
 * exactly the numbers packed (tests check it bit for bit).
 */
import zlib from 'zlib';

/** One bar. Intraday: t = bar START, epoch ms. Daily: t = the session date as a YYYYMMDD int. */
export interface RBar { t: number; o: number; h: number; l: number; c: number; v: number }

export type TimeKind = 'ms' | 'date';

const MAGIC = 'RBP1';
const VERSION = 1;
const HEADER = 12;
const COLS = 6;

/** Column bytes, value by value big-endian, regrouped by byte position (plane 0 = every value's sign/exponent byte). */
function shuffleInto(out: Uint8Array, offset: number, values: number[]): void {
  const n = values.length;
  const tmp = new DataView(new ArrayBuffer(8));
  for (let i = 0; i < n; i++) {
    tmp.setFloat64(0, values[i], false);
    for (let k = 0; k < 8; k++) out[offset + k * n + i] = tmp.getUint8(k);
  }
}

function unshuffleFrom(src: Uint8Array, offset: number, n: number): number[] {
  const tmp = new DataView(new ArrayBuffer(8));
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 8; k++) tmp.setUint8(k, src[offset + k * n + i]);
    out[i] = tmp.getFloat64(0, false);
  }
  return out;
}

/** Pack bars (any order is kept as given; callers sort). Throws on a time that isn't a safe integer. */
export function packBars(bars: RBar[], timeKind: TimeKind = 'ms'): Buffer {
  const n = bars.length;
  const deltas = new Array<number>(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = bars[i].t;
    if (!Number.isSafeInteger(t)) throw new Error(`packBars: time ${t} at ${i} is not a safe integer`);
    const d = i === 0 ? t : t - prev;
    if (!Number.isSafeInteger(d)) throw new Error(`packBars: time step at ${i} overflows`);
    deltas[i] = d;
    prev = t;
  }
  const cols: number[][] = [
    deltas,
    bars.map((b) => b.o),
    bars.map((b) => b.h),
    bars.map((b) => b.l),
    bars.map((b) => b.c),
    bars.map((b) => b.v),
  ];
  const raw = new Uint8Array(HEADER + COLS * n * 8);
  raw.set(Buffer.from(MAGIC, 'ascii'), 0);
  raw[4] = VERSION;
  raw[5] = timeKind === 'date' ? 1 : 0;
  new DataView(raw.buffer).setUint32(8, n, true);
  cols.forEach((c, j) => shuffleInto(raw, HEADER + j * n * 8, c));
  return zlib.gzipSync(raw, { level: 6 });
}

function header(raw: Buffer): { timeKind: TimeKind; n: number } {
  if (raw.length < HEADER || raw.toString('ascii', 0, 4) !== MAGIC) throw new Error('unpackBars: not a research bar blob');
  if (raw[4] !== VERSION) throw new Error(`unpackBars: unknown format version ${raw[4]}`);
  const n = raw.readUInt32LE(8);
  if (raw.length !== HEADER + COLS * n * 8) throw new Error('unpackBars: blob length does not match its bar count');
  return { timeKind: raw[5] === 1 ? 'date' : 'ms', n };
}

/** The bars a blob holds, exactly as packed. */
export function unpackBars(blob: Buffer): RBar[] {
  const raw = zlib.gunzipSync(blob);
  const { n } = header(raw);
  const src = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const cols = Array.from({ length: COLS }, (_, j) => unshuffleFrom(src, HEADER + j * n * 8, n));
  const out = new Array<RBar>(n);
  let t = 0;
  for (let i = 0; i < n; i++) {
    t = i === 0 ? cols[0][0] : t + cols[0][i];
    out[i] = { t, o: cols[1][i], h: cols[2][i], l: cols[3][i], c: cols[4][i], v: cols[5][i] };
  }
  return out;
}

/** The time kind a blob was packed with. */
export function packedTimeKind(blob: Buffer): TimeKind {
  return header(zlib.gunzipSync(blob)).timeKind;
}

// ── Daily dates <-> ints ──

/** '2026-11-25' -> 20261125. */
export const dateInt = (ymd: string): number => Number(ymd.slice(0, 4)) * 10_000 + Number(ymd.slice(5, 7)) * 100 + Number(ymd.slice(8, 10));

/** 20261125 -> '2026-11-25'. */
export function intDate(n: number): string {
  const y = Math.floor(n / 10_000);
  const m = Math.floor((n % 10_000) / 100);
  const d = n % 100;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The repo's daily bar shape (src/ideas/types.ts), so series-heal's guards and the indicators apply. */
export interface DailyLike { date: string; open: number; high: number; low: number; close: number; volume: number }

export const dailyToRBar = (b: DailyLike): RBar => ({ t: dateInt(b.date), o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
export const rbarToDaily = (b: RBar): DailyLike => ({ date: intDate(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });

// ── Bad prices ──

/**
 * A bar TradeStation sent with a price <= 0 (or not a number). Some symbols'
 * own histories carry them (VISN, LPG, QXO, ORKA, BMNR were known on
 * 2026-11-25): they are stored as sent and the symbol is flagged
 * status='bad-prices' so the study leaves it out.
 */
export const isBadBar = (b: { o: number; h: number; l: number; c: number }): boolean =>
  ![b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0);

export const badBarCount = (bars: { o: number; h: number; l: number; c: number }[]): number => bars.reduce((n, b) => n + (isBadBar(b) ? 1 : 0), 0);
