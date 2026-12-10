import type { IncomingMessage } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { getDashboardSnapshot } from '../engine/portfolio';
import { WS_PUSH_INTERVAL } from '../config/constants';
import { DashboardSnapshot } from '../brokers/types';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { isAuthenticated as schwabAuthed } from '../brokers/schwab/auth';
import { isConnected as ibkrConnected } from '../brokers/ibkr/connection';
import { evaluateSnapshotAlerts, evaluateHeatAlerts } from '../alerts/engine';
import { getGroups, handleGroupFrame } from './groups';

let wss: WebSocketServer | null = null;
let pushInterval: ReturnType<typeof setInterval> | null = null;
let lastSnapshot: string | null = null;

let lastPushErrorAt = 0;

function isAllowedWsOrigin(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true;
  const extraOrigins = (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (extraOrigins.includes(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') {
      return true;
    }
    // Same-host LAN access (e.g. phone opening http://192.168.x.x:8080)
    if (hostHeader && u.hostname === hostHeader.split(':')[0]) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function startWebSocketServer(port: number): WebSocketServer {
  wss = new WebSocketServer({
    port,
    verifyClient: (info: { origin: string; req: IncomingMessage }) =>
      isAllowedWsOrigin(info.origin, info.req.headers.host),
  });

  wss.on('connection', (ws) => {
    console.log(`[ws] Client connected (total: ${wss!.clients.size})`);

    // Send last known snapshot immediately on connect
    if (lastSnapshot) {
      ws.send(lastSnapshot);
    }
    // …and the link-group state, so a new window opens on its group's symbol.
    try {
      ws.send(JSON.stringify({ type: 'groups', groups: getGroups() }));
    } catch {
      // DB not ready — the client falls back to GET /api/groups
    }

    // Browsers send a small set of typed frames (currently only group:set).
    ws.on('message', (raw) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      try {
        handleGroupFrame(frame as Record<string, unknown>);
      } catch (err) {
        console.warn('[ws] bad client frame:', String(err));
      }
    });

    ws.on('close', () => {
      console.log(`[ws] Client disconnected (total: ${wss!.clients.size})`);
    });
  });

  // Start push loop
  startPushLoop();

  console.log(`[ws] WebSocket server running on port ${port}`);
  return wss;
}

function startPushLoop(): void {
  if (pushInterval) return;

  pushInterval = setInterval(async () => {
    if (!wss || wss.clients.size === 0) return;
    if (!tsAuthed() && !schwabAuthed() && !ibkrConnected()) return;

    try {
      const snapshot = await getDashboardSnapshot();
      const json = JSON.stringify(snapshot);

      // Only push if data changed
      if (json === lastSnapshot) return;
      lastSnapshot = json;

      broadcast(json);
      try {
        evaluateSnapshotAlerts(snapshot);
      } catch (err) {
        console.warn('[ws] alert evaluation failed:', String(err));
      }
      evaluateHeatAlerts(snapshot).catch((err) => {
        console.warn('[ws] heat evaluation failed:', String(err));
      });
    } catch (err) {
      const now = Date.now();
      if (now - lastPushErrorAt > 60_000) {
        lastPushErrorAt = now;
        console.warn('[ws] snapshot push failed:', String(err));
      }
    }
  }, WS_PUSH_INTERVAL);
}

function broadcast(data: string): void {
  if (!wss) return;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  }
}

/**
 * Broadcast a typed, non-snapshot message (alerts, shadow fills, …). Clients
 * discriminate on `type`; snapshot payloads never carry one.
 */
export function broadcastMessage(message: { type: string } & Record<string, unknown>): void {
  broadcast(JSON.stringify(message));
}

/** Push a snapshot to all connected clients immediately. */
export function pushSnapshot(snapshot: DashboardSnapshot): void {
  const json = JSON.stringify(snapshot);
  lastSnapshot = json;
  broadcast(json);
}

export function stopWebSocketServer(): void {
  if (pushInterval) {
    clearInterval(pushInterval);
    pushInterval = null;
  }
  if (wss) {
    wss.close();
    wss = null;
  }
}
