/**
 * Terminal prompts for the transfer and backup commands (cli.ts, src/backup/cli.ts).
 * Every prompt refuses, with a UserError naming what to do instead, when stdin
 * is not a terminal.
 */
import readline from 'readline';

/** An error the commands print as a plain message (no stack) and exit 1 on. */
export class UserError extends Error {}

export const interactive = (): boolean => !!process.stdin.isTTY;

export async function ask(question: string, def = ''): Promise<string> {
  if (!interactive()) throw new UserError(`needs an answer to "${question}" - run this in its own window (double-click Handoff.cmd / Takeover.cmd)`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await new Promise<string>((resolve) => rl.question(`  ${question}${def ? ` [${def}]` : ''}: `, resolve));
    return a.trim() || def;
  } finally {
    rl.close();
  }
}

/** Read a line without echoing it (each character shows as *). */
export async function askHidden(
  question: string,
  nonInteractive = 'needs the transfer passphrase - run this in its own window (double-click Takeover.cmd), or set PCC_TRANSFER_PASSPHRASE in .env',
): Promise<string> {
  if (!interactive()) throw new UserError(nonInteractive);
  process.stdout.write(`  ${question}: `);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise<string>((resolve, reject) => {
    let chars: string[] = [];
    let esc = false; // inside an escape sequence from arrow/function keys
    const done = (fn: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      fn();
    };
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (esc) {
          if (/[@-~]/.test(c) && c !== '[' && c !== 'O') esc = false;
          continue;
        }
        if (c === '\u001b') { esc = true; continue; }
        if (c === '\r' || c === '\n') return done(() => resolve(chars.join('')));
        if (c === '\u0003') return done(() => reject(new UserError('cancelled')));
        if (c === '\u007f' || c === '\b') {
          if (chars.length) {
            chars = chars.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (c < ' ' || (c >= '\u007f' && c <= '\u009f')) continue;
        chars.push(c);
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}
