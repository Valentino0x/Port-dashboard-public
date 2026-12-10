/**
 * Universe import parsing — pasted ticker lists and uploaded spreadsheets.
 *
 * Paste box accepts anything reasonable: newline/comma/space separated,
 * optional $ prefixes, or a pasted CSV with extra columns (only the ticker
 * column survives). Uploads accept .xlsx/.xlsm (exceljs) and .csv/.txt.
 */
import ExcelJS from 'exceljs';

/** AAPL, BRK.B, RDS-A style symbols. */
const TICKER_RE = /^[A-Z][A-Z0-9.\-/]{0,9}$/;
const HEADER_WORDS = new Set(['TICKER', 'TICKERS', 'SYMBOL', 'SYMBOLS', 'NAME', 'COMPANY', 'SECURITY']);

/** Normalize one raw token to a ticker, or null if it isn't one. */
function cleanToken(raw: string): string | null {
  let t = raw.trim().toUpperCase().replace(/["']/g, '');
  if (!t) return null;
  if (t.startsWith('$')) t = t.slice(1);
  if (HEADER_WORDS.has(t)) return null;
  return TICKER_RE.test(t) ? t : null;
}

/**
 * Tokens from one line. Rule: if EVERY field parses as a ticker, keep them all
 * ("AAPL, MSFT, NVDA"); otherwise keep just the first valid one — which drops
 * name columns in CSV rows like "AAPL,Apple Inc." without inventing tickers
 * out of company names.
 */
function lineTokens(line: string): string[] {
  const fields = line.split(/[,;\t]/).map((f) => f.trim()).filter(Boolean);
  const source = fields.length > 1 ? fields : line.trim().split(/\s+/);
  if (source.length === 0) return [];
  const cleaned = source.map(cleanToken);
  if (cleaned.every((c) => c !== null)) return cleaned as string[];
  const first = cleaned.find((c) => c !== null);
  return first ? [first] : [];
}

/** Parse a pasted blob (or CSV/txt file contents) into a deduped ticker list. */
export function parseTickerText(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    for (const t of lineTokens(line)) seen.add(t);
  }
  return [...seen];
}

/** Parse an uploaded file (xlsx/xlsm via exceljs, anything else as text). */
export async function parseTickerUpload(buffer: Buffer, filename: string): Promise<string[]> {
  if (/\.xls$/i.test(filename)) {
    throw new Error('Legacy .xls is not supported — save as .xlsx or .csv and re-upload.');
  }
  if (/\.(xlsx|xlsm)$/i.test(filename)) return parseXlsx(buffer);
  return parseTickerText(buffer.toString('utf8'));
}

async function parseXlsx(buffer: Buffer): Promise<string[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const seen = new Set<string>();

  for (const ws of wb.worksheets) {
    if (ws.rowCount === 0) continue;

    // Prefer a column whose header says ticker/symbol; else use column 1.
    let col = 1;
    let headerRow = 0;
    const first = ws.getRow(1);
    first.eachCell((cell, colNumber) => {
      const v = String(cell.text ?? '').trim().toUpperCase();
      if (v === 'TICKER' || v === 'TICKERS' || v === 'SYMBOL' || v === 'SYMBOLS') {
        col = colNumber;
        headerRow = 1;
      }
    });

    ws.eachRow((row, rowNumber) => {
      if (rowNumber === headerRow) return;
      const t = cleanToken(String(row.getCell(col).text ?? ''));
      if (t) seen.add(t);
    });

    if (seen.size > 0) break; // first sheet with tickers wins
  }
  return [...seen];
}
