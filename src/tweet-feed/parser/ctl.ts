/**
 * The 'ctl' profile: @CTLNews options-flow lines, as posted:
 *   2000 $EWY November 156 put seller $8.03 ($1.6M Premium)
 *   4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)
 *   1500 $SIL April 2027 - 65 put seller $2.80 ($420K Premium)
 *   300 $AMZN November 2nd - 265 call seller $7.95 ($238K Premium) - over $1M Premium now
 *
 * Grammar, one line each:
 *   qty $TICKER Month [Nth | YYYY] [-] strike (calls|puts|call seller|put seller|…) price [($premium Premium)] [- note]
 *
 * The dash between expiry and strike is optional, which makes 'November 10
 * calls' ambiguous — day or strike? A number followed by a dash is the day;
 * with no dash and only one number before calls/puts it's the strike and the
 * expiry is the monthly, flagged 'ambiguous-expiry' when the number could
 * have been a day (1–31). A '($… Premium)' or '- note' wrapped onto its own
 * line is joined back onto the line above before parsing.
 */
import { cleanTicker } from './cashtags';
import { classify } from './classify';
import { MONTH_PATTERN, monthNumber, osiSymbol, resolveExpiry } from './expiry';
import { FlowAlert, FlowDirection, FlowSide, OptionRight, ParserProfile } from './types';

/** Hyphen-minus plus the dashes phones and X substitute: en/em dash, minus sign, non-breaking hyphen. */
const DASH = String.raw`[-‐‑‒–—−]`;
/** 275 · 262.5 · 1,250.00 · .80 */
const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+`;
const URL = /https?:\/\/\S+/g;

/** qty $TICKER Month … — a leading emoji or bullet is skipped; a '#1' rank or '@user' is not a quantity. */
const HEAD = new RegExp(
  String.raw`^[^\w$#@]*(?<qty>\d{1,3}(?:,\d{3})+|\d+)\s+\$(?<ticker>[A-Za-z][A-Za-z0-9.\-]{0,9})\s+(?<month>${MONTH_PATTERN})\.?\s+(?<rest>\S.*)$`,
  'i',
);

/**
 * Everything after the month, up to the price. A day or year token must end
 * at whitespace or a dash (the lookaheads), so '156' can't be read as day 15 +
 * strike 6, and the regex backtracks to "no day" when the only number is the
 * strike. The price must end at a token boundary ('$8.03x' is not a fill).
 */
const REST = new RegExp(
  String.raw`^(?:(?<year>(?:19|20)\d{2})(?=\s|${DASH})\s*)?` +
  String.raw`(?:(?<day>\d{1,2})(?<suffix>st|nd|rd|th)?,?(?=\s|${DASH})\s*(?:(?<year2>(?:19|20)\d{2})(?=\s|${DASH})\s*)?)?` +
  String.raw`(?<dash>${DASH}\s*)?\$?(?<strike>${NUM})\s+` +
  String.raw`(?<right>calls?|puts?)(?:\s+(?<sb>sellers?|buyers?))?\s+` +
  String.raw`\$?(?<price>${NUM})(?!\w|[.,]\d)` +
  String.raw`(?<tail>.*)$`,
  'i',
);

/**
 * The other order CTL uses, strike before the month:
 *   231 $BE 360 September 2027 - call seller $22.74 ($525K Premium)
 * Tried only when the month-first grammar doesn't match. With the strike
 * already known there is no day/strike ambiguity.
 */
const HEAD_STRIKE_FIRST = new RegExp(
  String.raw`^[^\w$#@]*(?<qty>\d{1,3}(?:,\d{3})+|\d+)\s+\$(?<ticker>[A-Za-z][A-Za-z0-9.\-]{0,9})\s+\$?(?<strike>${NUM})\s+(?<month>${MONTH_PATTERN})\.?\s+(?<rest>\S.*)$`,
  'i',
);
/** After the month when the strike came first: [YYYY | Nth [YYYY]] [-] right [seller|buyer] price tail. */
const REST_AFTER_STRIKE = new RegExp(
  String.raw`^(?:(?<year>(?:19|20)\d{2})(?=\s|${DASH})\s*)?` +
  String.raw`(?:(?<day>\d{1,2})(?<suffix>st|nd|rd|th)?,?(?=\s|${DASH})\s*(?:(?<year2>(?:19|20)\d{2})(?=\s|${DASH})\s*)?)?` +
  String.raw`(?:${DASH}\s*)?` +
  String.raw`(?<right>calls?|puts?)(?:\s+(?<sb>sellers?|buyers?))?\s+` +
  String.raw`\$?(?<price>${NUM})(?!\w|[.,]\d)` +
  String.raw`(?<tail>.*)$`,
  'i',
);

/** The premium group, wherever it sits after the price. */
const PREMIUM = /\(\s*\$?(?<amount>\d+(?:,\d{3})*(?:\.\d+)?)\s*(?<unit>[kmb])?\s*premium\s*\)/i;
/** A line that is only the premium group (optionally followed by the note), wrapped off the line above. */
const WRAPPED_PREMIUM = /^\(\s*\$?\d+(?:,\d{3})*(?:\.\d+)?\s*[kmb]?\s*premium\s*\)(?:\s*[-–—:].*)?$/i;
/** A '- note' line with no cashtag in it: a continuation, not a new flow line. */
const WRAPPED_NOTE = /^[-–—]\s*\S/;
const CASHTAG = /\$[A-Za-z]/;

const UNIT: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };

const num = (s: string) => Number(s.replace(/,/g, ''));

/** Lines with their 1-based position; a wrapped premium or note line is folded into its predecessor. */
export function logicalLines(text: string): { lineNo: number; text: string }[] {
  const out: { lineNo: number; text: string }[] = [];
  text.split(/\r\n?|\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const prev = out[out.length - 1];
    const wrapped = WRAPPED_PREMIUM.test(line) || (WRAPPED_NOTE.test(line) && !CASHTAG.test(line));
    if (prev && wrapped) prev.text = `${prev.text} ${line}`;
    else out.push({ lineNo: i + 1, text: line });
  });
  return out;
}

export function direction(right: OptionRight, side: FlowSide): FlowDirection {
  return (right === 'C') === (side === 'buyer') ? 'bullish' : 'bearish';
}

/** '$1.32M' → 1320000, '$420K' → 420000, '$9M' → 9000000; plain figures are dollars. */
export function premiumToUsd(amount: string, unit: string | undefined): number {
  return Math.round(num(amount) * (UNIT[(unit ?? '').toLowerCase()] ?? 1));
}

/** Trailing text minus list punctuation at either end; null when nothing is left. */
function cleanNote(tail: string): string | null {
  const s = tail.replace(/^[\s\-–—:;,.]+/, '').replace(/[\s.,;:!”"*]+$/, '').trim();
  return s || null;
}

/** Parse one line; null when it isn't a flow line. `lineNo` is carried through. */
export function parseFlowLine(line: string, lineNo: number, tweetDate: string): FlowAlert | null {
  line = line.trim();
  // Month-first grammar, then the strike-first order.
  let head = HEAD.exec(line)?.groups;
  let rest = head ? REST.exec(head.rest)?.groups : undefined;
  let strikeFirst = false;
  if (!head || !rest) {
    head = HEAD_STRIKE_FIRST.exec(line)?.groups;
    rest = head ? REST_AFTER_STRIKE.exec(head.rest)?.groups : undefined;
    if (!head || !rest) return null;
    strikeFirst = true;
  }
  const month = monthNumber(head.month);
  if (month === null) return null;

  const qty = num(head.qty);
  const strike = num(strikeFirst ? head.strike : rest.strike);
  const price = num(rest.price);
  // Listed options: strikes under $100,000 (OSI has 8 digits), a real size and a real fill.
  if (!(qty >= 1 && qty < 1e7) || !(strike > 0 && strike < 1e5) || !(price > 0 && price < 1e6)) return null;

  const day = rest.day !== undefined ? Number(rest.day) : undefined;
  const year = rest.year !== undefined ? Number(rest.year) : rest.year2 !== undefined ? Number(rest.year2) : undefined;
  const right: OptionRight = /^c/i.test(rest.right) ? 'C' : 'P';
  const side: FlowSide = /^s/i.test(rest.sb ?? '') ? 'seller' : 'buyer';

  const flags: string[] = [];
  // Only one number and no dash on either side: the strike. If it could have been a day, say so.
  if (!strikeFirst && day === undefined && year === undefined && rest.dash === undefined && Number.isInteger(strike) && strike >= 1 && strike <= 31) {
    flags.push('ambiguous-expiry');
  }
  const expiry = resolveExpiry({ month, day, year }, tweetDate);
  flags.push(...expiry.flags);

  // The premium group can sit anywhere after the price ('- big ($238K Premium)' too); what's left is the note.
  let tail = rest.tail ?? '';
  const prem = PREMIUM.exec(tail);
  let premiumUsd: number | null = null;
  if (prem?.groups) {
    premiumUsd = premiumToUsd(prem.groups.amount, prem.groups.unit);
    tail = `${tail.slice(0, prem.index)} ${tail.slice(prem.index + prem[0].length)}`;
  } else if (/premium/i.test(tail)) {
    flags.push('unparsed-premium');
  }
  const note = [cleanNote(tail.replace(URL, ' ')), ...flags].filter(Boolean).join('; ') || null;

  const expiryText = [head.month, day !== undefined ? `${rest.day}${rest.suffix ?? ''}` : null, year !== undefined ? String(year) : null]
    .filter(Boolean).join(' ');
  const ticker = cleanTicker(head.ticker);

  return {
    lineNo,
    rawLine: line,
    ticker,
    qty,
    expiryText,
    expiryDate: expiry.date,
    strike,
    right,
    side,
    direction: direction(right, side),
    price,
    premiumUsd,
    note,
    osiSymbol: expiry.date ? osiSymbol(ticker, expiry.date, right, strike) : null,
  };
}

export const ctlProfile: ParserProfile = {
  name: 'ctl',
  classify,
  extractFlows(text, tweetDate) {
    const out: FlowAlert[] = [];
    for (const { lineNo, text: line } of logicalLines(text)) {
      const flow = parseFlowLine(line, lineNo, tweetDate);
      if (flow) out.push(flow);
    }
    return out;
  },
};
