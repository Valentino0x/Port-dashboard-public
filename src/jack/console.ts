/**
 * JACK console: one-line commands typed into the Console panel, executed
 * here and answered with plain text lines. `go SYM` (or a bare ticker) asks
 * the panel to publish the symbol to its link group.
 */
import { setSetting } from '../db/settings';
import { AskError, runAsk } from './ask';
import { CheckInputError, preTradeCheck, type CheckInput, type CheckStatus } from './precheck';
import { BriefError, dryRunBrief, getNote, runBrief, setNote, spendSummary } from './brief';
import { listScreens, queryEvents, screenMemberCounts } from './db';
import { filingsFor } from './filings';
import { newsFor } from './news';
import { getPipelineProgress, runJackPipeline } from './pipeline';
import { addTracked, filterList, jackStatus, listSymbols, removeTracked, symbolEarnings } from './service';
import { nextEarnings, reportingWithin, reportLabel } from './earnings';
import { contractText, flowFor } from './flow';
import { trackedSymbols } from './universe';

export interface ConsoleResult {
  lines: string[];
  /** Symbol the panel should publish to its link group. */
  publish?: string;
  /** Data changed — panels should re-fetch. */
  refresh?: boolean;
}

const HELP = [
  'go SYM                  follow SYM in this panel\'s link group (or just type the ticker)',
  'ask QUESTION            plain-English question answered from JACK\'s data (paid, capped; read-only, never orders)',
  'more QUESTION           follow up on the last ask within 30 minutes (also: and QUESTION)',
  'check SYM SIDE [N|$N] [stop P] [option|call|put]   pre-trade check, e.g. check NVDA buy $40000 stop 171, check NVDA buy $5k call',
  'brief SYM [dry]         AI brief (paid, capped) — "dry" shows the prompt + cost estimate only',
  'note SYM [text|clear]   show / set / clear your note on SYM (every brief includes it)',
  'scan FORMULA            run a screener formula over the tracked universe',
  'screens | screen NAME   list screens / show a screen\'s members by rank',
  'events [SYM|all] [sev]  recent events (default: all tickers, severity ≥ 2)',
  'news SYM | filings SYM  latest headlines / SEC filings',
  'er [SYM]                next earnings + past reactions (no SYM: tracked names reporting within 7 days)',
  'flow SYM                options flow posted on SYM, with how each line played out',
  'add SYM… | rm SYM       add to / remove from the tracked universe',
  'run | status | spend    run the pipeline / show status / show AI spend',
  'cap daily|month N|off   set the AI spend caps (USD)',
];

const SYM = /^[A-Za-z][A-Za-z0-9.\-]{0,9}$/;
const usd = (v: number) => `$${v.toFixed(v < 1 ? 4 : 2)}`;
const pctTxt = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
const premTxt = (v: number) => {
  const a = Math.abs(v);
  return `${v < 0 ? '−' : '+'}$${a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : `${Math.round(a / 1e3)}K`}`;
};

export async function runCommand(raw: string): Promise<ConsoleResult> {
  const line = raw.trim();
  if (!line) return { lines: [] };
  const [cmdRaw, ...rest] = line.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const arg = rest.join(' ');

  try {
    switch (cmd) {
      case 'help':
      case '?':
        return { lines: HELP };

      case 'go': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: go SYM'] };
        return { lines: [`→ ${s}`], publish: s };
      }

      case 'check': {
        const parsed = parseCheck(rest);
        if (!parsed) return { lines: ['usage: check SYM buy|short [shares | $dollars | contracts] [stop PRICE] [option | call | put] — e.g. check NVDA buy $40000 stop 171'] };
        const r = await preTradeCheck(parsed);
        return {
          lines: [
            `${r.side} ${r.symbol} (${r.kind === 'option' && parsed.right ? `${parsed.right}s` : r.kind}) · ${r.verdict.toUpperCase()} · ${r.counts.breach} breach, ${r.counts.warn} warn · price ${r.price ?? 'n/a'}${r.quantity ? ` · qty ${r.quantity}` : ''}${r.dollars ? ` · ${usd(r.dollars)}` : ''}`,
            ...r.lines.map((l) => `${CHECK_MARK[l.status]} ${l.label.padEnd(17)} ${l.detail}`),
            ...r.problems.map((p) => `  (${p})`),
          ],
          publish: r.symbol,
        };
      }

      case 'more':
      case 'and':
      case 'ask': {
        const followUp = cmd !== 'ask';
        if (!arg) return { lines: [followUp ? 'usage: more QUESTION — follows up on the last ask' : 'usage: ask QUESTION — e.g. ask what are my riskiest positions right now?'] };
        // "and what about GEHC?" keeps its "and".
        const r = await runAsk(cmd === 'and' ? `and ${arg}` : arg, { followUp });
        const tools = [...new Set(r.tools)];
        return {
          lines: [
            ...(r.answer ? r.answer.split('\n') : []),
            ...(r.stopped ? [`(stopped: ${r.stopped})`] : []),
            `— ${r.tools.length} lookup${r.tools.length === 1 ? '' : 's'}${tools.length ? ` (${tools.join(', ')})` : ''} · ${r.calls} call${r.calls === 1 ? '' : 's'} · ${usd(r.costUsd)}`,
          ],
          refresh: true,
        };
      }

      case 'brief': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: brief SYM [dry]'] };
        if (rest[1] && /^(dry|--dry|-n)$/i.test(rest[1])) {
          const d = await dryRunBrief(s);
          return {
            lines: [
              `dry run ${s}: ${d.model}, ~${d.estInputTokens.toLocaleString()} input tokens, est. ${usd(d.estCostUsd)}`,
              d.skip.reason,
              d.capBlock ? `would be blocked — ${d.capBlock}` : 'within the spend caps',
              '──── prompt ────',
              ...d.prompt.split('\n'),
            ],
          };
        }
        const b = await runBrief(s, 'console');
        return {
          lines: [
            `${s} ${b.verdict?.toUpperCase()} ${b.score}/5 · ${b.model} · ${usd(b.costUsd)}`,
            b.brief?.headline ?? '',
            b.mdPath ? `saved ${b.mdPath}` : '',
          ].filter(Boolean),
          publish: s,
          refresh: true,
        };
      }

      case 'note': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: note SYM [text|clear]'] };
        const text = rest.slice(1).join(' ');
        if (!text) {
          const n = getNote(s);
          return { lines: [n ? `${s}: ${n.note}` : `${s}: no note`] };
        }
        setNote(s, text.toLowerCase() === 'clear' ? '' : text);
        return { lines: [text.toLowerCase() === 'clear' ? `${s}: note cleared` : `${s}: note saved`], refresh: true };
      }

      case 'scan': {
        if (!arg) return { lines: ['usage: scan FORMULA'] };
        const r = await filterList(arg, 'tracked');
        if (!r.ok) return { lines: [`error at col ${r.pos + 1}: ${r.error}`] };
        return { lines: [`${r.count} of ${r.evaluated} match (${r.ms} ms)`, ...chunk(r.symbols, 12)] };
      }

      case 'screens': {
        const counts = screenMemberCounts();
        return {
          lines: listScreens().map((s) => `${s.enabled ? ' ' : 'x'} ${s.name.padEnd(20)} ${String(counts.get(s.name)?.count ?? 0).padStart(3)}  ${s.description}`),
        };
      }

      case 'screen': {
        const name = rest[0];
        if (!name) return { lines: ['usage: screen NAME'] };
        const syms = await listSymbols(`screen:${name}`);
        return { lines: syms.length ? [`${name}: ${syms.length} members (by rank)`, ...chunk(syms, 12)] : [`${name}: no members (or no such screen)`] };
      }

      case 'events': {
        const target = rest[0] && rest[0].toLowerCase() !== 'all' ? rest[0].toUpperCase() : null;
        const sevArg = rest.find((x) => /^\d(\.\d)?$/.test(x));
        const minSeverity = sevArg ? Number(sevArg) : target ? 0 : 2;
        const ev = queryEvents({ symbol: target, minSeverity, limit: 30 });
        return { lines: ev.length ? ev.map((e) => `${e.date.slice(5)} ${e.symbol.padEnd(6)} ${e.severity.toFixed(1)} ${e.type.padEnd(15)} ${e.title}`) : ['no events'] };
      }

      case 'news': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: news SYM'] };
        const n = await newsFor(s, 8);
        if (!n.available) return { lines: [n.error ?? 'news unavailable'] };
        return { lines: n.items.length ? n.items.map((x) => `${x.publishedAt.slice(5, 16).replace('T', ' ')} ${x.publisher ?? ''} — ${x.title}`) : ['no headlines'] };
      }

      case 'filings': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: filings SYM'] };
        const f = await filingsFor(s, 80);
        const main = f.filings.filter((x) => !/^(3|4|5|144)(\/A)?$/.test(x.form)).slice(0, 12);
        return { lines: f.cik ? [`${f.name} (CIK ${f.cik})`, ...main.map((x) => `${x.filingDate} ${x.form.padEnd(8)} ${x.items ?? ''} ${x.description ?? ''}`)] : [`no SEC registrant for ${s}`] };
      }

      case 'er':
      case 'earnings': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) {
          const soon = reportingWithin(trackedSymbols(), 7);
          return { lines: soon.length ? [`reporting within 7 days (${soon.length}):`, ...chunk(soon.map((x) => `${x}·${nextEarnings(x)!.date.slice(5)}${nextEarnings(x)!.time ? `/${nextEarnings(x)!.time}` : ''}`), 6)] : ['no tracked names report within 7 days (or the calendar has not been fetched yet)'] };
        }
        const v = symbolEarnings(s);
        return {
          lines: [
            v.next ? `${s} next: ${reportLabel(v.next.date, v.next.time)} · ${v.next.days}d${v.next.epsForecast !== null ? ` · EPS est ${v.next.epsForecast}` : ''}${v.next.source === 'manual' ? ' · from data/earnings.json' : ''}` : `${s}: no upcoming report on the calendar`,
            v.avgMove.mean !== null ? `avg reaction-day move ±${v.avgMove.mean.toFixed(1)}% (last ${v.avgMove.n})` : 'no past reactions yet',
            ...v.reactions.slice(0, 8).map((r) => `${r.date} ${(r.time ?? '?').padEnd(3)} gap ${pctTxt(r.gapPct).padStart(7)} day ${pctTxt(r.movePct).padStart(7)}${r.surprisePct !== null ? `  surprise ${pctTxt(r.surprisePct)}` : ''}${r.inferred ? '  (session inferred)' : ''}`),
          ],
          publish: s,
        };
      }

      case 'flow': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: flow SYM'] };
        const f = flowFor(s, 12);
        const r = f.summary.record;
        return {
          lines: [
            `${s}: ${f.summary.total} flow line${f.summary.total === 1 ? '' : 's'}${f.summary.first ? ` since ${f.summary.first.slice(0, 10)}` : ''} · 7d ${f.summary.d7.n} (net ${premTxt(f.summary.d7.net)})${r.n ? ` · 5d beat SPY ${Math.round((r.beatRate ?? 0) * 100)}% n=${r.n}` : ''}`,
            ...f.lines.map((l) => `${l.postedAt.slice(5, 16).replace('T', ' ')}Z ${l.direction === 'bullish' ? '▲' : '▼'} ${contractText(l)} ${l.side}${l.hedge ? ' [hedge]' : ''}${l.excess['5d'] !== null ? `  5d ${pctTxt(l.excess['5d'])} vs SPY` : ''}`),
          ],
          publish: s,
        };
      }

      case 'add': {
        if (!arg) return { lines: ['usage: add SYM [SYM…]'] };
        const r = await addTracked(arg);
        return {
          lines: [`added ${r.added.join(' ') || 'none'}${r.existing.length ? ` · already tracked ${r.existing.join(' ')}` : ''}${r.failed.length ? ` · bars failed ${r.failed.join(' ')}` : ''}`],
          refresh: true,
        };
      }

      case 'rm':
      case 'remove': {
        const s = rest[0]?.toUpperCase();
        if (!s || !SYM.test(s)) return { lines: ['usage: rm SYM'] };
        return { lines: [removeTracked(s) ? `${s} removed from the tracked universe` : `${s} wasn't tracked`], refresh: true };
      }

      case 'run': {
        if (getPipelineProgress().running) return { lines: ['pipeline already running'] };
        runJackPipeline('console').catch((err) => console.warn('[jack] console run failed:', String(err)));
        return { lines: ['pipeline started — watch the status bar'], refresh: true };
      }

      case 'status': {
        const s = jackStatus();
        return {
          lines: [
            `${s.tracked} tracked · ${s.withBars} with bars through ${s.barLatest} · ${s.events.toLocaleString()} events · last detect ${s.lastDetect}`,
            `quotes ${s.quotes.count} (${s.quotes.phase}${s.quotes.polling ? ', polling' : ', idle'})${s.quotes.error ? ` · ${s.quotes.error}` : ''} · TradeStation ${s.tsAuthed ? 'authorized' : 'NOT authorized'}`,
            `last run: ${s.lastRun ? `${s.lastRun.trigger} ${s.lastRun.status} ${s.lastRun.finishedAt ?? ''} ${s.lastRun.detail ?? ''}` : 'never'}`,
          ],
        };
      }

      case 'spend': {
        const s = spendSummary();
        return {
          lines: [
            `today ${usd(s.todayUsd)} of ${s.dailyCap === null ? 'no cap' : usd(s.dailyCap)} (${s.callsToday} call${s.callsToday === 1 ? '' : 's'}) · month ${usd(s.monthUsd)} of ${s.monthlyCap === null ? 'no cap' : usd(s.monthlyCap)}`,
            s.apiKey ? 'LLM: on' : 'LLM: off (ANTHROPIC_API_KEY not set)',
          ],
        };
      }

      case 'cap': {
        const which = rest[0]?.toLowerCase();
        const v = rest[1]?.toLowerCase();
        if ((which !== 'daily' && which !== 'month' && which !== 'monthly') || !v) return { lines: ['usage: cap daily|month N|off'] };
        const n = v === 'off' ? null : Number(v);
        if (n !== null && (!Number.isFinite(n) || n < 0)) return { lines: ['cap must be a non-negative number or "off"'] };
        setSetting(which === 'daily' ? 'jackLlmDailyCap' : 'jackLlmMonthlyCap', n);
        return { lines: [`${which === 'daily' ? 'daily' : 'monthly'} AI cap ${n === null ? 'off' : usd(n)}`], refresh: true };
      }

      default:
        // A bare ticker means "go".
        if (rest.length === 0 && SYM.test(cmdRaw)) return { lines: [`→ ${cmdRaw.toUpperCase()}`], publish: cmdRaw.toUpperCase() };
        return { lines: [`unknown command "${cmdRaw}" — type help`] };
    }
  } catch (err) {
    if (err instanceof BriefError) return { lines: [`brief: ${err.message}`] };
    if (err instanceof AskError) return { lines: [`ask: ${err.message}`] };
    if (err instanceof CheckInputError) return { lines: [`check: ${err.message}`] };
    return { lines: [`error: ${err instanceof Error ? err.message : String(err)}`] };
  }
}

const CHECK_MARK: Record<CheckStatus, string> = { breach: '✖', warn: '▲', info: '·', ok: '✓' };

/**
 * `check SYM buy|short [N | $N] [stop P] [option | call | put]` → a pre-trade
 * check input (pure). `call` / `put` make it an option ticket of that type (only
 * a call bought can wash a stock loss); `option` alone leaves the type unknown.
 */
export function parseCheck(args: string[]): CheckInput | null {
  const [symRaw, sideRaw, ...more] = args;
  if (!symRaw || !sideRaw) return null;
  const side = /^(buy|long|b)$/i.test(sideRaw) ? 'buy' : /^(short|sell|s)$/i.test(sideRaw) ? 'short' : null;
  if (!side) return null;
  const out: CheckInput = { symbol: symRaw.toUpperCase(), side };
  for (let i = 0; i < more.length; i++) {
    const t = more[i].toLowerCase();
    if (t === 'stop' && more[i + 1]) { out.stop = Number(more[++i].replace(/[$,]/g, '')); continue; }
    if (t === 'option' || t === 'options' || t === 'opt') { out.kind = 'option'; continue; }
    if (t === 'call' || t === 'calls') { out.kind = 'option'; out.right = 'call'; continue; }
    if (t === 'put' || t === 'puts') { out.kind = 'option'; out.right = 'put'; continue; }
    if (t.startsWith('$')) { out.dollars = Number(t.slice(1).replace(/,/g, '').replace(/k$/, '000')); continue; }
    const n = Number(t.replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) out.quantity = n;
    else return null;
  }
  if ([out.stop, out.dollars, out.quantity].some((v) => v !== undefined && !(Number.isFinite(v) && (v as number) > 0))) return null;
  return out;
}

function chunk(xs: string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n).join(' '));
  return out;
}
