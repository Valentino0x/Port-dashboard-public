/**
 * Hard-coded FOMC meeting schedule for 2025-2027.
 * Dates are the second day (decision day) of each meeting.
 * settlementMonth is used to map to the ZQ contract that settles in that month.
 */
export interface FomcMeeting {
  date: string;          // YYYY-MM-DD (decision day)
  settlementMonth: number; // 1-12
  settlementYear: number;
}

export const FOMC_MEETINGS: FomcMeeting[] = [
  // 2025
  { date: '2025-01-29', settlementMonth: 1, settlementYear: 2025 },
  { date: '2025-03-19', settlementMonth: 3, settlementYear: 2025 },
  { date: '2025-05-07', settlementMonth: 5, settlementYear: 2025 },
  { date: '2025-06-18', settlementMonth: 6, settlementYear: 2025 },
  { date: '2025-07-30', settlementMonth: 7, settlementYear: 2025 },
  { date: '2025-09-17', settlementMonth: 9, settlementYear: 2025 },
  { date: '2025-10-29', settlementMonth: 10, settlementYear: 2025 },
  { date: '2025-12-17', settlementMonth: 12, settlementYear: 2025 },
  // 2026
  { date: '2026-01-28', settlementMonth: 1, settlementYear: 2026 },
  { date: '2026-03-18', settlementMonth: 3, settlementYear: 2026 },
  { date: '2026-04-29', settlementMonth: 4, settlementYear: 2026 },
  { date: '2026-06-17', settlementMonth: 6, settlementYear: 2026 },
  { date: '2026-07-29', settlementMonth: 7, settlementYear: 2026 },
  { date: '2026-09-16', settlementMonth: 9, settlementYear: 2026 },
  { date: '2026-10-28', settlementMonth: 10, settlementYear: 2026 },
  { date: '2026-12-16', settlementMonth: 12, settlementYear: 2026 },
  // 2027
  { date: '2027-01-27', settlementMonth: 1, settlementYear: 2027 },
  { date: '2027-03-17', settlementMonth: 3, settlementYear: 2027 },
  { date: '2027-04-28', settlementMonth: 4, settlementYear: 2027 },
  { date: '2027-06-16', settlementMonth: 6, settlementYear: 2027 },
  { date: '2027-07-28', settlementMonth: 7, settlementYear: 2027 },
  { date: '2027-09-22', settlementMonth: 9, settlementYear: 2027 },
  { date: '2027-10-27', settlementMonth: 10, settlementYear: 2027 },
  { date: '2027-12-15', settlementMonth: 12, settlementYear: 2027 },
];

/** Get the number of calendar days in a given month/year. */
export function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** Get the day-of-month (1-based) for an FOMC meeting date. */
export function meetingDayOfMonth(dateStr: string): number {
  return new Date(dateStr + 'T12:00:00Z').getUTCDate();
}

/** Get upcoming FOMC meetings from today forward. */
export function getUpcomingMeetings(maxCount = 12): FomcMeeting[] {
  const today = new Date().toISOString().slice(0, 10);
  return FOMC_MEETINGS.filter((m) => m.date >= today).slice(0, maxCount);
}
