/**
 * ET wall-clock helpers (pure, Intl only — no DB), shared by the econ calendar
 * and the option model (an option's expiry instant = its date at 4 PM ET).
 */

const ET_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/** ET wall clock of an instant: date + 'HH:MM'. */
export function etWallClock(ms: number): { date: string; time: string } {
  const p = ET_PARTS.formatToParts(new Date(ms));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? '00';
  const hh = String(Number(get('hour')) % 24).padStart(2, '0');
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${hh}:${get('minute')}` };
}

/** The UTC instant of an ET wall-clock time (DST-aware). */
export function etInstant(date: string, time = '16:00'): number {
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  let guess = Date.UTC(y, mo - 1, d, hh + 5, mm);
  for (let i = 0; i < 2; i++) {
    const w = etWallClock(guess);
    const [wy, wmo, wd] = w.date.split('-').map(Number);
    const [wh, wm] = w.time.split(':').map(Number);
    const diff = Date.UTC(y, mo - 1, d, hh, mm) - Date.UTC(wy, wmo - 1, wd, wh, wm);
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}
