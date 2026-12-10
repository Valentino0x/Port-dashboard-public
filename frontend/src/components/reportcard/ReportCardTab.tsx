import { useCallback, useEffect, useState } from 'react';
import type { RcTag, RcSetup } from '../../types';
import { fetchTags, fetchSetups } from './api';
import DailyForm from './DailyForm';
import TrendsPanel from './TrendsPanel';

function todayLocalISO(): string {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

type View = 'daily' | 'trends';

export default function ReportCardTab() {
  const [date, setDate] = useState(todayLocalISO());
  const [view, setView] = useState<View>('daily');
  const [allTags, setAllTags] = useState<RcTag[]>([]);
  const [setups, setSetups] = useState<RcSetup[]>([]);

  const refreshTags = useCallback(async () => {
    const t = await fetchTags();
    if (t) setAllTags(t);
  }, []);
  const refreshSetups = useCallback(async () => {
    const s = await fetchSetups();
    if (s) setSetups(s);
  }, []);

  useEffect(() => {
    void refreshTags();
    void refreshSetups();
  }, [refreshTags, refreshSetups]);

  const onTagCreated = (created: RcTag) =>
    setAllTags((tags) => (tags.some((t) => t.id === created.id) ? tags : [...tags, created]));

  return (
    <div className="p-4 max-w-[1400px] mx-auto">
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-xl font-mono uppercase tracking-[0.2em] text-gray-100">
          Trading Report Card
        </h1>
        <div className="flex items-center gap-4">
          <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
            {(['daily', 'trends'] as View[]).map((v) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider transition-colors ${
                  view === v ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
                }`}
              >
                {v}
              </button>
            ))}
          </div>
          {view === 'daily' && (
            <div className="flex items-center gap-3">
              <span className="text-sm font-mono uppercase tracking-[0.15em] text-gray-300">date</span>
              <input
                type="date"
                value={date}
                max={todayLocalISO()}
                onChange={(e) => setDate(e.target.value)}
                className="bg-gray-900 border border-gray-800 rounded px-3 py-2 text-lg text-gray-50"
              />
            </div>
          )}
        </div>
      </div>
      {view === 'daily' ? (
        <DailyForm
          date={date}
          allTags={allTags}
          setups={setups}
          onTagCreated={onTagCreated}
        />
      ) : (
        <TrendsPanel />
      )}
    </div>
  );
}
