import { tsGetStream } from './client';
import { EventEmitter } from 'events';

export interface TSStreamQuote {
  Symbol: string;
  Last: number;
  Bid: number;
  Ask: number;
  NetChange: number;
  NetChangePct: number;
  Volume: number;
}

/**
 * TradeStation uses chunked HTTP streaming for real-time quotes.
 * Each chunk is a JSON object separated by newlines.
 */
export class TSQuoteStream extends EventEmitter {
  private stream: NodeJS.ReadableStream | null = null;
  private active = false;

  async start(symbols: string[]): Promise<void> {
    if (symbols.length === 0) return;

    this.active = true;
    const symbolList = symbols.map(encodeURIComponent).join(',');
    this.stream = await tsGetStream(`/marketdata/stream/quotes/${symbolList}`);

    let buffer = '';

    this.stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      // Keep the last incomplete line in the buffer
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        try {
          const data = JSON.parse(trimmed);

          if (data.Type === 'Heartbeat') {
            this.emit('heartbeat');
            continue;
          }

          if (data.Type === 'Error' || data.Error) {
            this.emit('error', new Error(data.Message ?? data.Error ?? 'Stream error'));
            continue;
          }

          this.emit('quote', data as TSStreamQuote);
        } catch {
          // Skip malformed JSON chunks
        }
      }
    });

    this.stream.on('end', () => {
      this.active = false;
      this.emit('end');
    });

    this.stream.on('error', (err: Error) => {
      this.active = false;
      this.emit('error', err);
    });
  }

  stop(): void {
    this.active = false;
    if (this.stream && 'destroy' in this.stream) {
      (this.stream as NodeJS.ReadableStream & { destroy: () => void }).destroy();
    }
    this.stream = null;
  }

  isActive(): boolean {
    return this.active;
  }
}
