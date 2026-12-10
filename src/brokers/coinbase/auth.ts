import crypto from 'crypto';
import { SignJWT } from 'jose';
import { env } from '../../config/env';

const HOST = 'api.coinbase.com';

/**
 * Coax a CDP EC private key into a valid PEM. Handles the common .env paste
 * mishaps: surrounding quotes, literal "\n" instead of newlines, and a body
 * whose "-----BEGIN/END EC PRIVATE KEY-----" armor got stripped (leaving a bare,
 * sometimes junk-prefixed, base64 blob).
 */
function normalizePem(raw: string): string {
  let s = raw.trim();
  // Strip a single pair of surrounding quotes.
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  // Literal "\n" → real newlines.
  s = s.replace(/\\n/g, '\n');
  // Already armored → use as-is.
  if (s.includes('-----BEGIN')) return s;

  // Bare/mangled body: keep base64 chars only and re-wrap in SEC1 EC armor.
  // Coinbase CDP ECDSA keys are P-256 (SEC1), whose DER body begins with "MHcC";
  // trim any stray leading characters before it.
  const b64 = s.replace(/[^A-Za-z0-9+/=]/g, '');
  const start = b64.indexOf('MHcC');
  const body = start > 0 ? b64.slice(start) : b64;
  const wrapped = body.match(/.{1,64}/g)?.join('\n') ?? body;
  return `-----BEGIN EC PRIVATE KEY-----\n${wrapped}\n-----END EC PRIVATE KEY-----\n`;
}

export function isConfigured(): boolean {
  return Boolean(env.COINBASE_API_KEY_NAME && env.COINBASE_API_PRIVATE_KEY);
}

/**
 * Build a Coinbase CDP JWT for a single request (ES256, ~2 min expiry).
 * The `uri` claim must be `"<METHOD> <host><path>"` with NO query string —
 * Coinbase validates it against the request line.
 */
export async function buildJwt(method: string, path: string): Promise<string> {
  const keyName = env.COINBASE_API_KEY_NAME;
  const pem = normalizePem(env.COINBASE_API_PRIVATE_KEY);
  if (!keyName || !pem) {
    throw new Error('Coinbase: COINBASE_API_KEY_NAME / COINBASE_API_PRIVATE_KEY not set');
  }

  // CDP keys may be SEC1 ("BEGIN EC PRIVATE KEY") or PKCS8 ("BEGIN PRIVATE KEY").
  // node's crypto parses both; jose accepts the resulting KeyObject.
  const key = crypto.createPrivateKey({ key: pem });
  const uri = `${method} ${HOST}${path}`;
  const nowSec = Math.floor(Date.now() / 1000);

  // Matches Coinbase's canonical CDP JWT: nbf=now, exp=now+120s (their max).
  return new SignJWT({ uri })
    .setProtectedHeader({ alg: 'ES256', kid: keyName, nonce: crypto.randomBytes(16).toString('hex'), typ: 'JWT' })
    .setIssuer('cdp')
    .setSubject(keyName)
    .setNotBefore(nowSec)
    .setExpirationTime(nowSec + 120)
    .sign(key);
}
