import fs from 'fs';
import path from 'path';
import { parseStatement } from './statement-parser';
import { upsertStatementPnL, isStatementImported } from '../db/queries';
import { getAccountById } from '../config/accounts';

const STATEMENTS_DIR = path.resolve('data/statements');

/** Import a single statement PDF. Returns account info on success, null if skipped/failed. */
export async function importStatement(filePath: string): Promise<{
  accountId: string;
  accountTag: string;
  broker: string;
  periodEnd: string;
  realizedTotal: number;
} | null> {
  const filename = path.basename(filePath);

  // Check if already imported
  if (isStatementImported(filename)) {
    console.log(`[statements] Skipping already imported: ${filename}`);
    return null;
  }

  try {
    const data = await parseStatement(filePath);

    // Look up account tag
    const account = getAccountById(data.accountId);
    const accountTag = account?.tag ?? `${data.broker.toUpperCase()}-${data.accountId}`;

    upsertStatementPnL(data, accountTag, filename);

    console.log(
      `[statements] Imported ${filename}: ${accountTag} (${data.broker}) ` +
      `period ${data.periodStart} to ${data.periodEnd}, ` +
      `realized=${data.realizedTotal.toFixed(2)}, ytd=${data.ytdRealized.toFixed(2)}`
    );

    return {
      accountId: data.accountId,
      accountTag,
      broker: data.broker,
      periodEnd: data.periodEnd,
      realizedTotal: data.realizedTotal,
    };
  } catch (err) {
    console.error(`[statements] Failed to import ${filename}:`, String(err));
    return null;
  }
}

/** Scan the statements directory and import any new PDFs. */
export async function scanStatementDirectory(): Promise<number> {
  if (!fs.existsSync(STATEMENTS_DIR)) {
    fs.mkdirSync(STATEMENTS_DIR, { recursive: true });
    return 0;
  }

  const files = fs.readdirSync(STATEMENTS_DIR)
    .filter((f) => f.toLowerCase().endsWith('.pdf'));

  let imported = 0;
  for (const file of files) {
    const result = await importStatement(path.join(STATEMENTS_DIR, file));
    if (result) imported++;
  }

  if (imported > 0) {
    console.log(`[statements] Scan complete: ${imported} new statement(s) imported`);
  }
  return imported;
}

export { STATEMENTS_DIR };
