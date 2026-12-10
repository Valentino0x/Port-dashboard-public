// Persists the multi-window layout: the main window's bounds plus every open
// panel window (its /panel/<tab>?group=X URL and bounds), so relaunching the
// desktop app puts each chart / sizer / ideas window back on the monitor it
// was on, in the same link group. Stored under Electron's userData dir, not
// in the repo.
'use strict';
const fs = require('fs');
const path = require('path');
const { app, screen } = require('electron');

const FILE = () => path.join(app.getPath('userData'), 'windows.json');

const DEFAULT_MAIN = { width: 1480, height: 940 };
const DEFAULT_PANEL = { width: 1280, height: 860 };

function load() {
  try {
    const raw = fs.readFileSync(FILE(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        main: isBounds(parsed.main) ? parsed.main : null,
        panels: Array.isArray(parsed.panels)
          ? parsed.panels.filter((p) => p && typeof p.url === 'string' && p.url.startsWith('/panel/'))
          : [],
      };
    }
  } catch {
    // first run or unreadable — start fresh
  }
  return { main: null, panels: [] };
}

function save(state) {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.writeFileSync(FILE(), JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn('[desktop] could not save window state:', String(err));
  }
}

function isBounds(b) {
  return (
    b && typeof b === 'object' &&
    ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k]))
  );
}

/**
 * Return bounds that are actually visible on a currently attached display,
 * so a window saved on an unplugged second monitor doesn't come back off-screen.
 */
function onScreen(bounds, fallback) {
  if (!isBounds(bounds)) return { ...fallback };
  const displays = screen.getAllDisplays();
  const visible = displays.some((d) => {
    const a = d.workArea;
    const overlapX = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x);
    const overlapY = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y);
    return overlapX > 120 && overlapY > 80;
  });
  return visible ? { ...bounds } : { ...fallback };
}

/** Bounds for a new pop-out: offset from the opener, clamped to its display. */
function cascadeFrom(opener) {
  const base = opener && !opener.isDestroyed() ? opener.getBounds() : null;
  if (!base) return { ...DEFAULT_PANEL };
  const display = screen.getDisplayMatching(base).workArea;
  const width = Math.min(DEFAULT_PANEL.width, display.width);
  const height = Math.min(DEFAULT_PANEL.height, display.height);
  let x = base.x + 48;
  let y = base.y + 48;
  if (x + width > display.x + display.width) x = display.x + display.width - width;
  if (y + height > display.y + display.height) y = display.y + display.height - height;
  return { x, y, width, height };
}

module.exports = { load, save, onScreen, cascadeFrom, DEFAULT_MAIN, DEFAULT_PANEL };
