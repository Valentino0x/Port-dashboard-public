import type { StirData } from '../../types';
import StirMetricCards from './StirMetricCards';
import ImpliedPathChart from './ImpliedPathChart';
import FomcMeetingTable from './FomcMeetingTable';

interface Props {
  data: StirData | null;
  loading: boolean;
  error: string | null;
}

export default function StirPanel({ data, loading, error }: Props) {
  if (loading && !data) {
    return <div className="text-gray-500 font-mono text-sm p-4">Loading STIR data...</div>;
  }
  if (error && !data) {
    return <div className="text-red-400 font-mono text-sm p-4">Error: {error}</div>;
  }
  if (!data) return null;

  return (
    <div className="space-y-3">
      <StirMetricCards data={data} />
      <ImpliedPathChart path={data.impliedPath} currentFFR={data.currentFFR} />
      <FomcMeetingTable meetings={data.meetings} currentRangeBps={data.currentRangeBps} />
    </div>
  );
}
