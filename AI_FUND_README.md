# AI Hedge Fund Integration

Surfaces the multi-agent investment analysis from
[virattt/ai-hedge-fund](https://github.com/virattt/ai-hedge-fund) inside this
dashboard as a new top-level **AI Fund** tab.

## Architecture

```
┌──────────────────────┐  HTTP  ┌──────────────────────┐  HTTP/SSE  ┌─────────────────────────┐
│  React (Vite :5173)  │ ─────► │ Express (:8080)      │ ─────────► │ ai-hedge-fund (patched) │
│  AI Fund tab         │ ◄───── │ /api/hedge-fund/*    │ ◄───────── │ FastAPI (:8001 host)    │
│                      │  SSE   │ proxies + cache      │  SSE       └────────────┬────────────┘
└──────────────────────┘        └──────────────────────┘                         │ HTTP
                                                                                  ▼
                                                                  ┌─────────────────────────┐
                                                                  │ hf-data-adapter         │
                                                                  │ FastAPI shim            │
                                                                  │ (Docker network only)   │
                                                                  └────────────┬────────────┘
                                                                                │ HTTP
                                                                                ▼
                                                                  ┌─────────────────────────┐
                                                                  │ massive.com / polygon.io│
                                                                  │ (financial data API)    │
                                                                  └─────────────────────────┘
```

Three Docker services collaborate:

- **`ai-hedge-fund`** — the upstream FastAPI, built from the submodule with a
  one-line sed patch redirecting `https://api.financialdatasets.ai` to
  `http://hf-data-adapter:8000`. Exposed on host port 8001.
- **`hf-data-adapter`** — small Python shim (in
  [`services/hf-data-adapter/`](services/hf-data-adapter/)) that exposes the
  exact financialdatasets.ai REST paths the agents call, translates them to
  [massive.com / polygon.io](https://massive.com/) calls, computes the ~40
  financial ratios the upstream expects, and returns financialdatasets-shaped
  JSON. No host port — only the upstream container reaches it via Docker DNS.
- **(Upstream submodule)** — `services/ai-hedge-fund` stays unmodified; the
  wrapper Dockerfile at `services/ai-hedge-fund-wrapper/Dockerfile` is the only
  thing in our repo that touches the upstream source (sed-patches one line).

The Express dashboard backend proxies all `/api/hedge-fund/*` calls to the
patched container, adds a SQLite cache for completed runs, and pipes SSE
progress events through to the browser.

## Setup (one-time)

1. **Initialize the submodule** (if you cloned this repo without `--recursive`):
   ```sh
   git submodule update --init --recursive
   ```

2. **Set API keys** in your local `.env` (gitignored):
   ```env
   # LLM (pick one)
   ANTHROPIC_API_KEY=sk-ant-...
   # OPENAI_API_KEY=sk-...

   # Financial data provider — replaces financialdatasets.ai
   MASSIVE_API_KEY=...
   ```
   Sign up at <https://massive.com> for a free key. The free tier has all the
   endpoints the agents need (prices, fundamentals, insider trades, news), with
   a 5-calls-per-minute rate limit. $29/mo unlocks unlimited.
   The dashboard reads its config from this same file, and Docker compose mounts
   it into both sidecar containers so they see the same keys.

3. **Build + start the sidecar** (Docker Desktop must be running):
   ```sh
   docker compose up -d ai-hedge-fund
   ```
   First build takes ~2 minutes (Poetry installs the Python deps). Subsequent
   starts are instant.

   Verify:
   ```sh
   curl http://localhost:8001/openapi.json | jq '.paths | keys'
   ```

4. **Start the dashboard** as usual:
   ```sh
   npm run dev                       # backend (:3000 / :8080)
   cd frontend && npm run dev        # frontend (:5173)
   ```

5. Open <http://localhost:5173>, click the **AI Fund** tab in the sidebar.

## What the tab does

- **Run** — pick tickers + analysts + model, click Run, watch per-agent progress
  stream in, then view three panels: analyst signals grid, portfolio decisions,
  risk metrics. Re-running the same inputs hits the cache (no LLM call).
- **Backtest** — same picker with a date range; runs `/hedge-fund/backtest`
  and shows final-period signals + decisions.
- **Flows** — list/create/edit/duplicate/delete saved agent flows (proxies
  upstream `/flows/*` CRUD). The editor accepts nodes/edges as JSON.
- **Agents** — read-only list of all 18 agents, grouped by investor vs analyst.
- **Settings** — default model, default tickers, sidecar info.

## Common operations

```sh
# Stop the sidecar
docker compose stop ai-hedge-fund

# Tail logs
docker logs -f portfolio-dashboard-ai-hedge-fund

# Update to the latest upstream
cd services/ai-hedge-fund
git pull origin main
cd ../..
docker compose build ai-hedge-fund
docker compose up -d ai-hedge-fund

# Reset the dashboard's run cache
sqlite3 data/portfolio.db "DELETE FROM hedge_fund_runs;"
```

## Caching

Completed runs are persisted to the dashboard's SQLite at the table
`hedge_fund_runs`. The cache key is a SHA-1 of the normalized inputs:
`(sorted tickers, start_date, end_date, sorted analysts, model_name, model_provider)`.
The frontend can force a fresh run by passing `forceFresh: true` (currently not
wired to a UI control — use the **Run** button repeatedly with different inputs
to see new results).

## Troubleshooting

- **"sidecar unreachable"** — Docker Desktop isn't running, or
  `docker compose up -d ai-hedge-fund` hasn't finished. Run
  `docker ps | grep ai-hedge-fund` to confirm container status.
- **"financialdatasets paywall" error during a run** — tickers other than
  AAPL/GOOGL/MSFT/NVDA/TSLA need a paid `FINANCIAL_DATASETS_API_KEY`.
- **"No API key found for ..." error** — set the LLM provider key in `.env` and
  restart the sidecar (the container reads `.env` on startup).
- **Stuck progress** — the run completes only when the LLM returns; very long
  prompts on slow providers can take several minutes. Use the Cancel button if
  you want to abort.

## Notes

- The sidecar's own SQLite (`/app/app/backend/hedge_fund.db` inside the
  container) holds saved flows and run history. It is NOT persisted across
  `docker compose down --volumes` or image rebuilds. The dashboard's run cache
  is independent and lives in `data/portfolio.db`.
- The upstream service is a clean submodule pinned to its `main` branch. Do
  not edit files under `services/ai-hedge-fund/` — pull updates instead.
