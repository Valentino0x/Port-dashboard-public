import type { AccountSummary } from '../types';
import { formatCurrency, formatSignedCurrency } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

interface Props {
  accounts: AccountSummary[];
}

function StaleBadge({ staleSince }: { staleSince?: string }) {
  const label = staleSince
    ? `stale · as of ${new Date(staleSince).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'stale';
  return (
    <span
      className="ml-2 inline-flex items-center gap-1 rounded bg-yellow-500/10 px-1.5 py-0.5 align-middle text-[10px] font-medium text-yellow-400"
      title="Live broker fetch is failing — showing last-good values. Re-authorize the broker to refresh."
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-yellow-400" />
      {label}
    </span>
  );
}

export default function AccountsSummary({ accounts }: Props) {
  const totals = accounts.reduce(
    (t, a) => ({
      value: t.value + a.totalValue,
      overnightBP: t.overnightBP + (a.overnightBuyingPower || 0),
      intradayBP: t.intradayBP + (a.intradayBuyingPower || 0),
      dayPnL: t.dayPnL + a.dayPnL,
      eq: t.eq + a.positionCounts.equities,
      opt: t.opt + a.positionCounts.options,
      fut: t.fut + a.positionCounts.futures,
      crypto: t.crypto + a.positionCounts.crypto,
    }),
    { value: 0, overnightBP: 0, intradayBP: 0, dayPnL: 0, eq: 0, opt: 0, fut: 0, crypto: 0 },
  );

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Accounts</div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-gray-800">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Account</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Value</th>
              <th
                className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase"
                title="Reg-T buying power — what you can carry past the close"
              >
                Overnight BP
              </th>
              <th
                className="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase"
                title="Day-trade buying power — must be flat by the close"
              >
                Intraday BP
              </th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Day P&L</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Positions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {accounts.map((acct) => (
              <tr key={acct.config.id} className="hover:bg-gray-800/30">
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <AccountTag tag={acct.config.tag} />
                    <span className="text-gray-300">{acct.config.label}</span>
                  </div>
                </td>
                <td className="px-3 py-2 font-mono">
                  <span className={acct.stale ? 'text-gray-500' : undefined}>
                    {formatCurrency(acct.totalValue)}
                  </span>
                  {acct.stale && <StaleBadge staleSince={acct.staleSince} />}
                </td>
                <td className={`px-3 py-2 font-mono ${acct.overnightBuyingPower ? '' : 'text-gray-600'}`}>
                  {formatCurrency(acct.overnightBuyingPower ?? 0)}
                </td>
                <td className={`px-3 py-2 font-mono ${acct.intradayBuyingPower ? 'text-gray-400' : 'text-gray-600'}`}>
                  {formatCurrency(acct.intradayBuyingPower ?? 0)}
                </td>
                <td className={`px-3 py-2 font-mono ${pnlColor(acct.dayPnL)}`}>
                  {formatSignedCurrency(acct.dayPnL)}
                </td>
                <td className="px-3 py-2 text-gray-400 text-xs">
                  {acct.positionCounts.equities > 0 && <span>{acct.positionCounts.equities} eq</span>}
                  {acct.positionCounts.options > 0 && <span> · {acct.positionCounts.options} opt</span>}
                  {acct.positionCounts.futures > 0 && <span> · {acct.positionCounts.futures} fut</span>}
                  {acct.positionCounts.crypto > 0 && <span> · {acct.positionCounts.crypto} crypto</span>}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t-2 border-gray-700">
            <tr className="font-semibold">
              <td className="px-3 py-2 text-gray-200 uppercase text-xs tracking-wider">Total</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(totals.value)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(totals.overnightBP)}</td>
              <td className="px-3 py-2 font-mono text-gray-400">{formatCurrency(totals.intradayBP)}</td>
              <td className={`px-3 py-2 font-mono ${pnlColor(totals.dayPnL)}`}>
                {formatSignedCurrency(totals.dayPnL)}
              </td>
              <td className="px-3 py-2 text-gray-400 text-xs">
                {totals.eq > 0 && <span>{totals.eq} eq</span>}
                {totals.opt > 0 && <span> · {totals.opt} opt</span>}
                {totals.fut > 0 && <span> · {totals.fut} fut</span>}
                {totals.crypto > 0 && <span> · {totals.crypto} crypto</span>}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
