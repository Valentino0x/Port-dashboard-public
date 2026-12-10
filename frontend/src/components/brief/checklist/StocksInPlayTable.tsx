/**
 * Section D, Stocks in Play: the day's names, each with why it is in play,
 * the auto gap / RVOL and levels, what it resembles in the Playbook, and the
 * plan (entry, stop, targets, size, invalidation). Suggestions wait below
 * with their reasons until accepted or dismissed. Every text and number field
 * is a draft (drafts.tsx); numbers go on the wire as numbers. A plan stop set
 * here before an entry becomes that trade's planned stop for R (contract
 * §5.7). Research only: nothing here places an order.
 */
import { useEffect, useMemo, useState } from 'react';
import { useLinkedSymbol } from '../../../lib/groups';
import { sendToSizer } from '../../../lib/handoff';
import { listEntries, listSetups } from '../../playbook/api';
import type { PlaybookEntrySummary, PlaybookSetup } from '../../playbook/types';
import { fmtPrice } from '../../playbook/tradeTypes';
import { BTN_D, BTN_N, BTN_P, Choice, ErrorLine, FIELD_SM, NoteLine, SMALL_LABEL } from '../../playbook/ui';
import * as api from './api';
import { DraftInput, useDraftRegistry, useFieldDraft, FieldStatus } from './drafts';
import {
  SOURCE_WORD, etDayTime, etTime, parsePrice, parseTargets, priceField, signedPct, suggestedHeaderText, suggestionReasons, targetsText,
} from './format';
import { sipPatchMovesAList } from './merge';
import {
  CATALYST_KINDS, type CatalystKind, type SessionView, type SipDirection, type SipLevels, type SipPatch, type SipRow, type SipStatus,
} from './types';

interface Props {
  session: SessionView;
  onRows: (rows: SipRow[]) => void;
  onRemoved: (uid: string) => void;
  /** Reads the session again (soon, shared with the WS reload): its sip_warning is the server's. */
  onReload: () => void;
}

const TICKER = /^\/?[A-Z0-9][A-Z0-9.]{0,11}$/;

const DIRECTION_LABELS: Record<SipDirection, string> = { long: 'L', short: 'S', either: 'either' };
const DIRECTIONS: readonly SipDirection[] = ['long', 'short', 'either'];

const rvolText = (x: number | null) => (x == null ? '—' : `${x.toFixed(1)}×`);
const sourcesTitle = (r: SipRow) => (r.sources.length ? r.sources : [{ source: r.source, reason: '' }])
  .map((s) => `${SOURCE_WORD[s.source] ?? s.source}${s.reason ? `: ${s.reason}` : ''}`).join('\n');

function hasPlan(r: SipRow): boolean {
  return !!(r.catalyst || r.entry_plan || r.stop != null || r.targets.length || r.size || r.invalidation || r.levels || r.resembles_text);
}

export default function StocksInPlayTable({ session, onRows, onRemoved, onReload }: Props) {
  const registry = useDraftRegistry();
  const editable = session.editable;
  const id = session.id;
  const active = session.sip.filter((r) => r.status === 'active');
  const suggested = session.sip.filter((r) => r.status === 'suggested');
  const dismissed = session.sip.filter((r) => r.status === 'dismissed');
  const [showSuggested, setShowSuggested] = useState(active.length === 0);
  const [showDismissed, setShowDismissed] = useState(false);
  const [ticker, setTicker] = useState('');
  const [error, setError] = useState<string | null>(null);
  /** A note about one row in one state: it shows only while that row is still so (TCOM dismissed, then accepted back, no longer reads as dismissed). */
  const [note, setNote] = useState<{ text: string; uid: string; status: SipStatus } | null>(null);
  const [busy, setBusy] = useState(false);
  const [setups, setSetups] = useState<PlaybookSetup[]>([]);
  const [entries, setEntries] = useState<PlaybookEntrySummary[]>([]);
  const [listsError, setListsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([listSetups(), listEntries({})])
      .then(([s, e]) => { if (!cancelled) { setSetups(s.filter((x) => x.active === 1)); setEntries(e); } })
      .catch((e) => { if (!cancelled) setListsError(api.errorText(e)); });
    return () => { cancelled = true; };
  }, []);

  /** A write's answer into the session; resolves to the row's new updated_at (a draft's stamp). */
  const patch = async (uid: string, p: SipPatch): Promise<string> => {
    const row = await registry.track(api.updateSip(id, uid, p));
    onRows([row]);
    return row.updated_at;
  };
  /** A one-click change (direction, A-list, kind, resembles): errors show above the table. */
  const click = (uid: string, p: SipPatch) => {
    setError(null);
    patch(uid, p).then(
      () => { if (sipPatchMovesAList(p)) onReload(); },
      (e) => setError(`Not saved: ${api.errorText(e)}`),
    );
  };

  /**
   * A row added, accepted, dismissed, removed or moved. Adding or removing
   * can move the A-list count, and only the server's view says whether it's
   * over the limit (sip_warning), so the session is read again once the
   * write is in, WS or not. `fn` answers false when it wrote nothing that could.
   */
  const act = async (what: string, fn: () => Promise<void | false>) => {
    setBusy(true);
    setError(null);
    // A new action's own note replaces the last one.
    setNote(null);
    try {
      if ((await fn()) !== false) onReload();
    } catch (e) {
      setError(`${what}: ${api.errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const add = () => act('Not added', async () => {
    const t = ticker.trim().toUpperCase();
    if (!TICKER.test(t)) throw new Error(`"${ticker.trim()}" isn't a ticker (letters and digits, a future as /ES)`);
    try {
      const r = await registry.track(api.addSip(id, { ticker: t }));
      onRows([r.row]);
      setTicker('');
      setNote(r.created ? null : { text: `${r.row.ticker} was a suggestion: it's in play now, with the plan it came with.`, uid: r.row.uid, status: 'active' });
    } catch (e) {
      if (e instanceof api.ApiError && e.status === 409) throw new Error(`${t} is already in play`);
      throw e;
    }
  });

  const accept = (r: SipRow) => act(`${r.ticker} not accepted`, async () => onRows([await registry.track(api.acceptSip(id, r.uid))]));
  const dismiss = (r: SipRow) => act(`${r.ticker} not dismissed`, async () => onRows([await registry.track(api.dismissSip(id, r.uid))]));
  const remove = (r: SipRow) => act(`${r.ticker} not removed`, async () => {
    if (hasPlan(r) && !window.confirm(`Remove ${r.ticker} and its plan from today's Stocks in Play?`)) return false;
    const res = await registry.track(api.removeSip(id, r.uid));
    if (res.dismissed) setNote({ text: `${r.ticker} came from a suggestion, so it was dismissed rather than deleted (Accept brings it back).`, uid: r.uid, status: 'dismissed' });
    else onRemoved(r.uid);
  });
  const move = (uid: string, dir: -1 | 1) => act('Not reordered', async () => {
    const order = active.map((r) => r.uid);
    const i = order.indexOf(uid);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return false;
    [order[i], order[j]] = [order[j], order[i]];
    onRows(await registry.track(api.reorderSip(id, order)));
    return false;
  });

  const aList = active.filter((r) => r.a_list).length;
  const noteRow = note ? session.sip.find((r) => r.uid === note.uid) : undefined;
  const shownNote = note && noteRow?.status === note.status ? note.text : null;

  return (
    <div className="space-y-3">
      {session.sip_warning && (
        <div className="bg-amber-950/40 border border-amber-500/60 rounded px-3 py-2 text-sm font-mono text-amber-200">{session.sip_warning}</div>
      )}
      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <NoteLine note={shownNote} onDismiss={() => setNote(null)} />

      <div className="flex items-center gap-3 flex-wrap text-sm font-mono text-gray-400">
        <span>{active.length} in play · {aList} on the A-list</span>
        {editable && (
          <span className="flex items-center gap-2 ml-auto">
            <input
              value={ticker}
              onChange={(e) => setTicker(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void add(); } }}
              placeholder="ticker or /ES"
              maxLength={13}
              className={`${FIELD_SM} w-36 font-mono uppercase`}
            />
            <button type="button" onClick={() => void add()} disabled={busy || !ticker.trim()} className={BTN_P}>Add</button>
          </span>
        )}
      </div>

      {active.length === 0 && (
        <div className="text-sm font-mono text-gray-500">
          Nothing in play yet.{suggested.length > 0 ? ' Accept a suggestion below, or add a ticker.' : editable ? ' Add a ticker.' : ''}
        </div>
      )}

      {active.map((r, i) => (
        <ActiveRow
          key={r.uid}
          row={r}
          first={i === 0}
          last={i === active.length - 1}
          editable={editable}
          busy={busy}
          setups={setups}
          entries={entries}
          patch={(p) => patch(r.uid, p)}
          click={(p) => click(r.uid, p)}
          onMove={(d) => void move(r.uid, d)}
          onRemove={() => void remove(r)}
        />
      ))}
      {listsError && <div className="text-xs font-mono text-gray-500">Setups and entries for "resembles" didn't load ({listsError}); type it in words instead.</div>}

      {suggested.length > 0 && (
        <div className="space-y-2">
          <button type="button" onClick={() => setShowSuggested((v) => !v)} className={`${SMALL_LABEL} hover:text-gray-200`}>
            {showSuggested ? '−' : '+'} {suggestedHeaderText(suggested)}
          </button>
          {showSuggested && suggested.map((r) => (
            <SuggestedRow key={r.uid} row={r} editable={editable} busy={busy} onAccept={() => void accept(r)} onDismiss={() => void dismiss(r)} />
          ))}
        </div>
      )}

      {dismissed.length > 0 && (
        <div className="space-y-2">
          <button type="button" onClick={() => setShowDismissed((v) => !v)} className={`${SMALL_LABEL} hover:text-gray-200`}>
            {showDismissed ? '−' : '+'} Dismissed ({dismissed.length})
          </button>
          {showDismissed && dismissed.map((r) => (
            <div key={r.uid} className="flex items-center gap-3 flex-wrap px-3 py-1.5 rounded border border-gray-800/70 text-sm font-mono text-gray-400">
              <span className="text-gray-200 w-20">{r.ticker}</span>
              <span className="flex-1 min-w-0 truncate" title={sourcesTitle(r)}>{r.sources.map((s) => s.reason).filter(Boolean).join(' · ') || SOURCE_WORD[r.source]}</span>
              {editable && <button type="button" onClick={() => void accept(r)} disabled={busy} className={BTN_N}>Accept</button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SourceChip({ row }: { row: SipRow }) {
  return (
    <span title={sourcesTitle(row)} className="text-xs font-mono px-1.5 py-0.5 rounded border border-gray-700 text-gray-400 cursor-help">
      {SOURCE_WORD[row.source] ?? row.source}{row.sources.length > 1 ? ` +${row.sources.length - 1}` : ''}
    </span>
  );
}

function GapRvol({ row }: { row: SipRow }) {
  return (
    <span className="text-sm font-mono text-gray-300" title={row.auto_note ?? (row.auto_at ? '' : 'not read yet')}>
      gap <span className={row.gap_pct == null ? 'text-gray-500' : row.gap_pct > 0 ? 'text-emerald-300' : row.gap_pct < 0 ? 'text-red-300' : ''}>{signedPct(row.gap_pct)}</span>
      {' · '}RVOL <span className={row.rvol == null ? 'text-gray-500' : ''}>{rvolText(row.rvol)}</span>
      {row.last != null && <span className="text-gray-500"> · last {fmtPrice(row.last)}</span>}
    </span>
  );
}

interface RowProps {
  row: SipRow;
  first: boolean;
  last: boolean;
  editable: boolean;
  busy: boolean;
  setups: PlaybookSetup[];
  entries: PlaybookEntrySummary[];
  /** A draft's save: resolves to the row's new updated_at. */
  patch: (p: SipPatch) => Promise<string>;
  click: (p: SipPatch) => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
}

function ActiveRow({ row, first, last, editable, busy, setups, entries, patch, click, onMove, onRemove }: RowProps) {
  const link = useLinkedSymbol();
  const line = (key: 'catalyst' | 'entry_plan' | 'size' | 'invalidation' | 'resembles_text') => (t: string) =>
    patch({ [key]: t.trim() === '' ? null : t } as SipPatch);
  const toSizer = () => {
    sendToSizer({
      symbol: row.ticker,
      entry: row.last ?? row.levels?.pmh ?? row.levels_auto?.pmh ?? null,
      stop: row.stop ?? null,
      target: row.targets[0] ?? null,
      direction: row.direction === 'short' ? 'short' : 'long',
      instrument: row.ticker.startsWith('/') ? 'future' : 'equity',
      source: 'checklist · Stocks in Play',
    });
  };
  return (
    <div className={`rounded-lg border px-4 py-3 space-y-2.5 ${row.a_list ? 'border-emerald-700/60 bg-emerald-950/10' : 'border-gray-800 bg-gray-950/40'}`}>
      <div className="flex items-center gap-3 flex-wrap">
        {editable && (
          <span className="flex flex-col -my-1">
            <button type="button" onClick={() => onMove(-1)} disabled={first || busy} className="text-gray-500 hover:text-gray-200 disabled:opacity-30 leading-none" title="Up">▲</button>
            <button type="button" onClick={() => onMove(1)} disabled={last || busy} className="text-gray-500 hover:text-gray-200 disabled:opacity-30 leading-none" title="Down">▼</button>
          </span>
        )}
        <button
          type="button"
          onClick={() => link.publish(row.ticker, 'checklist')}
          className={`text-xl font-mono min-w-[5rem] text-left transition-colors ${link.symbol === row.ticker ? 'text-sky-300' : 'text-gray-50 hover:text-sky-300'}`}
          title="Send symbol to link group"
        >
          {row.ticker}
        </button>
        {editable ? (
          <Choice value={row.direction ?? ''} options={DIRECTIONS} labels={DIRECTION_LABELS} onChange={(v) => click({ direction: v === '' ? null : v })} releaseFocus />
        ) : (
          <span className="text-sm font-mono text-gray-300">{row.direction ?? 'no direction'}</span>
        )}
        <button
          type="button"
          disabled={!editable}
          onClick={(e) => { if (e.detail > 0) e.currentTarget.blur(); click({ a_list: !row.a_list }); }}
          className={`text-sm font-mono px-2.5 py-1.5 rounded border transition-colors disabled:cursor-not-allowed ${
            row.a_list ? 'border-emerald-500/70 bg-emerald-500/20 text-emerald-200' : 'border-gray-700 text-gray-500 enabled:hover:text-gray-200 disabled:opacity-50'
          }`}
          title="The A-list: the names the day is about"
        >
          {row.a_list ? '★ A-list' : '☆ A-list'}
        </button>
        <GapRvol row={row} />
        <SourceChip row={row} />
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={toSizer}
            className={BTN_N}
            title="Prefill Position Sizer with this name's stop, target, and direction"
          >
            Size →
          </button>
          {editable && <button type="button" onClick={onRemove} disabled={busy} className={BTN_D}>Remove</button>}
        </div>
      </div>

      <div className="flex items-start gap-2 flex-wrap">
        <span className={`${SMALL_LABEL} w-24 pt-2`}>Why</span>
        <select
          value={row.catalyst_kind ?? ''}
          disabled={!editable}
          onChange={(e) => click({ catalyst_kind: (e.target.value || null) as CatalystKind | null })}
          className={`${FIELD_SM} py-1.5`}
        >
          <option value="">kind…</option>
          {CATALYST_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <DraftInput
          value={row.catalyst}
          stamp={row.updated_at}
          save={line('catalyst')}
          disabled={!editable}
          placeholder="the catalyst: earnings, news, an upgrade, a sector move, volume, flow"
          maxLength={300}
          wrapClassName="flex-1 min-w-[16rem]"
          className="w-full"
        />
      </div>

      <LevelsEditor row={row} editable={editable} patch={patch} />

      <div className="flex items-start gap-2 flex-wrap">
        <span className={`${SMALL_LABEL} w-24 pt-2`}>Resembles</span>
        <Resembles row={row} editable={editable} setups={setups} entries={entries} click={click} save={line('resembles_text')} />
      </div>

      <div className="flex items-start gap-2 flex-wrap">
        <span className={`${SMALL_LABEL} w-24 pt-2`}>Plan</span>
        <DraftInput
          value={row.entry_plan}
          stamp={row.updated_at}
          save={line('entry_plan')}
          disabled={!editable}
          placeholder="entry trigger"
          maxLength={500}
          wrapClassName="flex-1 min-w-[14rem]"
          className="w-full"
        />
        <label className="flex items-center gap-1.5">
          <span className="text-xs font-mono text-gray-500">stop</span>
          <DraftInput
            value={priceField(row.stop)}
            stamp={row.updated_at}
            inputMode="decimal"
            delay={1500}
            save={(t) => patch({ stop: parsePrice(t) })}
            disabled={!editable}
            className="w-28 font-mono"
            title={row.stop_set_at ? `This stop became the plan at ${etDayTime(row.stop_set_at)}: it gives R only to a trade opened after that` : 'A stop set before the entry is the trade\'s planned stop for R'}
          />
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-xs font-mono text-gray-500">targets</span>
          <DraftInput
            value={targetsText(row.targets)}
            stamp={row.updated_at}
            delay={1500}
            save={(t) => patch({ targets: parseTargets(t) })}
            disabled={!editable}
            placeholder="t1, t2"
            className="w-36 font-mono"
          />
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-xs font-mono text-gray-500">size</span>
          <DraftInput value={row.size} stamp={row.updated_at} save={line('size')} disabled={!editable} maxLength={60} className="w-28" />
        </label>
      </div>
      {row.stop != null && row.stop_set_at && (
        <div className="text-xs font-mono text-gray-500 pl-[6.5rem]">Stop set {etTime(row.stop_set_at)}: trades opened after this use it for R</div>
      )}

      <div className="flex items-start gap-2 flex-wrap">
        <span className={`${SMALL_LABEL} w-24 pt-2`}>Invalid if</span>
        <DraftInput
          value={row.invalidation}
          stamp={row.updated_at}
          save={line('invalidation')}
          disabled={!editable}
          placeholder="what says the idea is off"
          maxLength={500}
          wrapClassName="flex-1 min-w-[16rem]"
          className="w-full"
        />
      </div>
    </div>
  );
}

const LEVEL_KEYS = ['pdh', 'pdl', 'pdc', 'pmh', 'pml'] as const;
const LEVEL_LABEL: Record<(typeof LEVEL_KEYS)[number], string> = { pdh: 'PDH', pdl: 'PDL', pdc: 'PDC', pmh: 'PMH', pml: 'PML' };

const levelsToText = (l: SipLevels | null | undefined) => LEVEL_KEYS.map((k) => (l?.[k] == null ? '' : String(l[k]))).join('|');

function textToLevels(text: string): SipLevels {
  const parts = text.split('|');
  const out = {} as SipLevels;
  LEVEL_KEYS.forEach((k, i) => {
    try { out[k] = parsePrice(parts[i] ?? ''); } catch { throw new Error(`${LEVEL_LABEL[k]}: "${(parts[i] ?? '').trim()}" is not a number`); }
  });
  return out;
}

/** The auto levels greyed; "edit" makes them yours (sent as `levels` on the first change); "reset" goes back to the auto copy. */
function LevelsEditor({ row, editable, patch }: { row: SipRow; editable: boolean; patch: (p: SipPatch) => Promise<string> }) {
  const [editing, setEditing] = useState(false);
  const own = row.levels != null;
  const auto = row.levels_auto;
  const [resetError, setResetError] = useState<string | null>(null);
  const autoLine = auto
    ? `${auto.basis}${auto.asOf ? ` · as of ${etDayTime(auto.asOf)}` : ''}${auto.notes.length ? ` · ${auto.notes.join(' · ')}` : ''}`
    : row.auto_at ? 'no levels read' : 'levels are read when the row is in play';

  return (
    <div className="flex items-start gap-2 flex-wrap">
      <span className={`${SMALL_LABEL} w-24 pt-2`}>Levels</span>
      {own || editing ? (
        <LevelsDraft row={row} editable={editable} patch={patch} />
      ) : (
        <span className="flex items-center gap-4 flex-wrap text-sm font-mono text-gray-500 pt-1.5">
          {LEVEL_KEYS.map((k) => (
            <span key={k}>{LEVEL_LABEL[k]} <span className="text-gray-400">{auto?.[k] != null ? fmtPrice(auto[k]!) : '—'}</span></span>
          ))}
        </span>
      )}
      <span className="flex items-center gap-2 pt-1">
        {editable && !own && !editing && <button type="button" onClick={() => setEditing(true)} className={BTN_N}>edit</button>}
        {editable && (own || editing) && (
          <button
            type="button"
            onClick={() => {
              setResetError(null);
              if (!own) { setEditing(false); return; }
              patch({ levels: null }).then(() => setEditing(false), (e) => setResetError(api.errorText(e)));
            }}
            className={BTN_N}
            title="Back to the levels read automatically"
          >
            reset
          </button>
        )}
      </span>
      <div className="basis-full pl-[6.5rem] text-xs font-mono text-gray-500" title={auto?.notes.join('\n')}>
        {own ? `yours · auto: ${autoLine}` : `auto: ${autoLine}`}
        {resetError && <span className="text-red-300"> · not reset: {resetError}</span>}
      </div>
    </div>
  );
}

function LevelsDraft({ row, editable, patch }: { row: SipRow; editable: boolean; patch: (p: SipPatch) => Promise<string> }) {
  const d = useFieldDraft({
    value: levelsToText(row.levels ?? row.levels_auto),
    stamp: row.updated_at,
    save: (t) => patch({ levels: textToLevels(t) }),
    delay: 1500,
  });
  const parts = d.text.split('|');
  const setPart = (i: number, v: string) => {
    const next = LEVEL_KEYS.map((_, j) => (j === i ? v.replace(/\|/g, '') : parts[j] ?? ''));
    d.setText(next.join('|'));
  };
  return (
    <span className="flex items-start gap-3 flex-wrap">
      {LEVEL_KEYS.map((k, i) => (
        <label key={k} className="flex items-center gap-1.5">
          <span className="text-xs font-mono text-gray-500">{LEVEL_LABEL[k]}</span>
          <input
            value={parts[i] ?? ''}
            onChange={(e) => setPart(i, e.target.value)}
            onFocus={d.onFocus}
            onBlur={d.onBlur}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void d.flush(); } }}
            inputMode="decimal"
            disabled={!editable}
            className={`${FIELD_SM} py-1.5 w-24 font-mono ${d.error ? 'border-red-700' : ''}`}
          />
        </label>
      ))}
      <FieldStatus state={d.state} error={d.error} />
    </span>
  );
}

function Resembles({ row, editable, setups, entries, click, save }: {
  row: SipRow;
  editable: boolean;
  setups: PlaybookSetup[];
  entries: PlaybookEntrySummary[];
  click: (p: SipPatch) => void;
  save: (t: string) => Promise<string>;
}) {
  const value = row.setup_id != null ? `s:${row.setup_id}` : row.playbook_entry_uid ? `e:${row.playbook_entry_uid}` : '';
  const options = useMemo(() => {
    const o = [
      ...setups.map((s) => ({ value: `s:${s.id}`, label: `Setup: ${s.name}` })),
      ...entries.map((e) => ({ value: `e:${e.uid}`, label: `Entry: ${e.title}${e.session_date ? ` (${e.session_date})` : ''}` })),
    ];
    if (value && !o.some((x) => x.value === value)) {
      o.push({
        value,
        label: row.setup_id != null ? `Setup: ${row.setup_name ?? `#${row.setup_id}`}` : row.playbook_entry_title ? `Entry: ${row.playbook_entry_title}` : 'An entry since deleted',
      });
    }
    return o;
  }, [setups, entries, value, row.setup_id, row.setup_name, row.playbook_entry_title]);
  const lists = setups.length > 0 || entries.length > 0;

  return (
    <span className="flex items-start gap-2 flex-wrap flex-1">
      {(lists || value) && (
        <select
          value={value}
          disabled={!editable}
          onChange={(e) => {
            const v = e.target.value;
            click(v.startsWith('s:') ? { setup_id: Number(v.slice(2)), playbook_entry_uid: null }
              : v.startsWith('e:') ? { playbook_entry_uid: v.slice(2), setup_id: null }
                : { setup_id: null, playbook_entry_uid: null });
          }}
          className={`${FIELD_SM} py-1.5 max-w-[22rem]`}
        >
          <option value="">— none —</option>
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      )}
      {(!lists || row.resembles_text) && (
        <DraftInput
          value={row.resembles_text}
          stamp={row.updated_at}
          save={save}
          disabled={!editable}
          placeholder={lists ? 'or in words' : 'what it resembles, in words (no setups or entries yet)'}
          maxLength={200}
          wrapClassName="flex-1 min-w-[14rem]"
          className="w-full"
        />
      )}
    </span>
  );
}

function SuggestedRow({ row, editable, busy, onAccept, onDismiss }: { row: SipRow; editable: boolean; busy: boolean; onAccept: () => void; onDismiss: () => void }) {
  const link = useLinkedSymbol();
  const plan = [
    row.entry_plan,
    row.stop != null ? `stop ${fmtPrice(row.stop)}` : null,
    row.targets.length ? `target${row.targets.length > 1 ? 's' : ''} ${row.targets.map(fmtPrice).join(' / ')}` : null,
  ].filter(Boolean).join(' · ');
  // Only what the reasons add to the catalyst line (format.ts suggestionReasons): the chip names the source.
  const reasons = suggestionReasons(row);
  return (
    <div className="rounded border border-gray-800 bg-gray-950/30 px-3 py-2 flex items-start gap-3 flex-wrap">
      <button
        type="button"
        onClick={() => link.publish(row.ticker, 'checklist')}
        className="text-lg font-mono text-gray-100 hover:text-sky-300 w-20 text-left"
        title="Send symbol to link group"
      >
        {row.ticker}
      </button>
      <div className="flex-1 min-w-[16rem] space-y-0.5 text-sm">
        <div className="flex items-center gap-2 flex-wrap font-mono">
          {/* The badge's width is kept when there is none, so every row's gap / RVOL starts in one column. */}
          <span className="w-[4.5rem] shrink-0">
            {row.direction && (
              <span className={`inline-block text-xs uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                row.direction === 'long' ? 'border-emerald-600/50 text-emerald-300' : row.direction === 'short' ? 'border-red-600/50 text-red-300' : 'border-gray-600 text-gray-300'
              }`}>{row.direction}</span>
            )}
          </span>
          <GapRvol row={row} />
          {/* The catalyst type after RVOL, unless the source chip already says it ('flow' beside a flow chip). */}
          {row.catalyst_kind && row.catalyst_kind !== (SOURCE_WORD[row.source] ?? row.source).toLowerCase() && (
            <span className="text-xs text-gray-500">· {row.catalyst_kind}</span>
          )}
          <SourceChip row={row} />
        </div>
        {row.catalyst && <div className="text-gray-300">{row.catalyst}</div>}
        {reasons.map((s, i) => (
          <div key={i} className="text-gray-400">
            {s.source && <span className="text-gray-500">{s.source}: </span>}{s.text}
          </div>
        ))}
        {plan && <div className="font-mono text-gray-400">plan: {plan}</div>}
      </div>
      {editable && (
        <span className="flex items-center gap-2">
          <button type="button" onClick={onAccept} disabled={busy} className={BTN_P}>Accept</button>
          <button type="button" onClick={onDismiss} disabled={busy} className={BTN_N}>Dismiss</button>
        </span>
      )}
    </div>
  );
}
