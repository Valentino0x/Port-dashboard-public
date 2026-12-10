/**
 * ET wall clock <-> UTC instants (America/New_York, daylight saving included). Pure.
 * Chart bar times are ET wall-clock strings; stored and fetched times are UTC.
 */
const ET_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/** UTC ms -> ET wall clock 'YYYY-MM-DDTHH:MM' (the same output as src/jack/chart.ts's private etWall, :71). */
export function etWallOf(ms: number): string {
  const p = ET_PARTS.formatToParts(new Date(ms));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00';
  const hh = g('hour') === '24' ? '00' : g('hour');
  return `${g('year')}-${g('month')}-${g('day')}T${hh}:${g('minute')}`;
}

/** UTC ms of ET wall-clock `hhmm` ('HH:MM') on ET date `ymd`. A time the spring change skips reads as EST. */
export function etWallToUtcMs(ymd: string, hhmm: string): number {
  const wall = `${ymd}T${hhmm}`;
  const asUtc = Date.parse(`${wall}:00Z`);
  for (const offsetH of [4, 5]) {
    const ms = asUtc + offsetH * 3_600_000;
    if (etWallOf(ms) === wall) return ms;
  }
  return asUtc + 5 * 3_600_000;
}

export const etWallToUtcIso = (ymd: string, hhmm: string): string => new Date(etWallToUtcMs(ymd, hhmm)).toISOString();
