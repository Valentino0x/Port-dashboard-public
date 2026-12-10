import { useMemo } from 'react';
import { useHfAgents } from '../../hooks/useHedgeFund';

export default function AgentsPanel() {
  const { agents, loading, error } = useHfAgents(true);

  const grouped = useMemo(() => {
    const by: Record<string, typeof agents> = { Investor: [], 'Analysis Agents': [] };
    for (const a of agents) {
      if (a.key.endsWith('_analyst')) by['Analysis Agents'].push(a);
      else by.Investor.push(a);
    }
    return by;
  }, [agents]);

  if (loading) return <div className="text-gray-500 font-mono text-sm p-4">Loading agents…</div>;
  if (error) return <div className="bg-red-900/20 border border-red-800 rounded p-4 text-red-400 text-sm font-mono">{error}</div>;

  return (
    <div className="space-y-4">
      {Object.entries(grouped).map(([group, list]) => (
        <div key={group} className="bg-gray-900/80 border border-gray-800 rounded">
          <div className="px-4 py-2 border-b border-gray-800 text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
            {group} <span className="text-gray-600">({list.length})</span>
          </div>
          <div className="divide-y divide-gray-800/50">
            {list.map((a) => (
              <div key={a.key} className="px-4 py-3">
                <div className="flex items-baseline gap-3 mb-1">
                  <div className="font-medium text-gray-200">{a.display_name}</div>
                  <code className="text-[10px] font-mono text-gray-600">{a.key}</code>
                  <div className="ml-auto text-[10px] font-mono text-gray-600">order {a.order}</div>
                </div>
                <div className="text-xs text-gray-400 leading-relaxed">{a.description}</div>
                <div className="text-[10px] font-mono text-gray-500 mt-1 italic">{a.investing_style}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
