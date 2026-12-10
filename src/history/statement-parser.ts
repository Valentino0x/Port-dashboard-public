import PDFParser from 'pdf2json';

export interface StatementPnLData {
  accountId: string;
  broker: 'schwab' | 'tradestation';
  periodStart: string;
  periodEnd: string;
  stGain: number;
  stLoss: number;
  ltGain: number;
  ltLoss: number;
  realizedTotal: number;
  ytdRealized: number;
  unrealized: number;
}

interface TextItem {
  x: number;
  y: number;
  text: string;
}

/** Extract structured text from PDF, reconstructing lines from character positions. */
function extractPdfPages(filePath: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const parser = new PDFParser();
    parser.on('pdfParser_dataError', (err: any) => reject(err.parserError ?? err));
    parser.on('pdfParser_dataReady', (data: any) => {
      const pages: string[] = [];

      for (const page of data.Pages ?? []) {
        const items: TextItem[] = [];
        for (const t of page.Texts ?? []) {
          const text = (t.R ?? [])
            .map((r: any) => {
              try { return decodeURIComponent(r.T ?? ''); }
              catch { return r.T ?? ''; }
            })
            .join('');
          items.push({ x: t.x, y: t.y, text });
        }

        // Group by Y position (line), with tolerance
        const lineMap = new Map<number, TextItem[]>();
        for (const item of items) {
          const yKey = Math.round(item.y * 4) / 4;
          if (!lineMap.has(yKey)) lineMap.set(yKey, []);
          lineMap.get(yKey)!.push(item);
        }

        const sortedYs = [...lineMap.keys()].sort((a, b) => a - b);
        const lines: string[] = [];

        for (const y of sortedYs) {
          const lineItems = lineMap.get(y)!.sort((a, b) => a.x - b.x);
          let line = '';
          let lastEndX = -999;

          for (const item of lineItems) {
            const gap = item.x - lastEndX;
            if (gap > 0.5 && line.length > 0) line += ' ';
            line += item.text;
            lastEndX = item.x + item.text.length * 0.3;
          }

          lines.push(line.trim());
        }

        pages.push(lines.join('\n'));
      }

      resolve(pages);
    });
    parser.loadPDF(filePath);
  });
}

/** Parse a number string: handles negatives with minus sign, parenthesized negatives, dollar signs, commas. */
function parseNum(s: string): number {
  if (!s) return 0;
  const cleaned = s.replace(/[$,\s]/g, '');
  const negMatch = cleaned.match(/^\((.+)\)$/);
  if (negMatch) return -parseFloat(negMatch[1]!);
  return parseFloat(cleaned) || 0;
}

/** Parse a number with trailing minus sign (futures format): "109,726.08-" → -109726.08 */
function parseTrailingMinus(s: string): number {
  if (!s) return 0;
  const cleaned = s.replace(/[$,\s]/g, '');
  if (cleaned.endsWith('-')) return -parseFloat(cleaned.slice(0, -1));
  return parseFloat(cleaned) || 0;
}

/** Detect broker/statement format from PDF text. */
export function detectBroker(text: string): 'schwab' | 'schwab-futures' | 'tradestation' | null {
  const lower = text.toLowerCase();
  if (lower.includes('gainskeeper')) return 'tradestation';
  if (lower.includes('net futures profit or loss')) return 'schwab-futures';
  if (lower.includes('ainor(loss)summary') || lower.includes('ain or (loss) summary')) return 'schwab';
  return null;
}

/**
 * Parse a Schwab monthly brokerage statement PDF.
 * Extracts from "Gain or (Loss) Summary" section on page 2.
 *
 * Layout (reconstructed from position-based text):
 *   G ainor(Loss)Summary
 *   Short-Term(ST) Long-Term(LT) ...
 *   G ain (Loss) Net  G ain (Loss) Net ...
 *   This 13,540.57 (22,785.97) (9,245.40) 0.00 0.00 0.00
 *   Period
 *   YTD ...
 *   25,303.00 0.00
 *   Unrealized ($538.08),
 */
export async function parseSchwabStatement(filePath: string): Promise<StatementPnLData> {
  const pages = await extractPdfPages(filePath);
  const allText = pages.join('\n');

  // Extract account number (format: 4910-7366)
  const acctMatch = allText.match(/(\d{4})-(\d{4})/);
  if (!acctMatch) throw new Error('Could not find account number in Schwab statement');
  const accountId = acctMatch[1] + acctMatch[2];

  // Extract period from filename: "Brokerage Statement_2026-02-28_366.PDF"
  const fileMatch = filePath.match(/(\d{4})-(\d{2})-(\d{2})/);
  let periodStart: string;
  let periodEnd: string;

  if (fileMatch) {
    periodEnd = `${fileMatch[1]}-${fileMatch[2]}-${fileMatch[3]}`;
    periodStart = `${fileMatch[1]}-${fileMatch[2]}-01`;
  } else {
    const dateMatch = allText.match(/(\w+)\s*(\d{1,2})\s*[-–]\s*(\d{1,2})\s*,\s*(\d{4})/);
    if (!dateMatch) throw new Error('Could not determine statement period');
    periodStart = formatDate(dateMatch[1]!, dateMatch[2]!, dateMatch[4]!);
    periodEnd = formatDate(dateMatch[1]!, dateMatch[3]!, dateMatch[4]!);
  }

  let stGain = 0, stLoss = 0, ltGain = 0, ltLoss = 0, ytdRealized = 0, unrealized = 0;

  // Find the page containing "Gain or (Loss) Summary"
  for (const pageText of pages) {
    if (!pageText.match(/ainor\(Loss\)Summary/i) &&
        !pageText.match(/ain\s+or\s*\(\s*Loss\s*\)\s*Summary/i)) continue;

    const lines = pageText.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;

      // The "This Period" data line has 6 numbers: ST Gain, ST Loss, ST Net, LT Gain, LT Loss, LT Net
      // e.g.: "This 13,540.57 (22,785.97) (9,245.40) 0.00 0.00 0.00"
      // or: "13,540.57 (22,785.97) (9,245.40) 0.00 0.00 0.00"
      const numPattern = /\(?-?\d[\d,]*\.\d{2}\)?/g;
      const lineNums = line.match(numPattern);

      if (lineNums && lineNums.length >= 6 && (line.match(/^This\b/i) || (i > 0 && lines[i - 1]!.match(/Net/i)))) {
        stGain = parseNum(lineNums[0]!);
        stLoss = parseNum(lineNums[1]!);
        // [2] = ST net (skip)
        ltGain = parseNum(lineNums[3]!);
        ltLoss = parseNum(lineNums[4]!);
        // [5] = LT net (skip)
        continue;
      }

      // YTD line: the "YTD" label is on one line, numbers typically on the next
      // e.g.: "YTD 10.075%-11.825%"  then "25,303.00 0.00"
      // The YTD label line often has margin rate percentages mixed in, so always
      // prefer the next line for the actual YTD numbers.
      if (line.match(/^YTD\b/i)) {
        if (i + 1 < lines.length) {
          const nextNums = lines[i + 1]!.match(/\(?-?\d[\d,]*\.\d{2}\)?/g);
          if (nextNums) {
            ytdRealized = nextNums.reduce((sum, n) => sum + parseNum(n), 0);
          }
        }
        continue;
      }

      // Unrealized line: "Unrealized ($538.08),"
      if (line.match(/Unrealized/i)) {
        const uNums = line.match(/\(?\$?-?\d[\d,]*\.\d{2}\)?/g);
        if (uNums && uNums.length >= 1) {
          unrealized = parseNum(uNums[uNums.length - 1]!);
        }
      }
    }

    break; // Found gain/loss page
  }

  const realizedTotal = stGain + stLoss + ltGain + ltLoss;

  return {
    accountId,
    broker: 'schwab',
    periodStart,
    periodEnd,
    stGain,
    stLoss,
    ltGain,
    ltLoss,
    realizedTotal,
    ytdRealized,
    unrealized,
  };
}

/**
 * Parse a TradeStation GainsKeeper report PDF.
 * Clean text format with labeled fields:
 *   Short Term Gain 121,367.60    Long Term Gain 320.60
 *   Short Term Loss -119,511.14   Long Term Loss -2,578.95
 *   ...
 *   Realized Gain/Loss -3,763.92
 */
export async function parseTradeStationReport(filePath: string): Promise<StatementPnLData> {
  const pages = await extractPdfPages(filePath);
  const page1 = pages[0] ?? '';

  // Extract account number from filename: R_10000000_20260101_20261231.pdf
  const fileAcctMatch = filePath.match(/R_(\d+)_/);
  const textAcctMatch = page1.match(/Account:\s*(\d+)/i);
  const accountId = fileAcctMatch?.[1] ?? textAcctMatch?.[1];
  if (!accountId) throw new Error('Could not find account number in TradeStation report');

  // Extract date range from filename
  const dateRangeMatch = filePath.match(/R_\d+_(\d{8})_(\d{8})/);
  let periodStart: string;
  let periodEnd: string;

  if (dateRangeMatch) {
    periodStart = `${dateRangeMatch[1]!.slice(0, 4)}-${dateRangeMatch[1]!.slice(4, 6)}-${dateRangeMatch[1]!.slice(6, 8)}`;
    periodEnd = `${dateRangeMatch[2]!.slice(0, 4)}-${dateRangeMatch[2]!.slice(4, 6)}-${dateRangeMatch[2]!.slice(6, 8)}`;
  } else {
    // Text: "01/01/2026 -- 12/31/2026"
    const textDateMatch = page1.match(/(\d{2}\/\d{2}\/\d{4})\s*--\s*(\d{2}\/\d{2}\/\d{4})/);
    if (!textDateMatch) throw new Error('Could not determine report date range');
    periodStart = parseDateMMDDYYYY(textDateMatch[1]!);
    periodEnd = parseDateMMDDYYYY(textDateMatch[2]!);
  }

  let stGain = 0, stLoss = 0, ltGain = 0, ltLoss = 0, realizedTotal = 0;

  const lines = page1.split('\n');

  for (const line of lines) {
    // Lines may have both ST and LT on the same line, e.g.:
    // "Short Term Gain 121,367.60 Long Term Gain 320.60"
    const stGainMatch = line.match(/Short\s+Term\s+Gain\s+(-?[\d,]+\.\d{2})/i);
    if (stGainMatch) stGain = parseNum(stGainMatch[1]!);

    const stLossMatch = line.match(/Short\s+Term\s+Loss\s+(-?[\d,]+\.\d{2})/i);
    if (stLossMatch) stLoss = parseNum(stLossMatch[1]!);

    const ltGainMatch = line.match(/Long\s+Term\s+Gain\s+(-?[\d,]+\.\d{2})/i);
    if (ltGainMatch) ltGain = parseNum(ltGainMatch[1]!);

    const ltLossMatch = line.match(/Long\s+Term\s+Loss\s+(-?[\d,]+\.\d{2})/i);
    if (ltLossMatch) ltLoss = parseNum(ltLossMatch[1]!);

    // "Realized Gain/Loss -3,763.92"
    const realizedMatch = line.match(/^Realized\s+Gain\/Loss\s+(-?[\d,]+\.\d{2})/i);
    if (realizedMatch) realizedTotal = parseNum(realizedMatch[1]!);
  }

  if (realizedTotal === 0) {
    realizedTotal = stGain + stLoss + ltGain + ltLoss;
  }

  return {
    accountId,
    broker: 'tradestation',
    periodStart,
    periodEnd,
    stGain,
    stLoss,
    ltGain,
    ltLoss,
    realizedTotal,
    ytdRealized: 0,
    unrealized: 0,
  };
}

/**
 * Parse a Schwab monthly futures statement PDF.
 * Summary section at the end has:
 *   NET FUTURES PROFIT OR LOSS    6,126.71     6,126.71
 *   FUTURES OPEN TRADE EQUITY     7,212.50     7,212.50
 * Numbers use trailing "-" for negatives (e.g., 109,726.08-).
 */
export async function parseSchwabFuturesStatement(filePath: string): Promise<StatementPnLData> {
  const pages = await extractPdfPages(filePath);
  const allText = pages.join('\n');

  // Account number: "GMI ACCOUNT NUMBER: D SCHFUT00"
  const acctMatch = allText.match(/GMI\s+ACCOUNT\s+NUMBER:\s*D?\s*(\S+)/i);
  if (!acctMatch) throw new Error('Could not find account number in Schwab futures statement');
  const accountId = acctMatch[1]!.trim();

  // Statement date: "STATEMENT DATE: FEB 27, 2026"
  const dateMatch = allText.match(/STATEMENT\s+DATE:\s*(\w+)\s+(\d{1,2}),?\s*(\d{4})/i);
  let periodEnd: string;
  let periodStart: string;

  if (dateMatch) {
    periodEnd = formatDate(dateMatch[1]!, dateMatch[2]!, dateMatch[3]!);
    // Month start
    const [y, m] = periodEnd.split('-');
    periodStart = `${y}-${m}-01`;
  } else {
    // Fallback to filename: "Monthly Futures_2026-02-27_366.PDF"
    const fileMatch = filePath.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!fileMatch) throw new Error('Could not determine statement date');
    periodEnd = `${fileMatch[1]}-${fileMatch[2]}-${fileMatch[3]}`;
    periodStart = `${fileMatch[1]}-${fileMatch[2]}-01`;
  }

  let realizedTotal = 0;
  let unrealized = 0;

  const lines = allText.split('\n');
  for (const line of lines) {
    // "NET FUTURES PROFIT OR LOSS    6,126.71    6,126.71"
    // or "NET FUTURES PROFIT OR LOSS    109,726.08-    109,726.08-"
    const pnlMatch = line.match(/NET\s+FUTURES\s+PROFIT\s+OR\s+LOSS\s+([\d,]+\.\d{2}-?)/i);
    if (pnlMatch) {
      realizedTotal = parseTrailingMinus(pnlMatch[1]!);
    }

    // "FUTURES OPEN TRADE EQUITY    7,212.50    7,212.50"
    const equityMatch = line.match(/FUTURES\s+OPEN\s+TRADE\s+EQUITY\s+([\d,]+\.\d{2}-?)/i);
    if (equityMatch) {
      unrealized = parseTrailingMinus(equityMatch[1]!);
    }
  }

  return {
    accountId,
    broker: 'schwab',
    periodStart,
    periodEnd,
    stGain: 0,
    stLoss: 0,
    ltGain: 0,
    ltLoss: 0,
    realizedTotal,
    ytdRealized: 0, // Monthly statement, no YTD total
    unrealized,
  };
}

/** Auto-detect and parse any supported statement PDF. */
export async function parseStatement(filePath: string): Promise<StatementPnLData> {
  const pages = await extractPdfPages(filePath);
  const allText = pages.join('\n');
  const broker = detectBroker(allText);

  if (broker === 'schwab') return parseSchwabStatement(filePath);
  if (broker === 'schwab-futures') return parseSchwabFuturesStatement(filePath);
  if (broker === 'tradestation') return parseTradeStationReport(filePath);

  throw new Error(`Unrecognized statement format`);
}

// ── Helpers ──

function formatDate(monthName: string, day: string, year: string): string {
  const months: Record<string, string> = {
    jan: '01', january: '01', feb: '02', february: '02',
    mar: '03', march: '03', apr: '04', april: '04',
    may: '05', jun: '06', june: '06', jul: '07', july: '07',
    aug: '08', august: '08', sep: '09', september: '09',
    oct: '10', october: '10', nov: '11', november: '11',
    dec: '12', december: '12',
  };
  const mm = months[monthName.toLowerCase()] ?? '01';
  return `${year}-${mm}-${String(parseInt(day)).padStart(2, '0')}`;
}

function parseDateMMDDYYYY(s: string): string {
  const [mm, dd, yyyy] = s.split('/');
  return `${yyyy}-${mm!.padStart(2, '0')}-${dd!.padStart(2, '0')}`;
}
