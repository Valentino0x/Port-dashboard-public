import { test } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { asOfDate, parseHoldings, readSheet } from '../src/jack/holdings';

/** A one-sheet .xlsx with shared strings; `p` is the tag prefix ('x:' for VanEck's files). */
async function xlsx(rows: (string | number)[][], p = ''): Promise<Buffer> {
  const strings: string[] = [];
  const cell = (v: string | number, ref: string) => {
    if (typeof v === 'number') return `<${p}c r="${ref}"><${p}v>${v}</${p}v></${p}c>`;
    let i = strings.indexOf(v);
    if (i < 0) i = strings.push(v) - 1;
    return `<${p}c r="${ref}" t="s"><${p}v>${i}</${p}v></${p}c>`;
  };
  const body = rows.map((r, i) =>
    `<${p}row r="${i + 1}">${r.map((v, j) => (v === '' ? '' : cell(v, `${String.fromCharCode(65 + j)}${i + 1}`))).join('')}</${p}row>`).join('');
  const ns = p ? `xmlns:${p.slice(0, -1)}` : 'xmlns';
  const zip = new JSZip();
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><${p}worksheet ${ns}="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><${p}sheetData>${body}</${p}sheetData></${p}worksheet>`);
  zip.file('xl/sharedStrings.xml', `<?xml version="1.0"?><${p}sst ${ns}="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<${p}si><${p}t>${s.replace(/&/g, '&amp;')}</${p}t></${p}si>`).join('')}</${p}sst>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('State Street holdings: header row, weights, cash and footnotes skipped', async () => {
  const rows = await readSheet(await xlsx([
    ['Fund Name:', 'Technology Select Sector SPDR ETF'],
    ['Ticker Symbol:', 'XLK'],
    ['Holdings:', 'As of 19-Oct-2026'],
    [],
    ['Name', 'Ticker', 'Identifier', 'SEDOL', 'Weight', 'Sector', 'Shares Held', 'Local Currency'],
    ['APPLE INC', 'AAPL', '037833100', '2046251', 14.722357, '-', 52651043, 'USD'],
    ['NVIDIA CORP', 'NVDA', '67066G104', '2379504', 15.453773, '-', 87305679, 'USD'],
    ['BERKSHIRE HATHAWAY INC CL B', 'BRK.B', '084670702', '2073390', 1.5, '-', 1, 'USD'],
    ['US DOLLAR', '-', '-', '-', 0.12, '-', 1, 'USD'],
    [],
    ['Past performance is not a reliable indicator of future performance.'],
  ]));
  assert.equal(asOfDate(rows), '2026-10-19');
  assert.deepEqual(parseHoldings(rows), [
    { symbol: 'NVDA', name: 'NVIDIA CORP', weight: 15.453773 },
    { symbol: 'AAPL', name: 'APPLE INC', weight: 14.722357 },
    { symbol: 'BRK.B', name: 'BERKSHIRE HATHAWAY INC CL B', weight: 1.5 },
  ]);
});

test("VanEck holdings: prefixed XML, '% of Net Assets' as text, other rows skipped", async () => {
  const rows = await readSheet(await xlsx([
    ['Daily Holdings (%)  10/19/2026'],
    [],
    ['Number', 'Ticker', 'Holding Name', 'Identifier (FIGI)', 'Shares', 'Asset Class', 'Market Value (US$)', 'Notional Value', '% of Net Assets'],
    ['1', 'NVDA', 'Nvidia Corp', 'BBG000BBJQV0', '63,003,606', 'Stock', '$13,677,452,826.54', ' -- ', '20.42%'],
    ['2', 'TSM', 'Taiwan Semiconductor Manufacturing Co L', 'BBG000BD8ZK0', '15,054,572', 'Stock', '$6,326,232,245.84', ' -- ', '9.45%'],
    ['--', '--', 'Other/Cash', '--', '--', 'Cash', '$1,000.00', ' -- ', '0.01%'],
  ], 'x:'));
  assert.equal(asOfDate(rows), '2026-10-19');
  assert.deepEqual(parseHoldings(rows).map((h) => [h.symbol, h.weight]), [['NVDA', 20.42], ['TSM', 9.45]]);
});

test('a file without a holdings header is an error, not an empty fund', async () => {
  const rows = await readSheet(await xlsx([['Fund Name:', 'X'], ['Something else']]));
  assert.throws(() => parseHoldings(rows), /no holdings header/);
});
