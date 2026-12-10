/**
 * SEC filings for the linked symbol (EDGAR). Click a row to open it in every
 * Filing viewer on this link group; the ↗ button pops a viewer out into its
 * own window. Insider forms (3/4/5/144) are hidden by default.
 */
import { createPortal } from 'react-dom';
import { jackApi, type Filing, type FilingsResponse } from '../api';
import { describeItems, formColor, INSIDER_FORMS, selectFiling, useSelectedFiling, type FilingRef } from '../filingBus';
import { usePoll } from '../hooks';
import { openJackWindow } from '../windows';
import type { PanelProps } from './types';

export default function FilingsPanel({ node, symbol, group, setState, toolbarEl }: PanelProps) {
  const hideInsider = (node.state.hideInsider as boolean) ?? true;
  const busKey = group ?? 'none';
  const selected = useSelectedFiling(busKey);
  const data = usePoll<FilingsResponse>(
    symbol ? `filings:${symbol}` : null,
    () => jackApi<FilingsResponse>(`/filings/${encodeURIComponent(symbol!)}`),
    15 * 60_000,
  );
  const fr = data.data && data.data.symbol === symbol ? data.data : null;
  const all = fr?.filings ?? [];
  const rows = hideInsider ? all.filter((f) => !INSIDER_FORMS.test(f.form)) : all;
  const hidden = all.length - rows.length;
  // Filed in the last two days — what the filings watcher would have alerted on.
  const recentCutoff = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);

  const ref = (f: Filing): FilingRef | null => (fr?.cik ? {
    symbol: fr.symbol, cik: fr.cik, accession: f.accession, form: f.form, filingDate: f.filingDate,
    document: f.primaryDocument, description: f.description,
  } : null);

  const open = (f: Filing, popOut: boolean) => {
    const r = ref(f);
    if (!r) return;
    selectFiling(busKey, r);
    if (popOut) openJackWindow(group, 'filing');
  };

  const controls = (
    <label className="flex items-center gap-1 text-[11px] text-zinc-300 cursor-pointer select-none whitespace-nowrap" title="Hide insider ownership forms 3, 4, 5 and 144">
      <input type="checkbox" checked={hideInsider} onChange={() => setState({ hideInsider: !hideInsider })} />
      hide 3/4/144{hideInsider && hidden > 0 ? <span className="text-zinc-500">({hidden})</span> : null}
    </label>
  );

  return (
    <div className="h-full min-h-0 overflow-auto font-mono text-[11.5px] leading-[17px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {!symbol && <div className="p-2 text-zinc-500">pick a symbol</div>}
      {symbol && data.error && !fr && <div className="p-2 text-red-300">{data.error}</div>}
      {symbol && fr && !fr.cik && <div className="p-2 text-zinc-500">no SEC registrant found for {symbol} (ETFs and foreign listings often have none)</div>}
      {symbol && !fr && !data.error && <div className="p-2 text-zinc-600">loading…</div>}
      <table className="w-full border-collapse">
        <tbody>
          {rows.map((f) => {
            const isSel = selected?.accession === f.accession;
            const desc = [describeItems(f.items), f.description && f.description !== f.form ? f.description : ''].filter(Boolean).join(' · ');
            return (
              <tr
                key={f.accession}
                onMouseDown={() => open(f, false)}
                className={`cursor-pointer align-top ${isSel ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}
              >
                <td className={`pl-1.5 pr-2 py-[2px] whitespace-nowrap ${f.filingDate >= recentCutoff ? 'text-amber-300' : 'text-zinc-400'}`}>{f.filingDate}</td>
                <td className={`pr-2 py-[2px] whitespace-nowrap ${formColor(f.form)}`}>{f.form}</td>
                <td className="pr-1 py-[2px] text-zinc-300 font-sans text-[11.5px]">{desc}</td>
                <td className="pr-1.5 py-[2px] text-right">
                  <button
                    onMouseDown={(e) => { e.stopPropagation(); open(f, true); }}
                    className="text-zinc-500 hover:text-amber-300 px-1"
                    title="Open in a viewer window"
                  >↗</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
