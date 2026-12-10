import { useState } from 'react';
import { useHfFlows, fetchFlow, createFlow, updateFlow, duplicateFlow, deleteFlow } from '../../hooks/useHedgeFund';
import type { HfFlow } from '../../types';

export default function FlowsPanel() {
  const { flows, loading, error, refresh } = useHfFlows(true);
  const [editing, setEditing] = useState<HfFlow | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);

  const openNew = () => {
    setEditing({
      id: 0, name: 'New flow', description: '', is_template: false, tags: [],
      created_at: '', updated_at: null,
      nodes: [], edges: [], viewport: null, data: null,
    });
    setEditorOpen(true);
  };

  const openExisting = async (id: number) => {
    const flow = await fetchFlow(id);
    setEditing(flow);
    setEditorOpen(true);
  };

  const handleSave = async () => {
    if (!editing) return;
    try {
      if (editing.id === 0) {
        await createFlow({
          name: editing.name,
          description: editing.description ?? undefined,
          nodes: editing.nodes,
          edges: editing.edges,
          viewport: editing.viewport ?? undefined,
          data: editing.data ?? undefined,
          is_template: editing.is_template,
          tags: editing.tags ?? undefined,
        });
      } else {
        await updateFlow(editing.id, {
          name: editing.name,
          description: editing.description,
          nodes: editing.nodes,
          edges: editing.edges,
          is_template: editing.is_template,
          tags: editing.tags,
        });
      }
      setEditorOpen(false);
      setEditing(null);
      refresh();
    } catch (err) {
      alert(`Save failed: ${err}`);
    }
  };

  const handleDuplicate = async (id: number) => {
    try {
      await duplicateFlow(id);
      refresh();
    } catch (err) {
      alert(`Duplicate failed: ${err}`);
    }
  };

  const handleDelete = async (id: number) => {
    if (!window.confirm('Delete this flow? This cannot be undone.')) return;
    try {
      await deleteFlow(id);
      refresh();
    } catch (err) {
      alert(`Delete failed: ${err}`);
    }
  };

  if (loading && flows.length === 0) return <div className="text-gray-500 font-mono text-sm p-4">Loading flows…</div>;
  if (error) return <div className="bg-red-900/20 border border-red-800 rounded p-4 text-red-400 text-sm font-mono">{error}</div>;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-mono text-gray-500">{flows.length} saved flow{flows.length === 1 ? '' : 's'}</div>
        <button
          onClick={openNew}
          className="text-xs font-mono px-3 py-1 bg-blue-500/30 text-blue-200 hover:bg-blue-500/40 rounded"
        >
          + New flow
        </button>
      </div>

      <div className="bg-gray-900/80 border border-gray-800 rounded">
        {flows.length === 0 ? (
          <div className="text-gray-600 text-sm text-center py-8 font-mono">
            No saved flows. Click "+ New flow" to create one.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-gray-800">
              <tr className="text-gray-400">
                <th className="px-3 py-2 text-left text-xs font-mono uppercase">Name</th>
                <th className="px-3 py-2 text-left text-xs font-mono uppercase">Description</th>
                <th className="px-3 py-2 text-left text-xs font-mono uppercase">Tags</th>
                <th className="px-3 py-2 text-left text-xs font-mono uppercase">Updated</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/50">
              {flows.map((f) => (
                <tr key={f.id} className="hover:bg-gray-800/30">
                  <td className="px-3 py-2 font-medium text-gray-200">{f.name}</td>
                  <td className="px-3 py-2 text-xs text-gray-400 max-w-md truncate">{f.description ?? <em className="text-gray-700">—</em>}</td>
                  <td className="px-3 py-2 text-[10px] font-mono text-gray-500">{f.tags?.join(', ') ?? ''}</td>
                  <td className="px-3 py-2 text-[10px] font-mono text-gray-500">{f.updated_at ?? f.created_at}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <button onClick={() => openExisting(f.id)} className="text-[11px] font-mono text-blue-400 hover:text-blue-300 mr-2">edit</button>
                    <button onClick={() => handleDuplicate(f.id)} className="text-[11px] font-mono text-gray-400 hover:text-gray-200 mr-2">duplicate</button>
                    <button onClick={() => handleDelete(f.id)} className="text-[11px] font-mono text-red-400 hover:text-red-300">delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {editorOpen && editing && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => setEditorOpen(false)}>
          <div className="bg-gray-900 border border-gray-800 rounded p-4 max-w-3xl w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-400">
                {editing.id === 0 ? 'New flow' : `Edit flow #${editing.id}`}
              </div>
              <button onClick={() => setEditorOpen(false)} className="text-gray-500 hover:text-gray-300">✕</button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-[10px] font-mono uppercase text-gray-500 mb-1">Name</label>
                <input
                  type="text" value={editing.name}
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  className="w-full text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono uppercase text-gray-500 mb-1">Description</label>
                <input
                  type="text" value={editing.description ?? ''}
                  onChange={(e) => setEditing({ ...editing, description: e.target.value })}
                  className="w-full text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono uppercase text-gray-500 mb-1">Nodes (JSON)</label>
                <textarea
                  rows={6} value={JSON.stringify(editing.nodes, null, 2)}
                  onChange={(e) => {
                    try {
                      setEditing({ ...editing, nodes: JSON.parse(e.target.value) });
                    } catch { /* ignore parse errors while typing */ }
                  }}
                  className="w-full text-xs font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono uppercase text-gray-500 mb-1">Edges (JSON)</label>
                <textarea
                  rows={6} value={JSON.stringify(editing.edges, null, 2)}
                  onChange={(e) => {
                    try {
                      setEditing({ ...editing, edges: JSON.parse(e.target.value) });
                    } catch { /* ignore */ }
                  }}
                  className="w-full text-xs font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-800/60">
                <button onClick={() => setEditorOpen(false)} className="text-xs font-mono px-3 py-1 text-gray-400 hover:text-gray-200">Cancel</button>
                <button onClick={handleSave} className="text-xs font-mono px-3 py-1 bg-blue-500/30 text-blue-200 hover:bg-blue-500/40 rounded">Save</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
