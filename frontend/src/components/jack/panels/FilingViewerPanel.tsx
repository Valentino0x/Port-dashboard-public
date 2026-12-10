/**
 * Renders the filing selected in a Filings panel on the same link group —
 * or, until one is picked, the linked symbol's latest periodic report /
 * 8-K. The document is sanitized server-side and shown in a sandboxed iframe
 * (no scripts) restyled for the dark terminal; exhibits are tabs.
 */
import { useEffect, useState } from 'react';
import { jackApi, type FilingDoc, type FilingsResponse } from '../api';
import { formColor, INSIDER_FORMS, useSelectedFiling, type FilingRef } from '../filingBus';
import { usePoll } from '../hooks';
import { openExternal } from '../windows';
import type { PanelProps } from './types';

const archive = (r: FilingRef) => `https://www.sec.gov/Archives/edgar/data/${r.cik}/${r.accession.replace(/-/g, '')}/`;

export default function FilingViewerPanel({ symbol, group }: PanelProps) {
  const selected = useSelectedFiling(group ?? 'none');
  // No selection for this symbol yet → its newest non-insider filing.
  const needFallback = !!symbol && (!selected || selected.symbol !== symbol);
  const list = usePoll<FilingsResponse>(
    needFallback ? `filings:${symbol}` : null,
    () => jackApi<FilingsResponse>(`/filings/${encodeURIComponent(symbol!)}`),
    15 * 60_000,
  );
  let filing: FilingRef | null = needFallback ? null : selected;
  if (needFallback && list.data?.cik && list.data.symbol === symbol) {
    const f = list.data.filings.find((x) => !INSIDER_FORMS.test(x.form));
    if (f) filing = { symbol: list.data.symbol, cik: list.data.cik, accession: f.accession, form: f.form, filingDate: f.filingDate, document: f.primaryDocument, description: f.description };
  }
  if (!symbol && selected) filing = selected;

  const [doc, setDoc] = useState<string | null>(null);
  useEffect(() => { setDoc(null); }, [filing?.accession]);

  const docs = usePoll<FilingDoc[]>(
    filing ? `docs:${filing.cik}:${filing.accession}` : null,
    () => jackApi<FilingDoc[]>(`/filing-docs?cik=${filing!.cik}&acc=${filing!.accession}`),
    0,
  );

  if (!filing) {
    return (
      <div className="h-full flex items-center justify-center text-zinc-500 text-sm px-4 text-center">
        {symbol && list.data && !list.data.cik ? `no SEC filings for ${symbol}` : 'select a filing in a Filings panel on this link group'}
      </div>
    );
  }

  const current = doc ?? filing.document;
  const tabs = (docs.data ?? []).filter((d) => d.type && !/^(GRAPHIC|ZIP|XML|EX-101)/i.test(d.type));
  const src = `/api/jack/filing-doc?cik=${filing.cik}&acc=${encodeURIComponent(filing.accession)}&doc=${encodeURIComponent(current)}`;

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="shrink-0 flex items-center gap-1.5 px-2 py-1 border-b border-zinc-800 font-mono text-[11.5px] overflow-x-auto">
        <span className="text-zinc-100 font-semibold whitespace-nowrap">{filing.symbol}</span>
        <span className={`whitespace-nowrap ${formColor(filing.form)}`}>{filing.form}</span>
        <span className="text-zinc-500 whitespace-nowrap">· filed {filing.filingDate}</span>
        {tabs.map((d) => (
          <button
            key={d.document}
            onClick={() => setDoc(d.document)}
            title={d.description || d.document}
            className={`h-[20px] px-1.5 rounded-sm border text-[11px] whitespace-nowrap ${current === d.document ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-400 hover:text-zinc-100'}`}
          >{d.type}</button>
        ))}
        <button
          onClick={() => openExternal(`${archive(filing)}${filing.accession}-index.htm`)}
          className="ml-auto text-zinc-500 hover:text-amber-300 px-1 whitespace-nowrap"
          title="Open on sec.gov"
        >sec.gov ↗</button>
      </div>
      <iframe
        key={src}
        src={src}
        title={`${filing.symbol} ${filing.form}`}
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        className="flex-1 min-h-0 w-full bg-black border-0"
      />
    </div>
  );
}
