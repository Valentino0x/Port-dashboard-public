import { getDb } from './schema';

interface StoredToken {
  broker: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  refresh_expires_at: number | null;
}

export function ensureTokenTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_tokens (
      broker TEXT PRIMARY KEY,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      refresh_expires_at INTEGER
    )
  `);
}

export function saveToken(
  broker: string,
  accessToken: string,
  refreshToken: string,
  expiresAt: number,
  refreshExpiresAt?: number
): void {
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO auth_tokens
      (broker, access_token, refresh_token, expires_at, refresh_expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(broker, accessToken, refreshToken, expiresAt, refreshExpiresAt ?? null);
}

export function loadToken(broker: string): StoredToken | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT * FROM auth_tokens WHERE broker = ?'
  ).get(broker) as StoredToken | undefined;
  return row ?? null;
}

export function deleteToken(broker: string): void {
  const db = getDb();
  db.prepare('DELETE FROM auth_tokens WHERE broker = ?').run(broker);
}
