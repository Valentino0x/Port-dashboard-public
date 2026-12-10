import { useEffect, useMemo, useRef, useState } from 'react';
import { consumeSizerPrefill } from '../../lib/handoff';
import { useLinkedSymbol } from '../../lib/groups';

/**
 * Position-size calculator. Sizing math runs live client-side; the backend
 * only supplies symbol lookups (last price, ATR14, ADR%) and the futures
 * contract table. Risk budget can be dollars or % of live account NAV.
 */

interface FuturesSpec {
  name: string;
  multiplier: number;
  initialMargin: number;
}

interface Lookup {
  symbol: string;
  last: number | null;
  atr14: number | null;
  adrPct: number | null;
}

interface Props {
  nav: number | null;
}

type Instrument = 'equity' | 'future';
type Direction = 'long' | 'short';
type StopMethod = 'price' | 'atr';
type RiskMode = 'usd' | 'pct';

function Toggle<T extends string>({ options, value, onChange }: {
  options: { id: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
      {options.map((o) => (
        <button
          key={o.id}
          onClick={() => onChange(o.id)}
          className={`px-3 py-1.5 text-[11px] font-mono uppercase tracking-wider transition-colors ${
            value === o.id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500 mb-1">{label}</div>
      {children}
    </div>
  );
}

const INPUT = 'w-full bg-gray-950 border border-gray-800 rounded px-3 py-2 text-sm font-mono text-gray-200 focus:outline-none focus:border-gray-600 placeholder:text-gray-600';

const fmtUsd = (x: number) =>
  x.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const fmtUsd2 = (x: number) =>
  x.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function PositionSizerTab({ nav }: Props) {
  const [instrument, setInstrument] = useState<Instrument>('equity');
  const [direction, setDirection] = useState<Direction>('long');
  const [stopMethod, setStopMethod] = useState<StopMethod>('price');
  const [riskMode, setRiskMode] = useState<RiskMode>('usd');

  const [symbol, setSymbol] = useState('');
  const [entryStr, setEntryStr] = useState('');
  const [stopStr, setStopStr] = useState('');
  const [atrMultStr, setAtrMultStr] = useState('1.5');
  const [riskStr, setRiskStr] = useState('1000');

  const [futures, setFutures] = useState<Record<string, FuturesSpec>>({});
  const [futRoot, setFutRoot] = useState('/ES');
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupErr, setLookupErr] = useState<string | null>(null);

  const [prefillSource, setPrefillSource] = useState<string | null>(null);
  const link = useLinkedSymbol();
  // Set when a tab handoff prefilled this mount, so the group's current symbol
  // doesn't stomp on it; later group changes still win.
  const prefilledRef = useRef(false);

  function matchFuturesRoot(sym: string, specs: Record<string, FuturesSpec>): string | null {
    const u = sym.trim().toUpperCase();
    if (!u.startsWith('/')) return null;
    if (specs[u]) return u;
    const stripped = u.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '');
    if (specs[stripped]) return stripped;
    // Longest-prefix match (e.g. /MESM26 -> /MES before /M)
    const keys = Object.keys(specs).sort((a, b) => b.length - a.length);
    return keys.find((k) => u.startsWith(k)) ?? null;
  }

  useEffect(() => {
    // Handoff from another tab (idea hit, position row): prefill and note where it came from.
    const p = consumeSizerPrefill();
    let initialSym = '';
    if (p) {
      initialSym = p.symbol.toUpperCase();
      setSymbol(initialSym);
      if (p.instrument) setInstrument(p.instrument);
      else if (initialSym.startsWith('/')) setInstrument('future');
      if (p.direction) setDirection(p.direction);
      if (p.entry != null) setEntryStr(String(p.entry));
      if (p.stop != null) { setStopStr(String(p.stop)); setStopMethod('price'); }
      setPrefillSource(p.source ?? p.symbol);
      prefilledRef.current = true;
    }
    fetch('/api/sizer/meta')
      .then((r) => r.json())
      .then((d) => {
        const specs: Record<string, FuturesSpec> = d.futures ?? {};
        setFutures(specs);
        const symToMatch = initialSym || lastLinked.current || '';
        const matched = matchFuturesRoot(symToMatch, specs);
        if (matched) setFutRoot(matched);
      })
      .catch(() => {});
  }, []);

  // Link group: when another window in this group selects a symbol, load it
  // here and fetch its last/ATR so entry is ready. Held windows don't get here
  // (useLinkedSymbol freezes `symbol` while held).
  const lastLinked = useRef<string | null>(null);
  useEffect(() => {
    const sym = link.symbol;
    if (!sym || sym === lastLinked.current) return;
    const first = lastLinked.current === null;
    lastLinked.current = sym;
    if (first && prefilledRef.current) return;
    setSymbol(sym);
    const isFut = sym.startsWith('/');
    setInstrument(isFut ? 'future' : 'equity');
    if (isFut) {
      const matched = matchFuturesRoot(sym, futures);
      if (matched) setFutRoot(matched);
    }
    setPrefillSource(`group ${link.group}${link.source ? ` · ${link.source}` : ''}`);
    void lookupFor(sym);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link.symbol]);

  async function doLookup() {
    return lookupFor(symbol.trim());
  }

  async function lookupFor(sym: string) {
    if (!sym) return;
    setLookupBusy(true);
    setLookupErr(null);
    try {
      const r = await fetch(`/api/sizer/lookup?symbol=${encodeURIComponent(sym)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d: Lookup = await r.json();
      setLookup(d);
      if (d.last != null) setEntryStr(String(d.last));
      if (d.last == null && d.atr14 == null) setLookupErr('No data for that symbol');
    } catch (e) {
      setLookupErr(String((e as Error).message ?? e));
    } finally {
      setLookupBusy(false);
    }
  }

  const spec = futures[futRoot];
  const multiplier = instrument === 'future' ? (spec?.multiplier ?? 1) : 1;

  const calc = useMemo(() => {
    const entry = parseFloat(entryStr);
    const atrMult = parseFloat(atrMultStr);
    const riskVal = parseFloat(riskStr);
    if (!Number.isFinite(entry) || entry <= 0) return { error: 'Enter an entry price.' };

    let stop: number;
    if (stopMethod === 'price') {
      stop = parseFloat(stopStr);
      if (!Number.isFinite(stop) || stop <= 0) return { error: 'Enter a stop price.' };
    } else {
      if (lookup?.atr14 == null) return { error: 'Fetch a symbol first — ATR comes from its daily bars.' };
      if (!Number.isFinite(atrMult) || atrMult <= 0) return { error: 'Enter an ATR multiple.' };
      stop = direction === 'long' ? entry - atrMult * lookup.atr14 : entry + atrMult * lookup.atr14;
    }
    if (direction === 'long' && stop >= entry) return { error: 'Long: stop must be below entry.' };
    if (direction === 'short' && stop <= entry) return { error: 'Short: stop must be above entry.' };

    if (!Number.isFinite(riskVal) || riskVal <= 0) return { error: 'Enter a risk budget.' };
    let riskUsd: number;
    if (riskMode === 'usd') riskUsd = riskVal;
    else {
      if (nav == null) return { error: 'Live NAV unavailable — connect the portfolio feed or use dollars.' };
      riskUsd = (nav * riskVal) / 100;
    }

    const riskPerUnit = Math.abs(entry - stop) * multiplier;
    const qty = Math.floor(riskUsd / riskPerUnit);
    if (qty < 1) return { error: `Risk budget ${fmtUsd(riskUsd)} is below one unit's risk (${fmtUsd2(riskPerUnit)}).` };

    const actualRisk = qty * riskPerUnit;
    const notional = qty * entry * multiplier;
    const riskDist = Math.abs(entry - stop);
    const sign = direction === 'long' ? 1 : -1;
    const targets = [1, 2, 3].map((r) => ({ r, price: entry + sign * r * riskDist }));
    const margin = instrument === 'future' ? qty * (spec?.initialMargin ?? 0) : null;

    return {
      stop, riskUsd, riskPerUnit, qty, actualRisk, notional,
      pctNav: nav != null ? (notional / nav) * 100 : null,
      riskPctNav: nav != null ? (actualRisk / nav) * 100 : null,
      targets, margin,
    };
  }, [entryStr, stopStr, atrMultStr, riskStr, stopMethod, riskMode, direction, multiplier, lookup, nav, instrument, spec]);

  const unit = instrument === 'future' ? 'contract' : 'share';

  return (
    <div className="p-4 max-w-[900px] mx-auto">
      <h1 className="text-sm font-mono uppercase tracking-[0.2em] text-gray-400 mb-4">Position Sizer</h1>
      {prefillSource && (
        <div className="mb-3 text-[11px] font-mono text-sky-300/80 bg-sky-950/30 border border-sky-900/50 rounded px-3 py-1.5">
          prefilled from {prefillSource}
        </div>
      )}

      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-4">
        {/* Toggles */}
        <div className="flex flex-wrap gap-6">
          <Field label="Instrument">
            <Toggle
              options={[{ id: 'equity', label: 'Stock / ETF' }, { id: 'future', label: 'Future' }]}
              value={instrument}
              onChange={setInstrument}
            />
          </Field>
          <Field label="Direction">
            <Toggle
              options={[{ id: 'long', label: 'Long' }, { id: 'short', label: 'Short' }]}
              value={direction}
              onChange={setDirection}
            />
          </Field>
          <Field label="Stop method">
            <Toggle
              options={[{ id: 'price', label: 'Stop price' }, { id: 'atr', label: 'ATR multiple' }]}
              value={stopMethod}
              onChange={setStopMethod}
            />
          </Field>
        </div>

        {/* Futures contract picker */}
        {instrument === 'future' && (
          <Field label="Contract">
            <div className="flex items-center gap-3">
              <select value={futRoot} onChange={(e) => setFutRoot(e.target.value)} className={`${INPUT} max-w-[280px]`}>
                {Object.entries(futures).map(([root, s]) => (
                  <option key={root} value={root}>{root} — {s.name}</option>
                ))}
              </select>
              {spec && (
                <span className="text-[11px] font-mono text-gray-500">
                  ×{spec.multiplier.toLocaleString()} / pt · margin {fmtUsd(spec.initialMargin)}/ct
                </span>
              )}
            </div>
          </Field>
        )}

        {/* Symbol autofill */}
        <Field label="Symbol (optional — autofills entry + ATR)">
          <div className="flex gap-2 items-center">
            <input
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              onKeyDown={(e) => e.key === 'Enter' && doLookup()}
              placeholder={instrument === 'future' ? 'e.g. /ES or ESU25' : 'e.g. NVDA'}
              className={`${INPUT} max-w-[200px]`}
            />
            <button
              onClick={doLookup}
              disabled={lookupBusy || !symbol.trim()}
              className="px-3 py-2 text-[11px] font-mono uppercase tracking-wider rounded bg-gray-700 text-white hover:bg-gray-600 disabled:opacity-40"
            >
              {lookupBusy ? 'Fetching…' : 'Fetch'}
            </button>
            {lookup && !lookupErr && (
              <span className="text-[11px] font-mono text-gray-400">
                {lookup.symbol}: last {lookup.last ?? '—'}
                {lookup.atr14 != null && <> · ATR14 {lookup.atr14}</>}
                {lookup.adrPct != null && <> · ADR {lookup.adrPct}%</>}
              </span>
            )}
            {lookupErr && <span className="text-[11px] font-mono text-red-400">{lookupErr}</span>}
          </div>
        </Field>

        {/* Prices */}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <Field label="Entry price">
            <input value={entryStr} onChange={(e) => setEntryStr(e.target.value)} placeholder="0.00" className={INPUT} inputMode="decimal" />
          </Field>
          {stopMethod === 'price' ? (
            <Field label="Stop price">
              <input value={stopStr} onChange={(e) => setStopStr(e.target.value)} placeholder="0.00" className={INPUT} inputMode="decimal" />
            </Field>
          ) : (
            <Field label={`ATR multiple${lookup?.atr14 != null ? ` (ATR14 ${lookup.atr14})` : ''}`}>
              <input value={atrMultStr} onChange={(e) => setAtrMultStr(e.target.value)} placeholder="1.5" className={INPUT} inputMode="decimal" />
            </Field>
          )}
          <Field label={riskMode === 'usd' ? 'Dollars at risk' : '% of NAV at risk'}>
            <div className="flex gap-2">
              <Toggle
                options={[{ id: 'usd', label: '$' }, { id: 'pct', label: '% NAV' }]}
                value={riskMode}
                onChange={setRiskMode}
              />
              <input value={riskStr} onChange={(e) => setRiskStr(e.target.value)} placeholder={riskMode === 'usd' ? '1000' : '0.5'} className={INPUT} inputMode="decimal" />
            </div>
            {riskMode === 'pct' && (
              <div className="text-[10px] font-mono text-gray-500 mt-1">
                {nav != null ? `NAV ${fmtUsd(nav)}` : 'NAV unavailable (portfolio feed offline)'}
              </div>
            )}
          </Field>
        </div>
      </div>

      {/* Results — live, no button needed */}
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 mt-3">
        {'error' in calc ? (
          <div className="text-[12px] font-mono text-gray-500">{calc.error}</div>
        ) : (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">Size</div>
                <div className="text-2xl font-semibold text-white font-mono">
                  {calc.qty.toLocaleString()} <span className="text-xs text-gray-400">{unit}{calc.qty !== 1 ? 's' : ''}</span>
                </div>
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">Actual risk</div>
                <div className="text-lg font-mono text-red-300">{fmtUsd2(calc.actualRisk)}</div>
                {calc.riskPctNav != null && (
                  <div className="text-[10px] font-mono text-gray-500">{calc.riskPctNav.toFixed(2)}% of NAV</div>
                )}
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">Notional</div>
                <div className="text-lg font-mono text-gray-200">{fmtUsd(calc.notional)}</div>
                {calc.pctNav != null && (
                  <div className="text-[10px] font-mono text-gray-500">{calc.pctNav.toFixed(1)}% of NAV</div>
                )}
              </div>
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">
                  Stop · risk/{unit}
                </div>
                <div className="text-lg font-mono text-gray-200">{calc.stop.toFixed(2)}</div>
                <div className="text-[10px] font-mono text-gray-500">{fmtUsd2(calc.riskPerUnit)}/{unit}</div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-6 mt-4 pt-3 border-t border-gray-800">
              <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">Targets</div>
              {calc.targets.map((t) => (
                <div key={t.r} className="text-[12px] font-mono text-emerald-300">
                  {t.r}R <span className="text-gray-300">{t.price.toFixed(2)}</span>
                </div>
              ))}
              {calc.margin != null && (
                <div className="text-[12px] font-mono text-gray-400 ml-auto">
                  initial margin ≈ {fmtUsd(calc.margin)}
                  {nav != null && calc.margin > nav && (
                    <span className="text-red-400 ml-2">exceeds NAV</span>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
