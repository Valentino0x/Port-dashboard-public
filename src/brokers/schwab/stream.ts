import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { getAccessToken } from './auth';

/**
 * Schwab uses WebSocket streaming (Schwab Streamer / thinkorswim).
 * The streamer requires a userPrincipals call to get the streamer URL and credentials.
 */

export interface SchwabStreamQuote {
  key: string;     // Symbol
  lastPrice: number;
  bidPrice: number;
  askPrice: number;
  netChange: number;
  totalVolume: number;
  timestamp: number;
}

export class SchwabQuoteStream extends EventEmitter {
  private ws: WebSocket | null = null;
  private active = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  async start(symbols: string[], streamerUrl?: string): Promise<void> {
    if (symbols.length === 0) return;

    this.active = true;
    const token = await getAccessToken();

    // Default streamer URL — in production this comes from userPrincipals
    const url = streamerUrl ?? 'wss://streamer-api.schwab.com/ws';

    this.ws = new WebSocket(url);

    this.ws.on('open', () => {
      // Send login request
      const loginRequest = {
        requestid: '1',
        service: 'ADMIN',
        command: 'LOGIN',
        parameters: {
          Authorization: token,
          SchwabClientChannel: 'client',
          SchwabClientFunctionId: 'portfoliodashboard',
        },
      };
      this.ws!.send(JSON.stringify({ requests: [loginRequest] }));

      // Subscribe to quotes
      const subRequest = {
        requestid: '2',
        service: 'LEVELONE_EQUITIES',
        command: 'SUBS',
        parameters: {
          keys: symbols.join(','),
          fields: '0,1,2,3,4,8,9', // symbol, bid, ask, last, netChange, volume, timestamp
        },
      };
      this.ws!.send(JSON.stringify({ requests: [subRequest] }));

      this.emit('connected');
    });

    this.ws.on('message', (data: WebSocket.Data) => {
      try {
        const msg = JSON.parse(data.toString());

        // Handle streamed data
        if (msg.data) {
          for (const item of msg.data) {
            if (item.service === 'LEVELONE_EQUITIES' && item.content) {
              for (const entry of item.content) {
                const quote: SchwabStreamQuote = {
                  key: entry.key,
                  lastPrice: entry['3'] ?? 0,
                  bidPrice: entry['1'] ?? 0,
                  askPrice: entry['2'] ?? 0,
                  netChange: entry['4'] ?? 0,
                  totalVolume: entry['8'] ?? 0,
                  timestamp: entry['9'] ?? Date.now(),
                };
                this.emit('quote', quote);
              }
            }
          }
        }

        // Handle heartbeat
        if (msg.notify) {
          this.emit('heartbeat');
        }
      } catch {
        // Skip malformed messages
      }
    });

    this.ws.on('close', () => {
      if (this.active) {
        this.emit('disconnected');
        this.scheduleReconnect(symbols, streamerUrl);
      }
    });

    this.ws.on('error', (err: Error) => {
      this.emit('error', err);
    });
  }

  private scheduleReconnect(symbols: string[], streamerUrl?: string): void {
    if (!this.active) return;
    this.reconnectTimer = setTimeout(() => {
      this.start(symbols, streamerUrl);
    }, 5000);
  }

  stop(): void {
    this.active = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  isActive(): boolean {
    return this.active;
  }
}
