import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTweet, PROFILES, PROFILE_NAMES, UnknownProfileError, classify } from '../../src/tweet-feed/parser';
import type { FlowAlert } from '../../src/tweet-feed/parser';
import { direction, logicalLines, parseFlowLine, premiumToUsd } from '../../src/tweet-feed/parser/ctl';
import { monthlyExpiry, osiSymbol, resolveExpiry, thirdFriday, tweetCalendarDate } from '../../src/tweet-feed/parser/expiry';
import { extractCashtags } from '../../src/tweet-feed/parser/cashtags';

/** The spec's fixed "tweet date": Saturday 2026-10-24. */
const TWEET_DATE = '2026-10-24';

const ctl = (text: string, tweetDate: string | Date = TWEET_DATE, mediaCount?: number) =>
  parseTweet(text, { profile: 'ctl', tweetDate, mediaCount });

/** Parse one flow line and compare every field the spec names (lineNo/rawLine checked separately). */
function expectLine(line: string, want: Omit<FlowAlert, 'lineNo' | 'rawLine'>) {
  const r = ctl(line);
  assert.equal(r.kind, 'flow', `${line} → kind`);
  assert.equal(r.alerts.length, 1, `${line} → one alert`);
  const { lineNo, rawLine, ...got } = r.alerts[0];
  assert.equal(lineNo, 1);
  assert.equal(rawLine, line);
  assert.deepEqual(got, want, line);
}

// ── Every line from the spec (real @CTLNews posts), tweet date 2026-10-24 ─────

test('ctl: 2000 $EWY November 156 put seller $8.03 ($1.6M Premium)', () => {
  expectLine('2000 $EWY November 156 put seller $8.03 ($1.6M Premium)', {
    ticker: 'EWY', qty: 2000, expiryText: 'November', expiryDate: '2026-11-20', strike: 156, right: 'P', side: 'seller',
    direction: 'bullish', price: 8.03, premiumUsd: 1_600_000, note: null, osiSymbol: 'EWY261120P00156000',
  });
});

test('ctl: 1500 $SIL April 2027 - 65 put seller $2.80 ($420K Premium)', () => {
  expectLine('1500 $SIL April 2027 - 65 put seller $2.80 ($420K Premium)', {
    ticker: 'SIL', qty: 1500, expiryText: 'April 2027', expiryDate: '2027-04-16', strike: 65, right: 'P', side: 'seller',
    direction: 'bullish', price: 2.8, premiumUsd: 420_000, note: null, osiSymbol: 'SIL270416P00065000',
  });
});

test('ctl: 4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)', () => {
  expectLine('4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)', {
    ticker: 'IWM', qty: 4000, expiryText: 'November 6th', expiryDate: '2026-11-06', strike: 275, right: 'C', side: 'buyer',
    direction: 'bullish', price: 3.31, premiumUsd: 1_320_000, note: null, osiSymbol: 'IWM261106C00275000',
  });
});

test('ctl: 2868 $AMZN October 21st - 262.5 calls $1.85 ($530K Premium) — a past day rolls to next year', () => {
  expectLine('2868 $AMZN October 21st - 262.5 calls $1.85 ($530K Premium)', {
    ticker: 'AMZN', qty: 2868, expiryText: 'October 21st', expiryDate: '2027-10-21', strike: 262.5, right: 'C', side: 'buyer',
    direction: 'bullish', price: 1.85, premiumUsd: 530_000, note: null, osiSymbol: 'AMZN271021C00262500',
  });
});

test('ctl: 108 $NOC November 505 put seller $16.79 ($181K Premium)', () => {
  expectLine('108 $NOC November 505 put seller $16.79 ($181K Premium)', {
    ticker: 'NOC', qty: 108, expiryText: 'November', expiryDate: '2026-11-20', strike: 505, right: 'P', side: 'seller',
    direction: 'bullish', price: 16.79, premiumUsd: 181_000, note: null, osiSymbol: 'NOC261120P00505000',
  });
});

test('ctl: 121 $TTWO November 27th - 200 put seller $10.59 ($128K Premium)', () => {
  expectLine('121 $TTWO November 27th - 200 put seller $10.59 ($128K Premium)', {
    ticker: 'TTWO', qty: 121, expiryText: 'November 27th', expiryDate: '2026-11-27', strike: 200, right: 'P', side: 'seller',
    direction: 'bullish', price: 10.59, premiumUsd: 128_000, note: null, osiSymbol: 'TTWO261127P00200000',
  });
});

test('ctl: 72 $SNOW September 2027 - 530 calls $23.42 ($168K Premium)', () => {
  expectLine('72 $SNOW September 2027 - 530 calls $23.42 ($168K Premium)', {
    ticker: 'SNOW', qty: 72, expiryText: 'September 2027', expiryDate: '2027-09-17', strike: 530, right: 'C', side: 'buyer',
    direction: 'bullish', price: 23.42, premiumUsd: 168_000, note: null, osiSymbol: 'SNOW270917C00530000',
  });
});

test('ctl: 1490 $MLTX November 10 calls $0.80 ($119K Premium) — one number, no dash: the strike, flagged', () => {
  expectLine('1490 $MLTX November 10 calls $0.80 ($119K Premium)', {
    ticker: 'MLTX', qty: 1490, expiryText: 'November', expiryDate: '2026-11-20', strike: 10, right: 'C', side: 'buyer',
    direction: 'bullish', price: 0.8, premiumUsd: 119_000, note: 'ambiguous-expiry', osiSymbol: 'MLTX261120C00010000',
  });
});

test('ctl: 265 $HUM June 2027 - 400 puts 51.01 ($1.35M Premium) — price without $', () => {
  expectLine('265 $HUM June 2027 - 400 puts 51.01 ($1.35M Premium)', {
    ticker: 'HUM', qty: 265, expiryText: 'June 2027', expiryDate: '2027-06-17', strike: 400, right: 'P', side: 'buyer',
    direction: 'bearish', price: 51.01, premiumUsd: 1_350_000, note: null, osiSymbol: 'HUM270617P00400000',
  });
});

test('ctl: 500 $TXN October 23rd - 285 call seller $6.35 ($317K Premium) — rolls to a Saturday, flagged', () => {
  expectLine('500 $TXN October 23rd - 285 call seller $6.35 ($317K Premium)', {
    ticker: 'TXN', qty: 500, expiryText: 'October 23rd', expiryDate: '2027-10-23', strike: 285, right: 'C', side: 'seller',
    direction: 'bearish', price: 6.35, premiumUsd: 317_000, note: 'weekend-expiry', osiSymbol: 'TXN271023C00285000',
  });
});

test('ctl: 300 $AMZN November 2nd - 265 call seller $7.95 ($238K Premium) - over $1M Premium now', () => {
  expectLine('300 $AMZN November 2nd - 265 call seller $7.95 ($238K Premium) - over $1M Premium now', {
    ticker: 'AMZN', qty: 300, expiryText: 'November 2nd', expiryDate: '2026-11-02', strike: 265, right: 'C', side: 'seller',
    direction: 'bearish', price: 7.95, premiumUsd: 238_000, note: 'over $1M Premium now', osiSymbol: 'AMZN261102C00265000',
  });
});

test('ctl: 993 $NOW October 23rd - 147 calls $2.28 ($226K Premium)', () => {
  expectLine('993 $NOW October 23rd - 147 calls $2.28 ($226K Premium)', {
    ticker: 'NOW', qty: 993, expiryText: 'October 23rd', expiryDate: '2027-10-23', strike: 147, right: 'C', side: 'buyer',
    direction: 'bullish', price: 2.28, premiumUsd: 226_000, note: 'weekend-expiry', osiSymbol: 'NOW271023C00147000',
  });
});

// ── Whole tweets ─────────────────────────────────────────────────────────────

test('ctl: a multi-line post yields one alert per line, numbered by its line in the text', () => {
  const text = [
    'Unusual options activity 🚨',
    '',
    '4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)',
    '108 $NOC November 505 put seller $16.79 ($181K Premium)',
    '',
    'https://t.co/abc123',
  ].join('\n');
  const r = ctl(text);
  assert.equal(r.kind, 'flow');
  assert.deepEqual(r.alerts.map((a) => [a.lineNo, a.ticker]), [[3, 'IWM'], [4, 'NOC']]);
  assert.deepEqual(r.cashtags, ['IWM', 'NOC']);
});

test('ctl: a premium group wrapped onto its own line is joined back onto the line above', () => {
  const r = ctl('2000 $EWY November 156 put seller $8.03\n($1.6M Premium)');
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].lineNo, 1);
  assert.equal(r.alerts[0].rawLine, '2000 $EWY November 156 put seller $8.03 ($1.6M Premium)');
  assert.equal(r.alerts[0].premiumUsd, 1_600_000);
  assert.deepEqual(logicalLines('a\n\n($420K Premium)\nb'), [{ lineNo: 1, text: 'a ($420K Premium)' }, { lineNo: 4, text: 'b' }]);
  assert.deepEqual(logicalLines('($420K Premium)'), [{ lineNo: 1, text: '($420K Premium)' }], 'nothing above: left alone');
});

test('ctl: a news tweet is news — no alerts, cashtags kept', () => {
  const r = ctl("Fed's Waller: a cut in December is likely if the data cooperates. $SPY $QQQ little changed; $TLT bid.");
  assert.equal(r.kind, 'news');
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.cashtags, ['SPY', 'QQQ', 'TLT']);
});

test('ctl: a chart-only tweet is a chart; nothing at all is other; a long caption is news', () => {
  assert.equal(ctl('$NVDA daily', TWEET_DATE, 1).kind, 'chart');
  assert.equal(ctl('https://t.co/xyz', TWEET_DATE, 1).kind, 'chart');
  assert.equal(ctl('', TWEET_DATE, 2).kind, 'chart');
  assert.equal(ctl('', TWEET_DATE, 0).kind, 'other');
  assert.equal(ctl('$NVDA daily', TWEET_DATE, 0).kind, 'news');
  assert.equal(ctl('line one\nline two', TWEET_DATE, 1).kind, 'news');
  assert.equal(ctl('x'.repeat(81), TWEET_DATE, 1).kind, 'news');
  assert.equal(classify('', 1, 0), 'flow');
});

test('ctl: lines that look flow-ish but are not never parse (no false positives)', () => {
  const garbage = [
    'Breaking: 2000 shares of $EWY changed hands at $156 ahead of the November print',
    '$AMZN 262 calls looking juicy into earnings',
    '2000 EWY November 156 put seller $8.03 ($1.6M Premium)',
    '500 $TXN may rally 285 points, calls for a $6.35 target',
    '2000 $EWY November 156 puts',
    'November 156 put seller $8.03 ($1.6M Premium)',
    '2000 $EWY November 6th calls $3.31',
    '($1.6M Premium)',
  ];
  for (const line of garbage) {
    const r = ctl(line);
    assert.deepEqual(r.alerts, [], line);
    assert.equal(r.kind, 'news', line);
  }
});

// ── Variants the spec asks for ───────────────────────────────────────────────

test('ctl: right and side tokens — buyers and sellers, plural and singular', () => {
  const at = (rs: string) => ctl(`100 $SPY November 600 ${rs} $5.00`).alerts[0];
  assert.deepEqual([at('calls').right, at('calls').side, at('calls').direction], ['C', 'buyer', 'bullish']);
  assert.deepEqual([at('puts').right, at('puts').side, at('puts').direction], ['P', 'buyer', 'bearish']);
  assert.deepEqual([at('call seller').side, at('call seller').direction], ['seller', 'bearish']);
  assert.deepEqual([at('put seller').side, at('put seller').direction], ['seller', 'bullish']);
  assert.deepEqual([at('call buyer').side, at('call buyer').direction], ['buyer', 'bullish']);
  assert.deepEqual([at('put buyer').side, at('put buyer').direction], ['buyer', 'bearish']);
  assert.deepEqual([at('call').right, at('call').side], ['C', 'buyer']);
  assert.deepEqual([at('put').right, at('put').side], ['P', 'buyer']);
  assert.deepEqual([at('CALLS').right, at('Put Seller').side], ['C', 'seller']);
  assert.equal(direction('C', 'seller'), 'bearish');
  assert.equal(direction('P', 'seller'), 'bullish');
});

test('ctl: premium normalises K/M/B and plain dollars; missing premium is null', () => {
  assert.equal(premiumToUsd('1.32', 'M'), 1_320_000);
  assert.equal(premiumToUsd('9', 'M'), 9_000_000);
  assert.equal(premiumToUsd('420', 'K'), 420_000);
  assert.equal(premiumToUsd('1.2', 'B'), 1_200_000_000);
  assert.equal(premiumToUsd('500,000', undefined), 500_000);
  assert.equal(ctl('100 $SPY November 600 calls $5.00 ($500,000 premium)').alerts[0].premiumUsd, 500_000);
  assert.equal(ctl('100 $SPY November 600 calls $5.00').alerts[0].premiumUsd, null);
});

test('ctl: dash optional, day without suffix, two numbers without a dash, $ before the strike, commas in qty', () => {
  const a = ctl('2,000 $IWM November 6 - $275 calls $3.31').alerts[0];
  assert.deepEqual([a.qty, a.expiryText, a.expiryDate, a.strike], [2000, 'November 6', '2026-11-06', 275]);
  const b = ctl('4000 $IWM November 6 275 calls $3.31').alerts[0];
  assert.deepEqual([b.expiryText, b.expiryDate, b.strike, b.note], ['November 6', '2026-11-06', 275, null]);
  const c = ctl('🚨 100 $SPY Nov. 20th - 600 calls $5.00').alerts[0];
  assert.deepEqual([c.expiryText, c.expiryDate], ['Nov 20th', '2026-11-20']);
});

test('ctl: the ambiguity flag only fires when the lone number could have been a day', () => {
  assert.equal(ctl('1490 $MLTX November 10 calls $0.80').alerts[0].note, 'ambiguous-expiry');
  assert.equal(ctl('1490 $MLTX November 31 calls $0.80').alerts[0].note, 'ambiguous-expiry');
  assert.equal(ctl('2000 $EWY November 156 put seller $8.03').alerts[0].note, null, '156 is no day');
  assert.equal(ctl('2000 $EWY November 25.5 calls $8.03').alerts[0].note, null, 'a decimal is no day');
  assert.equal(ctl('1490 $MLTX November 10th - 20 calls $0.80').alerts[0].note, null, 'dash: the day');
  assert.equal(ctl('1490 $MLTX November 2027 - 10 calls $0.80').alerts[0].note, null, 'year form');
});

test('ctl: trailing text and flags share the note', () => {
  const a = ctl('1490 $MLTX November 10 calls $0.80 ($119K Premium) - unusual size').alerts[0];
  assert.equal(a.note, 'unusual size; ambiguous-expiry');
  assert.equal(ctl('993 $NOW October 23rd - 147 calls $2.28 - repeat buyer').alerts[0].note, 'repeat buyer; weekend-expiry');
});

// ── Expiry resolution ────────────────────────────────────────────────────────

test('expiry: third Fridays', () => {
  assert.equal(thirdFriday(2026, 11), '2026-11-20');
  assert.equal(thirdFriday(2027, 4), '2027-04-16');
  assert.equal(thirdFriday(2027, 9), '2027-09-17');
  assert.equal(thirdFriday(2027, 6), '2027-06-18');
  assert.equal(monthlyExpiry(2027, 6), '2027-06-17', 'Juneteenth is observed on Friday June 18, 2027: the monthly expires Thursday');
  assert.equal(monthlyExpiry(2027, 4), '2027-04-16', 'Good Friday 2027 is March 26, not an expiry Friday');
  assert.equal(monthlyExpiry(2026, 11), '2026-11-20');
  assert.equal(thirdFriday(2026, 10), '2026-10-16');
});

test('expiry: month alone takes the next occurrence — this year while its third Friday is ahead', () => {
  assert.deepEqual(resolveExpiry({ month: 11 }, TWEET_DATE), { date: '2026-11-20', flags: [] });
  assert.deepEqual(resolveExpiry({ month: 10 }, TWEET_DATE), { date: '2027-10-15', flags: [] }, 'October 2026 expired on the 16th');
  assert.deepEqual(resolveExpiry({ month: 10 }, '2026-10-16'), { date: '2026-10-16', flags: [] }, 'expiry day itself still counts');
  assert.deepEqual(resolveExpiry({ month: 4, year: 2027 }, TWEET_DATE), { date: '2027-04-16', flags: [] });
});

test('expiry: month + day rolls past days to next year and flags weekends; a day + year is exact', () => {
  assert.deepEqual(resolveExpiry({ month: 10, day: 24 }, TWEET_DATE), { date: '2026-10-24', flags: ['weekend-expiry'] }, 'today is not past');
  assert.deepEqual(resolveExpiry({ month: 10, day: 23 }, TWEET_DATE), { date: '2027-10-23', flags: ['weekend-expiry'] });
  assert.deepEqual(resolveExpiry({ month: 11, day: 2 }, TWEET_DATE), { date: '2026-11-02', flags: [] }, 'a Monday is not flagged');
  assert.deepEqual(resolveExpiry({ month: 1, day: 15, year: 2027 }, TWEET_DATE), { date: '2027-01-15', flags: [] });
  assert.deepEqual(resolveExpiry({ month: 1, day: 16, year: 2027 }, TWEET_DATE), { date: '2027-01-16', flags: ['weekend-expiry'] });
  const a = ctl('100 $SPY January 15th 2027 - 600 calls $5.00').alerts[0];
  assert.deepEqual([a.expiryText, a.expiryDate], ['January 15th 2027', '2027-01-15']);
});

test('expiry: an impossible day resolves to nothing, flagged, with no OSI symbol', () => {
  assert.deepEqual(resolveExpiry({ month: 2, day: 30 }, TWEET_DATE), { date: null, flags: ['invalid-expiry'] });
  assert.deepEqual(resolveExpiry({ month: 2, day: 29 }, '2027-01-05'), { date: '2028-02-29', flags: [] }, 'Feb 29 waits for the leap year');
  const a = ctl('100 $SPY February 30th - 600 calls $5.00').alerts[0];
  assert.deepEqual([a.expiryDate, a.osiSymbol, a.note], [null, null, 'invalid-expiry']);
});

test('expiry: the tweet date is the post\'s US-Eastern calendar date, not ingestion time', () => {
  assert.equal(tweetCalendarDate('2026-10-24'), '2026-10-24');
  assert.equal(tweetCalendarDate('2026-10-24T01:30:00Z'), '2026-10-23', '9:30 PM ET on the 23rd');
  assert.equal(tweetCalendarDate(new Date('2026-10-24T12:00:00Z')), '2026-10-24');
  const late = ctl('993 $NOW October 23rd - 147 calls $2.28', '2026-10-24T01:30:00Z').alerts[0];
  assert.deepEqual([late.expiryDate, late.note], ['2026-10-23', null], 'posted Friday evening ET: this Friday');
  assert.throws(() => tweetCalendarDate('not a date'));
});

test('osi: TICKER + YYMMDD + C|P + strike×1000 padded to 8', () => {
  assert.equal(osiSymbol('AMZN', '2025-11-21', 'C', 262.5), 'AMZN251121C00262500');
  assert.equal(osiSymbol('SPY', '2026-11-20', 'P', 600), 'SPY261120P00600000');
  assert.equal(osiSymbol('F', '2026-11-20', 'C', 12.345), 'F261120C00012345');
});

// ── Profiles and cashtags ────────────────────────────────────────────────────

test('generic profile: classifies and collects cashtags, never reads flow', () => {
  const r = parseTweet('4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)\n$spy weak', { profile: 'generic', tweetDate: TWEET_DATE });
  assert.equal(r.kind, 'news');
  assert.deepEqual(r.alerts, []);
  assert.deepEqual(r.cashtags, ['IWM', 'SPY']);
  assert.equal(parseTweet('', { profile: 'generic', tweetDate: TWEET_DATE, mediaCount: 1 }).kind, 'chart');
  assert.deepEqual(PROFILE_NAMES, ['ctl', 'generic']);
  assert.throws(() => parseTweet('x', { profile: 'nope', tweetDate: TWEET_DATE }), UnknownProfileError);
});

test('cashtags: uppercased, deduplicated, in order; class shares kept; prices are not tickers', () => {
  assert.deepEqual(extractCashtags('$brk.b and $BRK.B, $spy; $SPY again, $100 target, $aapl.'), ['BRK.B', 'SPY', 'AAPL']);
  assert.deepEqual(extractCashtags('no tags here'), []);
  assert.deepEqual(parseFlowLine('nope', 1, TWEET_DATE), null);
});

// ── Regressions from the adversarial reviews ─────────────────────────────────

test('review: smart dashes between expiry and strike parse like a hyphen', () => {
  for (const d of ['–', '—', '−', '‑']) {
    const a = ctl(`4000 $IWM November 6th ${d} 275 calls $3.31 ($1.32M Premium)`).alerts[0];
    assert.ok(a, `dash ${d}`);
    assert.deepEqual([a.expiryDate, a.strike, a.premiumUsd], ['2026-11-06', 275, 1_320_000], `dash ${d}`);
  }
  assert.equal(ctl('1500 $SIL April 2027 – 65 put seller $2.80').alerts[0].expiryDate, '2027-04-16');
});

test('review: prices with a leading dot or thousands commas; a glued letter is not a fill', () => {
  const a = ctl('1490 $MLTX November 10 calls $.80 ($119K Premium)').alerts[0];
  assert.deepEqual([a.price, a.premiumUsd], [0.8, 119_000]);
  const b = ctl('10 $SPX November 21st - 5000 calls $1,250.00 ($1.25M Premium)').alerts[0];
  assert.deepEqual([b.strike, b.price, b.premiumUsd, b.note], [5000, 1250, 1_250_000, 'weekend-expiry']);
  assert.deepEqual(ctl('2000 $EWY November 156 put seller $8.03x').alerts, []);
});

test('review: a #rank or @handle prefix is not a quantity', () => {
  assert.equal(ctl('#1 $AAPL November 300 calls $5.00 flow of the day').kind, 'news');
  assert.equal(ctl('@CTLNews 2000 $EWY November 156 put seller $8.03').kind, 'news');
  assert.equal(ctl('• 2000 $EWY November 156 put seller $8.03').alerts.length, 1, 'a bullet is still skipped');
});

test('review: a dash before a lone number makes it the strike, unflagged', () => {
  const a = ctl('4000 $IWM November - 10 calls $3.31').alerts[0];
  assert.deepEqual([a.strike, a.expiryDate, a.note], [10, '2026-11-20', null]);
});

test('review: the note never keeps list punctuation, the t.co link X appends, or the premium group', () => {
  const n = (line: string) => ctl(line).alerts[0].note;
  assert.equal(n('2000 $EWY November 156 put seller $8.03 ($1.6M Premium).'), null);
  assert.equal(n('2000 $EWY November 156 put seller $8.03, big'), 'big');
  assert.equal(n('2000 $EWY November 156 put seller $8.03; repeat'), 'repeat');
  assert.equal(n('2000 $EWY November 156 put seller $8.03 ($1.6M Premium) https://t.co/abc123'), null);
  assert.equal(n('2000 $EWY November 156 put seller $8.03 - sweep https://t.co/abc123'), 'sweep');
  const a = ctl('300 $AMZN November 2nd - 265 call seller $7.95 - big ($238K Premium)').alerts[0];
  assert.deepEqual([a.premiumUsd, a.note], [238_000, 'big'], 'note before the premium');
});

test('review: a premium that is present but unreadable is flagged, not silently dropped', () => {
  const a = ctl('2000 $EWY November 156 put seller $8.03 ($1.6MM Premium)').alerts[0];
  assert.deepEqual([a.premiumUsd, a.note], [null, '($1.6MM Premium); unparsed-premium']);
  assert.equal(ctl('2000 $EWY November 156 put seller $8.03').alerts[0].note, null, 'no premium, no flag');
});

test('review: wrapped premium with a note, and a wrapped note line, join the flow line above', () => {
  const a = ctl('300 $AMZN November 2nd - 265 call seller $7.95\n($238K Premium) - over $1M Premium now').alerts[0];
  assert.deepEqual([a.lineNo, a.premiumUsd, a.note], [1, 238_000, 'over $1M Premium now']);
  const b = ctl('300 $AMZN November 2nd - 265 call seller $7.95 ($238K Premium)\n- over $1M Premium now').alerts[0];
  assert.deepEqual([b.premiumUsd, b.note], [238_000, 'over $1M Premium now']);
  const two = ctl('2000 $EWY November 156 put seller $8.03\n- 1000 $SPY November 600 calls $5.00');
  assert.equal(two.alerts.length, 2, 'a dash line with its own cashtag is a new flow line');
});

test('review: a period glued to the cashtag stays out of the ticker and the OSI symbol', () => {
  const a = ctl('2000 $EWY. November 156 put seller $8.03').alerts[0];
  assert.deepEqual([a.ticker, a.osiSymbol], ['EWY', 'EWY261120P00156000']);
  assert.deepEqual(extractCashtags('$ES_F $NQ_F $SPY.'), ['ES_F', 'NQ_F', 'SPY']);
});

test('review: nonsense sizes never become alerts, and CR line endings are fine', () => {
  assert.deepEqual(ctl(`2000 $EWY November ${'9'.repeat(40)} put seller $8.03`).alerts, []);
  assert.deepEqual(ctl('0 $EWY November 156 put seller $8.03').alerts, []);
  assert.deepEqual(ctl('2000 $EWY November 156 put seller 0').alerts, []);
  assert.equal(ctl('2000 $EWY November 156 put seller $8.03 ($1.6M Premium)\r').alerts.length, 1);
  assert.equal(ctl('2000 $EWY November 156 put seller $8.03\r1000 $SPY November 600 calls $5.00').alerts.length, 2);
  assert.equal(parseFlowLine('2000 $EWY November 156 put seller $8.03\r', 1, TWEET_DATE)?.ticker, 'EWY');
});

test('review: Feb 29 never resolves to a date already behind the post', () => {
  assert.deepEqual(resolveExpiry({ month: 2, day: 29 }, '2028-03-01'), { date: null, flags: ['invalid-expiry'] });
  assert.deepEqual(resolveExpiry({ month: 2, day: 29 }, '2028-02-29'), { date: '2028-02-29', flags: [] });
  assert.deepEqual(resolveExpiry({ month: 2, day: 29 }, '2028-01-05'), { date: '2028-02-29', flags: [] });
});

test('review: timestamps without an offset are UTC, and impossible dates are rejected', () => {
  assert.equal(tweetCalendarDate('2026-10-24 01:30:00'), '2026-10-23', "SQLite's datetime form: 9:30 PM ET the day before");
  assert.equal(tweetCalendarDate('2026-10-24T01:30:00'), '2026-10-23');
  assert.equal(tweetCalendarDate('2026-10-24T01:30:00.000Z'), '2026-10-23');
  assert.equal(tweetCalendarDate('Sat Oct 24 01:30:00 +0000 2026'), '2026-10-23', "X's v1.1 created_at");
  assert.equal(tweetCalendarDate(' 2026-10-24 '), '2026-10-24');
  for (const bad of ['2026-13-45', '2026-02-30', '0000-00-00', '']) assert.throws(() => tweetCalendarDate(bad), bad || 'empty');
  assert.throws(() => ctl('100 $SPY November 600 calls $5', '2026-13-45'));
});

test('review: profiles carry classify; both use the shared classification', () => {
  assert.equal(PROFILES.ctl.classify('caption', 0, 1), 'chart');
  assert.equal(PROFILES.generic.classify('', 0, 0), 'other');
  assert.equal(PROFILES.ctl.classify('anything', 1, 0), 'flow');
});

test('ctl: strike before the month — 231 $BE 360 September 2027 - call seller $22.74 ($525K Premium) (seen live 2026-10-25)', () => {
  expectLine('231 $BE 360 September 2027 - call seller $22.74 ($525K Premium)', {
    ticker: 'BE', qty: 231, expiryText: 'September 2027', expiryDate: '2027-09-17', strike: 360, right: 'C', side: 'seller',
    direction: 'bearish', price: 22.74, premiumUsd: 525_000, note: null, osiSymbol: 'BE270917C00360000',
  });
  // Day form, no dash, premium missing; the strike is known so no ambiguity flag.
  expectLine('500 $AAPL 250 November 20th puts $3.10', {
    ticker: 'AAPL', qty: 500, expiryText: 'November 20th', expiryDate: '2026-11-20', strike: 250, right: 'P', side: 'buyer',
    direction: 'bearish', price: 3.1, premiumUsd: null, note: null, osiSymbol: 'AAPL261120P00250000',
  });
  // Monthly with a small strike that could have been a day: still no flag in this order.
  expectLine('100 $F 12 December calls $0.40', {
    ticker: 'F', qty: 100, expiryText: 'December', expiryDate: '2026-12-18', strike: 12, right: 'C', side: 'buyer',
    direction: 'bullish', price: 0.4, premiumUsd: null, note: null, osiSymbol: 'F261218C00012000',
  });
  // The month-first grammar still wins when it matches.
  assert.equal(parseFlowLine('2000 $EWY November 156 put seller $8.03', 1, TWEET_DATE)?.strike, 156);
  assert.equal(parseFlowLine('231 $BE September 2027 - call seller $22.74', 1, TWEET_DATE), null, 'no strike anywhere is not a flow line');
});
