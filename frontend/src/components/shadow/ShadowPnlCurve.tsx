/**
 * Cumulative P&L curve over closed shadow trades, oldest → newest. Single
 * series, so no legend — the card label names it. The zero reference line
 * carries polarity; per-trade detail lives in the hover tooltip (the Closed
 * table above is the accessible/table view of the same data).
 */
import { LineChart, Line, XAxis, YAxis, Tooltip, ReferenceLine, ResponsiveContainer } from 'recharts';
import { ShadowTrade } from '../../hooks/useShadowBook';
import { CHART_COLORS } from '../../utils/colors';
import { formatCompact } from '../../utils/format';

interface CurvePoint {
  date: string;      // exit session, M/D
  ticker: string;    // '' for the origin point
  pnl: number;       // this trade's P&L
  r: number;         // this trade's R
  cum: number;       // cumulative P&L $
  cumR: number;      // cumulative R
}

function toPoints(closed: ShadowTrade[]): CurvePoint[] {
  const asc = [...closed].sort((a, b) =>
    (a.exited_at ?? '').localeCompare(b.exited_at ?? '') || a.id - b.id,
  );
  const points: CurvePoint[] = [];
  let cum = 0;
  let cumR = 0;
  for (const t of asc) {
    if (t.pnl_usd === null || !t.exited_at) continue;
    cum += t.pnl_usd;
    cumR += t.r_multiple ?? 0;
    const d = new Date(t.exited_at.replace(' ', 'T') + 'Z');
    points.push({
      date: Number.isNaN(d.getTime()) ? t.exited_at.slice(5, 10) : `${d.getMonth() + 1}/${d.getDate()}`,
      ticker: t.ticker,
      pnl: t.pnl_usd,
      r: t.r_multiple ?? 0,
      cum: Math.round(cum * 100) / 100,
      cumR: Math.round(cumR * 100) / 100,
    });
  }
  // Anchor the curve at zero so the first trade reads as a move, not a start.
  if (points.length > 0) {
    points.unshift({ date: '', ticker: '', pnl: 0, r: 0, cum: 0, cumR: 0 });
  }
  return points;
}

/** House tooltip chrome (bg gray-800, border gray-700) with trade detail. */
function CurveTooltip({ active, payload }: {
  active?: boolean;
  payload?: Array<{ payload: CurvePoint }>;
}) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  const sign = (v: number) => `${v >= 0 ? '+' : ''}`;
  return (
    <div className="bg-gray-800 border border-gray-700 rounded px-3 py-2 text-xs font-mono">
      {p.ticker ? (
        <>
          <div className="text-gray-400 mb-1">{p.date} · <span className="text-gray-200 font-semibold">${p.ticker}</span></div>
          <div className={p.pnl >= 0 ? 'text-emerald-400' : 'text-red-400'}>
            trade {sign(p.pnl)}${p.pnl.toFixed(0)} ({sign(p.r)}{p.r.toFixed(2)}R)
          </div>
        </>
      ) : (
        <div className="text-gray-400 mb-1">start</div>
      )}
      <div className="text-gray-300">
        cumulative {sign(p.cum)}${p.cum.toFixed(0)} ({sign(p.cumR)}{p.cumR.toFixed(2)}R)
      </div>
    </div>
  );
}

export default function ShadowPnlCurve({ closed, mode = 'usd' }: { closed: ShadowTrade[]; mode?: 'usd' | 'r' }) {
  const points = toPoints(closed);
  if (points.length < 2) return null; // needs at least one closed trade

  const isR = mode === 'r';

  return (
    <ResponsiveContainer width="100%" height={220}>
      <LineChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <XAxis
          dataKey="date"
          tick={{ fontSize: 11, fill: '#6b7280' }}
          tickLine={false}
          axisLine={{ stroke: '#374151' }}
        />
        <YAxis
          tick={{ fontSize: 11, fill: '#6b7280' }}
          tickLine={false}
          axisLine={false}
          tickFormatter={(v: number) => (isR ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}R` : formatCompact(v))}
          width={70}
        />
        <ReferenceLine y={0} stroke="#374151" strokeDasharray="4 4" />
        <Tooltip content={<CurveTooltip />} cursor={{ stroke: '#4b5563', strokeDasharray: '3 3' }} />
        <Line
          type="monotone"
          dataKey={isR ? 'cumR' : 'cum'}
          stroke={CHART_COLORS.line}
          strokeWidth={2}
          dot={false}
          activeDot={{ r: 4, fill: CHART_COLORS.line, stroke: '#111827', strokeWidth: 2 }}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}
