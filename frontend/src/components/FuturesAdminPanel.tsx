import { useState, useCallback } from 'react';
import type { FuturesAdminData, ManualFuturesPosition } from '../types';
import {
  fetchFuturesAdmin,
  addFuturesPosition,
  updateFuturesPosition,
  deleteFuturesPosition,
} from '../hooks/usePortfolio';
import { formatCurrency } from '../utils/format';

// SC-M — futures ride inside the Main account total. Account fields are
// a fixed dropdown so a stale/typoed id can't create orphan config rows.
const KNOWN_ACCOUNTS = [{ id: '20000002', label: 'SC-M (Main)' }];
const DEFAULT_ACCOUNT = KNOWN_ACCOUNTS[0].id;

export default function FuturesAdminPanel() {
  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState<FuturesAdminData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Add form state
  const [addSymbol, setAddSymbol] = useState('');
  const [addQty, setAddQty] = useState('');
  const [addCost, setAddCost] = useState('');
  const [addAccount, setAddAccount] = useState(DEFAULT_ACCOUNT);

  // Edit state
  const [editId, setEditId] = useState<number | null>(null);
  const [editQty, setEditQty] = useState('');
  const [editCost, setEditCost] = useState('');

  // Audit log
  const [showAudit, setShowAudit] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchFuturesAdmin());
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const handleToggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !data) refresh();
  };

  const handleAdd = async () => {
    if (!addSymbol || !addQty || !addCost) return;
    try {
      await addFuturesPosition({
        accountId: addAccount,
        symbol: addSymbol,
        quantity: parseFloat(addQty),
        averageCost: parseFloat(addCost),
      });
      setAddSymbol('');
      setAddQty('');
      setAddCost('');
      await refresh();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleUpdate = async (id: number) => {
    try {
      await updateFuturesPosition(id, {
        quantity: editQty ? parseFloat(editQty) : undefined,
        averageCost: editCost ? parseFloat(editCost) : undefined,
      });
      setEditId(null);
      await refresh();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleDelete = async (id: number) => {
    try {
      await deleteFuturesPosition(id);
      await refresh();
    } catch (err) {
      setError(String(err));
    }
  };

  const startEdit = (pos: ManualFuturesPosition) => {
    setEditId(pos.id);
    setEditQty(String(pos.quantity));
    setEditCost(String(pos.average_cost));
  };

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <button
        onClick={handleToggle}
        className="flex items-center gap-2 text-xs text-gray-500 uppercase tracking-wider hover:text-gray-300 transition-colors"
      >
        <span className={`transition-transform ${expanded ? 'rotate-90' : ''}`}>&#9654;</span>
        Futures Admin
      </button>

      {expanded && (
        <div className="mt-3 space-y-4">
          {error && (
            <div className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
              {error}
              <button onClick={() => setError(null)} className="ml-2 underline">dismiss</button>
            </div>
          )}

          {loading && <div className="text-xs text-gray-500">Loading...</div>}

          {/* Positions table */}
          {data && (
            <div>
              <div className="text-xs text-gray-400 mb-2 font-medium">Manual Positions</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-gray-800">
                    <tr>
                      <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Symbol</th>
                      <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Account</th>
                      <th className="px-3 py-2 text-right text-xs font-medium text-gray-400 uppercase">Qty</th>
                      <th className="px-3 py-2 text-right text-xs font-medium text-gray-400 uppercase">Avg Cost</th>
                      <th className="px-3 py-2 text-right text-xs font-medium text-gray-400 uppercase">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800/50">
                    {data.positions.map((pos) => (
                      <tr key={pos.id} className="hover:bg-gray-800/30">
                        <td className="px-3 py-2 font-mono text-gray-200">{pos.symbol}</td>
                        <td className="px-3 py-2 text-gray-400">{pos.account_id}</td>
                        {editId === pos.id ? (
                          <>
                            <td className="px-3 py-2 text-right">
                              <input
                                type="number"
                                value={editQty}
                                onChange={(e) => setEditQty(e.target.value)}
                                className="w-20 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-right text-sm text-gray-200"
                              />
                            </td>
                            <td className="px-3 py-2 text-right">
                              <input
                                type="number"
                                step="0.0001"
                                value={editCost}
                                onChange={(e) => setEditCost(e.target.value)}
                                className="w-28 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-right text-sm text-gray-200"
                              />
                            </td>
                            <td className="px-3 py-2 text-right space-x-2">
                              <button
                                onClick={() => handleUpdate(pos.id)}
                                className="text-xs text-green-400 hover:text-green-300"
                              >
                                Save
                              </button>
                              <button
                                onClick={() => setEditId(null)}
                                className="text-xs text-gray-500 hover:text-gray-300"
                              >
                                Cancel
                              </button>
                            </td>
                          </>
                        ) : (
                          <>
                            <td className="px-3 py-2 text-right font-mono">{pos.quantity}</td>
                            <td className="px-3 py-2 text-right font-mono">{pos.average_cost.toFixed(4)}</td>
                            <td className="px-3 py-2 text-right space-x-2">
                              <button
                                onClick={() => startEdit(pos)}
                                className="text-xs text-blue-400 hover:text-blue-300"
                              >
                                Edit
                              </button>
                              <button
                                onClick={() => handleDelete(pos.id)}
                                className="text-xs text-red-400 hover:text-red-300"
                              >
                                Delete
                              </button>
                            </td>
                          </>
                        )}
                      </tr>
                    ))}
                    {data.positions.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-3 py-4 text-center text-gray-500 text-xs">
                          No manual futures positions
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Add form */}
          <div>
            <div className="text-xs text-gray-400 mb-2 font-medium">Add Position</div>
            <div className="flex items-end gap-2 flex-wrap">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Symbol</label>
                <input
                  type="text"
                  value={addSymbol}
                  onChange={(e) => setAddSymbol(e.target.value)}
                  placeholder="/ZWK26"
                  className="w-28 bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm text-gray-200"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Qty</label>
                <input
                  type="number"
                  value={addQty}
                  onChange={(e) => setAddQty(e.target.value)}
                  placeholder="1"
                  className="w-20 bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm text-gray-200"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Avg Cost</label>
                <input
                  type="number"
                  step="0.0001"
                  value={addCost}
                  onChange={(e) => setAddCost(e.target.value)}
                  placeholder="577.9375"
                  className="w-28 bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm text-gray-200"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Account</label>
                <select
                  value={addAccount}
                  onChange={(e) => setAddAccount(e.target.value)}
                  className="w-40 bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-sm text-gray-200"
                >
                  {KNOWN_ACCOUNTS.map((a) => (
                    <option key={a.id} value={a.id}>{a.label}</option>
                  ))}
                </select>
              </div>
              <button
                onClick={handleAdd}
                disabled={!addSymbol || !addQty || !addCost}
                className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:text-gray-500 rounded text-sm text-white transition-colors"
              >
                Add
              </button>
            </div>
          </div>

          {/* Account totals come from Schwab's aggregatedBalance (securities +
              linked futures division), so no cash-offset calibration is needed
              — these rows exist purely for position display, exposure, and
              per-contract P&L attribution. */}

          {/* Audit log */}
          {data && (
            <div>
              <button
                onClick={() => setShowAudit(!showAudit)}
                className="text-xs text-gray-500 hover:text-gray-300 flex items-center gap-1"
              >
                <span className={`transition-transform ${showAudit ? 'rotate-90' : ''}`}>&#9654;</span>
                Audit Log ({data.audit.length})
              </button>
              {showAudit && (
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="border-b border-gray-800">
                      <tr>
                        <th className="px-2 py-1 text-left text-gray-500">Timestamp</th>
                        <th className="px-2 py-1 text-left text-gray-500">Action</th>
                        <th className="px-2 py-1 text-left text-gray-500">Symbol</th>
                        <th className="px-2 py-1 text-left text-gray-500">Details</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-800/50">
                      {data.audit.map((entry) => (
                        <tr key={entry.id} className="text-gray-400">
                          <td className="px-2 py-1 font-mono">
                            {new Date(entry.timestamp + 'Z').toLocaleString()}
                          </td>
                          <td className="px-2 py-1">{entry.action}</td>
                          <td className="px-2 py-1 font-mono">{entry.symbol ?? '-'}</td>
                          <td className="px-2 py-1 font-mono max-w-xs truncate">
                            {entry.details ?? '-'}
                          </td>
                        </tr>
                      ))}
                      {data.audit.length === 0 && (
                        <tr>
                          <td colSpan={4} className="px-2 py-3 text-center text-gray-500">No audit entries</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
