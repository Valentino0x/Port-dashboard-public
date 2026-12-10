# Moving the dashboard between computers

Your data lives in one SQLite database per computer, so exactly **one computer is
"live" at a time**. Moving is two steps: *hand off* on the computer you're leaving,
*take over* on the one you're arriving at. Code travels through GitHub as usual;
everything else travels in one encrypted transfer file.

## First trip with this tool (the other computer still has older code)

Do this once. Afterwards every trip is just Handoff.cmd, then Takeover.cmd.

**Before you leave**
1. Ask Claude to "commit and push everything". The other computer can only get
   Takeover.cmd from GitHub, and Handoff refuses to lock this computer until the
   tool is pushed.
2. Empty `OneDrive\PCC-transfer` (portfolio.db, env-additions.txt, README.txt,
   claude-memory) and empty the OneDrive recycle bin. That is the unencrypted manual
   copy from 2026-10-16, and it holds your broker logins.
3. Double-click **Handoff.cmd**. Pick the OneDrive folder and choose a passphrase.
   Save the passphrase in your password manager; you'll type it on the other computer.
4. Leave this computer on until OneDrive shows the new `PCC-….pccx` (~80 MB) as uploaded.

**At the other computer, before opening VS Code.** VS Code's tasks start the old
dashboard, and its catch-up scan would make the takeover stop.
1. If VS Code is already open, close it.
2. In File Explorer, open the portfolio-dashboard folder, type `cmd` in the address
   bar, and run `git pull`. If `package-lock.json` changed, also run `npm install`,
   then `cd frontend && npm install`.
3. Double-click **Takeover.cmd**. Pick the same OneDrive folder and type the passphrase.
4. If it stops with "This computer has records the incoming file does not", read the
   list. If it shows only scans, idea hits, Shadow Book trades or alerts from the
   last day, those came from the old dashboard starting up; run
   `npm run takeover -- --discard-local`. If it shows NAV snapshots, cash flows,
   journal or Report Card entries you made there, ask Claude to merge instead.

## Every trip

### Leaving a computer: hand off

Double-click **`Handoff.cmd`** in the repo folder (or run `npm run handoff`), with
the dashboard still running.

It will:
1. Refuse if another computer's transfer file is waiting here (you probably meant
   Takeover).
2. Check the code. It warns about anything not committed or pushed, offers to push,
   and refuses if the hand-off tool itself isn't on GitHub.
3. Record today's NAV snapshot if the market has closed and it isn't recorded yet.
   Before the close it asks whether to record intraday values.
4. Stop the dashboard here, including VS Code's backend task.
5. Write one encrypted transfer file (`PCC-<date>-<computer>-<id>.pccx`) to your
   transfer folder and read it back to check it.
6. **Lock this computer**: the dashboard won't start here, from VS Code or the
   desktop app, until you take over here again.

**Leave the computer on and online until the cloud folder shows the file as
uploaded** (OneDrive: green tick). If it shuts down first, the other computer won't
get the file.

The first time, it asks two things and saves them in this computer's `.env`:
- **Transfer folder**: a OneDrive / Dropbox / Google Drive folder, or a folder on a
  USB drive. Both computers must be able to reach it.
- **Passphrase** (12+ characters): encrypts the transfer files, since they hold your
  broker logins and API keys. You type it once on each other computer.

### Arriving: take over

Double-click **`Takeover.cmd`** (or run `npm run takeover`). If the desktop app shows
"This computer handed the dashboard off", click **Take over here**.

It will:
1. Pick the newest transfer file that opens with your passphrase. Wait for the cloud
   folder to finish syncing first.
2. Decrypt and verify it. It asks for the passphrase the first time on this computer.
3. Stop this computer's dashboard if it's running.
4. Check that **nothing on this computer would be lost**. If this computer has
   records the incoming file lacks, it stops and changes nothing (see below). That
   covers NAV snapshots, cash flows, journal and Report Card entries, scans and memos,
   Shadow Book trades, notes, plans and alert rules, broker fills older than a week,
   and the prior-year Section 1256 figures typed in on History → Tax. Differences in
   alerts, settings and the ticker list (and fills from the last week) are only shown.
5. `git pull` (and `npm install` if dependencies changed) to match the other computer.
   If this computer still doesn't have the other computer's code afterwards (pull
   failed, or commits there were never pushed), it stops and changes nothing:
   older code must not run on newer data.
6. Back up this computer's data to `data/transfer-backups/`. It keeps the last 3,
   plus any data you chose to discard, until you delete it.
7. Swap in the incoming database, keeping whichever broker login is newer.
8. Merge `.env`. The other computer's values win, except that this computer keeps
   its own folder paths and `DB_PATH`, an empty value never wipes a real one, and
   keys only this computer has are kept.
9. Update `config/` (the incoming files win; this computer's versions go to the
   backup) and Claude's notes (the newer copy wins).
10. Start the dashboard and show whether TradeStation and Schwab are logged in. Then
    open the desktop app as usual.

`npm run transfer:status` shows whether this computer is live, handed off, or has a
newer transfer file waiting. It also lists the newest files, code not yet on GitHub,
and the Schwab login expiry.

Prefer handing off outside market hours. While no computer runs, the Shadow Book
can't fill live, and levels crossed in the gap fill at the price when the next
computer starts.

### Options

```
npm run takeover -- [file.pccx] [--reclaim] [--discard-local] [--force] [--no-pull] [--no-start]
npm run handoff  -- [--snapshot-now] [--allow-dirty] [--force] [--no-start]
both:               [--dir <folder>] [--yes]        help: npm run takeover -- --help
```
- `file.pccx`: use this file, not the newest. Dragging a `.pccx` onto Takeover.cmd
  does the same, which is handy for a USB drive with a different letter.
- `--reclaim`: use this computer again without a new file (its data as of its hand-off).
- `--discard-local`: replace this computer's data although it has records the file lacks.
- `--force`: accept a file older than this computer's own hand-off (takeover), or hand
  off although another computer's file is waiting (handoff).
- `--allow-dirty`: hand off although code here isn't committed or pushed.
- `--no-pull`: take over without updating code, even when this computer's code is
  older than the other computer's. Only when you know the difference is harmless.

## What travels and what doesn't

| Travels in the transfer file | Doesn't |
|------|---------|
| The database: NAV history, scans and memos, Shadow Book, journal, report card, the Playbook (entries, setups and their screenshots, which are stored in the database; trade reviews, trade tags and hand-made spread merges/splits, which block a takeover when only this computer has them; the trade chart bar cache, which travels but never blocks, since TradeStation serves the bars again), the Morning Checklist (template edits, sessions you wrote in, answers, notes, marks and Stocks in Play rows you touched block a takeover when only this computer has them; untouched seeds, cron-made sessions and suggestions never block, since they are re-seeded or re-read; the giveback day peaks only inform), the Playbook's nightly job (first stops observed while a position was open block a takeover, since a closed position's stop can't be observed again; the nightly run log only informs, since the next run recomputes its marks and candidates; a setup's JACK screen link compares like its other fields), alerts, JACK state, broker logins | `node_modules`, `frontend/dist` (rebuilt per computer) |
| `.env` (merged as described above) | Desktop window layout (per screen setup) |
| `config/` (factor baskets and regimes), `data/earnings.json`, `data/options-notes.json` | `memos/` files (the database has the text) |
| `data/server.cert` / `server.key`, only if the arriving computer has none | Uncommitted code (Handoff warns about it) |
| Claude Code's notes for this project | `.mcp.json` edits (per computer) |
| | `data/research/` (the research bar store for the 10 EMA study, `RESEARCH_DB_PATH`): rebuildable from TradeStation with `npm run research:bars -- fetch`, so it is never transferred and never in a nightly backup; a computer arriving without it starts empty |

## Nightly backups (not a hand-off)

The live computer also writes an **encrypted backup every night at 9:30 PM ET**.
If the dashboard was off at that time, it makes one about 10 minutes after it
starts (checked hourly) once the last good one is more than a day old. A backup
holds the same things a transfer file does: the database (fills the brokers no
longer serve, the journal, the Playbook and its screenshots, the checklists),
`.env`, `config/`, `data/earnings.json` / `options-notes.json`, the HTTPS cert and
Claude's notes. It is read back after writing, so a backup that can't be opened
is never kept.

- **Where:** `PCC_BACKUP_DIR` if it's set in `.env`, otherwise a `PCC-backup`
  folder next to your transfer folder (with `OneDrive\PCC-transfer`, that is
  `OneDrive\PCC-backup`). Files are named
  `PCC-backup-<date>_<time ET>-<computer>-<id>.pccbak`.
- **Not hand-offs.** Takeover never lists a `.pccbak` and refuses one even if it
  is copied into the transfer folder or renamed `.pccx`. A backup locks nothing,
  and a handed-off computer makes no backups.
- **The passphrase is the hand-off passphrase** (`PCC_TRANSFER_PASSPHRASE`). Keep
  it in your password manager: without it no backup can ever be opened. If it isn't
  set, backups fail and the dashboard says so.
- **Kept:** each computer's newest 7, plus the newest backup of each of the next 4
  older weeks that have one (a week with no backup is skipped, so after a gap, say
  a trip with the laptop off, older weeks are kept). Another computer's backups are
  never deleted.
- **A hand-off waits for a backup in progress** (up to 15 minutes) rather than
  stopping it with the dashboard.
- `npm run backup` makes one now. `npm run backup:status` lists the backups and the
  last runs.
- If the last two backups failed, or none succeeded in 48 hours, the dashboard
  raises a **backup** alert (on your phone once `backup` is in `ALERT_WEBHOOK_KINDS`).

**Restoring.** `npm run backup:restore -- <file.pccbak>` (with no file, it lists the
backups to pick from) decrypts it into `data\restore-<time>\` (or `--out <folder>`,
never a cloud-synced one: the backup folder, the transfer folder and OneDrive are refused),
checks the database's checksum and integrity, and prints the row counts of the main
tables (fills, closed trades, Playbook reviews and entries, checklist sessions,
setups). It never touches the live database. To use the restored database:
1. Stop the dashboard (close the desktop app and the "PCC backend" window).
2. Move `data\portfolio.db`, and `portfolio.db-wal` / `portfolio.db-shm` if they are
   there, into a folder of their own. That is your copy of the current database
   (the `-wal` file belongs to it and must not stay beside the restored one).
3. Copy `data\restore-<time>\data\portfolio.db` to `data\portfolio.db`.
4. Start the dashboard.

The restore folder also holds the backup's `.env` (broker logins and API keys)
decrypted: copy back only what you need, then delete the folder. On a computer that
is handed off, don't restore over its database: take over instead.

## When something's off

- **"This computer has records the incoming file does not"**: both computers ran
  the dashboard since the last transfer. Nothing was changed. Use the rule in the
  first-trip section (step 4) to choose between `--discard-local` and a merge.
- **It lists "broker fills older than a week" or "prior-year Section 1256 figures
  entered by hand"** (since 2026-11-20): don't discard them, ask Claude to merge
  (a merge by natural key, never History Import).
  The trade sync keeps every fill for good and rebuilds closed trades and the tax
  desk from them, but the brokers serve only about a year back, so an old fill only
  this computer has may be the only copy anywhere. Fills from the last week are only
  shown: the next trade sync fetches them again. The 1256 figures were typed in by
  hand from past returns (an analyzer-imported year is only shown: re-run
  `scripts/import-closed-accounts.ts`).
- **"This computer's code doesn't include the other computer's"**: the pull failed
  (offline, or code edited here overlaps) or the other computer never pushed.
  Nothing was changed. Fix what it names (on the other computer, `git push`), then
  run Takeover again.
- **"The newest transfer file is the one THIS computer made"**: nothing newer has
  arrived. If you ran Handoff on the other computer, its file hasn't synced yet;
  wait, and keep that computer on until the upload finishes. If you forgot to hand
  off there, either hand off remotely (e.g. Remote Desktop) or run
  `npm run takeover -- --reclaim`. Reclaim uses this computer's data as of its own
  hand-off, so the other computer's newer data will need a merge later.
- **Wrong passphrase, or "damaged or still syncing"**: usually the file is still
  syncing; wait and retry. If you changed the passphrase on the other computer,
  type the new one when asked.
- **Interrupted** (power cut, closed window): run the same command again. It undoes
  the half-finished step from its backup and starts clean. If it insists another
  transfer is running and none is, add `--force`, or delete `data/TRANSFER.lock`.
- **"These programs are using the database"**: close what it names (an Idea Engine
  scan finishing, a database viewer), then retry. Claude Code's sqlite tool is only
  a warning. Don't use it to write to a handed-off computer.
- **"Address already in use" in VS Code's Backend dev server terminal** after a
  takeover: Takeover already started the dashboard, so close that terminal.
- **Missing NAV days**: snapshots are taken at 10 PM ET by whichever computer is
  live. If no computer is running that evening, that day has no snapshot.
- **Schwab login**: lasts 7 days from when you logged in. Renew at
  `https://127.0.0.1:3000/auth/schwab` (TradeStation: `http://localhost:8080/auth/ts`).

Never use History → Export/Import to sync two computers. It dedupes cash flows on
the note text, so the same flow typed twice with different notes is counted twice,
and it doesn't carry broker logins, per-account snapshots, the journal, plans or
settings. It isn't a backup either. Its export does list broker fills and the
prior-year 1256 figures (v4, keyed by fill id and year), which a hand merge can
read, but never run History Import across computers.

## One-time setup on a brand-new computer

1. Install **Node.js** (with npm) and **Git**. Optional: Docker Desktop (the
   AI-hedge-fund sidecar, `docker-compose.yml`), `uv`/`uvx` (the sqlite and FRED MCP
   servers), TWS / IB Gateway on port 7496.
2. `git clone --recurse-submodules https://github.com/Valentino0x/portfolio-dashboard.git`
3. `npm install`, then `cd frontend && npm install`. Don't copy `node_modules` from
   another computer: `better-sqlite3` is a native module.
4. Double-click **Takeover.cmd**. It asks for the transfer folder and passphrase,
   then brings in the database, `.env`, config and the HTTPS cert from the newest
   transfer file.
5. Check `TS_TRADELIST_DIR` in `.env`. It's the TradeStation TradeLists folder,
   per-computer, so it isn't copied.
6. Don't edit `.mcp.json` (it's shared through git). To point Claude's sqlite tool at
   this computer's database, run
   `claude mcp add --scope local sqlite -- cmd /c uvx mcp-server-sqlite --db-path <full path to data\portfolio.db>`.
7. Open the dashboard with the desktop app (`npm run desktop`), or open the folder in
   VS Code.

If there's no other computer to take over from (a fresh start), you need `.env`,
`data/portfolio.db` and `data/server.cert` / `server.key` copied by hand. A missing
cert disables only Schwab's login callback; regenerate it with
`openssl req -x509 -newkey rsa:2048 -nodes -keyout data/server.key -out data/server.cert -days 825 -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"`.

## How it works (for maintenance)

`src/transfer/`:
- `cli.ts`: the commands.
- `bundle.ts`: the `.pccx` format. AES-256-GCM with a scrypt key; the scrypt settings
  sit in the authenticated header. Header fields are validated strictly, records
  must match the manifest one-to-one, and each file is checked by sha256. Files are
  written as `.partial`, then renamed (retried while a sync client holds the file).
  The header's `format` is `pcc-transfer` for a hand-off and `pcc-backup` for a
  nightly backup, which takeover refuses (older code rejects it outright).
- `collect.ts`: the files a hand-off carries besides the database; the nightly
  backup carries the same list.
- `prompt.ts`: the terminal prompts (also used by `npm run backup:restore`).
- `guard.ts`: `data/HANDOFF.json` and `data/TRANSFER.lock`. `getDb()` refuses while
  either exists, and so do the backend at startup and the desktop app.
- `containment.ts`: the "would anything be lost" check, by natural key. It is
  tolerant of the other computer running older code.
- `envfile.ts`: the `.env` merge.
- `state.ts`: `data/transfer-state.json`, the lineage of transfer ids, and token
  freshness.
- `memory.ts`: Claude notes.
- `procs.ts`: find, stop and start the backend. It fails closed.
- `git.ts`: code checks, push and pull.

Takeover skips the database comparison only when this computer's database is
byte-identical to what it handed off *and* the incoming file descends from that
hand-off. Nothing from a transfer file's header is trusted before it decrypts, and
no path is built from it. Only files from this computer's own known history are
ever pruned. Tests: `tests/transfer.test.ts`.

`src/backup/` is the nightly backup: `run.ts` (one run), `index.ts` (the schedule,
each run in a child process so the backend never stalls), `policy.ts` (retention,
when a run is due, when to alert), `restore.ts`, `cli.ts`. Tests:
`tests/backup.test.ts`.
