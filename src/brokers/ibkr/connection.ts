import { IBApiNext, ConnectionState } from '@stoqey/ib';
import { env } from '../../config/env';

let api: IBApiNext | null = null;
let connected = false;

/** Get or create the singleton IBApiNext connection. */
export function getConnection(): IBApiNext {
  if (!api) {
    api = new IBApiNext({
      host: env.IBKR_HOST,
      port: env.IBKR_PORT,
      reconnectInterval: 5000,
    });

    api.connectionState.subscribe((state) => {
      connected = state === ConnectionState.Connected;
      if (connected) {
        console.log('[ibkr] Connected to TWS');
      } else if (state === ConnectionState.Disconnected) {
        console.log('[ibkr] Disconnected from TWS');
      }
    });

    api.errorSubject.subscribe((err) => {
      console.error(`[ibkr] Error: code=${err.code} id=${err.reqId} msg=${err.error?.message ?? err.error}`);
    });
  }
  return api;
}

/** Connect to TWS. Safe to call multiple times. */
export async function connect(): Promise<void> {
  const conn = getConnection();
  if (connected) return;

  conn.connect(env.IBKR_CLIENT_ID);

  // Wait up to 5 seconds for connection
  await new Promise<void>((resolve, reject) => {
    let sub: { unsubscribe: () => void } | null = null;
    const timeout = setTimeout(() => {
      sub?.unsubscribe();
      reject(new Error('IBKR connection timeout'));
    }, 5000);
    sub = conn.connectionState.subscribe((state) => {
      if (state === ConnectionState.Connected) {
        clearTimeout(timeout);
        sub?.unsubscribe();
        resolve();
      }
    });
  });
}

/** Disconnect from TWS. */
export function disconnect(): void {
  if (api) {
    api.disconnect();
    api = null;
    connected = false;
  }
}

/** Check if connected to TWS (analogous to isAuthenticated for other brokers). */
export function isConnected(): boolean {
  return connected;
}

/** Get the list of managed accounts from TWS. */
export async function getManagedAccounts(): Promise<string[]> {
  if (!connected) return [];
  return getConnection().getManagedAccounts();
}
