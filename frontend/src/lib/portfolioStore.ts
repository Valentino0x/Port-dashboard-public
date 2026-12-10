import { useSyncExternalStore } from 'react';
import type { DashboardSnapshot } from '../types';

const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const WS_URL = `${wsProto}//${window.location.hostname}:3001`;
const POLL_FALLBACK_MS = 5_000;

let snapshot: DashboardSnapshot | null = null;
let connected = false;

const snapshotListeners = new Set<() => void>();
const connectedListeners = new Set<() => void>();

let started = false;
let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectDelayMs = 3_000;
let pollTimer: ReturnType<typeof setInterval> | undefined;

function emitSnapshot() {
  for (const fn of snapshotListeners) fn();
}

function emitConnected() {
  for (const fn of connectedListeners) fn();
}

function setConnectedState(next: boolean) {
  if (connected === next) return;
  connected = next;
  emitConnected();
  if (next) {
    stopFallbackPoll();
  } else {
    startFallbackPoll();
  }
}

async function fetchRestSnapshot() {
  if (document.visibilityState === 'hidden') return;
  try {
    const res = await fetch('/api/dashboard');
    if (res.ok) {
      snapshot = (await res.json()) as DashboardSnapshot;
      emitSnapshot();
    }
  } catch {
    // ignore transient network errors
  }
}

function startFallbackPoll() {
  if (pollTimer !== undefined) return;
  void fetchRestSnapshot();
  pollTimer = setInterval(() => {
    if (!connected || !snapshot) {
      void fetchRestSnapshot();
    }
  }, POLL_FALLBACK_MS);
}

function stopFallbackPoll() {
  if (pollTimer !== undefined && snapshot) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function connectWs() {
  const socket = new WebSocket(WS_URL);
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    reconnectDelayMs = 3_000;
    setConnectedState(true);
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    try {
      const parsed = JSON.parse(event.data);
      // Typed messages (alerts, groups, checklist, …) carry `type`; snapshots do not.
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        window.dispatchEvent(new CustomEvent('dashboard-ws-message', { detail: parsed }));
        return;
      }
      snapshot = parsed as DashboardSnapshot;
      emitSnapshot();
      if (connected) stopFallbackPoll();
    } catch {
      // skip malformed messages
    }
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    setConnectedState(false);
    reconnectTimer = setTimeout(connectWs, reconnectDelayMs);
    reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 30_000);
  };

  socket.onerror = () => socket.close();
}

/** Start the singleton WebSocket + REST fallback loop once per window. */
export function ensurePortfolioConnection(): void {
  if (started) return;
  started = true;
  connectWs();
  // Kick off REST fallback right away until WS delivers its first snapshot.
  startFallbackPoll();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (!connected || !snapshot)) {
      void fetchRestSnapshot();
    }
  });
}

function subscribeSnapshot(cb: () => void): () => void {
  ensurePortfolioConnection();
  snapshotListeners.add(cb);
  return () => snapshotListeners.delete(cb);
}

function subscribeConnected(cb: () => void): () => void {
  ensurePortfolioConnection();
  connectedListeners.add(cb);
  return () => connectedListeners.delete(cb);
}

export function usePortfolioSnapshot(): DashboardSnapshot | null {
  return useSyncExternalStore(subscribeSnapshot, () => snapshot, () => null);
}

export function usePortfolioConnected(): boolean {
  return useSyncExternalStore(subscribeConnected, () => connected, () => false);
}

export function clearReconnectTimerForTest(): void {
  if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
}
