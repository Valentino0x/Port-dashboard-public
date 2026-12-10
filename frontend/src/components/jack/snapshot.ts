/**
 * The live portfolio snapshot (from App's single usePortfolio socket) made
 * available to JACK panels without opening a second WebSocket.
 */
import { createContext, useContext } from 'react';
import type { DashboardSnapshot } from '../../types';

export const JackSnapshotContext = createContext<DashboardSnapshot | null>(null);

export function useJackSnapshot(): DashboardSnapshot | null {
  return useContext(JackSnapshotContext);
}
