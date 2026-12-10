/**
 * Playbook Phase 4: the `playbook-nightly` alert's title and body (contract
 * §4.6), built from the post-close run's step summaries. Pure: the nightly
 * passes what its steps returned and gets text back. Money is whole dollars,
 * R one decimal with its sign, times ET. A step that failed says so on its
 * line rather than dropping it, and a sync that may have missed a broker's
 * fills says so first. Context, not a test; nothing here places, changes or
 * cancels an order.
 */
import type { InboxStepSummary, PostCloseAuto, StatsStepSummary, SyncStepSummary } from './run-types';

export interface SummaryInput {
  session: string;
  /** session < etToday(the run's now) (§4.5). */
  caughtUp: boolean;
  sync: SyncStepSummary | null;       // null: that step failed
  syncError: string | null;
  inbox: InboxStepSummary | null;     // null: that step failed
  inboxError: string | null;
  stats: StatsStepSummary | null;     // null: that step failed
  postClose: PostCloseAuto | null;    // null: that step failed
  /** The post-close step's error when it failed (its lines say so). */
  postCloseError?: string | null;
}

const MAX_BODY = 900;
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const money = (n: number): string => {
  const r = Math.round(n);
  return (r < 0 ? '-' : '') + '$' + Math.abs(r).toLocaleString('en-US');
};
/** Whole dollars with a sign always: '+$4,601', '-$664', '+$0'. */
const signed = (n: number): string => (Math.round(n) < 0 ? money(n) : `+${money(n)}`);
/** '+0.7R', '-1.2R'. */
const signedR = (x: number): string => {
  const v = Math.round(x * 10) / 10;
  return `${v < 0 ? '-' : '+'}${Math.abs(v).toFixed(1)}R`;
};
/** 'Mon 11-23'. */
export const dayLabel = (ymd: string): string => `${DOW[new Date(`${ymd}T12:00:00Z`).getUTCDay()]} ${ymd.slice(5)}`;
/** '11:07 AM' ET (the discipline alerts' own format). */
const hm = (iso: string): string => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const cut = (s: string | null | undefined, n = 80): string => (s ?? 'unknown error').slice(0, n);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "nothing opened after" / "1 entry after it" / "3 entries after it". */
const after = (n: number): string => (n === 0 ? 'nothing opened after' : `${n} entr${n === 1 ? 'y' : 'ies'} after it`);

function stopText(p: PostCloseAuto): string {
  const m = p.max_loss;
  if (m.cap == null) return 'no daily stop set';
  if (m.hit_at) return `daily stop hit ${hm(m.hit_at)}, ${after(m.entries_after.length)}`;
  if (!m.measured) return 'daily stop not measured (no readings)';
  return 'daily stop not hit';
}

function givebackText(p: PostCloseAuto): string {
  const g = p.giveback;
  if (g.pct == null) return 'giveback off';
  if (g.hit_at) return `giveback hit ${hm(g.hit_at)}, ${after(g.entries_after.length)}`;
  if (!g.measured) return 'giveback not measured (no readings)';
  if (g.armed) return `giveback held (${Math.round(g.given_back_pct ?? 0)}% of ${g.pct}%)`;
  return `giveback not armed${g.peak != null ? ` (realized peak ${signed(g.peak)})` : ''}`;
}

function tradesText(p: PostCloseAuto): string {
  const t = p.max_trades;
  if (t.max == null) return `${plural(t.count, 'trade', 'trades')} (no limit)`;
  return `${t.count} of ${t.max} trades${t.count > t.max ? ' (over)' : ''}`;
}

/**
 * The A-list's share as a whole percent, rounded once from the two dollar
 * numbers (section H's shareText, frontend loopText.ts): the stored share is
 * already rounded to 0.1, and rounding that again read 14.496% (stored 14.5)
 * as 15% while section H read 14%. null when the server gives none (the
 * total isn't positive, or the A-list lost).
 */
function shareText(aList: number, others: number, stored: number | null): string | null {
  if (stored == null) return null;
  const total = aList + others;
  const pct = total > 0 ? (aList / total) * 100 : NaN;
  return `${Math.round(Number.isFinite(pct) ? pct : stored)}%`;
}

function aListText(p: PostCloseAuto): string {
  const a = p.a_list;
  if (a.note?.startsWith('no daily checklist')) return 'A-list: no daily checklist.';
  if (!a.names.length) return 'A-list: none on the checklist.';
  const pct = shareText(a.a_list_net, a.others_net, a.share_pct);
  const share = pct ? ` · ${pct} from the A-list` : '';
  const o = a.open;
  let openPart = '';
  if (o && o.a_list_trades + o.other_trades > 0) {
    openPart = ` · open today: A-list ${signed(o.a_list_net)} (${o.a_list_trades}) · others ${signed(o.others_net)} (${o.other_trades})${o.unknown > 0 ? ` (${o.unknown} not known)` : ''}`;
  } else if (o && o.unknown > 0) {
    // No open trade's part is known: no amounts (they would read as +$0).
    openPart = ` · open today: ${o.unknown} not known`;
  }
  return `A-list ${signed(a.a_list_net)} (${a.a_list_trades}) · others ${signed(a.others_net)} (${a.other_trades})${share}${openPart}.`;
}

function setupsLines(stats: StatsStepSummary | null): string[] {
  if (!stats) return ['Setups: stats failed.'];
  if (stats.setups === 0) return ['Setups: none yet.'];
  if (!stats.decay.length) return [`Setups: ${stats.setups}, no decay flags.`];
  return stats.decay.slice(0, 3).map((d) =>
    `Decay: "${d.name}" ${d.reason}${d.small_sample ? ' (small sample)' : ''}${d.basis === 'usd' ? ' ($ basis)' : ''}${d.new ? ' (new)' : ''}; context, not a test.`);
}

export function nightlySummaryText(i: SummaryInput): { title: string; body: string } {
  const incomplete = i.sync == null || i.sync.warnings.length > 0;
  const prefixes = `${i.caughtUp ? '(caught up) ' : ''}${incomplete ? '(fills incomplete) ' : ''}`;
  const day = dayLabel(i.session);
  const inbox = i.inbox;

  let title: string;
  if (!inbox) title = `${prefixes}Playbook ${day}: trades unavailable (inbox step failed)`;
  else {
    const trades = inbox.trades === 0 ? 'no trades' : plural(inbox.trades, 'trade', 'trades');
    const review = `${inbox.need_review} ${inbox.need_review === 1 ? 'needs' : 'need'} review`;
    // The R sum is over the trades that have one: "on 1/7" so it never reads as the day's R.
    const rPart = inbox.r_count > 0 && inbox.r_sum != null ? ` (${signedR(inbox.r_sum)} on ${inbox.r_count}/${inbox.closed})` : '';
    const decay = i.stats?.decay.length ? ` · "${i.stats.decay[0].name}" decay${i.stats.decay.length > 1 ? ` +${i.stats.decay.length - 1}` : ''}` : '';
    title = `${prefixes}Playbook ${day}: ${trades} · ${review} · net ${signed(inbox.net)}${rPart}${decay}`;
  }

  const head: string[] = [];
  if (incomplete) {
    head.push(`Fills: ${i.sync ? i.sync.warnings.join('; ') : `sync failed (${cut(i.syncError)}); counted from the fills stored before it`}.`);
  }
  if (inbox) {
    const x = inbox.exercised_left_out;
    head.push(`Closed ${inbox.closed}: net ${signed(inbox.net)}${x ? ` (${x} exercised left out)` : ''}; R on ${inbox.r_count} of ${inbox.closed}${inbox.r_count && inbox.r_sum != null ? ` (${signedR(inbox.r_sum)})` : ''}. Opened ${inbox.opened}.`);
    if (inbox.open > 0) {
      const shown = inbox.open_marks.slice(0, 3).map((m) => m.display);
      const more = inbox.open - shown.length;
      const which = shown.length ? ` (${shown.join(', ')}${more > 0 ? ` +${more}` : ''})` : '';
      head.push(`Open ${inbox.open}: ${inbox.open_unrealized != null ? `${signed(inbox.open_unrealized)} unrealized` : 'not marked'}${which}.`);
    }
  } else head.push(`Inbox: failed (${cut(i.inboxError)}).`);
  if (i.postClose) {
    head.push(`Rules: ${stopText(i.postClose)} · ${givebackText(i.postClose)} · ${tradesText(i.postClose)}.`);
    head.push(aListText(i.postClose));
  } else head.push(`Post-close: failed (${cut(i.postCloseError)}).`);
  const tail = inbox ? [`Inbox: ${inbox.inbox_total} to review (Playbook → Inbox).`] : [];

  // Over the limit: the setups lines go first, then the body is cut.
  let setups = setupsLines(i.stats);
  const join = () => [...head, ...setups, ...tail].join('\n');
  let body = join();
  while (body.length > MAX_BODY && setups.length) {
    setups = setups.slice(0, -1);
    body = join();
  }
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY - 1)}…`;
  return { title, body };
}
