/** P&L color: green for positive, red for negative, gray for zero. */
export function pnlColor(value: number): string {
  if (value > 0) return 'text-emerald-400';
  if (value < 0) return 'text-red-400';
  return 'text-gray-400';
}

export function pnlBg(value: number): string {
  if (value > 0) return 'bg-emerald-400/10';
  if (value < 0) return 'bg-red-400/10';
  return 'bg-gray-400/10';
}

/** Account tag badge colors — blue family for TS, purple family for Schwab. */
const TAG_COLORS: Record<string, { bg: string; text: string }> = {
  'TS-R':  { bg: 'bg-blue-600/20',    text: 'text-blue-200' },
  'TS-M': { bg: 'bg-sky-500/20',     text: 'text-sky-300' },
  // Closed accounts (realized history only, from the trading-analyzer import).
  'TS-T':  { bg: 'bg-slate-500/20',   text: 'text-slate-300' },
  'SC-F':  { bg: 'bg-violet-700/20',  text: 'text-violet-300' },
  'SC-4k': { bg: 'bg-purple-500/20',  text: 'text-purple-300' },
  'SC-T':  { bg: 'bg-purple-600/20',  text: 'text-purple-200' },
  'SC-M': { bg: 'bg-fuchsia-500/20', text: 'text-fuchsia-300' },
  'IB-T':  { bg: 'bg-emerald-500/20', text: 'text-emerald-300' },
  'IB-M':  { bg: 'bg-emerald-600/20', text: 'text-emerald-200' },
  'CB':    { bg: 'bg-amber-500/20',   text: 'text-amber-300' },
  'W-EVM': { bg: 'bg-orange-500/20',  text: 'text-orange-300' },
  'W-SOL': { bg: 'bg-teal-500/20',    text: 'text-teal-300' },
};

export function tagColors(tag: string): { bg: string; text: string } {
  return TAG_COLORS[tag] ?? { bg: 'bg-gray-500/20', text: 'text-gray-300' };
}

/** Recharts colors for the equity curve and allocation chart. */
export const CHART_COLORS = {
  equities: '#3b82f6',  // blue
  options: '#a855f7',   // purple
  futures: '#f59e0b',   // amber
  crypto: '#f97316',    // orange
  cash: '#6b7280',      // gray
  line: '#10b981',      // emerald
  positive: '#10b981',
  negative: '#ef4444',
};
