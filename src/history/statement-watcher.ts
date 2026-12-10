import fs from 'fs';
import path from 'path';
import { importStatement } from './statement-import';

let watcher: fs.FSWatcher | null = null;
const pendingFiles = new Set<string>();

/** Start watching the statements directory for new PDFs. */
export function startStatementWatcher(dir: string): void {
  if (watcher) return;

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  watcher = fs.watch(dir, (eventType, filename) => {
    if (!filename || !filename.toLowerCase().endsWith('.pdf')) return;
    if (pendingFiles.has(filename)) return;

    pendingFiles.add(filename);

    // Wait 1s for write completion before importing
    setTimeout(async () => {
      pendingFiles.delete(filename);
      const filePath = path.join(dir, filename);
      if (!fs.existsSync(filePath)) return;

      console.log(`[statements] Detected new file: ${filename}`);
      await importStatement(filePath);
    }, 1000);
  });

  console.log(`[statements] Watching ${dir} for new PDFs`);
}

/** Stop watching the statements directory. */
export function stopStatementWatcher(): void {
  if (watcher) {
    watcher.close();
    watcher = null;
    console.log('[statements] Watcher stopped');
  }
}
