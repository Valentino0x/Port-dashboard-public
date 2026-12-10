import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFiling, parseForm4, summarizeForm4 } from '../src/jack/filing-watch';
import { cikFromEntitySearch } from '../src/jack/filings';

const k8 = (items: string) => classifyFiling({ form: '8-K', items });

test('filings: 8-K severity comes from its worst item', () => {
  assert.equal(k8('2.02,9.01')!.severity, 'info', 'results release');
  assert.equal(k8('5.02')!.severity, 'warn', 'officer change');
  assert.equal(k8('2.02,2.06,9.01')!.severity, 'warn', 'impairment outranks results');
  assert.equal(k8('1.03')!.severity, 'critical', 'bankruptcy');
  assert.equal(k8('4.02')!.severity, 'critical', 'non-reliance');
  assert.equal(k8('3.01')!.severity, 'critical', 'delisting notice');
});

test('filings: 8-K label names the items and drops the exhibits-only item', () => {
  const v = k8('2.02,9.01')!;
  assert.match(v.label, /2\.02 results/);
  assert.doesNotMatch(v.label, /9\.01/);
  assert.match(k8('9.01')!.label, /current report/, 'exhibits alone still gets a label');
});

test('filings: offerings warn, but bank structured-note forms are ignored', () => {
  for (const form of ['S-1', 'S-1/A', 'S-3', 'S-3ASR', 'F-3', '424B4', '424B5', '424B3']) {
    assert.equal(classifyFiling({ form, items: null })?.severity, 'warn', form);
  }
  assert.equal(classifyFiling({ form: '424B2', items: null }), null, '424B2 = structured notes');
  assert.equal(classifyFiling({ form: 'FWP', items: null }), null);
});

test('filings: 13D warns, 13G is info, under both form spellings', () => {
  assert.equal(classifyFiling({ form: 'SC 13D', items: null })?.severity, 'warn');
  assert.equal(classifyFiling({ form: 'SCHEDULE 13D/A', items: null })?.severity, 'warn');
  assert.equal(classifyFiling({ form: 'SC 13G', items: null })?.severity, 'info');
  assert.equal(classifyFiling({ form: 'SCHEDULE 13G', items: null })?.severity, 'info');
});

test('filings: periodic reports are info, late-filing notices warn, noise is skipped', () => {
  assert.equal(classifyFiling({ form: '10-Q', items: null })?.severity, 'info');
  assert.equal(classifyFiling({ form: '10-K', items: null })?.severity, 'info');
  assert.equal(classifyFiling({ form: 'NT 10-K', items: null })?.severity, 'warn');
  for (const form of ['4', '3', '144', 'DEF 14A', 'ARS', 'S-8', 'CORRESP']) {
    assert.equal(classifyFiling({ form, items: null }), null, form);
  }
});

const form4 = (txns: string, extra = '') => `<?xml version="1.0"?>
<ownershipDocument>
  ${extra}
  <reportingOwner>
    <reportingOwnerId><rptOwnerName>Doe Jane</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship>
      <isDirector>0</isDirector><isOfficer>1</isOfficer>
      <officerTitle>Chief Financial Officer</officerTitle>
    </reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>${txns}</nonDerivativeTable>
</ownershipDocument>`;

const txn = (code: string, shares: number, price: number, ad = 'A') => `
  <nonDerivativeTransaction>
    <transactionCoding><transactionFormType>4</transactionFormType><transactionCode>${code}</transactionCode></transactionCoding>
    <transactionAmounts>
      <transactionShares><value>${shares}</value></transactionShares>
      <transactionPricePerShare><value>${price}</value></transactionPricePerShare>
      <transactionAcquiredDisposedCode><value>${ad}</value></transactionAcquiredDisposedCode>
    </transactionAmounts>
  </nonDerivativeTransaction>`;

test('filings: Form 4 parser reads owner, title, transactions and the 10b5-1 flag', () => {
  const f = parseForm4(form4(txn('S', 1000, 150.5, 'D') + txn('M', 500, 0), '<aff10b5One>1</aff10b5One>'));
  assert.equal(f.owner, 'Doe Jane');
  assert.equal(f.title, 'Chief Financial Officer');
  assert.equal(f.tenb51, true);
  assert.equal(f.txns.length, 2);
  assert.deepEqual(f.txns[0], { code: 'S', shares: 1000, price: 150.5, acquired: false });
});

test('filings: any open-market buy warns; only large sales speak; grants stay quiet', () => {
  const buy = summarizeForm4(parseForm4(form4(txn('P', 2000, 12.5))))!;
  assert.equal(buy.severity, 'warn');
  assert.match(buy.label, /insider BUY \$25K/);
  assert.match(buy.label, /Doe Jane, Chief Financial Officer/);

  assert.equal(summarizeForm4(parseForm4(form4(txn('S', 1000, 150, 'D')))), null, '$150K sale is routine');
  const big = summarizeForm4(parseForm4(form4(txn('S', 10000, 150, 'D'), '<aff10b5One>1</aff10b5One>')))!;
  assert.equal(big.severity, 'info');
  assert.match(big.label, /insider sale \$1\.5M \(10b5-1 plan\)/);

  // A (grant), F (tax withholding), M (option exercise) are not decisions to trade.
  assert.equal(summarizeForm4(parseForm4(form4(txn('A', 50000, 0) + txn('F', 9000, 150, 'D') + txn('M', 20000, 40)))), null);
});

test('filings: a director with no officer title is labelled Director', () => {
  const xml = form4(txn('P', 100, 10)).replace(/<isDirector>0<\/isDirector><isOfficer>1<\/isOfficer>\s*<officerTitle>[^<]*<\/officerTitle>/, '<isDirector>1</isDirector>');
  assert.equal(parseForm4(xml).title, 'Director');
});

test('filings: offering forms are graded by market cap — large caps mostly issue debt', () => {
  const big = { marketCap: 2e12 };
  assert.equal(classifyFiling({ form: '424B5', items: null }, big)?.severity, 'info');
  assert.match(classifyFiling({ form: '424B5', items: null }, big)!.label, /usually debt/);
  assert.equal(classifyFiling({ form: 'S-3ASR', items: null }, big)?.severity, 'info');
  const small = { marketCap: 800e6 };
  assert.equal(classifyFiling({ form: '424B5', items: null }, small)?.severity, 'warn');
  assert.match(classifyFiling({ form: '424B5', items: null }, small)!.label, /equity raise/);
  // Unknown size errs toward caution.
  assert.equal(classifyFiling({ form: '424B5', items: null }, { marketCap: null })?.severity, 'warn');
  // An S-1 is new registered shares regardless of size.
  assert.equal(classifyFiling({ form: 'S-1', items: null }, big)?.severity, 'warn');
});

test('filings: foreign private issuers are covered (6-K, 20-F, 40-F)', () => {
  assert.equal(classifyFiling({ form: '6-K', items: null })?.severity, 'info');
  assert.equal(classifyFiling({ form: '40-F', items: null })?.severity, 'info');
  assert.equal(classifyFiling({ form: '20-F/A', items: null })?.severity, 'info');
});

test('filings: EDGAR entity search matches the ticker exactly, not the top-ranked name', () => {
  const hits = [
    { _id: '1136101', _source: {} }, // "GOOGLE INC" — no tickers, ranked high
    { _id: '1652044', _source: { tickers: 'GOOG, GOOGN, GOOGM, GOOGL' } },
  ];
  assert.equal(cikFromEntitySearch('GOOGL', hits), 1652044);
  assert.equal(cikFromEntitySearch('GOO', hits), null, 'a prefix is not a match');
  assert.equal(cikFromEntitySearch('BRK.B', [{ _id: '1067983', _source: { tickers: 'BRK-A, BRK-B' } }]), 1067983, 'dash and dot share classes');
  assert.equal(cikFromEntitySearch('ZZZZ', []), null);
});

test('filings: Form 4 values followed by a footnote still parse (real EDGAR shape)', () => {
  // Verbatim structure from a 2026-09-01 ServiceNow Form 4: the price carries a
  // weighted-average footnote after </value>. Reading this as 0 would hide a
  // $5M sale exactly as easily as this $301K one.
  const xml = `<ownershipDocument>
    <reportingOwner><reportingOwnerId><rptOwnerName>Fipps Paul</rptOwnerName></reportingOwnerId>
      <reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>Chief People &amp; AI Officer</officerTitle></reportingOwnerRelationship>
    </reportingOwner>
    <nonDerivativeTable><nonDerivativeTransaction>
      <transactionCoding><transactionFormType>4</transactionFormType><transactionCode>S</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares>
          <value>20340</value>
          <footnoteId id="F1"/>
        </transactionShares>
        <transactionPricePerShare>
          <value>147.8747</value>
          <footnoteId id="F2"/>
        </transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
    </nonDerivativeTransaction></nonDerivativeTable>
  </ownershipDocument>`;
  const f = parseForm4(xml);
  assert.deepEqual(f.txns[0], { code: 'S', shares: 20340, price: 147.8747, acquired: false });
  assert.equal(f.title, 'Chief People & AI Officer', 'entities decoded');
  const v = summarizeForm4(f)!;
  assert.equal(v.severity, 'info');
  assert.match(v.label, /insider sale \$3\.0M — Fipps Paul, Chief People & AI Officer/);
});
