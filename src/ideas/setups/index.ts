/**
 * Setup registry. Add new scanners here — the scan runner, dashboard, and
 * memo generator all discover them through this list.
 */
import { SetupScanner } from '../types';
import { tenEmaTag, tenEmaTagMonthly, tenEmaTagWeekly, tenEmaWatch } from './ten-ema';

export const SETUPS: SetupScanner[] = [tenEmaTag, tenEmaTagWeekly, tenEmaTagMonthly, tenEmaWatch];

export function getSetup(key: string): SetupScanner | undefined {
  return SETUPS.find((s) => s.key === key);
}
