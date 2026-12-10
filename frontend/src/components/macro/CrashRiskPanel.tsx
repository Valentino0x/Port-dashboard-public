import { Component, type ReactNode } from 'react';
import type {
  CrashAnchors, CrashBand, CrashBandRecord, CrashBandStat, CrashComponent, CrashReading, CrashRiskData, CrashScore, CrashValues,
} from '../../types';
import { ordinal, share, signedPct } from './volFormat';

/**
 * Crash Risk Index (the Macro tab's own Crash Risk sub-tab, its default), laid out after the
 * owner's reference dashboard: score + band gauge, the five inputs, the four
 * components and the three crash triggers. The headline is the fixed-threshold
 * scoring (each component on a straight line between two fixed levels, matched
 * to one reference reading, not fitted); each component's percentile in its own
 * history is the second reading on the line under its bar, and the percentile
 * score with its records sits in the collapsed "scoring:" note. Under the
 * reading, quieter, what SPY did over the next 20 sessions from each band, in
 * three fixed records as long as each one's inputs allow: the full index from
 * COR1M's first bar (2022), without COR1M from VVIX's (2012), and VIX +
 * momentum only from SPY's first 100-day average (1993). Bands are fixed
 * cut-offs, not fitted. Context, not a signal.
 */

interface Props {
  data: CrashRiskData | null;
  loading: boolean;
  error: string | null;
}

const BANDS: { band: CrashBand; from: number; label: string }[] = [
  { band: 'low', from: 0, label: 'Low' },
  { band: 'elevated', from: 40, label: 'Elevated' },
  { band: 'high', from: 60, label: 'High' },
  { band: 'critical', from: 80, label: 'Critical' },
];
const LABEL: Record<CrashBand, string> = { low: 'Low', elevated: 'Elevated', high: 'High', critical: 'Critical' };
/** Green → amber → red → purple (the air-quality scale's step past red), so Critical reads apart from High. */
const TEXT: Record<CrashBand, string> = {
  low: 'text-emerald-400', elevated: 'text-amber-400', high: 'text-red-500', critical: 'text-fuchsia-400',
};
const FILL: Record<CrashBand, string> = {
  low: 'bg-emerald-500', elevated: 'bg-amber-400', high: 'bg-red-500', critical: 'bg-fuchsia-500',
};
const CHIP: Record<CrashBand, string> = {
  low: 'bg-emerald-500 text-gray-950', elevated: 'bg-amber-400 text-gray-950',
  high: 'bg-red-500 text-gray-950', critical: 'bg-fuchsia-500 text-gray-950',
};

const bandOf = (score: number): CrashBand => BANDS.reduce<CrashBand>((b, x) => (score >= x.from ? x.band : b), 'low');

/**
 * The response from before the 2026-11-20 switch (a backend not restarted
 * since): `score`, `history` and the records were the percentile scoring and
 * the fixed one sat under alternatives.fixed. normalize() maps it onto today's
 * shape so the headline is fixed either way; what that response lacks (fixed
 * past-year scores, the fixed long record) is left out and the panel says so.
 * Drop once no such backend runs.
 */
type LegacyCrashRiskData = Omit<CrashRiskData, 'scoring' | 'alternatives'> & {
  alternatives: {
    fixed: { settled: CrashScore | null; live: CrashScore | null; anchors: CrashAnchors };
    fixedRecord: CrashBandRecord | null;
  };
};

/**
 * `legacy`: the pre-2026-11-20 shape above. `oldWindows`: the fixed headline's
 * first shape (until a backend restart picks up 2026-11-20's longest windows),
 * whose fixed records ran over the percentile's sessions and had no VIX +
 * momentum record.
 */
type Shown = CrashRiskData & { legacy: boolean; oldWindows: boolean };

function normalize(raw: CrashRiskData | LegacyCrashRiskData): Shown {
  if ('scoring' in raw) {
    const r = raw as Omit<CrashRiskData, 'recordLongest' | 'vixMom'> & Partial<Pick<CrashRiskData, 'recordLongest' | 'vixMom'>>;
    return {
      ...r,
      recordLongest: r.recordLongest ?? null,
      vixMom: r.vixMom ?? { settled: null, live: null },
      legacy: false,
      oldWindows: !('recordLongest' in r),
    };
  }
  const f = raw.alternatives.fixed;
  const swap = (r: CrashReading | null, score: CrashScore | null): CrashReading | null => (r ? { ...r, score } : null);
  return {
    ...raw,
    legacy: true,
    oldWindows: true,
    scoring: { method: 'fixed', anchors: f.anchors },
    settled: swap(raw.settled, f.settled),
    live: swap(raw.live, f.live),
    history: [],
    record: raw.alternatives.fixedRecord,
    recordExCorr: null,
    recordLongest: null,
    exCorr: { settled: null, live: null },
    vixMom: { settled: null, live: null },
    alternatives: {
      percentile: {
        settled: raw.settled?.score ?? null,
        live: raw.live?.score ?? null,
        exCorr: raw.exCorr,
        record: raw.record,
        recordLong: raw.recordExCorr,
      },
    },
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (ymd: string, withYear = true) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}${withYear ? ` ${y}` : ''}`;
};
const month = (ymd: string) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const timeSec = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: 'America/New_York' });
const num = (v: number | null, d = 2) => (v === null ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const signed = (v: number | null, d = 2) => (v === null ? '—' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`);
/** 1st–99th: a new high's mid-rank reads 99.99%, which isn't "100th". */
const pctile = (p: number | null) => (p === null ? '—' : ordinal(Math.max(1, Math.min(99, Math.round(p * 100)))));
/** A share; one decimal under 10%, so 0.4% doesn't read as 0%. */
const rate = (x: number | null) => (x === null ? '—' : x > 0 && x < 0.1 ? `${(x * 100).toFixed(1)}%` : share(x));
const year = (ymd: string | null | undefined) => (ymd ? ymd.slice(0, 4) : '—');
const chg = (a: number | null, b: number | null | undefined) => (a === null || b == null ? null : a - b);
const rel = (a: number | null, b: number | null | undefined) => (a === null || b == null || b === 0 ? null : a / b - 1);
/** The reference's convention: a value up reads green, down red, whatever it means for risk. */
const upTone = (d: number | null) => (d === null || d === 0 ? 'text-gray-500' : d > 0 ? 'text-emerald-400' : 'text-red-400');
/** Component bars: red from 17/25, amber from 10, green under. */
const barFill = (points: number) => (points >= 17 ? 'bg-red-500' : points >= 10 ? 'bg-amber-400' : 'bg-emerald-500');

// ── Small parts ──

function Card({ title, right, quiet, children }: { title: ReactNode; right?: ReactNode; quiet?: boolean; children: ReactNode }) {
  return (
    <div className={`${quiet ? 'bg-gray-900/40 border-gray-800/70' : 'bg-gray-900/80 border-gray-800'} border rounded-lg p-3 flex flex-col gap-2 min-w-0`}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className={`text-[10px] font-mono uppercase tracking-[0.2em] ${quiet ? 'text-gray-600' : 'text-gray-400'} flex items-center gap-1.5`}>{title}</div>
        {right && <div className="text-[10px] font-mono text-gray-600">{right}</div>}
      </div>
      {children}
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }) => (
  <div className="text-[10px] font-mono text-gray-500 leading-snug">{children}</div>
);

/** A (?) that explains on hover or keyboard focus. */
function Help({ text, align = 'left' }: { text: string; align?: 'left' | 'center' }) {
  return (
    <span className="relative inline-flex group align-middle normal-case tracking-normal">
      <span
        tabIndex={0}
        aria-label={text}
        className="inline-flex items-center justify-center w-3.5 h-3.5 rounded-full border border-gray-600 text-[8px] leading-none font-mono text-gray-500 cursor-help hover:text-gray-200 hover:border-gray-400 focus:outline-none focus:border-gray-300"
      >
        ?
      </span>
      <span
        role="tooltip"
        className={`pointer-events-none absolute top-full mt-1.5 z-30 w-72 max-w-[80vw] rounded border border-gray-700 bg-gray-950 p-2 text-[10px] font-mono leading-snug text-gray-300 shadow-lg hidden group-hover:block group-focus-within:block ${align === 'center' ? 'left-1/2 -translate-x-1/2' : 'left-0'}`}
      >
        {text}
      </span>
    </span>
  );
}

/** LIVE (green) on a live reading; SETTLED or DAILY (grey) when it comes from settled bars. */
function Tag({ live, settledText = 'SETTLED' }: { live: boolean; settledText?: string }) {
  return (
    <span
      className={`text-[8.5px] font-mono font-semibold tracking-wider px-1 py-px rounded-sm leading-none ${live ? 'bg-emerald-500/15 text-emerald-400' : 'bg-gray-700/40 text-gray-400'}`}
    >
      {live ? 'LIVE' : settledText}
    </span>
  );
}

/** 0–100 filled in the band colour, the band starts as ticks; on a live reading the settled score as a white mark. */
function Gauge({ score, settled, settledDate }: { score: number | null; settled: number | null; settledDate: string | null }) {
  const at = (x: number) => `${Math.max(0, Math.min(100, x))}%`;
  const band = score === null ? null : bandOf(score);
  return (
    <div className="mt-4">
      <div className="relative h-2.5">
        <div className="absolute inset-0 rounded-full bg-gray-800" />
        {score !== null && band && (
          <div className={`absolute inset-y-0 left-0 rounded-full ${FILL[band]}`} style={{ width: at(score) }} />
        )}
        {BANDS.slice(1).map((b) => (
          <div key={b.band} className="absolute top-0 h-2.5 w-[2px] -translate-x-1/2 bg-gray-950" style={{ left: `${b.from}%` }} />
        ))}
        {settled !== null && (
          <div
            className="absolute -top-1 h-[18px] w-[3px] -translate-x-1/2 rounded-sm bg-gray-100 ring-1 ring-gray-950"
            style={{ left: at(settled) }}
            title={`Settled${settledDate ? ` ${day(settledDate)}` : ''}: ${settled.toFixed(1)}`}
          />
        )}
      </div>
      <div className="relative h-5 mt-1">
        {BANDS.map((b) => (
          <div key={b.band} className="absolute top-0 flex items-start" style={{ left: `${b.from}%` }}>
            {b.from > 0 && <div className="h-2 w-px bg-gray-600 -translate-x-1/2" />}
            <span className={`text-[9px] font-mono uppercase tracking-[0.1em] sm:tracking-[0.15em] whitespace-nowrap ${b.from > 0 ? 'pl-1 pt-0.5' : 'pt-0.5'} ${band === b.band ? TEXT[b.band] : 'text-gray-500'}`}>
              {b.from > 0 && <span className="hidden sm:inline text-gray-600 tracking-normal">{b.from} </span>}
              {b.label}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The last year of settled scores with the band lines; a live reading as a dashed step off the end. */
function Sparkline({ points, live, empty = 'Less than a year of scores so far.' }: {
  points: { date: string; score: number }[]; live: number | null; empty?: string;
}) {
  if (points.length < 2) return <Note>{empty}</Note>;
  const w = 220;
  const h = 44;
  const steps = points.length - 1 + (live !== null ? 1 : 0);
  const x = (i: number) => (i / steps) * w;
  const y = (s: number) => h - (Math.max(0, Math.min(100, s)) / 100) * h;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(' ');
  const last = points[points.length - 1];
  return (
    <div className="w-full sm:w-[220px]">
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="block w-full h-11" role="img" aria-label="Crash Risk Index, past year">
        {[40, 60, 80].map((t) => (
          <line key={t} x1={0} x2={w} y1={y(t)} y2={y(t)} stroke="#374151" strokeDasharray="2 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        ))}
        <path d={d} fill="none" stroke="#9ca3af" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />
        {live !== null && (
          <line x1={x(points.length - 1)} y1={y(last.score)} x2={x(steps)} y2={y(live)} stroke="#34d399" strokeWidth={1.25} strokeDasharray="2 2" vectorEffect="non-scaling-stroke" />
        )}
        <title>{`${day(points[0].date)} – ${day(last.date)}: ${Math.round(Math.min(...points.map((p) => p.score)))} to ${Math.round(Math.max(...points.map((p) => p.score)))}`}</title>
      </svg>
      <div className="text-[9px] font-mono text-gray-600 mt-0.5 sm:text-right whitespace-nowrap">
        1y · {month(points[0].date)} – {month(last.date)}{live !== null && <span className="text-emerald-400/70"> · dashed: live</span>}
      </div>
    </div>
  );
}

function Tile({ label, live, value, change, delta, sub, stamp }: {
  label: string; live: boolean; value: string; change: string; delta: number | null; sub: string; stamp?: string;
}) {
  const tone = upTone(delta);
  return (
    <div className="min-w-0 px-3 sm:px-4 py-3 md:border-l md:first:border-l-0 border-gray-800">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500 truncate">{label}</span>
        <Tag live={live} />
      </div>
      <div className="flex items-center justify-between gap-2 mt-1">
        <span className="text-2xl font-mono tabular-nums text-gray-100 leading-tight">{value}</span>
        {delta !== null && delta !== 0 && <span className={`text-sm font-mono ${tone}`} aria-hidden>{delta > 0 ? '↑' : '↓'}</span>}
      </div>
      <div className={`text-[11px] font-mono tabular-nums ${tone}`}>{change}</div>
      <div className="text-[10px] font-mono tabular-nums text-gray-500 mt-0.5">{sub}</div>
      {stamp && <div className="text-[10px] font-mono tabular-nums text-gray-600">{stamp}</div>}
    </div>
  );
}

function ComponentRow({ label, help, live, c, detail }: { label: string; help: string; live: boolean; c: CrashComponent | null; detail: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,150px)_1fr_auto] items-center gap-x-3 gap-y-0.5">
      <span className="flex items-center gap-1.5 min-w-0">
        <span className="text-[11px] font-mono uppercase tracking-wider text-gray-300 truncate">{label}</span>
        <Help text={help} />
        <Tag live={live} settledText="DAILY" />
      </span>
      <div className="h-2 rounded-full bg-gray-800 overflow-hidden">
        {c && <div className={`h-full rounded-full ${barFill(c.score)}`} style={{ width: `${Math.min(100, (c.score / 25) * 100)}%` }} />}
      </div>
      <span className="text-[12px] font-mono text-gray-100 text-right tabular-nums w-[64px]">
        {c ? c.score.toFixed(1) : '—'}<span className="text-gray-500">/25</span>
      </span>
      <span className="col-start-2 col-span-2 text-[10px] font-mono text-gray-500 leading-snug">{detail}</span>
    </div>
  );
}

function TriggerRow({ ok, label, value, live }: { ok: boolean; label: string; value: string; live: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2 border-b border-gray-800/80 last:border-0">
      <span className="flex items-center gap-2 min-w-0">
        <span className={`text-sm leading-none ${ok ? 'text-emerald-400' : 'text-red-400'}`} aria-label={ok ? 'holds' : 'does not hold'}>{ok ? '✓' : '✗'}</span>
        <span className="text-[11px] font-mono text-gray-300 truncate">{label}</span>
      </span>
      <span className="flex items-center gap-2 shrink-0">
        <span className="text-[11px] font-mono text-gray-200 tabular-nums">{value}</span>
        <Tag live={live} settledText="DAILY" />
      </span>
    </div>
  );
}

// ── Records (quieter, below the reading) ──

function statCells(s: CrashBandStat) {
  const fwdTone = s.medianFwd === null ? 'text-gray-500' : s.medianFwd >= 0 ? 'text-emerald-400/80' : 'text-red-400/80';
  // Episodes per band only: "any day" is one long run of days, so its count says nothing.
  const ep = s.band !== 'all' && s.n > 0;
  return [
    { text: s.n ? `${s.n.toLocaleString('en-US')} · ${rate(s.share)}` : '0', tone: '' },
    { text: ep ? String(s.episodes) : '', tone: '' },
    { text: s.medianFwd === null ? '—' : signedPct(s.medianFwd), tone: fwdTone },
    { text: s.medianWorst === null ? '—' : signedPct(s.medianWorst), tone: '' },
    {
      text: `${rate(s.crashRate)}${ep && s.crashRate ? ` · ${s.crashEpisodes} ep` : ''}`,
      tone: s.crashRate ? 'text-amber-300/80' : '',
    },
  ];
}

/** One record: SPY over the next 20 sessions from each band's settled closes, and from any scored close. */
function RecordTable({ title, rec, now, footer }: {
  title: string; rec: CrashBandRecord; now: { band: CrashBand; tag: string } | null; footer: ReactNode;
}) {
  return (
    <Card quiet title={title} right={rec.from && rec.measuredTo ? `${month(rec.from)} – ${month(rec.measuredTo)}` : undefined}>
      <div className="overflow-x-auto">
        <table className="w-full text-[11px] font-mono tabular-nums">
          <thead>
            <tr className="text-gray-600 text-left text-[10px]">
              <th className="font-normal pb-1">Band</th>
              <th className="font-normal pb-1 pl-2 text-right">Days</th>
              <th className="font-normal pb-1 pl-2 text-right" title="Clusters of the band's days: a new one after 10+ sessions without">Episodes</th>
              <th className="font-normal pb-1 pl-2 text-right">Median 20d</th>
              <th className="font-normal pb-1 pl-2 text-right">Median dip</th>
              <th className="font-normal pb-1 pl-2 text-right">Fell 10%+</th>
            </tr>
          </thead>
          <tbody>
            {[...rec.bands, rec.all].map((s) => {
              const here = now !== null && s.band === now.band;
              return (
                <tr key={s.band} className={`${here ? 'text-gray-200 bg-gray-800/40' : 'text-gray-500'} ${s.band === 'all' ? 'border-t border-gray-800' : ''}`}>
                  <td className="py-0.5 pr-2 whitespace-nowrap">
                    {s.band === 'all' ? 'Any day' : <span className={`${TEXT[s.band]} ${here ? '' : 'opacity-80'}`}>{LABEL[s.band]}</span>}
                    {here && <span className="text-gray-500"> ← {now.tag}</span>}
                  </td>
                  {statCells(s).map((c, i) => <td key={i} className={`py-0.5 pl-2 text-right whitespace-nowrap ${c.tone}`}>{c.text}</td>)}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Note>{footer}</Note>
    </Card>
  );
}

const windowLine = (rec: CrashBandRecord) => {
  const end = rec.measuredTo;
  const pending = rec.scored - rec.measured;
  return (
    <>
      {rec.measured.toLocaleString('en-US')} settled closes, {rec.from ? day(rec.from) : '—'} – {end ? day(end) : '—'}
      {rec.to && end && end !== rec.to && pending > 0 && <> (the {pending} since have no 20-session outcome yet)</>}.
    </>
  );
};

function nowTag(live: CrashScore | null, settled: CrashScore | null): { band: CrashBand; tag: string } | null {
  if (live) return { band: live.band, tag: `live ${Math.round(live.total)}` };
  if (settled) return { band: settled.band, tag: `close ${Math.round(settled.total)}` };
  return null;
}

function TriggerRecordLine({ t }: { t: NonNullable<CrashRiskData['triggerRecord']> }) {
  const span = t.from && t.to ? `${month(t.from)} – ${month(t.to)}` : '—';
  if (t.episodes.length === 0) {
    return (
      <Note>
        <span className="text-gray-400">Trigger record: empty.</span> All three crash triggers have never held on the same close in TradeStation&apos;s
        COR1M history ({span}, {t.sessions.toLocaleString('en-US')} sessions): COR1M closed over 60 on {t.held.corrAbove} of them
        {t.maxCor1m && <> (its highest close {num(t.maxCor1m.value)} on {day(t.maxCor1m.date)})</>}. SPY under its 100-day held on {t.held.spyBelowMa},
        realized vol over 25% on {t.held.rvAbove}. So there is nothing to measure yet; shown rather than hidden.
      </Note>
    );
  }
  return (
    <Note>
      <span className="text-gray-400">Trigger record</span> ({span}, first all-three close after 10+ sessions without): {t.episodes.length} episode{t.episodes.length === 1 ? '' : 's'}
      {t.n > 0 && <>; next 20 sessions median {t.medianFwd === null ? '—' : signedPct(t.medianFwd)}, median dip {t.medianWorst === null ? '—' : signedPct(t.medianWorst)}, fell 10%+ in {rate(t.crashRate)}</>}.{' '}
      {t.episodes.map((e) => `${day(e.date)}${e.outcome ? ` ${signedPct(e.outcome.fwd)} (dip ${signedPct(e.outcome.worst)})` : ' (pending)'}`).join(' · ')}.
      {t.n < 5 && <> Too few to read anything into.</>}
    </Note>
  );
}

const KEY_LABEL: Record<CrashComponent['key'], string> = { vix: 'VIX', vvix: 'VVIX', corr: 'COR1M', momentum: 'momentum' };
const parts = (s: CrashScore) => s.components.map((c) => `${KEY_LABEL[c.key]} ${c.score.toFixed(1)}`).join(' · ');
const whole = (x: number) => `${Math.round(x * 100)}%`;
/** The headline's four lines, as text. */
const ramps = (a: CrashAnchors) =>
  `VIX ${a.vix.from} → ${a.vix.to} · VVIX ${a.vvix.from} → ${a.vvix.to} · COR1M ${a.cor1m.from} → ${a.cor1m.to} · `
  + `momentum = SPY ${whole(a.belowMa.from)} → ${whole(a.belowMa.to)} under its 100-day`;

/**
 * The collapsed scoring note: how the headline is scored, and the percentile
 * alternative's score, band and records (full and long) beside it.
 */
function PercentileNote({ data, live }: { data: Shown; live: boolean }) {
  const p = data.alternatives.percentile;
  const pl = live ? p.live : null;
  const shown = pl ?? p.settled;
  return (
    <details className="px-1">
      <summary className="cursor-pointer select-none text-[10px] font-mono text-gray-500 hover:text-gray-300">
        scoring: fixed thresholds (inferred from the reference, not fitted) · percentile alternative: {shown ? `${Math.round(shown.total)}${pl ? ' live' : ''}` : '—'}
      </summary>
      <div className="mt-2 space-y-2">
        <Note>
          The score above: each component 0 → 25 points on a straight line between two fixed levels, clamped. {ramps(data.scoring.anchors)}. The lines were
          inferred from one reference reading (VIX 34.70 → 21.8, VVIX 136.13 → 15.7, COR1M 38.44 → 13.1, SPY 8.53% under its 100-day → 21.3: 72 High), not
          fitted to outcomes: one reading pins each line at one point, the ends are guesses.
        </Note>
        <Note>
          The percentile alternative, for comparison (not used above): each component 25 × the series&apos; percentile in its own history, point-in-time
          (mid-rank, from its 252nd session; the lines under the component bars); momentum = the mean of the percentiles of SPY&apos;s distance under its
          100-day and VIX&apos;s 5-session change.
        </Note>
        <Note>
          {pl && <>Live: {parts(pl)} = <span className={TEXT[pl.band]}>{pl.total.toFixed(1)} {LABEL[pl.band]}</span>. </>}
          {p.settled && data.settled && (
            <>Close {day(data.settled.date)}: {parts(p.settled)} = <span className={TEXT[p.settled.band]}>{p.settled.total.toFixed(1)} {LABEL[p.settled.band]}</span>.</>
          )}
        </Note>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
          {p.record ? (
            <RecordTable
              title="Percentile alternative · full index · SPY next 20 sessions"
              rec={p.record}
              now={nowTag(pl, p.settled)}
              footer={<>{windowLine(p.record)} From COR1M&apos;s 252nd session: a percentile needs a year of its series&apos; history first, so this starts a year after the fixed full-index record.</>}
            />
          ) : (
            <Card quiet title="Percentile alternative · full index"><Note>Not enough COR1M history to score a record yet.</Note></Card>
          )}
          {p.recordLong ? (
            <RecordTable
              title="Percentile alternative · long, without COR1M · SPY next 20 sessions"
              rec={p.recordLong}
              now={nowTag(live ? p.exCorr.live : null, p.exCorr.settled)}
              footer={<>{windowLine(p.recordLong)} VIX, VVIX and momentum percentiles, each × 100/3; from VVIX&apos;s 252nd session, a year after the fixed long record.</>}
            />
          ) : (
            <Card quiet title="Percentile alternative · long, without COR1M"><Note>Not enough VVIX history to score a record yet.</Note></Card>
          )}
        </div>
        <Note>
          Why the two differ: a percentile reads today against each series&apos; own past, so its days spread across the bands by construction; fixed levels say
          how far each reading is in absolute terms, and depend on where the lines were drawn. COR1M&apos;s past in TradeStation is only {year(data.since?.cor1m)} on,
          a mostly calm stretch, so a middling COR1M ranks high. The fixed headline was the owner&apos;s choice (Nov 20 2026); the percentile stays as the second reading.
        </Note>
      </div>
    </details>
  );
}

/**
 * Why a reading has no score: an index bar missing for that session (e.g.
 * SPY's bar is in, VVIX's not yet) or no 100-day average for SPY yet.
 */
function unscored(r: CrashReading, history: CrashRiskData['history']): string {
  const v = r.values;
  const missing = ([['VIX', v.vix], ['VVIX', v.vvix], ['COR1M', v.cor1m], ['SPY', v.spy]] as const)
    .filter(([, x]) => x == null).map(([k]) => k);
  const last = history.length ? history[history.length - 1] : null;
  const lastText = last && last.date < r.date ? ` Last score: ${Math.round(last.score)} ${LABEL[bandOf(last.score)]} on ${day(last.date)}.` : '';
  if (missing.length) return `Not scored on ${day(r.date)}: no ${missing.join(' / ')} bar for that session yet.${lastText}`;
  return `Not scored on ${day(r.date)}: SPY has no 100-day average yet.${lastText}`;
}

/**
 * A render error stays in this panel: the app has no root error boundary, so
 * without this a bad response would blank the whole window. Retries on the
 * next poll's data.
 */
class PanelBoundary extends Component<Props & { children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[crash-risk] panel crashed:', error);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.data !== this.props.data) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mb-4 text-[11px] font-mono text-amber-300/80 border border-gray-800 rounded p-3">
        Crash risk index could not be shown: {this.state.error.message}. It retries on the next refresh.
      </div>
    );
  }
}

export default function CrashRiskPanel(props: Props) {
  return (
    <PanelBoundary {...props}>
      <CrashRiskBody {...props} />
    </PanelBoundary>
  );
}

function CrashRiskBody({ data: raw, loading, error }: Props) {
  if (!raw) {
    return (
      <div className="mb-4 text-[11px] font-mono text-gray-500 border border-gray-800 rounded p-3">
        {error ? `Crash risk index: ${error}` : loading ? 'Loading crash risk index…' : 'No crash risk reading yet.'}
      </div>
    );
  }
  const data = normalize(raw as CrashRiskData | LegacyCrashRiskData);
  // A failed poll keeps the last reading on screen; its live reading would be stale, so it goes.
  const live = error ? null : data.live;
  const r: CrashReading | null = live ?? data.settled;
  if (!r) {
    return (
      <div className="mb-4 text-[11px] font-mono text-gray-500 border border-gray-800 rounded p-3">
        Crash risk index: waiting for history{data.loading ? ` (${data.loading.done}/${data.loading.total})` : ''}. {data.problems.join(' · ')}
      </div>
    );
  }
  const s = r.score;
  const isLive = r.live;
  const a = data.scoring.anchors;
  const since = data.since;
  const comp = (k: CrashComponent['key']) => s?.components.find((c) => c.key === k) ?? null;
  const v: CrashValues = r.values;
  const p = r.prev;
  const t = r.triggers;
  const settledScore = data.settled?.score ?? null;
  const exNow = nowTag(live ? data.exCorr.live : null, data.exCorr.settled);
  /** A backend still on the first fixed-headline code: its fixed records ran over the percentile's (warmed-up) sessions. */
  const oldNote = data.oldWindows
    ? <>This backend still starts it a year in, on the percentile&apos;s sessions; restart it for the full window.</>
    : null;
  const held = [t.spyBelowMa, t.rvAbove, t.corrAbove].filter(Boolean).length;
  const rvPct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(2)}%`);
  const belowMaPct = signedPct(rel(v.spy, v.sma100), 2);
  /** A quote's own time on a live reading (the reading's time when a series has none); the session on a settled one. */
  const stamp = (iso: string | null | undefined) =>
    isLive ? `${timeSec(iso ?? (r.at as string))} ET` : `close ${day(r.date)}`;
  const delta = {
    vix: chg(v.vix, p?.vix), vvix: chg(v.vvix, p?.vvix), cor1m: chg(v.cor1m, p?.cor1m),
    rv: chg(v.rv20, p?.rv20), spy: chg(v.spy, p?.spy),
  };
  const move = (d: number | null, base: number | null | undefined, cur: number | null) =>
    `${signed(d)} (${signedPct(rel(cur, base), 2)})`;

  const sinceText = (k: 'vix' | 'vvix' | 'cor1m') => year(since?.[k]);
  const line = (r0: { from: number; to: number }, unit = '') => `0 points at ${r0.from}${unit}, 25 at ${r0.to}${unit}, straight between, clamped`;
  const under = 'Under the bar, the second reading: its percentile among';
  const help = {
    vix: `VIX close on a fixed line: ${line(a.vix)}. ${under} every VIX close since ${sinceText('vix')} up to that day (point-in-time, mid-rank), the percentile alternative's input.`,
    vvix: `VVIX, the volatility of VIX, on a fixed line: ${line(a.vvix)}. High when traders pay up for VIX calls. ${under} every VVIX close since ${sinceText('vvix')}.`,
    corr: `COR1M, Cboe's 1-month implied correlation of the S&P 500's largest stocks (high when options price stocks moving together), on a fixed line: ${line(a.cor1m)}. ${under} its own history, which in TradeStation starts ${sinceText('cor1m')}: a short, mostly calm stretch, so it ranks a middling COR1M high.`,
    momentum: `SPY's distance under its 100-day average on a fixed line: 0 points at or above the average, 25 at ${whole(a.belowMa.to)} under, clamped. Under the bar: that distance's percentile in SPY's history since ${year(since?.spy)}, and VIX's 5-session % change with its percentile since ${sinceText('vix')}; the percentile alternative averages the two, the fixed score uses SPY's distance only.`,
  };

  return (
    <div className="mb-4 space-y-2">
      {/* Header: score, band, gauge; scan time and the past year on the right */}
      <div className="bg-gray-900/80 border border-gray-800 rounded-lg p-4">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Crash risk index</div>
            {s ? (
              <>
                <div className="flex items-baseline gap-1.5 mt-1">
                  <span className={`text-6xl font-mono font-semibold tabular-nums leading-none ${TEXT[s.band]}`}>{Math.round(s.total)}</span>
                  <span className="text-base font-mono text-gray-500">/100</span>
                </div>
                <div className="flex items-center gap-3 mt-3">
                  <span className={`px-2 py-0.5 rounded text-[11px] font-mono font-bold uppercase tracking-wider ${CHIP[s.band]}`}>{LABEL[s.band]}</span>
                  <span className="flex items-center gap-1.5 text-[10px] font-mono tracking-wider text-gray-400">
                    <span className={`w-2 h-2 rounded-[1px] ${isLive ? 'bg-emerald-400' : 'bg-gray-500'}`} />
                    {isLive ? 'LIVE' : 'SETTLED'}
                  </span>
                </div>
              </>
            ) : (
              <div className="text-sm font-mono text-gray-500 mt-2 max-w-xl">{unscored(r, data.history)}</div>
            )}
          </div>
          <div className="flex flex-col items-stretch sm:items-end gap-2 w-full sm:w-auto">
            <div className="text-[11px] font-mono text-gray-500 sm:text-right">
              Last scan: <span className="text-gray-300 tabular-nums">{timeSec(data.computedAt)}</span> ET
            </div>
            <Sparkline
              points={data.history} live={isLive && s ? s.total : null}
              empty={data.legacy ? 'Past year of fixed scores: after a backend restart.' : undefined}
            />
          </div>
        </div>
        <Gauge
          score={s?.total ?? null}
          settled={isLive ? settledScore?.total ?? null : null}
          settledDate={data.settled?.date ?? null}
        />
      </div>

      {/* The five inputs */}
      <div className="bg-gray-900/80 border border-gray-800 rounded-lg grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-y-1">
        <Tile
          label="VIX" live={isLive} value={num(v.vix)} delta={delta.vix} change={move(delta.vix, p?.vix, v.vix)}
          sub={`5d RoC: ${signedPct(v.vixRoc5)}`} stamp={stamp(r.times?.vix)}
        />
        <Tile
          label="VVIX" live={isLive} value={num(v.vvix)} delta={delta.vvix} change={move(delta.vvix, p?.vvix, v.vvix)}
          sub={`VVIX/VIX: ${v.vvix !== null && v.vix ? (v.vvix / v.vix).toFixed(2) : '—'}`} stamp={stamp(r.times?.vvix)}
        />
        <Tile
          label="COR1M" live={isLive} value={num(v.cor1m)} delta={delta.cor1m} change={move(delta.cor1m, p?.cor1m, v.cor1m)}
          sub={`5d chg: ${signed(v.cor1mChg5)} pts`}
        />
        <Tile
          label="Realized vol" live={isLive} value={rvPct(v.rv20)} delta={delta.rv}
          change={delta.rv === null ? '—' : `${signed(delta.rv * 100)} pts`}
          sub="20d annualized"
        />
        <Tile
          label="SPY" live={isLive} value={v.spy === null ? '—' : `$${num(v.spy)}`} delta={delta.spy}
          change={`${delta.spy === null ? '—' : `${delta.spy >= 0 ? '+' : '−'}$${Math.abs(delta.spy).toFixed(2)}`} (${signedPct(rel(v.spy, p?.spy), 2)})`}
          sub={`vs 100d MA: ${belowMaPct}`}
        />
      </div>

      {/* As of */}
      <div className="flex items-stretch gap-4 px-1 py-2 border-y border-gray-800/80">
        <div className="text-[9px] font-mono uppercase tracking-[0.2em] text-gray-500 pt-1 whitespace-nowrap">As of</div>
        <div className="shrink-0">
          <div className="text-sm font-mono tabular-nums text-gray-100 leading-tight">{r.date}</div>
          <div className={`text-[9px] font-mono tracking-[0.2em] ${isLive ? 'text-emerald-400' : 'text-gray-500'}`}>{isLive ? 'CURRENT' : 'SETTLED'}</div>
        </div>
        <div className="w-px bg-gray-800 shrink-0" />
        <div className="min-w-0 text-[10px] font-mono text-gray-500 leading-snug self-center">
          {isLive ? (
            <>
              <div>
                Provisional: {r.closed
                  ? <>today&apos;s official close (read {time(r.at as string)} ET), until it settles at 4:30 PM ET</>
                  : <>live quotes at {time(r.at as string)} ET on top of settled history; the record counts settled closes only</>}
              </div>
              {data.settled && (
                <div>
                  settled {day(data.settled.date, false)}:{' '}
                  {settledScore
                    ? <span className={TEXT[settledScore.band]}>{settledScore.total.toFixed(1)} {LABEL[settledScore.band]}</span>
                    : 'not scored'}
                </div>
              )}
            </>
          ) : (
            <div>Settled close of {day(r.date)}; a live reading runs 9:30 AM – 4:30 PM ET on the next session.</div>
          )}
        </div>
      </div>

      {/* Components and triggers */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        <Card
          title={<><span className="text-amber-300">⚡</span> CRI components <Help align="center" text={`0–100 = four components × 0–25, each on a straight line between two fixed levels, clamped: ${ramps(a)}. The lines were inferred from one reference reading, not fitted to outcomes. The line under each bar is the second reading, the series' percentile in its own history (point-in-time: a 2008 day ranked only against data up to 2008${isLive ? '; live, today ranked as if appended to settled history' : ''}); it feeds the percentile alternative, not this score.`} /></>}
          right="fixed levels → 0–25 · under: pctile in own history"
        >
          <div className="flex flex-col gap-3 pt-1">
            <ComponentRow label="VIX" help={help.vix} live={isLive} c={comp('vix')} detail={`${num(v.vix)} · ${pctile(r.pct.vix)} pctile since ${sinceText('vix')}`} />
            <ComponentRow label="VVIX" help={help.vvix} live={isLive} c={comp('vvix')} detail={`${num(v.vvix)} · ${pctile(r.pct.vvix)} pctile since ${sinceText('vvix')}`} />
            <ComponentRow label="Correlation" help={help.corr} live={isLive} c={comp('corr')} detail={`COR1M ${num(v.cor1m)} · ${pctile(r.pct.corr)} pctile since ${sinceText('cor1m')}`} />
            <ComponentRow
              label="Momentum" help={help.momentum} live={isLive} c={comp('momentum')}
              detail={`SPY ${signedPct(rel(v.spy, v.sma100))} vs 100d · ${pctile(r.pct.belowMa)} pctile since ${year(since?.spy)} · VIX 5d ${signedPct(v.vixRoc5)} (${pctile(r.pct.vixRoc)}; percentile score only)`}
            />
          </div>
        </Card>
        <Card
          title={<><span className="text-amber-300">⚠</span> Crash trigger conditions <Help align="center" text="ACTIVE only when all three hold on the same reading: SPY under its 100-day average, SPY's 20-session realized vol over 25% (sample std of daily log returns × √252), and COR1M over 60. In TradeStation's COR1M history (from 2022) the three have never held together." /></>}
        >
          <div className="flex items-baseline gap-2">
            <span className={`text-lg font-mono font-bold tracking-wider ${t.all ? 'text-red-400' : 'text-emerald-400'}`}>{t.all ? 'ACTIVE' : 'INACTIVE'}</span>
            <span className="text-[10px] font-mono text-gray-500">{held} of 3 hold</span>
          </div>
          <div>
            <TriggerRow ok={t.spyBelowMa} live={isLive} label="SPY < 100d MA" value={`${belowMaPct} (MA: $${num(v.sma100)})`} />
            <TriggerRow ok={t.rvAbove} live={isLive} label="Realized Vol > 25%" value={rvPct(v.rv20)} />
            <TriggerRow ok={t.corrAbove} live={isLive} label="COR1M > 60" value={num(v.cor1m)} />
          </div>
          <div className="mt-auto">
            <Note>
              ACTIVE only when all three hold. Realized vol: sample std of 20 daily log returns × √252.{' '}
              {isLive ? 'LIVE = today’s quotes on settled history.' : 'DAILY = settled bars.'}
            </Note>
          </div>
        </Card>
      </div>

      {/* Records: quieter than the reading. Each fixed record runs as long as its inputs allow (fixed levels need no warm-up).
          Three across only from 2xl: by then the tab's content sits at its 1400 px cap in the main window and pop-outs alike,
          the narrowest width where every column (Fell 10%+ last) fits; below it the third table spans the row. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-2 pt-2">
        {data.record ? (
          <RecordTable
            title="Record · fixed · full index · SPY next 20 sessions"
            rec={data.record}
            now={nowTag(live?.score ?? null, settledScore)}
            footer={<>{windowLine(data.record)} {oldNote ?? <>Starts at COR1M&apos;s first TradeStation bar ({since?.cor1m ? day(since.cor1m) : '—'}), the latest of the four inputs: fixed levels need no warm-up.</>}</>}
          />
        ) : (
          <Card quiet title="Record · fixed · full index"><Note>Not enough COR1M history to score a record yet.</Note></Card>
        )}
        {data.recordExCorr ? (
          <RecordTable
            title="Long record · fixed, without COR1M · SPY next 20 sessions"
            rec={data.recordExCorr}
            now={exNow}
            footer={<>{windowLine(data.recordExCorr)} VIX, VVIX and momentum on the same lines, each × 100/3. {oldNote ?? <>Starts at VVIX&apos;s first bar ({since?.vvix ? day(since.vvix) : '—'}).</>} The marker is today&apos;s score on this scale.</>}
          />
        ) : (
          <Card quiet title="Long record · fixed, without COR1M">
            <Note>{data.legacy ? 'Not in this response: the backend predates the fixed headline; restart it.' : 'Not enough VVIX history to score a record yet.'}</Note>
          </Card>
        )}
        <div className="lg:col-span-2 2xl:col-span-1 min-w-0 grid">
          {data.recordLongest ? (
            <RecordTable
              title="Longest record · fixed, VIX + momentum only (each × 50) · SPY next 20 sessions"
              rec={data.recordLongest}
              now={nowTag(live ? data.vixMom.live : null, data.vixMom.settled)}
              footer={<>{windowLine(data.recordLongest)} VIX and SPY under its 100-day on the same lines, each × 50; no VVIX or COR1M. Starts at SPY&apos;s first 100-day average (SPY&apos;s bars start {since?.spy ? day(since.spy) : '—'}, VIX&apos;s {year(since?.vix)}), so it takes in 2000–02, 2008 and 2020. The marker is today&apos;s score on this scale.</>}
            />
          ) : (
            <Card quiet title="Longest record · fixed, VIX + momentum only">
              <Note>{data.oldWindows ? 'Not in this response: the backend predates the longest record; restart it.' : 'Not enough SPY history to score a record yet.'}</Note>
            </Card>
          )}
        </div>
      </div>
      {data.triggerRecord && <div className="px-1"><TriggerRecordLine t={data.triggerRecord} /></div>}

      <div className="text-[10px] font-mono text-gray-500 px-1">
        Context, not a signal. Bands are fixed at 40 / 60 / 80, not fitted; overlapping 20-session windows overstate how certain each row is,
        so read a band by its episodes (its days in groups, 10+ sessions between groups; &quot;· N ep&quot; = the groups that fell 10%+), not its days.
      </div>
      {data.legacy && (
        <div className="text-[10px] font-mono text-amber-300/80 px-1">
          The backend is serving the response from before the fixed headline (shown here with the fixed scoring on top): restart it for the past-year
          line and the fixed long record.
        </div>
      )}
      <PercentileNote data={data} live={isLive} />

      {(error || data.loading || data.problems.length > 0) && (
        <div className="text-[10px] font-mono text-amber-300/80 px-1">
          {error && <>Refresh failed, showing the reading from {time(data.computedAt)} ET: {error}. </>}
          {data.loading && <>Loading VVIX / COR1M history {data.loading.done}/{data.loading.total}… </>}
          {data.problems.join(' · ')}
        </div>
      )}
    </div>
  );
}
