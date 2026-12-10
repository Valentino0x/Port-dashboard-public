import { useMemo } from 'react';
import {
  LineChart, Line, ScatterChart, Scatter, XAxis, YAxis, ZAxis, Tooltip, Legend, ReferenceLine, ResponsiveContainer,
} from 'recharts';
import type { VolRegimeData, VolExpiry, VolIndexReading, VolDated } from '../../types';
import VolScorecard from './VolScorecard';
import { ivPct, pctile, signedPct, volPts } from './volFormat';

interface Props {
  data: VolRegimeData | null;
  loading: boolean;
  error: string | null;
}

/** Categorical slots 1–4, stepped for the dark surface (validated together). */
const SERIES = ['#3987e5', '#d95926', '#199e70', '#c98500'];
const AXIS_TICK = { fontSize: 9, fill: '#6b7280', fontFamily: 'monospace' };
const TOOLTIP_STYLE = {
  backgroundColor: '#111827',
  border: '1px solid #374151',
  borderRadius: '4px',
  fontFamily: 'monospace',
  fontSize: '11px',
};
/** Smile strikes shown, as strike / forward — the far wings are mostly stale quotes. */
const SMILE_RANGE: [number, number] = [0.6, 2.0];
/** Expiries the smile chart picks, nearest to each of these days. */
const SMILE_TARGETS = [7, 30, 90, 180];

type Tone = 'stress' | 'ease' | 'watch';
const TONE_CLASS: Record<Tone, string> = {
  stress: 'bg-red-500/20 text-red-300',
  watch: 'bg-amber-500/20 text-amber-300',
  ease: 'bg-emerald-500/20 text-emerald-300',
};

function Tile({ label, value, unit, sub, badge }: {
  label: string;
  value: string;
  unit?: string;
  sub: string;
  badge?: { text: string; tone: Tone | null };
}) {
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500 truncate">{label}</div>
        {badge && (
          <span className={`text-[9px] px-1.5 py-0.5 rounded font-mono whitespace-nowrap ${badge.tone ? TONE_CLASS[badge.tone] : 'bg-gray-700/50 text-gray-400'}`}>
            {badge.text}
          </span>
        )}
      </div>
      <div className="font-mono text-gray-100 text-lg leading-tight">
        {value}
        {unit && <span className="text-[10px] text-gray-500 ml-1">{unit}</span>}
      </div>
      <div className="text-[10px] font-mono text-gray-500 mt-0.5 truncate" title={sub}>{sub}</div>
    </div>
  );
}

function indexTile(i: VolIndexReading | undefined, note: string) {
  if (!i) return null;
  return (
    <Tile
      key={i.key}
      label={`${i.label} · ${note}`}
      value={i.last === null ? '—' : i.last.toFixed(2)}
      sub={[signedPct(i.changePct), pctile(i.pct1y)].filter(Boolean).join(' · ')}
    />
  );
}

function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="flex items-center justify-between mb-2 gap-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{title}</div>
        {right}
      </div>
      {children}
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="text-gray-600 text-xs font-mono text-center py-10">{text}</div>;
}

function pickSmiles(expiries: VolExpiry[]): VolExpiry[] {
  const usable = expiries.filter((e) => e.smile.length >= 3);
  const picked: VolExpiry[] = [];
  for (const t of SMILE_TARGETS) {
    const best = [...usable].sort((a, b) => Math.abs(a.days - t) - Math.abs(b.days - t))[0];
    if (best && !picked.includes(best)) picked.push(best);
  }
  return picked.sort((a, b) => a.days - b.days);
}

interface XYPoint { x: number; y: number; label: string; detail: string }

function PointTooltip({ active, payload }: { active?: boolean; payload?: { payload: XYPoint }[] }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <div style={TOOLTIP_STYLE} className="px-2 py-1">
      <div className="text-gray-200">{p.label}</div>
      <div className="text-gray-400">{p.detail}</div>
    </div>
  );
}

function SmileChart({ expiries }: { expiries: VolExpiry[] }) {
  const picked = useMemo(() => pickSmiles(expiries), [expiries]);
  if (picked.length === 0) return <Empty text="No priceable VIX expiries" />;
  return (
    <ResponsiveContainer width="100%" height={240}>
      <ScatterChart margin={{ top: 5, right: 10, bottom: 5, left: 0 }}>
        <XAxis
          type="number" dataKey="x" domain={SMILE_RANGE} tick={AXIS_TICK} tickLine={false}
          axisLine={{ stroke: '#374151' }} tickFormatter={(v: number) => v.toFixed(1)}
        />
        <YAxis type="number" dataKey="y" tick={AXIS_TICK} tickLine={false} axisLine={false} width={40}
          tickFormatter={(v: number) => `${v}%`} domain={['auto', 'auto']} />
        <ZAxis range={[20, 20]} />
        <ReferenceLine x={1} stroke="#4b5563" strokeDasharray="3 3" />
        <Tooltip content={<PointTooltip />} cursor={{ stroke: '#4b5563' }} />
        <Legend wrapperStyle={{ fontSize: 10, fontFamily: 'monospace', color: '#9ca3af' }} />
        {picked.map((e, i) => {
          const name = `${e.expiry} · ${Math.round(e.days)}d${e.monthly ? '' : ' wkly'}`;
          const pts: XYPoint[] = e.smile
            .filter((p) => p.moneyness >= SMILE_RANGE[0] && p.moneyness <= SMILE_RANGE[1])
            .map((p) => ({
              x: p.moneyness,
              y: Math.round(p.iv * 1000) / 10,
              label: `${name} · ${p.strike} ${p.isCall ? 'call' : 'put'}`,
              detail: `IV ${(p.iv * 100).toFixed(1)}% · Δ ${p.delta.toFixed(2)} · F ${e.forward.toFixed(2)}`,
            }));
          return <Scatter key={name} name={name} data={pts} fill={SERIES[i]} line={{ stroke: SERIES[i], strokeWidth: 2 }} isAnimationActive={false} />;
        })}
      </ScatterChart>
    </ResponsiveContainer>
  );
}

function TermChart({ data }: { data: VolRegimeData }) {
  const spot: XYPoint[] = data.indices
    .filter((i) => i.tenorDays !== null && i.last !== null)
    .map((i) => ({ x: i.tenorDays as number, y: i.last as number, label: i.label, detail: `${(i.last as number).toFixed(2)} · ${i.tenorDays}-day tenor` }));
  const forwards: XYPoint[] = (data.skew?.expiries ?? []).map((e) => ({
    x: Math.round(e.days * 10) / 10,
    y: Math.round(e.forward * 100) / 100,
    label: `${e.expiry} ${e.monthly ? 'monthly' : 'weekly'} forward`,
    detail: `${e.forward.toFixed(2)} · ${Math.round(e.days)} days`,
  }));
  if (spot.length === 0 && forwards.length === 0) return <Empty text="No term structure" />;
  return (
    <ResponsiveContainer width="100%" height={240}>
      <ScatterChart margin={{ top: 5, right: 10, bottom: 5, left: 0 }}>
        <XAxis type="number" dataKey="x" domain={[0, 200]} tick={AXIS_TICK} tickLine={false}
          axisLine={{ stroke: '#374151' }} />
        <YAxis type="number" dataKey="y" tick={AXIS_TICK} tickLine={false} axisLine={false} width={40} domain={['auto', 'auto']} />
        <ZAxis range={[48, 48]} />
        <Tooltip content={<PointTooltip />} cursor={{ stroke: '#4b5563' }} />
        <Legend wrapperStyle={{ fontSize: 10, fontFamily: 'monospace', color: '#9ca3af' }} />
        <Scatter name="Vol indices (VIX1D → VIX6M)" data={spot} fill={SERIES[0]} line={{ stroke: SERIES[0], strokeWidth: 2 }} isAnimationActive={false} />
        <Scatter name="Option-implied VIX forwards" data={forwards} fill={SERIES[1]} line={{ stroke: SERIES[1], strokeWidth: 2 }} isAnimationActive={false} />
      </ScatterChart>
    </ResponsiveContainer>
  );
}

function SeriesChart({ points, fmt, reference, name }: {
  points: VolDated[];
  fmt: (v: number) => string;
  reference?: { y: number; label: string };
  name: string;
}) {
  if (points.length < 2) return null;
  return (
    <ResponsiveContainer width="100%" height={170}>
      <LineChart data={points} margin={{ top: 5, right: 10, bottom: 5, left: 0 }}>
        <XAxis dataKey="date" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: '#374151' }}
          interval="preserveStartEnd" minTickGap={40} tickFormatter={(d: string) => d.slice(2, 7)} />
        <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} width={40} tickFormatter={fmt} domain={['auto', 'auto']} />
        {reference && (
          <ReferenceLine y={reference.y} stroke="#6b7280" strokeDasharray="3 3"
            label={{ value: reference.label, position: 'insideTopLeft', fontSize: 9, fill: '#6b7280' }} />
        )}
        <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v) => [fmt(Number(v)), name]} labelStyle={{ color: '#d1d5db' }} />
        <Line type="monotone" dataKey="value" stroke={SERIES[0]} strokeWidth={2} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}

function ExpiryTable({ expiries }: { expiries: VolExpiry[] }) {
  return (
    <table className="w-full text-[11px] font-mono">
      <thead>
        <tr className="text-gray-500 border-b border-gray-800">
          <th className="text-left px-2 py-1.5">Expiry</th>
          <th className="text-left px-2 py-1.5">Type</th>
          <th className="text-right px-2 py-1.5">Days</th>
          <th className="text-right px-2 py-1.5">Forward</th>
          <th className="text-right px-2 py-1.5">ATM IV</th>
          <th className="text-right px-2 py-1.5">25Δ put</th>
          <th className="text-right px-2 py-1.5">25Δ call</th>
          <th className="text-right px-2 py-1.5">RR25 (vol pts)</th>
        </tr>
      </thead>
      <tbody>
        {expiries.map((e) => (
          <tr key={`${e.root}${e.expiry}`} className="border-b border-gray-800/50 hover:bg-gray-800/30">
            <td className="px-2 py-1 text-gray-200">{e.expiry}</td>
            <td className="px-2 py-1 text-gray-500">{e.monthly ? 'monthly' : 'weekly'}</td>
            <td className="px-2 py-1 text-right text-gray-400">{e.days.toFixed(0)}</td>
            <td className="px-2 py-1 text-right text-gray-200">{e.forward.toFixed(2)}</td>
            <td className="px-2 py-1 text-right text-gray-300">{ivPct(e.atmIv)}</td>
            <td className="px-2 py-1 text-right text-gray-300">{ivPct(e.put25Iv)}</td>
            <td className="px-2 py-1 text-right text-gray-300">{ivPct(e.call25Iv)}</td>
            <td className="px-2 py-1 text-right text-gray-100">{volPts(e.rr25)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function VolRegimePanel({ data, loading, error }: Props) {
  if (loading && !data) {
    return <div className="text-gray-500 font-mono text-sm p-4">Loading vol regime (VIX chain + index history)...</div>;
  }
  if (error && !data) {
    return <div className="text-red-400 font-mono text-sm p-4">Error: {error}</div>;
  }
  if (!data) return null;

  const idx = (key: string) => data.indices.find((i) => i.key === key);
  const vix = idx('vix');
  const vix3m = idx('vix3m');
  const rr25 = data.skew?.rr25 ?? null;
  const ratio = data.term.vixVix3m;
  const shortRatio = data.term.vix9dVix;
  const onCount = data.signals.filter((s) => s.on).length;
  const recordedSkew: VolDated[] = data.history.recorded
    .filter((r) => r.rr25 !== null)
    .map((r) => ({ date: r.date, value: Math.round((r.rr25 as number) * 1000) / 10 }));
  const firstRecorded = recordedSkew[0]?.date;

  return (
    <div className="space-y-3">
      {data.loadingBars && (
        <div className="bg-gray-900/80 border border-gray-800 rounded px-3 py-2 text-[11px] font-mono text-gray-400">
          Loading daily bars for the vol indices: {data.loadingBars.done}/{data.loadingBars.total}. History and the scorecard fill in when it finishes.
        </div>
      )}
      {(error || data.problems.length > 0 || !data.live) && (
        <div className="bg-amber-950/30 border border-amber-900/60 rounded px-3 py-2 text-[11px] font-mono text-amber-300/90 space-y-0.5">
          {error && <div>Refresh failed, showing the last reading: {error}</div>}
          {!data.live && <div>Market closed: showing the last quotes, not a live session reading.</div>}
          {data.problems.map((p) => <div key={p}>{p}</div>)}
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Tile
          label="VIX 25Δ skew"
          value={volPts(rr25)}
          unit="vol pts · 30d"
          sub={`25Δ put ${ivPct(data.skew?.put25Iv ?? null)} · call ${ivPct(data.skew?.call25Iv ?? null)} · ATM ${ivPct(data.skew?.atmIv ?? null)}`}
          badge={rr25 === null ? undefined : rr25 <= 0 ? { text: 'Puts over calls', tone: 'ease' } : { text: 'Call skew', tone: null }}
        />
        <Tile
          label="VIX / VIX3M"
          value={ratio === null ? '—' : ratio.toFixed(3)}
          sub={`VIX ${vix?.last?.toFixed(2) ?? '—'} ÷ VIX3M ${vix3m?.last?.toFixed(2) ?? '—'}`}
          badge={ratio === null ? undefined : ratio >= 1 ? { text: 'Backwardation', tone: 'stress' } : { text: 'Contango', tone: null }}
        />
        <Tile
          label="VIX9D / VIX"
          value={shortRatio === null ? '—' : shortRatio.toFixed(3)}
          sub="9-day vs 30-day implied vol"
          badge={shortRatio === null ? undefined : shortRatio >= 1 ? { text: 'Near-term stress', tone: 'watch' } : { text: 'Calm short end', tone: null }}
        />
        {indexTile(vix, 'S&P 30d vol')}
        {indexTile(idx('vvix'), 'vol of VIX')}
        {indexTile(idx('skew'), 'SPX tail demand')}
      </div>

      <Card title={`Fear-exhaustion checklist · ${onCount} of ${data.signals.length} on`}>
        <div className="divide-y divide-gray-800/60">
          {data.signals.map((s) => (
            <div key={s.key} className="flex items-baseline gap-3 py-1.5 text-[11px] font-mono">
              <span className={`w-10 shrink-0 text-center text-[9px] px-1 py-0.5 rounded ${
                s.on === null ? 'bg-gray-800 text-gray-600' : s.on ? 'bg-emerald-500/20 text-emerald-300' : 'bg-gray-700/50 text-gray-400'
              }`}>
                {s.on === null ? 'n/a' : s.on ? 'ON' : 'off'}
              </span>
              <span className="text-gray-200 w-64 shrink-0">{s.label}</span>
              <span className="text-gray-500">{s.detail}</span>
            </div>
          ))}
        </div>
        <div className="text-[10px] font-mono text-gray-600 mt-2">
          Readings that tend to show up together near a fear peak. Each one is sentiment, not a forecast: the scorecard below shows what SPX did after them.
        </div>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card title="VIX option smile · IV by strike ÷ forward">
          <SmileChart expiries={data.skew?.expiries ?? []} />
        </Card>
        <Card title="VIX term structure · level by days out">
          <TermChart data={data} />
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <Card title="VIX / VIX3M · 1y">
          <SeriesChart points={data.history.ratio} fmt={(v) => v.toFixed(2)} reference={{ y: 1, label: 'backwardation above' }} name="VIX/VIX3M" />
          {data.history.ratio.length < 2 && <Empty text="No history yet" />}
        </Card>
        <Card title="VVIX · 1y">
          <SeriesChart points={data.history.vvix} fmt={(v) => v.toFixed(0)} name="VVIX" />
          {data.history.vvix.length < 2 && <Empty text="No history yet" />}
        </Card>
        <Card title="Recorded VIX skew · 30d 25Δ RR">
          <SeriesChart points={recordedSkew} fmt={(v) => v.toFixed(0)} reference={{ y: 0, label: 'puts over calls below' }} name="RR25 (vol pts)" />
          {recordedSkew.length < 2 && (
            <Empty text={firstRecorded
              ? `Recording since ${firstRecorded}: ${recordedSkew.length} session. One point per session from here.`
              : 'Recorded every 5 minutes while the VIX session runs; one point per session.'} />
          )}
        </Card>
      </div>

      {data.skew && data.skew.expiries.length > 0 && (
        <Card title="VIX expiries" right={<span className="text-[10px] font-mono text-gray-600">rate {(data.skew.rate * 100).toFixed(2)}% · Schwab chain, mid quotes</span>}>
          <div className="overflow-x-auto">
            <ExpiryTable expiries={data.skew.expiries} />
          </div>
        </Card>
      )}

      <VolScorecard scorecard={data.scorecard} />
    </div>
  );
}
