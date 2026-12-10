/**
 * A small line of a setup's cumulative R (or $) over its latest trades,
 * green or red by where it ends, with a dashed zero line when it crosses.
 * No axes: the numbers sit beside it in the setups table. Context, not a test.
 */
import { STATS_LABEL } from './statsTypes';
import { sparkTone } from './loopText';

const STROKE = { ok: '#34d399', bad: '#f87171', muted: '#9ca3af', warn: '#fbbf24', live: '#38bdf8' } as const;

export default function Sparkline({ values, unit, title: given, width = 90, height = 24 }: {
  values: number[];
  unit: 'R' | '$';
  /** What it covers (loopText.sparkTitle: the trades, not the points drawn). */
  title?: string;
  width?: number;
  height?: number;
}) {
  if (!values.length) return <span className="text-sm font-mono text-gray-600">—</span>;
  // Zero is always in range, so the line's level reads against it.
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  const span = hi - lo || 1;
  const pad = 2;
  const x = (i: number) => (values.length === 1 ? width / 2 : pad + (i * (width - 2 * pad)) / (values.length - 1));
  const y = (v: number) => pad + ((hi - v) / span) * (height - 2 * pad);
  const stroke = STROKE[sparkTone(values)];
  const title = given ?? `Cumulative ${unit} · ${STATS_LABEL}`;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title} className="block">
      <title>{title}</title>
      {lo < 0 && hi > 0 && <line x1={0} x2={width} y1={y(0)} y2={y(0)} stroke="#4b5563" strokeWidth={1} strokeDasharray="2 2" />}
      {values.length === 1
        ? <circle cx={x(0)} cy={y(values[0])} r={2} fill={stroke} />
        : <polyline points={values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} fill="none" stroke={stroke} strokeWidth={1.5} strokeLinejoin="round" />}
    </svg>
  );
}
