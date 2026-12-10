import { useEffect, useMemo, useState } from 'react';
import type { RcTag, RcSetup, RcEntry, RcAutoStats } from '../../types';
import { fetchEntry, saveEntry, fetchAutoStats } from './api';
import TagInput from './TagInput';
import { formatSignedCurrency } from '../../utils/format';
import { pnlColor } from '../../utils/colors';

/** The fields the database can fill in for a given day. */
function autoPatch(a: RcAutoStats): Partial<FormState> {
  const t = a.trades;
  const patch: Partial<FormState> = {};
  if (t.lots > 0) {
    patch.gross_pnl = t.grossPnl.toFixed(2);
    patch.num_trades = String(t.lots);
    patch.wins = String(t.wins);
    patch.losses = String(t.losses);
    patch.largest_winner = t.largestWinner != null ? t.largestWinner.toFixed(2) : '';
    patch.largest_loser = t.largestLoser != null ? t.largestLoser.toFixed(2) : '';
  }
  if (a.market.spyDirection) patch.spy_direction = a.market.spyDirection;
  if (a.market.qqqDirection) patch.qqq_direction = a.market.qqqDirection;
  if (a.market.vixLevel != null) patch.vix_level = a.market.vixLevel.toFixed(2);
  return patch;
}

interface Props {
  date: string;
  allTags: RcTag[];
  setups: RcSetup[];
  onTagCreated: (t: RcTag) => void;
  onSaved?: (e: RcEntry) => void;
}

// One regime vocabulary with the morning checklist (Playbook Phase 3, D23).
const MARKET_REGIMES: { value: string; label: string }[] = [
  { value: 'uptrend', label: 'Uptrend' },
  { value: 'downtrend', label: 'Downtrend' },
  { value: 'range', label: 'Range' },
  { value: 'volatile', label: 'Volatile' },
];
const DIRECTIONS = ['up', 'flat', 'down'];
const GRADES = ['A', 'B', 'C', 'D'];
const EDGE = ['yes', 'partial', 'no'];

interface FormState {
  discipline_plan: number | null;
  discipline_risk: number | null;
  discipline_emotion: number | null;
  discipline_patience: number | null;
  discipline_process: number | null;
  discipline_notes: string;
  gross_pnl: string;
  num_trades: string;
  wins: string;
  losses: string;
  largest_winner: string;
  largest_loser: string;
  avg_r: string;
  setup_type: string;
  setup_grade: string;
  in_edge: string;
  market_regime: string;
  spy_direction: string;
  qqq_direction: string;
  vix_level: string;
  macro_notes: string;
  reflection: string;
  tagIds: number[];
}

function empty(): FormState {
  return {
    discipline_plan: null, discipline_risk: null, discipline_emotion: null,
    discipline_patience: null, discipline_process: null, discipline_notes: '',
    gross_pnl: '', num_trades: '', wins: '', losses: '',
    largest_winner: '', largest_loser: '', avg_r: '',
    setup_type: '', setup_grade: '', in_edge: '',
    market_regime: '', spy_direction: '', qqq_direction: '', vix_level: '', macro_notes: '',
    reflection: '',
    tagIds: [],
  };
}

function numOrNull(v: string): number | null {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function strOrNull(v: string): string | null {
  return v ? v : null;
}

/** A collapsible form section; also the morning checklist's sections A–H (A14). `aside` sits in the header, before the toggle. */
export function Section({ title, defaultOpen = true, aside, children }: { title: string; defaultOpen?: boolean; aside?: React.ReactNode; children: React.ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="bg-gray-900/60 border border-gray-800 rounded-lg overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full px-5 py-4 flex items-center justify-between gap-4 text-left hover:bg-gray-900/80"
      >
        <span className="text-lg font-mono uppercase tracking-[0.2em] text-gray-100">{title}</span>
        <span className="flex items-center gap-4">
          {aside != null && <span className="text-sm font-mono normal-case tracking-normal text-gray-400">{aside}</span>}
          <span className="text-gray-400 text-base">{open ? '−' : '+'}</span>
        </span>
      </button>
      {open && <div className="px-5 py-5 border-t border-gray-800 space-y-5">{children}</div>}
    </section>
  );
}

/** 1–5 buttons; clicking the value set clears it. `disabled` for a locked checklist. */
export function StarRating({ value, onChange, disabled = false }: { value: number | null; onChange: (n: number | null) => void; disabled?: boolean }) {
  return (
    <div className="flex items-center gap-1">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          disabled={disabled}
          onClick={(e) => {
            // A mouse click lets go of focus, so a later Enter or number key isn't a second click.
            if (e.detail > 0) e.currentTarget.blur();
            onChange(n === value ? null : n);
          }}
          // Locked: the stars set stay in colour, the rest dim.
          className={`w-11 h-11 rounded text-base font-bold transition-colors disabled:cursor-not-allowed ${
            value && n <= value
              ? 'bg-emerald-600 text-white'
              : 'bg-gray-800 text-gray-400 enabled:hover:bg-gray-700 disabled:opacity-40'
          }`}
        >
          {n}
        </button>
      ))}
      {value != null && !disabled && (
        <button
          type="button"
          onClick={() => onChange(null)}
          className="ml-3 text-sm uppercase tracking-wider text-gray-400 hover:text-gray-200"
        >
          clear
        </button>
      )}
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="block text-sm font-mono uppercase tracking-[0.15em] text-gray-300 mb-2">
      {children}
    </span>
  );
}

const fieldClass =
  'w-full bg-gray-900 border border-gray-800 rounded px-3.5 py-2.5 text-lg text-gray-50 ' +
  'focus:outline-none focus:border-blue-600';

export default function DailyForm({ date, allTags, setups, onTagCreated, onSaved }: Props) {
  const [form, setForm] = useState<FormState>(empty);
  const [loading, setLoading] = useState(true);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [isEdit, setIsEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [auto, setAuto] = useState<RcAutoStats | null>(null);
  const [autoApplied, setAutoApplied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setAuto(null);
    setAutoApplied(false);
    // Computed stats arrive independently; a brand-new entry is prefilled
    // from them so the P&L section never has to be typed by hand.
    const autoPromise = fetchAutoStats(date).catch(() => null);
    fetchEntry(date).then(async (entry) => {
      if (cancelled) return;
      const a = await autoPromise;
      if (cancelled) return;
      if (a) setAuto(a);
      if (!entry && a) {
        setForm({ ...empty(), ...autoPatch(a) });
        setAutoApplied(true);
        setIsEdit(false);
        setSavedAt(null);
        setLoading(false);
        return;
      }
      if (entry) {
        setForm({
          discipline_plan: entry.discipline_plan,
          discipline_risk: entry.discipline_risk,
          discipline_emotion: entry.discipline_emotion,
          discipline_patience: entry.discipline_patience,
          discipline_process: entry.discipline_process,
          discipline_notes: entry.discipline_notes ?? '',
          gross_pnl: entry.gross_pnl?.toString() ?? '',
          num_trades: entry.num_trades?.toString() ?? '',
          wins: entry.wins?.toString() ?? '',
          losses: entry.losses?.toString() ?? '',
          largest_winner: entry.largest_winner?.toString() ?? '',
          largest_loser: entry.largest_loser?.toString() ?? '',
          avg_r: entry.avg_r?.toString() ?? '',
          setup_type: entry.setup_type ?? '',
          setup_grade: entry.setup_grade ?? '',
          in_edge: entry.in_edge ?? '',
          market_regime: entry.market_regime ?? '',
          spy_direction: entry.spy_direction ?? '',
          qqq_direction: entry.qqq_direction ?? '',
          vix_level: entry.vix_level?.toString() ?? '',
          macro_notes: entry.macro_notes ?? '',
          reflection: entry.reflection ?? '',
          tagIds: (entry.tags ?? []).map((t) => t.id),
        });
        setIsEdit(true);
      } else {
        setForm(empty());
        setIsEdit(false);
      }
      setSavedAt(null);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [date]);

  const set = <K extends keyof FormState>(key: K) => (val: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: val }));
  const setE = (key: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const winRate = useMemo(() => {
    const w = Number(form.wins) || 0;
    const l = Number(form.losses) || 0;
    const total = w + l;
    return total > 0 ? w / total : null;
  }, [form.wins, form.losses]);

  const goodKindIds = useMemo(
    () => new Set(allTags.filter((t) => t.kind === 'good').map((t) => t.id)),
    [allTags],
  );
  const badKindIds = useMemo(
    () => new Set(allTags.filter((t) => t.kind === 'bad').map((t) => t.id)),
    [allTags],
  );
  const selectedGood = form.tagIds.filter((id) => goodKindIds.has(id));
  const selectedBad = form.tagIds.filter((id) => badKindIds.has(id));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const saved = await saveEntry({
        date,
        tagIds: form.tagIds,
        discipline_plan: form.discipline_plan,
        discipline_risk: form.discipline_risk,
        discipline_emotion: form.discipline_emotion,
        discipline_patience: form.discipline_patience,
        discipline_process: form.discipline_process,
        discipline_notes: strOrNull(form.discipline_notes),
        gross_pnl: numOrNull(form.gross_pnl),
        num_trades: numOrNull(form.num_trades),
        wins: numOrNull(form.wins),
        losses: numOrNull(form.losses),
        largest_winner: numOrNull(form.largest_winner),
        largest_loser: numOrNull(form.largest_loser),
        avg_r: numOrNull(form.avg_r),
        setup_type: strOrNull(form.setup_type),
        setup_grade: strOrNull(form.setup_grade),
        in_edge: strOrNull(form.in_edge),
        market_regime: strOrNull(form.market_regime),
        spy_direction: strOrNull(form.spy_direction),
        qqq_direction: strOrNull(form.qqq_direction),
        vix_level: numOrNull(form.vix_level),
        macro_notes: strOrNull(form.macro_notes),
        reflection: strOrNull(form.reflection),
      });
      setIsEdit(true);
      setSavedAt(new Date());
      if (saved) onSaved?.(saved);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="text-gray-500 text-sm">Loading…</div>;

  return (
    <form onSubmit={submit} className="space-y-4 max-w-4xl">
      <div className="flex items-center justify-between">
        <div className="text-lg text-gray-100">
          {isEdit ? 'Editing entry' : 'New entry'}
          <span className="text-gray-400 ml-3">{date}</span>
        </div>
        {savedAt && (
          <span className="text-base text-emerald-300">saved {savedAt.toLocaleTimeString()}</span>
        )}
      </div>

      <Section title="Discipline (1–5)">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div><Label>Followed plan</Label><StarRating value={form.discipline_plan} onChange={set('discipline_plan')} /></div>
          <div><Label>Risk management</Label><StarRating value={form.discipline_risk} onChange={set('discipline_risk')} /></div>
          <div><Label>Emotional control</Label><StarRating value={form.discipline_emotion} onChange={set('discipline_emotion')} /></div>
          <div><Label>Patience (A+ setups)</Label><StarRating value={form.discipline_patience} onChange={set('discipline_patience')} /></div>
          <div><Label>Journaling / process</Label><StarRating value={form.discipline_process} onChange={set('discipline_process')} /></div>
        </div>
        <div>
          <Label>Notes</Label>
          <textarea value={form.discipline_notes} onChange={setE('discipline_notes')} rows={2} className={fieldClass} />
        </div>
      </Section>

      <Section title="P&L stats">
        {auto && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 bg-gray-950 border border-gray-800 rounded px-4 py-2 text-sm font-mono">
            <span className="text-[10px] uppercase tracking-[0.2em] text-gray-500">From your data</span>
            <span className="text-gray-400">realized <span className={pnlColor(auto.trades.grossPnl)}>{formatSignedCurrency(auto.trades.grossPnl)}</span> · {auto.trades.lots} lots · {auto.trades.wins}W/{auto.trades.losses}L</span>
            {auto.trades.intradayLots > 0 && (
              <span className="text-gray-400">intraday <span className={pnlColor(auto.trades.intradayPnl)}>{formatSignedCurrency(auto.trades.intradayPnl)}</span> ({auto.trades.intradayLots})</span>
            )}
            {auto.nav.dayPnl != null && (
              <span className="text-gray-400">NAV day <span className={pnlColor(auto.nav.dayPnl)}>{formatSignedCurrency(auto.nav.dayPnl)}</span></span>
            )}
            {auto.trades.bySymbol.length > 0 && (
              <span className="text-gray-500 text-xs">
                {auto.trades.bySymbol.slice(0, 4).map((s) => (
                  <span key={s.symbol} className="mr-2">{s.symbol} <span className={pnlColor(s.pnl)}>{formatSignedCurrency(s.pnl)}</span></span>
                ))}
              </span>
            )}
            <button
              type="button"
              onClick={() => { setForm((f) => ({ ...f, ...autoPatch(auto) })); setAutoApplied(true); }}
              className="ml-auto px-3 py-1 text-xs uppercase tracking-wider rounded bg-gray-800 hover:bg-gray-700 text-gray-200"
            >
              {autoApplied ? 'Re-fill from trades' : 'Fill from trades'}
            </button>
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div><Label>Gross P&L ($)</Label><input type="number" step="0.01" value={form.gross_pnl} onChange={setE('gross_pnl')} className={fieldClass} /></div>
          <div><Label># Trades</Label><input type="number" value={form.num_trades} onChange={setE('num_trades')} className={fieldClass} /></div>
          <div><Label>Wins</Label><input type="number" value={form.wins} onChange={setE('wins')} className={fieldClass} /></div>
          <div><Label>Losses</Label><input type="number" value={form.losses} onChange={setE('losses')} className={fieldClass} /></div>
          <div><Label>Largest winner ($)</Label><input type="number" step="0.01" value={form.largest_winner} onChange={setE('largest_winner')} className={fieldClass} /></div>
          <div><Label>Largest loser ($)</Label><input type="number" step="0.01" value={form.largest_loser} onChange={setE('largest_loser')} className={fieldClass} /></div>
          <div><Label>Avg R-multiple</Label><input type="number" step="0.01" value={form.avg_r} onChange={setE('avg_r')} className={fieldClass} /></div>
          <div>
            <Label>Win rate (derived)</Label>
            <div className={`${fieldClass} bg-gray-950 text-gray-200`}>
              {winRate == null ? '—' : `${(winRate * 100).toFixed(1)}%`}
            </div>
          </div>
        </div>
      </Section>

      <Section title="Setup quality">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <Label>Primary setup</Label>
            <select value={form.setup_type} onChange={setE('setup_type')} className={fieldClass}>
              <option value="">—</option>
              {setups.map((s) => <option key={s.id} value={s.name}>{s.name}</option>)}
            </select>
          </div>
          <div>
            <Label>Setup grade</Label>
            <select value={form.setup_grade} onChange={setE('setup_grade')} className={fieldClass}>
              <option value="">—</option>
              {GRADES.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
          </div>
          <div>
            <Label>In edge?</Label>
            <select value={form.in_edge} onChange={setE('in_edge')} className={fieldClass}>
              <option value="">—</option>
              {EDGE.map((g) => <option key={g} value={g}>{g}</option>)}
            </select>
          </div>
        </div>
      </Section>

      <Section title="Market context">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <Label>Regime</Label>
            <select value={form.market_regime} onChange={setE('market_regime')} className={fieldClass}>
              <option value="">—</option>
              {MARKET_REGIMES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              {/* A value from before the shared vocabulary stays visible rather than reading as blank. */}
              {form.market_regime && !MARKET_REGIMES.some((r) => r.value === form.market_regime) && (
                <option value={form.market_regime}>{form.market_regime} (old label)</option>
              )}
            </select>
          </div>
          <div><Label>VIX</Label><input type="number" step="0.01" value={form.vix_level} onChange={setE('vix_level')} className={fieldClass} /></div>
          <div>
            <Label>SPY</Label>
            <select value={form.spy_direction} onChange={setE('spy_direction')} className={fieldClass}>
              <option value="">—</option>
              {DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
          <div>
            <Label>QQQ</Label>
            <select value={form.qqq_direction} onChange={setE('qqq_direction')} className={fieldClass}>
              <option value="">—</option>
              {DIRECTIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        </div>
        <div>
          <Label>Macro / news notes</Label>
          <textarea value={form.macro_notes} onChange={setE('macro_notes')} rows={2} className={fieldClass} />
        </div>
      </Section>

      <Section title="Tags">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <Label>Good habits</Label>
            <TagInput
              kind="good"
              allTags={allTags}
              selectedIds={selectedGood}
              onChange={(ids) => set('tagIds')([...ids, ...selectedBad])}
              onTagCreated={onTagCreated}
            />
          </div>
          <div>
            <Label>Bad habits</Label>
            <TagInput
              kind="bad"
              allTags={allTags}
              selectedIds={selectedBad}
              onChange={(ids) => set('tagIds')([...selectedGood, ...ids])}
              onTagCreated={onTagCreated}
            />
          </div>
        </div>
      </Section>

      <Section title="Reflection">
        <textarea
          value={form.reflection}
          onChange={setE('reflection')}
          rows={5}
          placeholder="What worked, what didn't, one thing to improve tomorrow…"
          className={fieldClass}
        />
      </Section>

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving}
          className="px-8 py-3 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 text-white text-lg font-mono uppercase tracking-[0.15em] rounded"
        >
          {saving ? 'Saving…' : isEdit ? 'Update entry' : 'Save entry'}
        </button>
      </div>
    </form>
  );
}
