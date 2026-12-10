/**
 * The checklist's templates and settings (SPEC §2.3): items are data. A local
 * copy per kind is edited (reorder within a section, enable / disable, label,
 * help, choices, add, delete) and saved whole with PUT; the server refuses
 * (409, `item_keys`) a delete or a change of type, input or choices on an
 * item that already has answers, so those are offered as "disable" here.
 * When a save is refused anyway (answers arrived after the editor loaded),
 * the template is read again and the refused items come back, marked, with
 * the trader's other edits kept (templateEdit.ts afterRefusal).
 * The regime item's choices are fixed (the Playbook's regime filter reads
 * them). Below, the checklist's settings through the shared PUT /api/settings.
 */
import { useEffect, useMemo, useState } from 'react';
import type { Settings } from '../../../types';
import { navigateTo } from '../../../lib/handoff';
import { BTN_N, BTN_P, CARD, ErrorLine, FIELD_SM, NoteLine, SMALL_LABEL } from '../../playbook/ui';
import * as api from './api';
import { sectionTitle, settingFieldText, settingsErrorAfterEdit, settingsErrorText } from './format';
import { afterRefusal, markUsed, problemOf, refusedNames, toEdit, toInput, type EditItem } from './templateEdit';
import {
  REGIME_ITEM_KEY, SECTIONS, SECTION_TITLES,
  type ChecklistKind, type ChecklistSection, type InputKind, type ItemType, type SourceInfo, type TemplateView,
} from './types';

const ADD_KINDS: { id: string; label: string; item_type: ItemType; input_kind: InputKind }[] = [
  { id: 'manual-text', label: 'Yours: text', item_type: 'manual', input_kind: 'text' },
  { id: 'manual-choice', label: 'Yours: a choice', item_type: 'manual', input_kind: 'choice' },
  { id: 'manual-number', label: 'Yours: a number', item_type: 'manual', input_kind: 'number' },
  { id: 'manual-none', label: 'Yours: check only', item_type: 'manual', input_kind: 'none' },
  { id: 'auto', label: 'A reading', item_type: 'auto', input_kind: 'none' },
  { id: 'hybrid-text', label: 'A reading + your text', item_type: 'hybrid', input_kind: 'text' },
];

const TYPE_WORD: Record<ItemType, string> = { auto: 'reading', manual: 'yours', hybrid: 'reading + yours' };
const INPUT_WORD: Record<InputKind, string> = { none: 'check only', text: 'text', choice: 'choice', number: 'number' };

export default function TemplateEditor({ initialKind, onClose }: { initialKind: ChecklistKind; onClose: () => void }) {
  const [kind, setKind] = useState<ChecklistKind>(initialKind);
  const [view, setView] = useState<TemplateView | null>(null);
  const [items, setItems] = useState<EditItem[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newSeq, setNewSeq] = useState(1);
  /** Items the last save was refused over (409): marked until the next save. */
  const [refused, setRefused] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    setView(null);
    setLoadError(null);
    setRefused(new Set());
    api.getTemplate(kind)
      .then((v) => { if (!cancelled) { setView(v); setItems(toEdit(v)); } })
      .catch((e) => { if (!cancelled) setLoadError(api.errorText(e)); });
    return () => { cancelled = true; };
  }, [kind]);

  const dirty = useMemo(
    () => view != null && JSON.stringify(toInput(items)) !== JSON.stringify(toInput(toEdit(view))),
    [items, view],
  );

  const leave = (then: () => void) => {
    if (dirty && !window.confirm('Leave without saving the template changes?')) return;
    then();
  };

  const update = (id: string, p: Partial<EditItem>) => setItems((all) => all.map((i) => (i.id === id ? { ...i, ...p } : i)));
  const remove = (id: string) => setItems((all) => all.filter((i) => i.id !== id));
  const move = (id: string, dir: -1 | 1) => setItems((all) => {
    const item = all.find((i) => i.id === id);
    if (!item) return all;
    const same = all.filter((i) => i.section === item.section);
    const j = same.indexOf(item) + dir;
    if (j < 0 || j >= same.length) return all;
    const other = same[j];
    return all.map((i) => (i.id === item.id ? other : i.id === other.id ? item : i));
  });
  /** A new section: the item goes to its end. */
  const moveTo = (id: string, section: ChecklistSection) => setItems((all) => {
    const item = all.find((i) => i.id === id);
    if (!item || item.section === section) return all;
    return [...all.filter((i) => i.id !== id), { ...item, section }];
  });
  const add = (section: ChecklistSection, label: string, k: (typeof ADD_KINDS)[number], source: string | null) => {
    const id = `new-${newSeq}`;
    setNewSeq((n) => n + 1);
    setItems((all) => [...all, {
      id, section, label, help: '', item_type: k.item_type, source_key: k.item_type === 'manual' ? null : source,
      input_kind: k.input_kind, fixedOptions: [], optionsText: '', enabled: true, used: false, origin: 'new',
    }]);
  };

  /**
   * A 409: items got answers since the editor loaded (another window, or a
   * session made meanwhile). The template is read again so every "has
   * answers" mark is current, the refused items come back as the server has
   * them (deleted ones restored, a changed type or input put back), marked,
   * each offering "disable instead", and every other edit stays.
   */
  const refusedSave = async (base: TemplateView, message: string, keys: string[]) => {
    const names = refusedNames(keys, base, items).map((n) => `"${n}"`).join(', ');
    const deleted = keys.some((k) => !items.some((i) => i.item_key === k));
    let fresh: TemplateView;
    let stale = '';
    try {
      fresh = await api.getTemplate(kind);
    } catch (re) {
      fresh = markUsed(base, keys);
      stale = ` The template didn't reload (${api.errorText(re)}), so other items' "has answers" marks may be out of date.`;
    }
    setItems((cur) => afterRefusal(cur, base, fresh, keys));
    setView(fresh);
    setRefused(new Set(keys));
    const fix = deleted
      ? 'They are back in the list, marked: use "disable instead" on each'
      : 'Their type, input and choices are back as saved, marked: disable them and add a new item instead';
    setError(`Not saved: ${message}: ${names}. ${fix}, then save again. Your other changes are kept.${stale}`);
  };

  const save = async () => {
    const problem = problemOf(items);
    if (problem) { setError(problem); return; }
    if (!view) return;
    setSaving(true);
    setError(null);
    setNote(null);
    try {
      const v = await api.saveTemplate(kind, toInput(items));
      setView(v);
      setItems(toEdit(v));
      setRefused(new Set());
      setNote(`Saved: the ${kind} template is at version ${v.version}. Today's open session picks up new items on its next read.`);
    } catch (e) {
      const keys = e instanceof api.ApiError && e.status === 409 && Array.isArray(e.body.item_keys)
        ? e.body.item_keys.filter((k): k is string => typeof k === 'string')
        : [];
      if (e instanceof api.ApiError && keys.length) await refusedSave(view, e.message, keys);
      else setError(`Not saved: ${api.errorText(e)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={() => leave(onClose)} className={BTN_N}>← Back to the checklist</button>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {(['daily', 'weekly'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => { if (k !== kind) leave(() => setKind(k)); }}
              className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider transition-colors ${kind === k ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}
            >
              {k} template
            </button>
          ))}
        </div>
        {view && <span className="text-sm font-mono text-gray-500">version {view.version}</span>}
        <span className="ml-auto flex items-center gap-3">
          {dirty && <span className="text-sm font-mono text-amber-300">unsaved changes</span>}
          <button type="button" onClick={() => void save()} disabled={!dirty || saving} className={BTN_P}>{saving ? 'Saving…' : 'Save template'}</button>
        </span>
      </div>
      <ErrorLine error={loadError ? `Template not loaded: ${loadError}` : null} />
      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <NoteLine note={note} onDismiss={() => setNote(null)} />
      <div className="text-sm text-gray-500">
        Items with answers (the padlock) can be relabelled, moved and disabled, not deleted; their type, input and choices stay (add choices freely).
        Past sessions show the current label, so fix typos freely but don't repurpose an item: add a new one.
      </div>

      {view && SECTIONS.map((sec) => {
        const list = items.filter((i) => i.section === sec);
        return (
          <section key={sec} className={`${CARD} p-4 space-y-2`}>
            <div className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">{sec} · {sectionTitle(kind, sec, SECTION_TITLES[sec])}</div>
            {sec === 'D' && <div className="text-sm text-gray-500">Stocks in Play always shows here (daily sessions).</div>}
            {sec === 'G' && <div className="text-sm text-gray-500">The bias, conviction, game plan and AI suggestion always show here.</div>}
            {sec === 'H' && <div className="text-sm text-gray-500">The post-close review always shows here; items here stay editable after the lock.</div>}
            {list.map((i, n) => (
              <ItemEditor
                key={i.id}
                item={i}
                kind={kind}
                refused={i.item_key != null && refused.has(i.item_key)}
                first={n === 0}
                last={n === list.length - 1}
                sources={view.sources}
                onChange={(p) => update(i.id, p)}
                onMove={(d) => move(i.id, d)}
                onSection={(s) => moveTo(i.id, s)}
                onDelete={() => remove(i.id)}
              />
            ))}
            <AddItem section={sec} sources={view.sources} onAdd={(label, k, src) => add(sec, label, k, src)} />
          </section>
        );
      })}

      <ChecklistSettings />
    </div>
  );
}

/** A small padlock: the item can be disabled, not deleted (why in the tooltip). */
function LockMark({ title }: { title: string }) {
  return (
    <span title={title} aria-label={title} className="text-gray-500 cursor-help inline-flex">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="3" y="7" width="10" height="7" rx="1.5" />
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
      </svg>
    </span>
  );
}

function ItemEditor({ item, kind, refused, first, last, sources, onChange, onMove, onSection, onDelete }: {
  item: EditItem;
  kind: ChecklistKind;
  /** The last save was refused over it (it has answers). */
  refused: boolean;
  first: boolean;
  last: boolean;
  sources: SourceInfo[];
  onChange: (p: Partial<EditItem>) => void;
  onMove: (d: -1 | 1) => void;
  onSection: (s: ChecklistSection) => void;
  onDelete: () => void;
}) {
  const regime = item.item_key === REGIME_ITEM_KEY;
  const fixedShape = item.used || regime;
  const source = sources.find((s) => s.key === item.source_key);
  return (
    <div className={`rounded border px-3 py-2.5 space-y-2 ${refused ? 'border-amber-500/70 bg-amber-950/20' : item.enabled ? 'border-gray-800' : 'border-gray-800/60 opacity-60'}`}>
      {refused && (
        <div className="text-sm font-mono text-amber-200">
          {item.enabled
            ? 'Refused: it has answers, so it stays as saved (no delete, no new type or input). Disable it instead; add a new item for something else.'
            : 'Disabled: its answers stay on their sessions. Save the template to keep this.'}
        </div>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="flex flex-col">
          <button type="button" onClick={() => onMove(-1)} disabled={first} className="text-gray-500 hover:text-gray-200 disabled:opacity-30 leading-none" title="Up">▲</button>
          <button type="button" onClick={() => onMove(1)} disabled={last} className="text-gray-500 hover:text-gray-200 disabled:opacity-30 leading-none" title="Down">▼</button>
        </span>
        <input
          value={item.label}
          onChange={(e) => onChange({ label: e.target.value })}
          maxLength={120}
          className={`${FIELD_SM} py-1.5 flex-1 min-w-[16rem]`}
          placeholder="label"
        />
        <select
          value={item.section}
          disabled={regime}
          onChange={(e) => onSection(e.target.value as ChecklistSection)}
          className={`${FIELD_SM} py-1.5 w-64 shrink-0`}
          title={regime ? 'The regime item stays in Big Picture' : 'Section'}
        >
          {SECTIONS.map((s) => <option key={s} value={s}>{s} · {sectionTitle(kind, s, SECTION_TITLES[s])}</option>)}
        </select>
        {/* Fixed width, so the label and section boxes line up whatever the row offers. */}
        <span className="w-52 shrink-0 flex items-center justify-end gap-3 text-sm font-mono">
          <label className="flex items-center gap-1.5 text-gray-300">
            <input type="checkbox" checked={item.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} className="accent-emerald-500" />
            enabled
          </label>
          {item.used || regime ? (
            // The checkbox disables it; a refused row also gets the button its message names.
            refused && item.enabled ? (
              <button type="button" onClick={() => onChange({ enabled: false })} className="text-amber-300 hover:text-amber-200">disable instead</button>
            ) : (
              <LockMark title={item.used ? 'Has answers: it can be disabled (untick enabled), not deleted' : 'The regime item: it can be disabled, not deleted'} />
            )
          ) : (
            <button type="button" onClick={onDelete} className="text-red-300 hover:text-red-200">delete</button>
          )}
        </span>
      </div>
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <span className="text-xs font-mono text-gray-500 w-14">help</span>
        <input
          value={item.help}
          onChange={(e) => onChange({ help: e.target.value })}
          maxLength={500}
          className={`${FIELD_SM} py-1 flex-1 min-w-[16rem] text-sm`}
          placeholder="a line under the label (optional)"
        />
      </div>
      <div className="flex items-center gap-3 flex-wrap text-sm font-mono text-gray-400">
        <span>{TYPE_WORD[item.item_type]}</span>
        {item.item_type !== 'manual' && (
          fixedShape ? (
            <span className="text-gray-300" title={source?.description}>{source?.label ?? item.source_key}</span>
          ) : (
            <select value={item.source_key ?? ''} onChange={(e) => onChange({ source_key: e.target.value || null })} className={`${FIELD_SM} py-1`}>
              <option value="">reading…</option>
              {sortedSources(sources, item.section).map((s) => <option key={s.key} value={s.key} title={s.description}>{s.label}</option>)}
            </select>
          )
        )}
        {item.item_type !== 'auto' && (
          fixedShape ? <span>input: {INPUT_WORD[item.input_kind]}</span> : (
            <select value={item.input_kind} onChange={(e) => onChange({ input_kind: e.target.value as InputKind })} className={`${FIELD_SM} py-1`}>
              {(['text', 'choice', 'number', 'none'] as const).map((k) => <option key={k} value={k}>input: {INPUT_WORD[k]}</option>)}
            </select>
          )
        )}
      </div>
      {item.input_kind === 'choice' && item.item_type !== 'auto' && (
        <div className="flex items-center gap-2 flex-wrap text-sm">
          <span className="text-xs font-mono text-gray-500 w-14">choices</span>
          {item.fixedOptions.map((o) => <span key={o} className="px-2 py-0.5 rounded border border-gray-700 font-mono text-gray-300">{o}</span>)}
          {regime ? (
            <span className="text-xs text-gray-500">fixed: the Playbook's regime filter reads them</span>
          ) : (
            <input
              value={item.optionsText}
              onChange={(e) => onChange({ optionsText: e.target.value })}
              className={`${FIELD_SM} py-1 flex-1 min-w-[14rem] text-sm`}
              placeholder={item.used ? 'add choices, comma-separated' : 'choices, comma-separated (2–12)'}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** The sources meant for this section first. */
function sortedSources(sources: SourceInfo[], section: ChecklistSection): SourceInfo[] {
  return [...sources].sort((a, b) => Number(!a.sections.includes(section)) - Number(!b.sections.includes(section)) || a.label.localeCompare(b.label));
}

function AddItem({ section, sources, onAdd }: {
  section: ChecklistSection;
  sources: SourceInfo[];
  onAdd: (label: string, k: (typeof ADD_KINDS)[number], source: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [kindId, setKindId] = useState(ADD_KINDS[0].id);
  const [source, setSource] = useState('');
  const k = ADD_KINDS.find((x) => x.id === kindId) ?? ADD_KINDS[0];
  const needsSource = k.item_type !== 'manual';
  if (!open) return <button type="button" onClick={() => setOpen(true)} className="text-sm font-mono text-gray-400 hover:text-gray-200">+ add an item</button>;
  const ok = label.trim() !== '' && (!needsSource || source !== '');
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} placeholder="label" autoFocus className={`${FIELD_SM} py-1.5 flex-1 min-w-[14rem]`} />
      <select value={kindId} onChange={(e) => setKindId(e.target.value)} className={`${FIELD_SM} py-1.5`}>
        {ADD_KINDS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
      </select>
      {needsSource && (
        <select value={source} onChange={(e) => setSource(e.target.value)} className={`${FIELD_SM} py-1.5`}>
          <option value="">reading…</option>
          {sortedSources(sources, section).map((s) => <option key={s.key} value={s.key} title={s.description}>{s.label}</option>)}
        </select>
      )}
      <button
        type="button"
        disabled={!ok}
        onClick={() => { onAdd(label.trim(), k, needsSource ? source : null); setLabel(''); setSource(''); setOpen(false); }}
        className={BTN_N}
      >
        Add
      </button>
      <button type="button" onClick={() => setOpen(false)} className={BTN_N}>Cancel</button>
    </div>
  );
}

// ── Settings ──

/** `dollars`: shown as $15,000 (the $ before the box, thousands separated). */
const SETTING_FIELDS: { key: keyof Settings; label: string; unit: string; hint: string; dollars?: boolean; nullable?: boolean; bool?: boolean }[] = [
  { key: 'dailyLossCap', label: 'Max daily loss (the daily stop)', unit: 'a day', dollars: true, hint: 'The same daily stop as Risk → Limits: phone alerts at 75% and at the stop. Blank = off.', nullable: true },
  { key: 'riskUnitUsd', label: 'One R', unit: '', dollars: true, hint: 'Shows the daily stop in R ($15,000 is 7.5R at $2,000). Blank = R shows —.', nullable: true },
  { key: 'maxTradesPerDay', label: 'Max trades a day', unit: 'trades', hint: 'Playbook trades opened in a session (futures by Globex session); one alert when you pass it. Blank = off.', nullable: true },
  { key: 'givebackPct', label: 'Giveback rule', unit: '% of realized peak', hint: "Stop trading after giving back this share of the day's peak realized P&L: closed trades only, open positions' marks don't count (a critical alert, to the phone). Blank = off.", nullable: true },
  { key: 'givebackMinPeak', label: 'Giveback arms at', unit: 'realized peak', dollars: true, hint: "The rule watches only once the day's realized P&L has peaked at this or more." },
  { key: 'aListMax', label: 'A-list size', unit: 'names', hint: 'More A-list names than this shows a soft warning; nothing is refused.' },
  { key: 'nearStopPct', label: 'Near a stop or target', unit: '%', hint: 'Portfolio (E) lists positions within this distance of a stop or target.' },
  { key: 'checklistAutoAiBias', label: 'Suggest a bias at 9:25', unit: 'on/off', hint: 'Ask Claude for a suggested bias after the 9:25 refresh (about $0.02 a day, under the JACK AI caps).', bool: true },
];

const SETTING_LABELS: Record<string, string> = Object.fromEntries(SETTING_FIELDS.map((f) => [f.key, f.label]));
const asText = (f: (typeof SETTING_FIELDS)[number], v: unknown) => settingFieldText(v, !!f.dollars);

function ChecklistSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  /** A refused save, and the field it named (outlined) until that field is typed in or the next save. */
  const [refusal, setRefusal] = useState<{ text: string; key: string | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const adopt = (s: Settings) => {
    setSettings(s);
    const d: Record<string, string> = {};
    for (const f of SETTING_FIELDS) d[f.key] = asText(f, s[f.key]);
    setDraft(d);
  };

  useEffect(() => {
    api.getSettings().then(adopt).catch((e) => setLoadError(api.errorText(e)));
  }, []);

  const changed = settings ? SETTING_FIELDS.filter((f) => asText(f, settings[f.key]) !== (draft[f.key] ?? '')) : [];

  // Typing in the outlined field (back to its saved value, say) takes its refusal away with the outline.
  const edit = (key: string, value: string) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setRefusal((r) => settingsErrorAfterEdit(r, key));
  };

  const save = async () => {
    setSaving(true);
    setRefusal(null);
    setNote(null);
    // The field being read, so a refusal here outlines it as one from the server does.
    let at: string | null = null;
    try {
      const patch: Record<string, unknown> = {};
      for (const f of changed) {
        at = f.key;
        const raw = (draft[f.key] ?? '').trim();
        if (f.bool) { patch[f.key] = raw === 'true'; continue; }
        if (raw === '') {
          if (!f.nullable) throw new Error(`${f.label} can't be blank`);
          patch[f.key] = null;
          continue;
        }
        const n = Number(raw.replace(/[$,%\s]/g, ''));
        if (!Number.isFinite(n)) throw new Error(`${f.label} must be a number`);
        patch[f.key] = n;
      }
      at = null;
      adopt(await api.saveSettings(patch as Partial<Settings>));
      setNote('Settings saved.');
    } catch (e) {
      // The server names a setting by its key ('givebackPct must be …'): shown with the row's label.
      const r = settingsErrorText(api.errorText(e), SETTING_LABELS);
      setRefusal({ text: r.text, key: r.key ?? at });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className={`${CARD} p-4 space-y-3`}>
      <div className="flex items-center gap-3 flex-wrap">
        <div className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Checklist settings</div>
        <button type="button" onClick={() => navigateTo('jack')} className="text-sm text-sky-300 hover:underline">
          Theme baskets are JACK themes: JACK → Factor baskets
        </button>
      </div>
      <ErrorLine error={loadError ? `Settings not loaded: ${loadError}` : null} />
      {settings && (
        <div className="divide-y divide-gray-800 border border-gray-800 rounded">
          {SETTING_FIELDS.map((f) => (
            <div key={f.key} className="flex items-center gap-3 px-3 py-2">
              <div className="flex-1">
                <div className="text-sm text-gray-200">{f.label}</div>
                <div className="text-xs text-gray-500">{f.hint}</div>
              </div>
              <span className="w-3 text-sm font-mono text-gray-400 text-right">{f.dollars ? '$' : ''}</span>
              {f.bool ? (
                <span className="w-28 flex justify-end">
                  {/* A dark native box: the default one is white on this page. */}
                  <input
                    type="checkbox"
                    checked={draft[f.key] === 'true'}
                    onChange={(e) => edit(f.key, String(e.target.checked))}
                    className="w-4 h-4 accent-emerald-500 [color-scheme:dark]"
                  />
                </span>
              ) : (
                <input
                  value={draft[f.key] ?? ''}
                  onChange={(e) => edit(f.key, e.target.value)}
                  placeholder={f.nullable ? 'off' : ''}
                  inputMode="decimal"
                  aria-invalid={refusal?.key === f.key}
                  className={`w-28 bg-gray-800 border rounded px-2 py-1 text-sm font-mono text-gray-100 text-right ${refusal?.key === f.key ? 'border-red-500' : 'border-gray-700'}`}
                />
              )}
              <div className="w-20 text-xs text-gray-500 font-mono">{f.unit}</div>
            </div>
          ))}
          <div className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="text-sm font-mono">
              {refusal ? <span className="text-red-300">{refusal.text}</span> : note ? <span className="text-emerald-300">{note}</span> : null}
            </span>
            <button type="button" onClick={() => void save()} disabled={!changed.length || saving} className={BTN_N}>
              {saving ? 'Saving…' : 'Save settings'}
            </button>
          </div>
        </div>
      )}
      <div className="text-xs text-gray-500">
        The giveback and max-trades alerts go to the phone with the other discipline alerts. Nothing here can stop an order.
      </div>
    </section>
  );
}
