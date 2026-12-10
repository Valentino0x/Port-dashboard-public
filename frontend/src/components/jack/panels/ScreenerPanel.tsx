/**
 * Watchlist screener: the tracked universe (or positions / Nasdaq-100) as a
 * dense sortable table over a list (universe, screen, setup, basket), narrowed by a live formula.
 * Click a row — or move with ↑/↓ — to publish the symbol to the panel's link
 * group, so the chart, events and profile follow.
 */
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { jackApi, jackPost, type FilterResult, type FormulaHelp, type ListInfo, type ScreenerRow } from '../api';
import { useDebounced, usePoll } from '../hooks';
import { chgColor, DASH, fmtCompact, fmtNum, fmtPct, fmtPrice, heatColor, mmdd, rsiColor } from '../format';
import type { PanelProps } from './types';

type SortKey = keyof ScreenerRow;

interface Col {
  key: SortKey;
  label: string;
  title: string;
  w: string;
  align?: 'left' | 'right';
  render: (r: ScreenerRow) => { text: string; cls?: string; title?: string };
}

/** Compact codes for setup tags; anything unlisted shows as its tag. */
const SETUP_SHORT: Record<string, string> = {
  'ten-ema-tag': '10E·D', 'ten-ema-tag-weekly': '10E·W', 'ten-ema-tag-monthly': '10E·M', 'ten-ema-watch': '10E?',
  'doji:trigger': 'DJ▲', 'doji:pullback': 'DJ↺', 'doji:watch': 'DJ·',
  'coil:trigger': 'CL▲', 'coil:pullback': 'CL↺', 'coil:watch': 'CL·',
  'shadow:open': 'SH●', 'shadow:armed': 'SH○',
};
/** Watch-type tags are context; everything else is actionable and gets the accent. */
const quietSetup = (t: string) => t === 'ten-ema-watch' || t.endsWith(':watch');

const pctCol = (key: SortKey, label: string, title: string): Col => ({
  key, label, title, w: 'w-[58px]', align: 'right',
  render: (r) => { const v = r[key] as number | null; return { text: fmtPct(v), cls: chgColor(v) }; },
});

const COLS: Col[] = [
  { key: 'sector', label: 'Sector', title: 'Nasdaq sector', w: 'w-[112px]', align: 'left', render: (r) => ({ text: shortSector(r.sector), cls: 'text-zinc-500' }) },
  { key: 'last', label: 'Last', title: 'Last price (live during the session)', w: 'w-[64px]', align: 'right', render: (r) => ({ text: fmtPrice(r.last), cls: 'text-zinc-200' }) },
  { key: 'heat', label: 'Heat', title: 'Recent event severity, decayed over 15 sessions', w: 'w-[46px]', align: 'right', render: (r) => ({ text: r.heat > 0 ? `${r.heat.toFixed(1)}•` : '', cls: heatColor(r.heat) }) },
  { key: 'ai', label: 'AI', title: 'Latest AI brief score (1–5)', w: 'w-[30px]', align: 'right', render: (r) => ({ text: r.ai !== null ? `◆${r.ai}` : '', cls: 'text-violet-300' }) },
  {
    key: 'setups', label: 'Setup', title: 'Your systems: 10 EMA tags (D/W/M, ? = watch), Doji/Coil states, Shadow brackets (● open, ○ armed)', w: 'w-[86px]', align: 'left',
    render: (r) => ({
      text: (r.setups ?? []).map((t) => SETUP_SHORT[t] ?? t).join(' '),
      cls: (r.setups ?? []).some((t) => !quietSetup(t)) ? 'text-amber-300' : 'text-zinc-500',
      title: (r.setups ?? []).join(', ') || undefined,
    }),
  },
  {
    key: 'daysToEr', label: 'ER', title: 'Calendar days to the next earnings report (A = after the close, B = before the open). Formula: days_to_er', w: 'w-[44px]', align: 'right',
    render: (r) => (r.daysToEr === null || !r.erDate ? { text: '' } : {
      text: r.daysToEr > 99 ? mmdd(r.erDate) : `${r.daysToEr}d${r.erTime === 'amc' ? 'A' : r.erTime === 'bmo' ? 'B' : ''}`,
      cls: r.daysToEr <= 3 ? 'text-amber-300 font-semibold' : r.daysToEr <= 7 ? 'text-amber-400/80' : r.daysToEr <= 14 ? 'text-zinc-300' : 'text-zinc-600',
      title: `${r.erDate} ${r.erTime === 'amc' ? 'after the close' : r.erTime === 'bmo' ? 'before the open' : '(time not supplied)'}`,
    }),
  },
  {
    key: 'flowNet7d', label: 'Flow', title: 'Options flow posted in the last 7 days (Tweet feed, hedges excluded): net premium bullish − bearish · line count; bright = posted in the last 48h. Formulas: flow_7d, flow_net_7d, flow_2d, flow_net_2d', w: 'w-[64px]', align: 'right',
    render: (r) => (r.flow7d === 0 ? { text: '' } : {
      text: `${r.flowNet7d > 0 ? '+' : ''}${fmtCompact(r.flowNet7d)}·${r.flow7d}`,
      cls: `${r.flowNet7d > 0 ? 'text-emerald-400' : r.flowNet7d < 0 ? 'text-red-400' : 'text-zinc-400'}${r.flow2d > 0 ? ' font-semibold' : ' opacity-60'}`,
      title: `7d: ${r.flow7d} line${r.flow7d === 1 ? '' : 's'}, net ${fmtCompact(r.flowNet7d, '$')} · 48h: ${r.flow2d}, net ${fmtCompact(r.flowNet2d, '$')}`,
    }),
  },
  pctCol('chg1d', '1D', '1-day change'),
  pctCol('chg1w', '1W', '5-session change'),
  pctCol('chg1m', '1M', '21-session change'),
  pctCol('chg3m', '3M', '63-session change'),
  pctCol('ytd', 'YTD', 'Year to date'),
  { key: 'rsi14', label: 'RSI', title: 'RSI(14)', w: 'w-[40px]', align: 'right', render: (r) => ({ text: fmtNum(r.rsi14, 0), cls: rsiColor(r.rsi14) }) },
  pctCol('distSma50', 'v50', 'Distance from the 50-day SMA'),
  pctCol('distSma200', 'v200', 'Distance from the 200-day SMA'),
  pctCol('distHigh52', '52wH', 'Distance from the 52-week high'),
  { key: 'rvol', label: 'RVol', title: 'Volume ÷ 20-day average (time-adjusted intraday)', w: 'w-[44px]', align: 'right', render: (r) => ({ text: r.rvol === null ? DASH : r.rvol.toFixed(1), cls: (r.rvol ?? 0) >= 2 ? 'text-amber-300' : 'text-zinc-400' }) },
  { key: 'rsRank1m', label: 'RS1M', title: '1-month relative strength vs SPY, percentile across the universe', w: 'w-[40px]', align: 'right', render: (r) => ({ text: r.rsRank1m === null ? DASH : String(r.rsRank1m), cls: (r.rsRank1m ?? 0) >= 80 ? 'text-emerald-300' : (r.rsRank1m ?? 100) <= 20 ? 'text-red-300' : 'text-zinc-400' }) },
  { key: 'rsRank', label: 'RS', title: '6-month relative strength vs SPY, percentile across the universe', w: 'w-[34px]', align: 'right', render: (r) => ({ text: r.rsRank === null ? DASH : String(r.rsRank), cls: (r.rsRank ?? 0) >= 80 ? 'text-emerald-300' : (r.rsRank ?? 100) <= 20 ? 'text-red-300' : 'text-zinc-400' }) },
  pctCol('chg6m', '6M', '126-session change'),
  { key: 'atrPct', label: 'ATR%', title: 'ATR(14) as % of price', w: 'w-[44px]', align: 'right', render: (r) => ({ text: fmtNum(r.atrPct, 1), cls: 'text-zinc-400' }) },
  { key: 'dollarVol', label: '$Vol', title: '20-day average dollar volume', w: 'w-[52px]', align: 'right', render: (r) => ({ text: fmtCompact(r.dollarVol), cls: 'text-zinc-500' }) },
  { key: 'mcap', label: 'MCap', title: 'Market cap', w: 'w-[54px]', align: 'right', render: (r) => ({ text: fmtCompact(r.mcap), cls: 'text-zinc-500' }) },
];

const DEFAULT_COLS: SortKey[] = ['sector', 'last', 'heat', 'ai', 'setups', 'daysToEr', 'flowNet7d', 'chg1d', 'chg1w', 'chg1m', 'rsi14', 'rsRank'];

const SECTOR_SHORT: Record<string, string> = {
  'Consumer Discretionary': 'Consumer Discr',
  'Consumer Staples': 'Consumer Stap',
  'Basic Materials': 'Materials',
  Telecommunications: 'Telecom',
};
function shortSector(s: string | null): string {
  return s ? SECTOR_SHORT[s] ?? s : DASH;
}

const Row = memo(function Row({ r, selected, onPick, cols }: { r: ScreenerRow; selected: boolean; onPick: (s: string) => void; cols: Col[] }) {
  return (
    <tr
      data-sym={r.symbol}
      onMouseDown={() => onPick(r.symbol)}
      className={`cursor-pointer ${selected ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}
    >
      <td className={`pl-1.5 pr-1 sticky left-0 ${selected ? 'bg-zinc-700' : 'bg-black'} text-zinc-100 font-semibold whitespace-nowrap`}>
        {r.symbol}
      </td>
      {cols.map((c) => {
        const { text, cls, title } = c.render(r);
        return (
          <td key={c.key} title={title} className={`px-1 whitespace-nowrap ${c.align === 'left' ? 'text-left' : 'text-right'} ${cls ?? ''}`}>{text}</td>
        );
      })}
    </tr>
  );
});

/**
 * A screen's rank field (formula names, snake_case) → the column to sort by.
 * RS ranks sort the same as the raw RS they rank, and they are the columns shown.
 */
const RANK_ALIAS: Record<string, SortKey> = { rs6m: 'rsRank', rs_rank: 'rsRank', rs1m: 'rsRank1m', rs_rank_1m: 'rsRank1m', rs3m: 'rsRank3m', rs_rank_3m: 'rsRank3m' };
function rankSortKey(rankBy: string | null | undefined): SortKey | null {
  if (!rankBy) return null;
  const k = RANK_ALIAS[rankBy] ?? (rankBy.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()) as SortKey);
  return COLS.some((c) => c.key === k) ? k : null;
}

export default function ScreenerPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const list = (node.state.list as string) ?? 'tracked';
  const formula = (node.state.formula as string) ?? '';
  const sortKey = ((node.state.sortKey as SortKey) ?? 'symbol');
  const sortAsc = (node.state.sortAsc as boolean) ?? true;
  const [draft, setDraft] = useState(formula);
  const [showHelp, setShowHelp] = useState(false);
  const [colMenu, setColMenu] = useState(false);
  const colKeys = (node.state.cols as SortKey[]) ?? DEFAULT_COLS;
  const cols = useMemo(() => COLS.filter((c) => colKeys.includes(c.key)), [colKeys]);
  const debounced = useDebounced(draft.trim(), 350);
  const tableRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (debounced !== formula) setState({ formula: debounced }); }, [debounced, formula, setState]);

  const lists = usePoll('lists', () => jackApi<ListInfo[]>('/lists'), 120_000);
  const rows = usePoll(`rows:${list}`, () => jackApi<{ rows: ScreenerRow[] }>(`/rows?list=${encodeURIComponent(list)}`), 30_000);
  const filter = usePoll<FilterResult>(
    debounced ? `filter:${list}:${debounced}` : null,
    () => jackPost<FilterResult>('/filter', { formula: debounced, list }),
    60_000,
  );
  const help = usePoll<FormulaHelp>(showHelp ? 'formula-help' : null, () => jackApi<FormulaHelp>('/formula-help'), 0);

  const universes = (lists.data ?? []).filter((l) => l.kind === 'universe');
  const setupLists = (lists.data ?? []).filter((l) => l.kind === 'setup');
  const screens = (lists.data ?? []).filter((l) => l.kind === 'screen');
  const factorLists = (lists.data ?? []).filter((l) => l.kind === 'factor');
  const themeLists = (lists.data ?? []).filter((l) => l.kind === 'theme');
  const activeScreen = screens.find((s) => s.id === list) ?? null;

  /** Pick a list; a screen also sorts by its rank field and makes sure that column shows. */
  const chooseList = (id: string) => {
    const s = screens.find((x) => x.id === id);
    const k = rankSortKey(s?.rankBy);
    if (!s || !k) { setState({ list: id }); return; }
    setState({
      list: id,
      sortKey: k,
      sortAsc: s.rankDesc === false,
      ...(colKeys.includes(k) ? {} : { cols: COLS.map((c) => c.key).filter((x) => x === k || colKeys.includes(x)) }),
    });
  };

  const shown = useMemo(() => {
    let out = rows.data?.rows ?? [];
    if (debounced && filter.data?.ok) {
      const keep = new Set(filter.data.symbols);
      out = out.filter((r) => keep.has(r.symbol));
    }
    const dir = sortAsc ? 1 : -1;
    return [...out].sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey];
      if (av === bv) return a.symbol.localeCompare(b.symbol);
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return dir * (av - bv);
      return dir * String(av).localeCompare(String(bv));
    });
  }, [rows.data, debounced, filter.data, sortKey, sortAsc]);

  // Keep the selected row in view when the symbol changes from elsewhere.
  useEffect(() => {
    if (!symbol || !tableRef.current) return;
    const el = tableRef.current.querySelector<HTMLElement>(`tr[data-sym="${CSS.escape(symbol)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [symbol, shown]);

  const sortBy = (k: SortKey) => {
    if (k === sortKey) setState({ sortAsc: !sortAsc });
    else setState({ sortKey: k, sortAsc: k === 'symbol' || k === 'sector' || k === 'daysToEr' });
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'PageDown' && e.key !== 'PageUp') return;
    e.preventDefault();
    const i = shown.findIndex((r) => r.symbol === symbol);
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : e.key === 'PageDown' ? 20 : -20;
    const next = shown[Math.max(0, Math.min(shown.length - 1, (i < 0 ? -1 : i) + step))];
    if (next) publish(next.symbol);
  };

  const fErr = debounced && filter.data && !filter.data.ok ? filter.data : null;
  const sel = 'bg-black border border-zinc-700 text-zinc-200 text-[11px] h-[22px] px-1 rounded-sm focus:outline-none focus:border-zinc-500';

  const controls = (
    <>
      <select className={`${sel} max-w-[170px]`} value={list} onChange={(e) => chooseList(e.target.value)} title={activeScreen ? `${activeScreen.description ?? ''}\n${activeScreen.formula ?? ''}` : 'List'}>
        {universes.length === 0 && <option value={list}>{list}</option>}
        <optgroup label="Universe">
          {universes.map((u) => <option key={u.id} value={u.id}>{u.label} ({u.count})</option>)}
        </optgroup>
        {screens.length > 0 && (
          <optgroup label="Screens">
            {screens.map((s) => <option key={s.id} value={s.id} title={s.description}>{s.label.replace(/_/g, ' ')} ({s.count})</option>)}
          </optgroup>
        )}
        {setupLists.length > 0 && (
          <optgroup label="Your setups">
            {setupLists.map((u) => <option key={u.id} value={u.id} title={u.description}>{u.label} ({u.count})</option>)}
          </optgroup>
        )}
        {themeLists.length > 0 && (
          <optgroup label="Themes">
            {themeLists.map((u) => <option key={u.id} value={u.id} title={u.description}>{u.label} ({u.count})</option>)}
          </optgroup>
        )}
        {factorLists.length > 0 && (
          <optgroup label="Factor baskets">
            {factorLists.map((u) => <option key={u.id} value={u.id} title={u.description}>{u.label} ({u.count})</option>)}
          </optgroup>
        )}
      </select>
      <div className="relative">
        <button className={`${sel} px-1.5 ${colMenu ? 'text-amber-300' : ''}`} onClick={() => setColMenu((v) => !v)} title="Columns">cols</button>
        {colMenu && (
          <div className="absolute z-30 top-[24px] left-0 w-[170px] bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1 text-[11px]" onMouseLeave={() => setColMenu(false)}>
            {COLS.map((c) => (
              <label key={c.key} className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300" title={c.title}>
                <input type="checkbox" checked={colKeys.includes(c.key)} onChange={() => setState({ cols: colKeys.includes(c.key) ? colKeys.filter((k) => k !== c.key) : COLS.map((x) => x.key).filter((k) => k === c.key || colKeys.includes(k)) })} />
                {c.label} <span className="text-zinc-600 truncate">{c.title}</span>
              </label>
            ))}
            <button className="block w-full text-left px-2 py-1 mt-1 border-t border-zinc-800 text-zinc-400 hover:text-zinc-100" onClick={() => setState({ cols: DEFAULT_COLS })}>reset columns</button>
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className="flex flex-col h-full min-h-0">
      {toolbarEl && createPortal(controls, toolbarEl)}
      <div className="flex items-center gap-1 px-1 py-1 border-b border-zinc-800">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="filter formula, e.g. at.regime == 1 and rsi(close, 14) > 60"
          spellCheck={false}
          className={`flex-1 min-w-0 bg-black border ${fErr ? 'border-red-500/70' : 'border-zinc-800'} text-zinc-200 placeholder:text-zinc-600 text-[11px] font-mono h-[22px] px-1.5 rounded-sm focus:outline-none focus:border-zinc-500`}
        />
        <button onClick={() => setDraft('')} className="text-[11px] text-zinc-400 hover:text-zinc-100 border border-zinc-800 rounded-sm px-1.5 h-[22px]">clear</button>
        <button onClick={() => setShowHelp((v) => !v)} className={`text-[11px] border border-zinc-800 rounded-sm px-1.5 h-[22px] ${showHelp ? 'text-amber-300' : 'text-zinc-400 hover:text-zinc-100'}`} title="Formula reference">?</button>
        <span className="text-[11px] text-zinc-400 tabular-nums w-[34px] text-right" title="rows shown">{shown.length}</span>
      </div>
      {activeScreen && (
        <div className="px-1.5 py-0.5 text-[10.5px] text-zinc-500 border-b border-zinc-900 truncate" title={`${activeScreen.description ?? ''}\n${activeScreen.formula ?? ''}`}>
          <span className="text-emerald-300/90">{activeScreen.label.replace(/_/g, ' ')}</span>
          {' · '}{activeScreen.description}
          {activeScreen.formula && <span className="font-mono text-zinc-600">{' · '}{activeScreen.formula}</span>}
          <span className="text-zinc-600">{' · '}as of the last nightly run</span>
        </div>
      )}
      {fErr && (
        <div className="px-1.5 py-0.5 text-[11px] font-mono text-red-300 bg-red-950/40 border-b border-red-900/50">
          col {fErr.pos + 1}: {fErr.error}
        </div>
      )}
      {showHelp && help.data && (
        <div className="px-2 py-1.5 text-[10.5px] font-mono text-zinc-400 bg-zinc-950 border-b border-zinc-800 max-h-[40%] overflow-auto leading-relaxed">
          <div><span className="text-zinc-200">series</span> {help.data.series.join(' ')}</div>
          <div><span className="text-zinc-200">fields</span> {help.data.fields.join(' ')}</div>
          <div><span className="text-zinc-200">text</span> {help.data.text.join(' ')}</div>
          <div><span className="text-zinc-200">functions</span> {help.data.functions.join('  ')}</div>
          <div className="text-zinc-500 mt-1">and / or / not, == != &lt; &lt;= &gt; &gt;=, + − × ÷. Numbers take k/m/b/t (10b = 10 billion). Percent fields are in percent (chg1d &gt; 3).</div>
        </div>
      )}
      <div ref={tableRef} tabIndex={0} onKeyDown={onKey} className="flex-1 min-h-0 overflow-auto focus:outline-none">
        <table className="w-full border-collapse font-mono text-[11.5px] leading-[17px]">
          <thead className="sticky top-0 z-10 bg-black">
            <tr className="text-zinc-400 text-[10.5px]">
              <th onClick={() => sortBy('symbol')} className="pl-1.5 pr-1 text-left font-normal cursor-pointer sticky left-0 bg-black border-b border-zinc-800 hover:text-zinc-100 whitespace-nowrap">
                Ticker{sortKey === 'symbol' ? (sortAsc ? ' ↑' : ' ↓') : ''}
              </th>
              {cols.map((c) => (
                <th
                  key={c.key}
                  title={c.title}
                  onClick={() => sortBy(c.key)}
                  className={`${c.w} px-1 font-normal cursor-pointer border-b border-zinc-800 hover:text-zinc-100 whitespace-nowrap ${c.align === 'left' ? 'text-left' : 'text-right'} ${sortKey === c.key ? 'text-zinc-100' : ''}`}
                >
                  {c.label}{sortKey === c.key ? (sortAsc ? ' ↑' : ' ↓') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => <Row key={r.symbol} r={r} selected={r.symbol === symbol} onPick={publish} cols={cols} />)}
          </tbody>
        </table>
        {rows.error && <div className="p-2 text-[11px] text-red-300">{rows.error}</div>}
        {!rows.data && !rows.error && <div className="p-2 text-[11px] text-zinc-500">loading…</div>}
        {rows.data && shown.length === 0 && <div className="p-2 text-[11px] text-zinc-500">no rows match</div>}
      </div>
    </div>
  );
}
