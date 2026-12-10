/**
 * Shared Idea Engine presentation helpers — used by both the Ideas tab and
 * the Shadow Book tab so setups render identically everywhere.
 */

/** Trade direction from a hit's stats — falls back to deriving from side for
 *  hits scanned before the scanner emitted an explicit direction stat. */
export function hitDirection(h: { stats: Record<string, string | number | boolean | null> }): 'long' | 'short' {
  const d = h.stats['direction'];
  if (d === 'long' || d === 'short') return d;
  return h.stats['side'] === 'above' ? 'long' : 'short';
}

export function scoreColor(score: number): string {
  if (score >= 70) return 'text-emerald-300';
  if (score >= 50) return 'text-amber-300';
  return 'text-gray-400';
}

export function SetupBadge({ setupKey }: { setupKey: string }) {
  if (setupKey === 'ten-ema-tag') {
    return <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-mono uppercase">Tag</span>;
  }
  if (setupKey === 'ten-ema-tag-weekly') {
    return <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 text-[10px] font-mono uppercase">W Tag</span>;
  }
  if (setupKey === 'ten-ema-tag-monthly') {
    return <span className="px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 text-[10px] font-mono uppercase">M Tag</span>;
  }
  // Shadow-book A/B variants: confirmation entries derived from the HTF hits.
  if (setupKey === 'ten-ema-tag-weekly-confirm') {
    return <span className="px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-200 text-[10px] font-mono uppercase">W Tag ✓C</span>;
  }
  if (setupKey === 'ten-ema-tag-monthly-confirm') {
    return <span className="px-1.5 py-0.5 rounded bg-purple-500/10 text-purple-200 text-[10px] font-mono uppercase">M Tag ✓C</span>;
  }
  if (setupKey === 'ten-ema-watch') {
    return <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-mono uppercase">Watch</span>;
  }
  return <span className="px-1.5 py-0.5 rounded bg-gray-700 text-gray-300 text-[10px] font-mono uppercase">{setupKey}</span>;
}

export type EmpiricalTier = 'a-plus' | 'core' | 'turnaround' | 'filtered' | 'unknown';

export function empiricalTier(h: { stats: Record<string, string | number | boolean | null> }): EmpiricalTier {
  const raw = String(h.stats['empirical filter'] ?? '');
  if (!raw) return 'unknown';
  if (raw.startsWith('A+ Core')) return 'a-plus';
  if (raw.startsWith('Core')) return 'core';
  if (raw.startsWith('Turnaround')) return 'turnaround';
  if (raw.startsWith('Filtered')) return 'filtered';
  return 'unknown';
}

export function EmpiricalBadge({ hit }: { hit: { stats: Record<string, string | number | boolean | null> } }) {
  const raw = String(hit.stats['empirical filter'] ?? '');
  const tier = empiricalTier(hit);
  if (tier === 'a-plus') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-mono uppercase whitespace-nowrap"
        title={raw}
      >
        A+ Core
      </span>
    );
  }
  if (tier === 'core') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[10px] font-mono uppercase whitespace-nowrap"
        title={raw}
      >
        Core
      </span>
    );
  }
  if (tier === 'turnaround') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-mono uppercase whitespace-nowrap"
        title={raw}
      >
        Turnaround
      </span>
    );
  }
  if (tier === 'filtered') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-gray-800 text-gray-500 line-through text-[10px] font-mono uppercase whitespace-nowrap"
        title={raw}
      >
        Filtered
      </span>
    );
  }
  return <span className="text-gray-700">—</span>;
}

export function MarketRegimePill({ regime }: { regime: string | null }) {
  if (!regime) return null;
  const favorable = regime.includes('SPY > 50d') || regime.toLowerCase().includes('favorable');
  const headwind = regime.includes('SPY < 50d') || regime.toLowerCase().includes('headwind');
  const cls = favorable
    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
    : headwind
      ? 'bg-red-500/15 text-red-300 border-red-500/30'
      : 'bg-gray-800 text-gray-300 border-gray-700';
  return (
    <span
      className={`px-2 py-0.5 rounded border text-[11px] font-mono whitespace-nowrap ${cls}`}
      title="10 EMA empirical regime filter (SPY vs 50-day SMA)"
    >
      {regime}
    </span>
  );
}
