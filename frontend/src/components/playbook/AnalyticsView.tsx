/**
 * Playbook → Analytics (SPEC §3.5, Phase 5): the setups ranked by expectancy
 * × trades per month over one window every setup shares, and the setup
 * page's five breakdowns over the whole Playbook (reviewed trades, or the
 * trades under a setup), each bucket opening the trades in it. Phase 4's
 * honesty stays on screen: the ± is two standard errors, under 30 trades is
 * a small sample, the R coverage and the basis show, a row carried by one
 * trade says so, and grade is shown, never ranked. Context, not a test: the
 * trader's own few trades with no control. Computed on read (GET
 * /api/playbook/analytics/*); nothing here writes or touches an order.
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  BREAKDOWN_SCOPES, RANK_DEFAULT_WINDOW, RANK_SMALL_SAMPLE, RANK_WINDOWS,
  type BookObservation, type BreakdownScope, type BreakdownsResponse, type RankBasis, type RankRow, type RankWindow, type RankingResponse,
} from './analyticsTypes';
import { getBreakdowns, getRanking } from './api';
import {
  BASIS_LABEL, SCOPE_LABEL, WINDOW_LABEL, WINDOW_TITLE, bestShareChip, bucketKeyOf, expText, obsDatesText, overlapAbove, perMonthText, rangeProblem,
  scoreText, spansZeroText, windowText, type BreakdownDim,
} from './analyticsText';
import { rCoverageText, signedR, signedWhole, winRateText } from './loopText';
import { BREAKDOWNS, BucketTable, Headline } from './SetupStats';
import DecayBadge from './DecayBadge';
import { BTN_N, CARD, Choice, ErrorLine, FIELD_SM, GradeBadge, SMALL_LABEL, fmtPnl } from './ui';
import { pnlColor } from '../../utils/colors';

interface Props {
  onOpenTrade: (key: string) => void;
  onOpenEntry: (uid: string) => void;
  onOpenSetup: (id: number) => void;
  onNewSetup: () => void;
}

const TITLE = 'text-base font-mono uppercase tracking-[0.2em] text-gray-100';
const CHIP = 'text-xs font-mono px-1.5 py-0.5 rounded border whitespace-nowrap';
const BASES: readonly RankBasis[] = ['r', 'usd'];

export default function AnalyticsView({ onOpenTrade, onOpenEntry, onOpenSetup, onNewSetup }: Props) {
  return (
    <div className="space-y-6">
      <Ranking onOpenSetup={onOpenSetup} onNewSetup={onNewSetup} />
      <Breakdowns onOpenTrade={onOpenTrade} onOpenEntry={onOpenEntry} />
    </div>
  );
}

// ── The ranking ──

function Ranking({ onOpenSetup, onNewSetup }: Pick<Props, 'onOpenSetup' | 'onNewSetup'>) {
  const [win, setWin] = useState<RankWindow>(RANK_DEFAULT_WINDOW);
  const [basis, setBasis] = useState<RankBasis | ''>('');
  const [data, setData] = useState<RankingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    getRanking(basis ? { window: win, basis } : { window: win })
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setError((e as Error).message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [win, basis]);

  const header = (
    <div className="flex items-baseline gap-3 flex-wrap">
      <h3 className={TITLE}>Setups ranked</h3>
      <span className="text-sm text-gray-400">by expectancy × trades per month · context, not a test</span>
    </div>
  );

  const controls = (
    <div className="flex items-end gap-6 flex-wrap">
      <div className="space-y-1.5">
        <span className={`${SMALL_LABEL} block`}>Window</span>
        {/* A click on the selected window keeps it: there is always one. */}
        <Choice value={win} options={RANK_WINDOWS} labels={WINDOW_LABEL} onChange={(v) => { if (v) setWin(v); }} title={WINDOW_TITLE} releaseFocus />
      </div>
      <div className="space-y-1.5">
        <span className={`${SMALL_LABEL} block`}>Rank on</span>
        <Choice
          value={basis}
          options={BASES}
          labels={BASIS_LABEL}
          onChange={setBasis}
          title="Unset = the default: R when every setup with 5+ trades in the window has an R on 5 of them and on at least half, else $. Click the chosen one again to go back to the default."
          releaseFocus
        />
      </div>
      {data && (
        <div className="text-sm font-mono text-gray-400 pb-2.5">
          on {BASIS_LABEL[data.basis]}{data.basis_chosen ? ', as chosen' : ' (the default)'}
        </div>
      )}
      {loading && data && <div className="text-sm font-mono text-gray-500 pb-2.5">Loading…</div>}
    </div>
  );

  let body: ReactNode;
  if (error) body = <ErrorLine error={`Ranking not loaded: ${error}`} />;
  else if (!data) body = <div className="text-sm font-mono text-gray-500">Loading…</div>;
  else if (data.note) {
    body = (
      <div className="rounded border border-gray-800 bg-gray-950/40 px-4 py-4 space-y-3">
        <p className="text-base text-gray-400">{data.note}</p>
        <button type="button" onClick={onNewSetup} className={BTN_N}>+ New setup</button>
      </div>
    );
  } else body = <RankBody data={data} onOpenSetup={onOpenSetup} />;

  return (
    <section className={`${CARD} p-5 space-y-4`}>
      {header}
      {/* No active setup: the note alone (a window or a basis has nothing to change). */}
      {data && !data.note && controls}
      {body}
    </section>
  );
}

function RankBody({ data, onOpenSetup }: { data: RankingResponse; onOpenSetup: (id: number) => void }) {
  const overlaps = overlapAbove(data.ranked, data.basis);
  const groups: { key: string; title: string | null; rows: RankRow[] }[] = [
    { key: 'ranked', title: null, rows: data.ranked },
    { key: 'few', title: 'Too few to rank', rows: data.few },
    { key: 'retired', title: 'Retired (listed, not ranked)', rows: data.retired },
  ].filter((g) => g.rows.length > 0);
  const cols = 10;
  const th = 'px-3 py-2 font-normal';
  const basisCol = (b: RankBasis) => (data.basis === b ? 'text-gray-200' : '');
  return (
    <div className="space-y-3">
      <div className="space-y-1 text-sm">
        <div className="font-mono text-gray-300">{windowText(data.window)}</div>
        <div className="text-gray-400">{data.basis_note}</div>
        <details className="text-gray-500">
          <summary className="cursor-pointer select-none hover:text-gray-300 w-fit">How it's scored</summary>
          <p className="mt-1.5 max-w-[90ch] leading-relaxed">{data.method}</p>
        </details>
      </div>

      {groups.length > 0 && (
        <div className="border border-gray-800 rounded overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-900/80 border-b border-gray-800">
              <tr className="text-xs font-mono uppercase tracking-[0.12em] text-gray-400 whitespace-nowrap">
                <th className={`${th} text-right`}>#</th>
                <th className={th}>Setup</th>
                <th className={`${th} text-right`}>Trades</th>
                <th className={`${th} text-right`} title="Trades in the window × 21 / its sessions; under 21 sessions, the count and the sessions">Per month</th>
                <th className={`${th} text-right`}>Win %</th>
                <th className={`${th} text-right ${basisCol('r')}`} title="Mean R over the trades with an R, ± two standard errors; (k/n) = R on k of n">Exp R</th>
                <th className={`${th} text-right ${basisCol('usd')}`} title="Mean net per trade, ± two standard errors">Exp $</th>
                <th className={`${th} text-right text-gray-200`} title={`Expectancy (${BASIS_LABEL[data.basis]}) × trades per month, ± two standard errors × trades per month`}>Score</th>
                <th className={`${th} text-right`}>Net</th>
                <th className={th}>Decay</th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g.key} className="font-mono">
                {g.title && (
                  <tr className="bg-gray-900/50 border-y border-gray-800">
                    <td colSpan={cols} className="px-3 py-1.5 text-xs uppercase tracking-[0.15em] text-gray-500">{g.title}</td>
                  </tr>
                )}
                {g.rows.map((r, i) => (
                  <RankTr key={r.setup_id} r={r} data={data} overlap={g.key === 'ranked' ? overlaps[i] ?? null : null} onOpenSetup={onOpenSetup} />
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}

      {data.idle.length > 0 && (
        <div className="text-sm text-gray-500">
          No closed trades in the window: {data.idle.map((s) => s.name).join(', ')}
        </div>
      )}
      <div className="text-xs text-gray-500">
        An order of your own past results, not a forecast or a recommendation.
        ± is two standard errors (a rough guide on few trades; fat tails make it optimistic): scores whose ranges overlap aren't told apart ("overlaps #k"), and a range that includes 0 doesn't tell a gain from a loss.
        Under {RANK_SMALL_SAMPLE} trades is a small sample. Grades never enter the score · {data.label}.
      </div>
    </div>
  );
}

function RankTr({ r, data, overlap, onOpenSetup }: { r: RankRow; data: RankingResponse; overlap: number | null; onOpenSetup: (id: number) => void }) {
  const basis = data.basis;
  const sessions = data.window.sessions;
  const score = basis === 'r' ? r.score_r : r.score_usd;
  const se = basis === 'r' ? r.se_r : r.se_usd;
  const best = bestShareChip(r, basis);
  const coverage = rCoverageText({ r_count: r.r_count, n: r.n });
  const ranked = r.rank != null;
  const zero = ranked ? spansZeroText(score, se, r.per_month) : null;
  return (
    <tr className={`border-b border-gray-800/60 last:border-0 ${ranked ? 'text-gray-200' : 'text-gray-400'}`}>
      <td className="px-3 py-2 text-right text-gray-400">{r.rank ?? ''}</td>
      <td className="px-3 py-2 font-sans min-w-[11rem] max-w-[18rem]">
        <span className="inline-flex items-center gap-x-2 gap-y-1 flex-wrap">
          <button
            type="button"
            onClick={() => onOpenSetup(r.setup_id)}
            className="text-left text-base text-gray-50 rounded hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            {r.name}
          </button>
          {r.small_sample && (
            <span className={`${CHIP} border-gray-600 text-gray-300`} title={`${r.n} trade${r.n === 1 ? '' : 's'} in the window, under ${RANK_SMALL_SAMPLE}`}>small sample</span>
          )}
          {best && (
            <span className="inline-block text-xs font-mono leading-snug px-1.5 py-0.5 rounded border border-amber-600/60 bg-amber-900/20 text-amber-200" title={best.title}>
              <span className="block whitespace-nowrap">{best.share}</span>
              <span className={`block whitespace-nowrap ${best.flips ? 'text-red-300' : 'text-amber-100/80'}`}>{best.without}</span>
            </span>
          )}
        </span>
      </td>
      <td className="px-3 py-2 text-right whitespace-nowrap">
        {r.n}
        {r.open > 0 && <span className="ml-1 text-xs text-gray-500" title="Open trades under the setup now (counted once closed)">+{r.open} open</span>}
      </td>
      <td className="px-3 py-2 text-right whitespace-nowrap">{perMonthText(r.per_month, r.n, sessions)}</td>
      <td className="px-3 py-2 text-right">{r.n > 0 ? winRateText(r.wins / r.n) : '—'}</td>
      <td
        className={`px-3 py-2 text-right ${r.expectancy_r != null ? pnlColor(r.expectancy_r) : 'text-gray-500'}`}
        title={`R on ${r.r_count} of ${r.n} (a trade has an R once it has a stop or a risk $)`}
      >
        <BandText text={expText(r.expectancy_r, r.se_r, 'r')} />
        {coverage && <span className="ml-1 text-xs text-gray-500 whitespace-nowrap">{coverage}</span>}
      </td>
      <td
        className={`px-3 py-2 text-right ${r.expectancy_usd != null ? pnlColor(r.expectancy_usd) : 'text-gray-500'}`}
        title={r.usd_count < r.n ? `a net on ${r.usd_count} of ${r.n}` : undefined}
      >
        <BandText text={expText(r.expectancy_usd, r.se_usd, 'usd')} />
      </td>
      <td className="px-3 py-2 text-right">
        {ranked ? (
          <>
            <span className={`font-semibold ${score != null ? pnlColor(score) : ''}`} title="Expectancy × trades per month, ± two standard errors · context, not a test">
              <BandText text={scoreText(score, se, r.per_month, basis, sessions)} />
            </span>
            {overlap != null && (
              <span className="block text-xs text-gray-500 whitespace-nowrap" title={`Its ± range overlaps #${overlap}'s: these numbers don't tell the two apart`}>overlaps #{overlap}</span>
            )}
            {zero && (
              <span className="block text-xs text-gray-500 whitespace-nowrap" title="Its ± range runs from below 0 to above it: these trades don't tell a gain from a loss">{zero}</span>
            )}
          </>
        ) : (
          <span className="text-xs text-gray-500">{r.reason}</span>
        )}
      </td>
      <td className={`px-3 py-2 text-right whitespace-nowrap ${r.usd_count ? pnlColor(r.net) : 'text-gray-500'}`} title={r.usd_count ? fmtPnl(r.net) : undefined}>
        {r.usd_count ? signedWhole(r.net) : '—'}
      </td>
      <td className="px-3 py-2"><DecayBadge decay={r.decay} /></td>
    </tr>
  );
}

/**
 * '+$4,562 ± $13,343' as two unbreakable parts, the value and its '± band': on a wide screen one line, and when the
 * ranking table is squeezed (1280 px) the band drops under the value instead of pushing Net and Decay off the box.
 */
function BandText({ text }: { text: string }) {
  const i = text.indexOf(' ± ');
  if (i < 0) return <span className="whitespace-nowrap">{text}</span>;
  return (
    <>
      <span className="whitespace-nowrap">{text.slice(0, i)}</span>{' '}
      <span className="whitespace-nowrap">{text.slice(i + 1)}</span>
    </>
  );
}

// ── The breakdowns ──

function Breakdowns({ onOpenTrade, onOpenEntry }: Pick<Props, 'onOpenTrade' | 'onOpenEntry'>) {
  const [scope, setScope] = useState<BreakdownScope>('reviewed');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState<BreakdownsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [picked, setPicked] = useState<{ dim: BreakdownDim; key: string } | null>(null);
  // A pair the server would refuse is said in the inputs' words, and not sent.
  const problem = rangeProblem(from, to);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    if (problem) {
      setLoading(false);
      return () => { cancelled = true; };
    }
    setLoading(true);
    getBreakdowns({ scope, ...(from ? { from } : {}), ...(to ? { to } : {}) })
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setError((e as Error).message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [scope, from, to, problem]);

  const header = (
    <div className="flex items-baseline gap-3 flex-wrap">
      <h3 className={TITLE}>Breakdowns</h3>
      <span className="text-sm text-gray-400">the setup page's five, over the whole Playbook · context, not a test</span>
    </div>
  );

  const controls = (
    <div className="space-y-2">
      <div className="flex items-end gap-6 flex-wrap">
        <div className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Trades</span>
          {/* A click on the selected scope keeps it. */}
          <Choice value={scope} options={BREAKDOWN_SCOPES} labels={SCOPE_LABEL} onChange={(v) => { if (v) setScope(v); }} releaseFocus />
        </div>
        <label className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Closed from</span>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={FIELD_SM} title="The close session (ET); empty = from the first" />
        </label>
        <label className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>to</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={FIELD_SM} title="The close session (ET); empty = through the latest" />
        </label>
        {(from || to) && (
          <button type="button" onClick={() => { setFrom(''); setTo(''); }} className={`${BTN_N} mb-1`}>all dates</button>
        )}
        {loading && data && <div className="text-sm font-mono text-gray-500 pb-2.5">Loading…</div>}
      </div>
      <div className="text-sm text-gray-500">{data?.scope === scope ? data.scope_text : ''}</div>
    </div>
  );

  let body: ReactNode;
  if (problem) body = <ErrorLine error={problem} />;
  else if (error) body = <ErrorLine error={`Breakdowns not loaded: ${error}`} />;
  else if (!data) body = <div className="text-sm font-mono text-gray-500">Loading…</div>;
  else if (data.note) body = <p className="text-base text-gray-400">{data.note}</p>;
  else body = <BreakdownBody data={data} picked={picked} setPicked={setPicked} onOpenTrade={onOpenTrade} onOpenEntry={onOpenEntry} />;

  return (
    <section className={`${CARD} p-5 space-y-4`}>
      {header}
      {controls}
      {body}
    </section>
  );
}

function BreakdownBody({ data, picked, setPicked, onOpenTrade, onOpenEntry }: {
  data: BreakdownsResponse;
  picked: { dim: BreakdownDim; key: string } | null;
  setPicked: (p: { dim: BreakdownDim; key: string } | null) => void;
  onOpenTrade: (key: string) => void;
  onOpenEntry: (uid: string) => void;
}) {
  const ranged = data.from != null || data.to != null;
  const bucket = picked ? (data.breakdowns[picked.dim] ?? []).find((b) => b.key === picked.key) ?? null : null;
  const list = picked ? data.observations.filter((o) => bucketKeyOf(o, picked.dim) === picked.key) : [];
  // The buckets (but grade) go by the entry session and the list by the close: a row entered on another session says so.
  const wide = list.some((o) => obsDatesText(o).spans);
  return (
    <div className="space-y-5">
      <Headline s={data.stats} open={data.open} excluded={data.excluded} />
      {ranged && data.open > 0 && (
        <div className="text-xs text-gray-500">+{data.open} open: they have no close yet, so the date range doesn't apply to them.</div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
        {BREAKDOWNS.map((b) => (
          <BucketTable
            key={b.key}
            title={b.title}
            caption={b.caption}
            buckets={data.breakdowns[b.key] ?? []}
            picked={picked?.dim === b.key ? picked.key : null}
            onPick={(key) => setPicked(picked?.dim === b.key && picked.key === key ? null : { dim: b.key, key })}
          />
        ))}
      </div>

      {picked && (
        <div className="space-y-2">
          <div className="flex items-center gap-3 flex-wrap">
            <span className={SMALL_LABEL}>Trades in {bucket?.label ?? picked.key} ({list.length})</span>
            <button type="button" onClick={() => setPicked(null)} className={BTN_N}>clear</button>
            <span className="text-xs text-gray-500">newest close first{wide ? ' · dated entry → close where they differ (the buckets go by the entry)' : ''} · click one to open it</span>
          </div>
          {list.length === 0 ? (
            <div className="text-sm text-gray-500">None in this scope{ranged ? ' and range' : ''}.</div>
          ) : (
            <div className="border border-gray-800 rounded divide-y divide-gray-800/70">
              {list.map((o) => <ObservationRow key={o.id} o={o} wide={wide} onOpenTrade={onOpenTrade} onOpenEntry={onOpenEntry} />)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ObservationRow({ o, wide, onOpenTrade, onOpenEntry }: {
  o: BookObservation;
  /** Some row in the list shows its entry session too: every row's date cell takes that width, so the columns line up. */
  wide: boolean;
  onOpenTrade: (key: string) => void;
  onOpenEntry: (uid: string) => void;
}) {
  const manual = o.source === 'manual';
  const open = manual ? (o.entry_uid ? () => onOpenEntry(o.entry_uid!) : null) : () => onOpenTrade(o.id);
  const dates = obsDatesText(o);
  return (
    <button
      type="button"
      onClick={open ?? undefined}
      disabled={!open}
      className="w-full text-left px-3 py-2 flex items-center gap-3 flex-wrap text-sm hover:bg-gray-800/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:cursor-default"
    >
      <span className={`font-mono text-gray-400 ${wide ? 'w-48' : 'w-20'} shrink-0 whitespace-nowrap`} title={dates.title}>{dates.text}</span>
      <span className="font-mono text-gray-100 min-w-[8rem]">{o.display ?? o.ticker ?? o.id}</span>
      <span className={o.setup_name ? 'text-gray-300' : 'text-gray-500'}>{o.setup_name ?? 'no setup'}</span>
      <GradeBadge grade={o.grade} />
      {manual && <span className={`${CHIP} border-gray-600 text-gray-300`} title="An unlinked entry's typed numbers">manual</span>}
      <span className={`ml-auto font-mono ${o.net != null ? pnlColor(o.net) : 'text-gray-500'}`} title={o.net != null ? fmtPnl(o.net) : undefined}>{signedWhole(o.net)}</span>
      <span className={`font-mono w-20 text-right ${o.r != null ? pnlColor(o.r) : 'text-gray-500'}`}>{signedR(o.r)}</span>
    </button>
  );
}
