/** Small trade pieces shared by the inbox, the trades table, the trade detail and linked entries. */
import type { ReactNode } from 'react';
import type { ReviewState, TradeFlag, TradeMark, TradeSummary, UnpairedClose } from './tradeTypes';
import { fmtPrice } from './tradeTypes';
import {
  EXERCISED_SUFFIX, EXERCISED_TITLE, FLAG_WORD, RISK_NOTE_WORD, UNPAIRED_WORD, avgText, holdText, isExercised, netPartsOf, qtyText, stateLabel,
} from './tradeText';
import { BTN_N, DirectionBadge, SMALL_LABEL, etStamp, fmtPnl, fmtR } from './ui';
import { signedWhole } from './loopText';
import { pnlColor } from '../../utils/colors';
import AccountTag from '../AccountTag';

/**
 * A linked entry's trade: the facts from the fills, "Open trade", and the
 * caller's own buttons (Unlink). A trade that is gone says so; the write-up stays.
 */
export function LinkedTradeFacts({ trade, missing, onOpenTrade, children }: {
  trade: TradeSummary | null;
  missing: boolean;
  onOpenTrade: (key: string) => void;
  children?: ReactNode;
}) {
  if (!trade) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-amber-200">
          {missing ? 'The linked trade is gone (a broker corrected a fill); the write-up is kept.' : 'No linked trade.'}
        </span>
        <span className="ml-auto flex items-center gap-2">{children}</span>
      </div>
    );
  }
  const hold = holdText(trade.hold_minutes);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-lg font-mono text-gray-50 break-all">{trade.display}</span>
        <AccountTag tag={trade.account_tag} />
        <DirectionBadge direction={trade.direction} />
        <span className="text-sm font-mono text-gray-400">{trade.timeframe}{trade.status === 'open' ? ' · open' : ''}</span>
        <FlagChips flags={trade.flags} />
        <span className="ml-auto flex items-center gap-2">
          <button type="button" onClick={() => onOpenTrade(trade.key)} className={BTN_N}>Open trade</button>
          {children}
        </span>
      </div>
      <div className="text-sm font-mono text-gray-400">{spanText(trade.opened_at, trade.closed_at)}{hold && ` · held ${hold}`}</div>
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        <Fact label="Qty"><span className="font-mono">{trade.qty_max != null ? qtyText(trade.qty_max) : `${trade.leg_count} legs`}</span></Fact>
        <Fact label="Avg in → out"><span className="font-mono">{avgText(trade)}</span></Fact>
        <Fact label="Net"><NetValue t={trade} /></Fact>
        <Fact label="R"><RValue t={trade} words /></Fact>
      </div>
    </div>
  );
}

/**
 * A trade's (or leg's) net: realized when closed; when open, the unrealized
 * P&L on the mark labelled "open" (netPartsOf), never a bare $0.00. Flag
 * 'exercised' → "+ exercise not counted" after it: never shown bare.
 */
export function NetValue({ t, className = '', whole = false }: {
  t: Pick<TradeSummary, 'net' | 'flags' | 'status'> & { mark?: TradeMark | null };
  className?: string;
  /** Whole dollars, the cents in the title (the setup page's tables). */
  whole?: boolean;
}) {
  const parts = netPartsOf(t);
  return (
    <span className={`font-mono ${className}`}>
      {parts.length === 0 && (
        <span className="text-gray-500" title="Open: nothing realized yet, and no mark here">—</span>
      )}
      {parts.map((p, i) => (
        <span key={p.label ?? 'net'} className={i > 0 ? 'ml-2' : undefined}>
          <span
            className={pnlColor(p.value)}
            title={[whole ? fmtPnl(p.value) : null, p.label === 'open' && t.mark ? `Unrealized on the open quantity, at the mark of ${etStamp(t.mark.at)}` : null]
              .filter(Boolean).join(' · ') || undefined}
          >
            {whole ? signedWhole(p.value) : fmtPnl(p.value)}
          </span>
          {p.label && <span className="ml-1 text-xs text-gray-500">{p.label}</span>}
        </span>
      ))}
      {isExercised(t) && <span title={EXERCISED_TITLE} className="ml-1 text-xs text-amber-300 whitespace-nowrap">{EXERCISED_SUFFIX}</span>}
    </span>
  );
}

/** R, or "—" with why; an open trade's R is provisional (on the mark). `words` spells the reason out beside it. */
export function RValue({ t, words = false }: { t: Pick<TradeSummary, 'r' | 'r_provisional' | 'risk_note'>; words?: boolean }) {
  const why = t.risk_note ? RISK_NOTE_WORD[t.risk_note] : null;
  if (t.r == null) {
    return (
      <span className="font-mono text-gray-500" title={why ?? undefined}>
        —{words && why && <span className="ml-2 text-sm font-sans text-amber-200/90">{why}</span>}
      </span>
    );
  }
  return (
    <span className={`font-mono ${pnlColor(t.r)}`} title={t.r_provisional ? 'Provisional: open, on the current mark' : undefined}>
      {t.r_provisional && '~'}{fmtR(t.r)}
      {t.r_provisional && <span className="ml-1 text-xs text-gray-500">open</span>}
    </span>
  );
}

export function FlagChips({ flags }: { flags: TradeFlag[] }) {
  if (!flags.length) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {flags.map((f) => (
        <span
          key={f}
          title={FLAG_WORD[f].title}
          className={`text-xs font-mono px-1.5 py-0.5 rounded border ${
            f === 'exercised' || f === 'expiry_unverified' ? 'border-amber-600/60 text-amber-200' : 'border-gray-700 text-gray-300'
          }`}
        >
          {FLAG_WORD[f].label}
        </span>
      ))}
    </span>
  );
}

const STATE_STYLE: Record<ReviewState, string> = {
  inbox: 'border-blue-500/50 text-blue-200',
  reviewed: 'border-emerald-600/50 text-emerald-200',
  promoted: 'border-violet-500/50 text-violet-200',
  dismissed: 'border-gray-700 text-gray-400',
  history: 'border-gray-700 text-gray-500',
  open: 'border-amber-600/50 text-amber-200',
};

/** `review` makes an unreviewed history trade with a grade or setup read 'history, graded'; `short` is one word (the label in the title). */
export function StateBadge({ state, review, short = false }: {
  state: ReviewState;
  review?: { grade: string | null; setup_id: number | null } | null;
  short?: boolean;
}) {
  const l = stateLabel(state, review);
  return (
    <span
      title={short && l.short !== l.text ? `${l.text}: ${l.title}` : l.title}
      className={`text-xs font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border whitespace-nowrap ${STATE_STYLE[state]}`}
    >
      {short ? l.short : l.text}
    </span>
  );
}

export function TradeBadge() {
  return (
    <span
      title="Linked to a trade from your fills"
      className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border border-sky-600/50 text-sky-200"
    >
      trade
    </span>
  );
}

const ET_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const ET_DATE = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
// 24-hour, as the fills table and the checklist write ET times (09:41, never 9:41 AM).
const ET_CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** 'Nov 20 09:41 → 10:05 ET', or across days 'Nov 19 18:39 → Nov 20 09:02 ET'; '→ open' while open. */
export function spanText(openedIso: string, closedIso: string | null): string {
  const o = new Date(openedIso);
  if (Number.isNaN(o.getTime())) return '';
  const dateOnly = openedIso.length <= 10;
  const start = dateOnly ? openedIso : `${ET_DATE.format(o)} ${ET_CLOCK.format(o)}`;
  if (!closedIso) return `${start} → open${dateOnly ? '' : ' ET'}`;
  const c = new Date(closedIso);
  if (Number.isNaN(c.getTime())) return start;
  if (closedIso.length <= 10) return `${start} → ${closedIso}`;
  const sameDay = !dateOnly && ET_DAY.format(o) === ET_DAY.format(c);
  return `${start} → ${sameDay ? '' : `${ET_DATE.format(c)} `}${ET_CLOCK.format(c)} ET`;
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className={SMALL_LABEL}>{label}</div>
      <div className="text-base text-gray-100 mt-0.5">{children}</div>
    </div>
  );
}

/** Closes no stored opening fill pairs with: shown so they never silently disappear. No actions. */
export function UnpairedList({ rows, onOpenTrade }: { rows: UnpairedClose[]; onOpenTrade: (key: string) => void }) {
  if (!rows.length) return <div className="text-sm text-gray-500">None.</div>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left">
        <thead className="border-b border-gray-800">
          <tr className={SMALL_LABEL}>
            <th className="px-3 py-2 font-normal">Time ET</th>
            <th className="px-3 py-2 font-normal">Account</th>
            <th className="px-3 py-2 font-normal">Symbol</th>
            <th className="px-3 py-2 font-normal">Side</th>
            <th className="px-3 py-2 font-normal text-right">Qty</th>
            <th className="px-3 py-2 font-normal text-right">Price</th>
            <th className="px-3 py-2 font-normal">Why it's here</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((u) => (
            <tr key={`${u.fill_id}|${u.trade_key ?? ''}`} className="border-b border-gray-800/60 last:border-0 align-top">
              <td className="px-3 py-2 font-mono text-sm text-gray-300 whitespace-nowrap">{u.time ? etStamp(u.time) : u.et_date}</td>
              <td className="px-3 py-2"><AccountTag tag={u.account_tag} /></td>
              <td className="px-3 py-2 font-mono text-sm text-gray-100 whitespace-nowrap">{u.symbol}</td>
              <td className="px-3 py-2 font-mono text-sm text-gray-300">{u.side}</td>
              <td className="px-3 py-2 font-mono text-sm text-gray-200 text-right whitespace-nowrap">
                {qtyText(u.quantity)}
                {u.fill_quantity !== u.quantity && <span className="text-gray-500"> of {qtyText(u.fill_quantity)}</span>}
              </td>
              <td className="px-3 py-2 font-mono text-sm text-gray-200 text-right">{fmtPrice(u.price)}</td>
              <td className="px-3 py-2 text-sm text-gray-400">
                {UNPAIRED_WORD}
                {u.trade_key && (
                  <div>
                    the rest of this fill is in{' '}
                    <button type="button" onClick={() => onOpenTrade(u.trade_key!)} className="text-sky-300 hover:underline">a trade</button>
                  </div>
                )}
                {u.likely_exercise && (
                  <div className="text-amber-200/90">
                    likely from exercising{' '}
                    <button type="button" onClick={() => onOpenTrade(u.likely_exercise!.trade_key)} className="font-mono text-sky-300 hover:underline">
                      {u.likely_exercise.option_symbol}
                    </button>
                    {` (expired ${u.likely_exercise.expiry})`}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
