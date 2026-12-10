// Headless page renderer for the backend (src/daily-five/render.ts): turns
// local HTML files into PNG screenshots or Letter PDFs, then exits.
//   electron render-pages.cjs <jobs.json>
//   jobs.json: { jobs: [{ html, png: { path, width, height } } | { html, pdf: { path, footer } }] }
// Prints one line `{"results":[{ok, error?}, …]}` on stdout. Runs with its own
// throwaway profile so it never touches the desktop app's session or lock.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const jobFile = process.argv.slice(2).filter((a) => !a.startsWith('--')).pop();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-render-'));
app.setName('pcc-render');
app.setPath('userData', profile);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function settle(win) {
  for (let i = 0; i < 40; i++) {
    try {
      const ok = await win.webContents.executeJavaScript('document.readyState === "complete" && document.fonts.status === "loaded"');
      if (ok) break;
    } catch { /* page still loading */ }
    await sleep(50);
  }
  await sleep(120);
}

// A window can't be taller than the screen (a 1350px card on a 1080p display
// is clamped to ~1030 and the capture comes back short), so the page is laid
// out through DevTools device-metrics emulation at the exact size instead.
// The window must be offscreen (it keeps producing frames — a hidden normal
// window never paints, and the screenshot waits forever), and DevTools is
// attached only after the page loads (attaching to a blank one crashed).
async function png(job) {
  const { width, height } = job.png;
  const win = new BrowserWindow({ show: false, width: 800, height: 600, frame: false, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true } });
  const dbg = win.webContents.debugger;
  try {
    win.webContents.setFrameRate(30);
    await win.loadFile(job.html);
    dbg.attach('1.3');
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await settle(win);
    const inner = await win.webContents.executeJavaScript('[innerWidth, innerHeight]');
    if (inner[0] !== width || inner[1] !== height) throw new Error(`viewport ${inner.join('x')}, wanted ${width}x${height}`);
    const { data } = await dbg.sendCommand('Page.captureScreenshot', {
      format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 }, captureBeyondViewport: true,
    });
    const buf = Buffer.from(data, 'base64');
    // PNG IHDR: width and height at bytes 16–23.
    if (buf.readUInt32BE(16) !== width || buf.readUInt32BE(20) !== height) throw new Error(`capture ${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}, wanted ${width}x${height}`);
    fs.writeFileSync(job.png.path, buf);
  } finally {
    try { dbg.detach(); } catch { /* already gone */ }
    win.destroy();
  }
}

async function pdf(job) {
  const win = new BrowserWindow({ show: false, width: 816, height: 1056, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    await win.loadFile(job.html);
    await settle(win);
    const data = await win.webContents.printToPDF({
      pageSize: 'Letter',
      printBackground: true,
      margins: { top: 0.45, bottom: 0.55, left: 0.5, right: 0.5 },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: job.pdf.footer || '<span></span>',
    });
    fs.writeFileSync(job.pdf.path, data);
  } finally {
    win.destroy();
  }
}

app.on('window-all-closed', () => { /* keep running until the jobs finish */ });

app.whenReady().then(async () => {
  const results = [];
  try {
    const { jobs } = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    for (const job of jobs) {
      try {
        if (job.png) await png(job);
        else if (job.pdf) await pdf(job);
        else throw new Error('unknown job');
        results.push({ ok: true });
      } catch (e) {
        results.push({ ok: false, error: String(e && e.message ? e.message : e) });
      }
    }
  } catch (e) {
    results.push({ ok: false, error: `bad job file: ${String(e)}` });
  }
  process.stdout.write(`${JSON.stringify({ results })}\n`);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* locked files go with the temp dir */ }
  app.exit(0);
});
