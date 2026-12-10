interface Props {
  connected: boolean;
  timestamp?: string;
}

export default function PortfolioHeader({ connected, timestamp }: Props) {
  const updatedLabel = timestamp
    ? new Date(timestamp).toLocaleTimeString()
    : new Date().toLocaleTimeString();

  return (
    <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800">
      <div className="flex items-center gap-3">
        <h1 className="text-xl font-bold tracking-wide">PORTFOLIO COMMAND CENTER</h1>
        <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium ${
          connected ? 'bg-emerald-500/20 text-emerald-400' : 'bg-yellow-500/20 text-yellow-400'
        }`}>
          <span className={`w-1.5 h-1.5 rounded-full ${connected ? 'bg-emerald-400' : 'bg-yellow-400'}`} />
          {connected ? 'Live' : 'Polling'}
        </span>
      </div>
      <div className="text-right text-sm text-gray-400 font-mono" title={timestamp ? `Snapshot as of ${timestamp}` : undefined}>
        {updatedLabel}
      </div>
    </div>
  );
}
