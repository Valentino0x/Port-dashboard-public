/**
 * How the checklist's saves go on the wire. Pure (no DOM), so
 * tests/checklist-ui.test.ts checks it.
 *
 * The trader's answers go as keepalive requests: one started as the page goes
 * away (a reload, the window closed at the end of the day; drafts.tsx sends
 * every unsaved field on pagehide) still reaches the server, and a save
 * already in flight isn't cut off. PUT and DELETE work with keepalive;
 * sendBeacon can only POST. Chromium allows 64 KB of keepalive bodies in
 * flight across the page, so a long body (a game plan can run to 200,000
 * characters) goes as an ordinary request.
 */

export const KEEPALIVE_MAX_BYTES = 16_000;

const encoder = new TextEncoder();

/** A JSON write of one of the trader's answers. */
export function answerInit(method: string, body?: unknown): RequestInit {
  const json = JSON.stringify(body ?? {});
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: json,
    keepalive: encoder.encode(json).length <= KEEPALIVE_MAX_BYTES,
  };
}
