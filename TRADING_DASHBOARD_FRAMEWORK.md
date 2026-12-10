# Portfolio Command Center — Live Dashboard Framework

## For Claude Code Implementation

---

## 1. What This Is

A real-time, multi-broker portfolio dashboard that aggregates open positions across 5 accounts on 2 brokers, grouped by asset class. The primary view is a live operational screen showing what you own right now, what it's worth, and how the pieces fit together. A lightweight database layer records daily snapshots and closed trades pulled from both APIs, enabling YTD P&L tracking, historical equity curves, and performance analysis over time.

---

## 2. Account Map

| # | Account ID | Broker | Type | Holds | API |
|---|-----------|--------|------|-------|-----|
| 1 | 10000000 | TradeStation | Taxable | Equities, Options | TradeStation v3 |
| 2 | 10000001 | TradeStation | Roth IRA | Equities, Options | TradeStation v3 |
| 3 | 20000001 | Schwab | 401k | Equities, Options | Schwab Trader |
| 4 | 20000000 | Schwab | Taxable | Equities, Options, Futures | Schwab Trader |
| 5 | SCHFUT00 | Schwab | Futures | Futures only | Schwab Trader |

Two API integrations cover everything:
- **TradeStation API v3** → accounts 1-2 (equities + options)
- **Schwab Trader API** → accounts 3-5 (equities + options + futures)

---

## 3. Dashboard Design

The dashboard groups everything by **asset class first, accounts second**. You see your total equity exposure, total options exposure, total futures exposure, and cash — regardless of which account holds them.

### Primary View

```
┌──────────────────────────────────────────────────────────────────┐
│  PORTFOLIO COMMAND CENTER                     [Live] 3:45:12 PM │
│                                                                  │
│  TOTAL PORTFOLIO              DAY P&L            OPEN P&L        │
│  $1,247,830                   +$4,612 (+0.37%)   +$38,290        │
│                                                                  │
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  ALLOCATION                                                      │
│  ┌────────────┬────────────┬────────────┬────────────┬─────────┐ │
│  │ EQUITIES   │ OPTIONS    │ FUTURES    │ CASH       │ TOTAL   │ │
│  │ $612,400   │ $187,230   │ $345,000   │ $103,200   │$1,247.8k│ │
│  │ 49.1%      │ 15.0%      │ 27.6%      │ 8.3%       │ 100%    │ │
│  │ +$1,840    │ +$1,220    │ +$1,200    │ +$352      │ +$4,612 │ │
│  └────────────┴────────────┴────────────┴────────────┴─────────┘ │
│                                                                  │
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  PORTFOLIO GREEKS (all options across all accounts)              │
│  ┌──────────┬──────────┬──────────┬──────────┬────────────────┐ │
│  │ Delta    │ Gamma    │ Theta    │ Vega     │ Beta-Wtd Delta │ │
│  │ +342.5   │ +18.2    │ -$487/d  │ +$2,140  │ +$34,250 SPY  │ │
│  └──────────┴──────────┴──────────┴──────────┴────────────────┘ │
│                                                                  │
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  POSITIONS BY ASSET CLASS            [Equities│Options│Futures]  │
│                                                                  │
│  ── EQUITIES ($612,400 · 49.1%) ──────────────────────────────  │
│  Symbol │ Qty   │ Price  │ Mkt Val  │ Day P&L │ Open P&L │ Acct │
│  AAPL   │ 200   │$245.30 │ $49,060  │ +$600   │ +$2,400  │TS-T │
│  GOOGL  │ 150   │$182.40 │ $27,360  │ +$225   │ +$1,890  │SC-T │
│  MSOS   │ 5,000 │  $8.12 │ $40,600  │ -$250   │ +$3,100  │TS-R │
│  ALB    │ 300   │$128.50 │ $38,550  │ +$180   │ +$12,300 │SC-4k │
│  ...                                                             │
│                                                                  │
│  ── OPTIONS ($187,230 · 15.0%) ───────────────────────────────  │
│  Symbol      │ Qty │ Price │ Mkt Val │ Day P&L│ Δ    │ Θ    │Acct│
│  AAPL C280   │  10 │$12.40 │$12,400  │ +$340  │ 0.45 │-0.12 │TS-T│
│  SPY P550    │   5 │ $8.90 │ $4,450  │ -$120  │-0.30 │-0.08 │SC-T│
│  ALB C120    │  15 │$33.49 │$50,235  │ +$890  │ 0.82 │-0.15 │TS-R│
│  ...                                                             │
│                                                                  │
│  ── FUTURES ($345,000 notional · 27.6%) ──────────────────────  │
│  Symbol │ Qty │ Price    │ Notional  │ Day P&L │ Open P&L │ Acct │
│  /NQH26 │   2 │ 21,450.0 │ $858,000  │ +$500   │ +$2,300  │SC-F │
│  /SIH26 │   1 │  7,792.0 │ $155,840  │ +$200   │ +$36,585 │SC-F │
│  /GCJ26 │   1 │  2,950.0 │ $295,000  │ +$500   │ +$1,200  │SC-T │
│  ...                                                             │
│                                                                  │
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  ACCOUNTS                                                        │
│  ┌─────────────────┬────────────┬────────────┬─────────────────┐ │
│  │ Account         │ Value      │ Day P&L    │ Positions       │ │
│  ├─────────────────┼────────────┼────────────┼─────────────────┤ │
│  │ TS Taxable      │ $385,200   │ +$1,840    │ 14 eq · 8 opt   │ │
│  │ TS Roth IRA     │ $248,100   │ +$920      │ 6 eq · 12 opt   │ │
│  │ Schwab 401k     │ $312,500   │ +$410      │ 10 eq · 3 opt   │ │
│  │ Schwab Taxable  │ $233,756   │ +$942      │ 5 eq · 4 opt ·  │ │
│  │                 │            │            │ 1 fut            │ │
│  │ Schwab Futures  │  $68,274   │ +$500      │ 3 fut            │ │
│  └─────────────────┴────────────┴────────────┴─────────────────┘ │
│                                                                  │
└──────────────────────────────────────────────────────────────────┘
```

### Key Design Principles

1. **Asset class first**: The top-level view is Equities / Options / Futures / Cash / Total — not per-account. Each position row shows which account it belongs to via a short tag (TS-T, TS-R, SC-4k, SC-T, SC-F).
2. **Account breakdown second**: A collapsible accounts panel shows per-account totals.
3. **Greeks roll up across all accounts**: Every option position from every account contributes to the aggregate Greeks.
4. **Real-time**: WebSocket streaming during market hours, polling fallback otherwise.
5. **Futures notional**: Futures show notional value (price × multiplier × quantity) for accurate allocation percentages.

### Account Tags

| Tag | Account |
|-----|---------|
| TS-T | TradeStation Taxable (10000000) |
| TS-R | TradeStation Roth IRA (10000001) |
| SC-4k | Schwab 401k (20000001) |
| SC-T | Schwab Taxable (20000000) |
| SC-F | Schwab Futures (SCHFUT00) |

---

## 4. Architecture

```
┌─────────────────────────────────────────────────────────┐
│                  PORTFOLIO COMMAND CENTER                │
│                                                         │
│  ┌─────────────────┐       ┌──────────────────────┐    │
│  │  TradeStation    │       │  Schwab Trader API    │    │
│  │  API v3          │       │                       │    │
│  │                  │       │  • 401k (20000001)    │    │
│  │  • Taxable       │       │  • Taxable (20000000) │    │
│  │    (10000000)    │       │  • Futures (SCHFUT00) │    │
│  │  • Roth IRA      │       │                       │    │
│  │    (10000001)    │       │  Equities + Options   │    │
│  │                  │       │  + Futures + Greeks    │    │
│  │  Equities +      │       │                       │    │
│  │  Options + Greeks│       │                       │    │
│  └────────┬─────────┘       └──────────┬────────────┘    │
│           │                            │                 │
│           └──────────┬─────────────────┘                 │
│                      ▼                                   │
│          ┌───────────────────────┐                       │
│          │   Unified Data Layer  │                       │
│          │                       │                       │
│          │  • Position normalizer│                       │
│          │  • Asset class grouper│                       │
│          │  • P&L calculator     │                       │
│          │  • Greeks aggregator  │                       │
│          │  • Allocation engine  │                       │
│          │  • Cache (in-memory)  │                       │
│          └───────────┬───────────┘                       │
│                      ▼                                   │
│          ┌───────────────────────┐                       │
│          │  Express API + WS     │                       │
│          └───────────┬───────────┘                       │
│                      ▼                                   │
│          ┌───────────────────────┐                       │
│          │  React Dashboard      │                       │
│          └───────────────────────┘                       │
└─────────────────────────────────────────────────────────┘
```

### Tech Stack

| Component | Technology |
|-----------|-----------|
| Runtime | Node.js / TypeScript |
| Backend | Express + WebSocket (ws) |
| Frontend | React + TailwindCSS + Recharts |
| Cache | In-memory Map with TTLs |
| Database | SQLite (better-sqlite3) — daily snapshots + closed trades |
| Greeks | API-provided (both TS and Schwab return Greeks in option chains) |

---

## 5. Project Structure

```
portfolio-dashboard/
├── package.json
├── tsconfig.json
├── .env.example
│
├── src/
│   ├── config/
│   │   ├── accounts.ts             # Account definitions (all 5)
│   │   ├── constants.ts            # Futures multipliers, refresh intervals
│   │   └── env.ts                  # Env var loader
│   │
│   ├── brokers/
│   │   ├── types.ts                # Unified types (THE key file)
│   │   │
│   │   ├── tradestation/
│   │   │   ├── auth.ts             # OAuth 2.0 (accounts 1-2)
│   │   │   ├── client.ts           # HTTP client + token refresh
│   │   │   ├── positions.ts        # Fetch positions for both accounts
│   │   │   ├── balances.ts         # Cash + buying power
│   │   │   ├── options.ts          # Option chains + Greeks
│   │   │   ├── quotes.ts           # Real-time quotes
│   │   │   ├── stream.ts           # Streaming via chunked HTTP
│   │   │   └── transform.ts        # TS → UnifiedPosition
│   │   │
│   │   └── schwab/
│   │       ├── auth.ts             # OAuth 2.0 (accounts 3-5)
│   │       ├── client.ts           # HTTP client + token refresh
│   │       ├── positions.ts        # Fetch positions for all 3 accounts
│   │       ├── balances.ts         # Cash + buying power + margin
│   │       ├── options.ts          # Option chains + Greeks
│   │       ├── quotes.ts           # Real-time quotes
│   │       ├── stream.ts           # WebSocket streaming
│   │       └── transform.ts        # Schwab → UnifiedPosition
│   │
│   ├── engine/
│   │   ├── portfolio.ts            # Master aggregation engine
│   │   ├── grouper.ts             # Group positions by asset class
│   │   ├── pnl.ts                  # P&L calculation (day + open)
│   │   ├── greeks.ts               # Aggregate Greeks across all accounts
│   │   ├── allocation.ts           # Equities/Options/Futures/Cash/Total %
│   │   └── cache.ts                # In-memory cache with TTLs
│   │
│   ├── db/
│   │   ├── schema.ts               # Table definitions + migrations
│   │   ├── snapshots.ts            # Record daily portfolio snapshots
│   │   ├── trades.ts               # Store closed trades from API
│   │   └── queries.ts              # YTD P&L, equity curve, etc.
│   │
│   ├── history/
│   │   ├── snapshot-scheduler.ts   # Cron: snapshot portfolio at market close
│   │   ├── trade-sync.ts           # Pull closed trades from both APIs
│   │   └── ytd-calculator.ts       # YTD realized + unrealized P&L
│   │
│   ├── server/
│   │   ├── app.ts                  # Express setup
│   │   ├── routes.ts               # REST endpoints
│   │   └── ws.ts                   # WebSocket push to frontend
│   │
│   └── index.ts                    # Entry point
│
├── frontend/
│   ├── package.json
│   ├── src/
│   │   ├── App.tsx
│   │   ├── components/
│   │   │   ├── Dashboard.tsx        # Main layout
│   │   │   ├── PortfolioHeader.tsx   # Total value + day P&L + open P&L
│   │   │   ├── AllocationBar.tsx     # Equities│Options│Futures│Cash│Total
│   │   │   ├── GreeksPanel.tsx       # Aggregate portfolio Greeks
│   │   │   ├── PositionsByAsset.tsx   # Tabbed: Equities│Options│Futures
│   │   │   ├── EquitiesTable.tsx     # Equity positions (all accounts)
│   │   │   ├── OptionsTable.tsx      # Options positions + Greeks columns
│   │   │   ├── FuturesTable.tsx      # Futures positions + notional
│   │   │   ├── AccountsSummary.tsx   # 5-account breakdown panel
│   │   │   ├── AccountTag.tsx        # TS-T, TS-R, SC-4k, SC-T, SC-F badges
│   │   │   ├── YtdPnLPanel.tsx       # YTD realized + unrealized P&L
│   │   │   ├── EquityCurve.tsx       # Historical portfolio value chart
│   │   │   └── ClosedTradesTable.tsx  # Recent closed trades with P&L
│   │   ├── hooks/
│   │   │   ├── useWebSocket.ts
│   │   │   └── usePortfolio.ts
│   │   └── utils/
│   │       ├── format.ts            # Currency, %, delta formatting
│   │       └── colors.ts            # P&L colors, account tag colors
│   └── public/
│
└── tests/
```

---

## 6. Unified Type System

```typescript
// src/brokers/types.ts

// ── Broker & Account ──

export type Broker = 'tradestation' | 'schwab';

export type AccountType = 'taxable' | 'roth_ira' | '401k' | 'futures';

export interface AccountConfig {
  id: string;
  broker: Broker;
  type: AccountType;
  label: string;          // "TS Taxable", "Schwab 401k", etc.
  tag: string;            // "TS-T", "SC-4k", etc.
  capabilities: AssetType[];  // What asset types this account can hold
}

// All 5 accounts
export const ACCOUNTS: AccountConfig[] = [
  {
    id: '10000000', broker: 'tradestation', type: 'taxable',
    label: 'TS Taxable', tag: 'TS-T',
    capabilities: ['equity', 'option'],
  },
  {
    id: '10000001', broker: 'tradestation', type: 'roth_ira',
    label: 'TS Roth IRA', tag: 'TS-R',
    capabilities: ['equity', 'option'],
  },
  {
    id: '20000001', broker: 'schwab', type: '401k',
    label: 'Schwab 401k', tag: 'SC-4k',
    capabilities: ['equity', 'option'],
  },
  {
    id: '20000000', broker: 'schwab', type: 'taxable',
    label: 'Schwab Taxable', tag: 'SC-T',
    capabilities: ['equity', 'option', 'future'],
  },
  {
    id: 'SCHFUT00', broker: 'schwab', type: 'futures',
    label: 'Schwab Futures', tag: 'SC-F',
    capabilities: ['future'],
  },
];

// ── Asset Types ──

export type AssetType = 'equity' | 'option' | 'future';

// ── Unified Position ──

export interface UnifiedPosition {
  id: string;                     // Unique across all accounts
  accountId: string;              // Which of the 5 accounts
  accountTag: string;             // "TS-T", "SC-4k", etc.
  broker: Broker;
  assetType: AssetType;

  // Identity
  symbol: string;                 // Display symbol
  description: string;            // "Apple Inc", "AAPL Jan 280 Call", "/NQH26"
  underlyingSymbol?: string;      // For options: the underlying ticker

  // Position
  quantity: number;
  averageCost: number;
  currentPrice: number;
  marketValue: number;            // For futures: notional value

  // P&L
  dayPnL: number;
  dayPnLPercent: number;
  openPnL: number;                // Unrealized total P&L
  openPnLPercent: number;

  // Options fields (populated when assetType === 'option')
  optionType?: 'call' | 'put';
  strikePrice?: number;
  expirationDate?: string;        // ISO date string
  daysToExpiration?: number;
  greeks?: OptionGreeks;

  // Futures fields (populated when assetType === 'future')
  contractMultiplier?: number;    // e.g., 20 for /NQ
  notionalValue?: number;         // price × multiplier × quantity
  margin?: {
    initial: number;
    maintenance: number;
  };
}

// ── Greeks ──

export interface OptionGreeks {
  delta: number;
  gamma: number;
  theta: number;                  // Daily decay in $ per contract
  vega: number;
  rho: number;
  impliedVolatility: number;      // As decimal (0.35 = 35%)
}

export interface PortfolioGreeks {
  totalDelta: number;             // Sum of (delta × qty × 100) all options
  totalGamma: number;
  totalTheta: number;             // Total daily theta burn in $
  totalVega: number;
  betaWeightedDelta: number;      // SPY-equivalent dollar delta
}

// ── Allocation ──

export interface AllocationBreakdown {
  equities: AssetClassSummary;
  options: AssetClassSummary;
  futures: AssetClassSummary;
  cash: CashSummary;
  total: TotalSummary;
}

export interface AssetClassSummary {
  value: number;                  // Total market/notional value
  percent: number;                // % of total portfolio
  dayPnL: number;
  positionCount: number;
  positions: UnifiedPosition[];   // All positions of this type
}

export interface CashSummary {
  value: number;
  percent: number;
  dayPnL: number;                 // Interest, sweeps, etc.
  byAccount: { accountTag: string; balance: number }[];
}

export interface TotalSummary {
  value: number;
  percent: number;                // Always 100
  dayPnL: number;
  dayPnLPercent: number;
  openPnL: number;
}

// ── Account Summary ──

export interface AccountSummary {
  config: AccountConfig;
  totalValue: number;
  cashBalance: number;
  buyingPower: number;
  dayPnL: number;
  dayPnLPercent: number;
  positionCounts: {
    equities: number;
    options: number;
    futures: number;
  };
  marginUsed?: number;            // Futures/margin accounts
  maintenanceMargin?: number;
}

// ── Full Dashboard Snapshot ──

export interface DashboardSnapshot {
  timestamp: Date;
  allocation: AllocationBreakdown;
  greeks: PortfolioGreeks;
  accounts: AccountSummary[];
  positions: UnifiedPosition[];   // All positions, flat list
}
```

---

## 7. Futures Contract Multipliers

```typescript
// src/config/constants.ts

export const FUTURES_MULTIPLIERS: Record<string, { name: string; multiplier: number }> = {
  '/ES':  { name: 'E-mini S&P 500',    multiplier: 50 },
  '/MES': { name: 'Micro E-mini S&P',  multiplier: 5 },
  '/NQ':  { name: 'E-mini NASDAQ 100', multiplier: 20 },
  '/MNQ': { name: 'Micro E-mini NQ',   multiplier: 2 },
  '/RTY': { name: 'E-mini Russell',    multiplier: 50 },
  '/GC':  { name: 'Gold',              multiplier: 100 },
  '/MGC': { name: 'Micro Gold',        multiplier: 10 },
  '/SI':  { name: 'Silver',            multiplier: 5000 },
  '/SIL': { name: 'Micro Silver',      multiplier: 1000 },
  '/PL':  { name: 'Platinum',          multiplier: 50 },
  '/PA':  { name: 'Palladium',         multiplier: 100 },
  '/CL':  { name: 'Crude Oil',         multiplier: 1000 },
  '/MCL': { name: 'Micro Crude',       multiplier: 100 },
  '/NG':  { name: 'Natural Gas',       multiplier: 10000 },
  '/ZB':  { name: 'T-Bond',            multiplier: 1000 },
  '/ZN':  { name: '10Y T-Note',        multiplier: 1000 },
  '/ZT':  { name: '2Y T-Note',         multiplier: 2000 },
  '/ZL':  { name: 'Soybean Oil',       multiplier: 600 },
};

// Refresh intervals
export const CACHE_TTL = {
  POSITIONS: 5_000,       // 5 seconds
  QUOTES: 1_000,          // 1 second
  GREEKS: 5_000,          // 5 seconds
  BALANCES: 30_000,       // 30 seconds
};

// Dashboard push interval
export const WS_PUSH_INTERVAL = 2_000;  // Push to frontend every 2 seconds
```

---

## 8. Environment Configuration

```env
# .env.example

# ── TradeStation API v3 (accounts 1-2) ──
TS_API_KEY=
TS_API_SECRET=
TS_REDIRECT_URI=http://localhost:8080

# ── Schwab Trader API (accounts 3-5) ──
SCHWAB_APP_KEY=
SCHWAB_APP_SECRET=
SCHWAB_REDIRECT_URI=https://127.0.0.1:3000/auth/schwab/callback

# ── Server ──
PORT=3000
WS_PORT=3001

# ── Database ──
DB_PATH=./data/portfolio.db
```

---

## 9. Implementation Phases

### Phase 1: Scaffold + Types (Session 1)

Create the project, install dependencies, implement the full type system from Section 6, account config from Section 7, and env setup.

```bash
mkdir portfolio-dashboard && cd portfolio-dashboard
npm init -y
npm install typescript express cors ws dotenv axios better-sqlite3
npm install -D @types/express @types/ws @types/better-sqlite3 @types/node tsx
npx tsc --init
```

### Phase 2: TradeStation Integration (Session 2)

Covers accounts 1-2 (TS Taxable + TS Roth IRA).

**Auth**: OAuth 2.0
- Auth URL: `https://signin.tradestation.com/authorize`
- Token URL: `https://signin.tradestation.com/oauth/token`
- Scopes: `openid profile MarketData ReadAccount Trade`
- Access token TTL: ~20 minutes, auto-refresh
- Base URL: `https://api.tradestation.com/v3`

**Endpoints**:
```
GET /v3/brokerage/accounts
GET /v3/brokerage/accounts/{id}/positions
GET /v3/brokerage/accounts/{id}/balances
GET /v3/marketdata/quotes/{symbols}
GET /v3/marketdata/stream/quotes/{symbols}
GET /v3/marketdata/options/chains/{underlying}
```

**Transform**: Map TS position response → `UnifiedPosition`:
- `AssetType: "STOCK"` → `assetType: "equity"`
- `AssetType: "OPTION"` → `assetType: "option"`, parse strike/expiry/type from symbol
- Attach `accountTag: "TS-T"` or `"TS-R"` based on account ID
- TS option chains include Greeks (delta, gamma, theta, vega, rho, IV)

### Phase 3: Schwab Integration (Session 3)

Covers accounts 3-5 (Schwab 401k + Schwab Taxable + Schwab Futures).

**Auth**: OAuth 2.0
- Auth URL: `https://api.schwabapi.com/v1/oauth/authorize`
- Token URL: `https://api.schwabapi.com/v1/oauth/token`
- Login with Schwab brokerage credentials (NOT developer portal)
- Access token: **30 min**. Refresh token: **7 days**.
- Rate limit: **120 req/min**
- Account must be thinkorswim-enabled
- Schwab returns encrypted account ID hashes — map hash → account config
- Base URL: `https://api.schwabapi.com`

**Endpoints**:
```
GET /trader/v1/accounts                      (all 3 Schwab accounts + positions)
GET /trader/v1/accounts/{hash}/orders
GET /marketdata/v1/quotes?symbols=...
GET /marketdata/v1/chains?symbol=...         (option chains with Greeks)
GET /marketdata/v1/{symbol}/pricehistory
```

**Transform**: Map Schwab response → `UnifiedPosition`:
- Equities → `assetType: "equity"`
- Options → `assetType: "option"`, Schwab chains include Greeks
- Futures → `assetType: "future"`, look up multiplier from `FUTURES_MULTIPLIERS`, calculate `notionalValue`
- Attach `accountTag: "SC-4k"`, `"SC-T"`, or `"SC-F"` based on account ID
- For account 20000000 (Schwab Taxable): positions can be equity, option, OR future — classify each individually

### Phase 4: Portfolio Engine (Session 4)

**Grouper** (`src/engine/grouper.ts`):
```typescript
function groupByAssetClass(positions: UnifiedPosition[]): {
  equities: UnifiedPosition[];
  options: UnifiedPosition[];
  futures: UnifiedPosition[];
} {
  return {
    equities: positions.filter(p => p.assetType === 'equity'),
    options: positions.filter(p => p.assetType === 'option'),
    futures: positions.filter(p => p.assetType === 'future'),
  };
}
```

**P&L Calculator** (`src/engine/pnl.ts`):
```typescript
// Day P&L
equity/option: (currentPrice - previousClose) × quantity [× 100 for options]
future:        (currentPrice - previousClose) × quantity × contractMultiplier

// Open P&L
equity/option: (currentPrice - averageCost) × quantity [× 100 for options]
future:        (currentPrice - averageCost) × quantity × contractMultiplier
```

**Greeks Aggregator** (`src/engine/greeks.ts`):
```typescript
// Sum across ALL option positions from ALL 5 accounts
totalDelta = Σ (position.greeks.delta × position.quantity × 100)
totalGamma = Σ (position.greeks.gamma × position.quantity × 100)
totalTheta = Σ (position.greeks.theta × position.quantity × 100)  // daily $ burn
totalVega  = Σ (position.greeks.vega  × position.quantity × 100)

// Beta-weighted delta: normalize all delta exposure to SPY equivalent
betaWeightedDelta = Σ (position delta exposure × underlying beta to SPY)
```

**Allocation Engine** (`src/engine/allocation.ts`):
```typescript
equities.value = sum of equity marketValues across all 5 accounts
options.value  = sum of option marketValues across all 5 accounts
futures.value  = sum of futures notionalValues across accounts 4-5
cash.value     = sum of cashBalances across all 5 accounts
total.value    = equities + options + futures + cash

// Percentages
each.percent = each.value / total.value × 100
```

**Cache** (`src/engine/cache.ts`):
```typescript
// In-memory cache with TTL
// Schwab rate limit is 120/min — cache prevents hammering
class Cache<T> {
  private store: Map<string, { data: T; expires: number }>;
  get(key: string): T | null;
  set(key: string, data: T, ttlMs: number): void;
}
```

### Phase 5: API + WebSocket Server (Session 5)

**REST Endpoints**:
```
GET /api/dashboard          → Full DashboardSnapshot
GET /api/positions          → All positions (filterable by assetType, accountTag)
GET /api/allocation         → AllocationBreakdown
GET /api/greeks             → PortfolioGreeks
GET /api/accounts           → AccountSummary[]
GET /api/history/ytd        → YTD realized + unrealized P&L by account + total
GET /api/history/equity     → Daily portfolio value series (for equity curve chart)
GET /api/history/trades     → Closed trades with P&L (paginated, filterable)
GET /auth/ts/callback       → TradeStation OAuth callback
GET /auth/schwab/callback   → Schwab OAuth callback
```

**WebSocket**:
- Server pushes `DashboardSnapshot` every 2 seconds during market hours
- Frontend connects on load, reconnects on disconnect
- Efficient: only push if data changed since last push

### Phase 5.5: Database + Historical P&L (Session 5b)

This adds a SQLite database that records two things: daily portfolio snapshots and closed trades. Both APIs provide transaction history endpoints — you pull closed trades periodically and store them locally.

**Database Schema** (`src/db/schema.ts`):

```sql
-- Daily end-of-day snapshot of each account
CREATE TABLE daily_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,                    -- '2026-03-04'
  account_id TEXT NOT NULL,              -- '10000000', 'SCHFUT00', etc.
  account_tag TEXT NOT NULL,             -- 'TS-T', 'SC-F', etc.
  total_value REAL NOT NULL,             -- Account market value at close
  cash_balance REAL NOT NULL,
  equity_value REAL NOT NULL,            -- Sum of equity positions
  option_value REAL NOT NULL,            -- Sum of option positions
  futures_value REAL NOT NULL,           -- Sum of futures notional
  day_pnl REAL NOT NULL,
  open_pnl REAL NOT NULL,               -- Unrealized P&L at close
  UNIQUE(date, account_id)
);

-- Portfolio-level daily snapshot (sum across all 5 accounts)
CREATE TABLE portfolio_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL UNIQUE,             -- '2026-03-04'
  total_value REAL NOT NULL,
  equity_value REAL NOT NULL,
  option_value REAL NOT NULL,
  futures_value REAL NOT NULL,
  cash_value REAL NOT NULL,
  day_pnl REAL NOT NULL,
  open_pnl REAL NOT NULL,
  ytd_realized_pnl REAL NOT NULL,        -- Running YTD realized total
  ytd_unrealized_pnl REAL NOT NULL       -- Unrealized at close
);

-- Closed (realized) trades pulled from broker APIs
CREATE TABLE closed_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_id TEXT UNIQUE,                  -- Broker-assigned trade/transaction ID
  account_id TEXT NOT NULL,
  account_tag TEXT NOT NULL,
  broker TEXT NOT NULL,                  -- 'tradestation' | 'schwab'
  symbol TEXT NOT NULL,
  description TEXT,
  asset_type TEXT NOT NULL,              -- 'equity' | 'option' | 'future'
  quantity REAL NOT NULL,
  open_date TEXT,                        -- When position was opened
  close_date TEXT NOT NULL,              -- When position was closed
  proceeds REAL NOT NULL,
  cost_basis REAL NOT NULL,
  realized_pnl REAL NOT NULL,
  is_short_term INTEGER,                -- 1 = short-term, 0 = long-term
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Index for fast YTD queries
CREATE INDEX idx_closed_trades_date ON closed_trades(close_date);
CREATE INDEX idx_closed_trades_account ON closed_trades(account_id, close_date);
CREATE INDEX idx_daily_snapshots_date ON daily_snapshots(date);
```

**API Endpoints for Closed Trades**:

TradeStation:
```
GET /v3/brokerage/accounts/{id}/orders
  → Filter by status: "Filled", date range: YTD
  → Returns filled orders with execution prices

GET /v3/brokerage/accounts/{id}/historicalorders
  → Historical filled orders with P&L data
```

Schwab:
```
GET /trader/v1/accounts/{hash}/transactions
  → Query params: type=TRADE, startDate=2026-01-01, endDate=today
  → Returns transactions with netAmount (realized P&L)
  → Includes symbol, quantity, price, fees
```

**Snapshot Scheduler** (`src/history/snapshot-scheduler.ts`):
```typescript
// Runs at 4:15 PM ET (after market close) every trading day
// 1. Fetch current positions + balances from all 5 accounts
// 2. Write a row to daily_snapshots for each account
// 3. Write a row to portfolio_snapshots for the combined total
// 4. Calculate running YTD realized P&L from closed_trades table

schedule('15 16 * * 1-5', async () => {   // 4:15 PM Mon-Fri
  const snapshot = await engine.getDashboardSnapshot();
  const ytdRealized = await db.getYtdRealizedPnL();
  await db.insertDailySnapshots(snapshot, ytdRealized);
});
```

**Trade Sync** (`src/history/trade-sync.ts`):
```typescript
// Runs every 30 minutes during market hours
// Pulls closed trades from both APIs since last sync
// Deduplicates by trade_id before inserting

async function syncClosedTrades() {
  const lastSync = await db.getLastSyncTimestamp();

  // TradeStation: accounts 10000000 + 10000001
  const tsTrades = await ts.getFilledOrders(lastSync);

  // Schwab: accounts 20000001 + 20000000 + SCHFUT00
  const schwabTrades = await schwab.getTransactions(lastSync);

  // Transform + deduplicate + insert
  const unified = [...transformTS(tsTrades), ...transformSchwab(schwabTrades)];
  await db.upsertClosedTrades(unified);
}
```

**YTD P&L Calculator** (`src/history/ytd-calculator.ts`):
```typescript
interface YtdPnL {
  // Realized (from closed_trades table)
  realizedPnL: number;           // Sum of all closed trade P&L YTD
  realizedByAccount: {
    accountTag: string;
    realized: number;
  }[];
  realizedByAssetClass: {
    equities: number;
    options: number;
    futures: number;
  };

  // Unrealized (from current live positions)
  unrealizedPnL: number;         // Current open P&L across all positions
  unrealizedByAccount: {
    accountTag: string;
    unrealized: number;
  }[];

  // Combined
  totalPnL: number;              // realized + unrealized
  totalByAccount: {
    accountTag: string;
    total: number;
  }[];
}

// SQL for YTD realized P&L
const ytdRealized = db.prepare(`
  SELECT
    account_tag,
    asset_type,
    SUM(realized_pnl) as total_pnl,
    COUNT(*) as trade_count,
    SUM(CASE WHEN realized_pnl > 0 THEN 1 ELSE 0 END) as wins,
    SUM(CASE WHEN realized_pnl < 0 THEN 1 ELSE 0 END) as losses
  FROM closed_trades
  WHERE close_date >= '2026-01-01'
  GROUP BY account_tag, asset_type
`).all();
```

**Historical Types** (add to `src/brokers/types.ts`):

```typescript
// ── Historical / YTD ──

export interface YtdPnLSummary {
  asOf: Date;
  realized: {
    total: number;
    byAccount: { accountTag: string; pnl: number }[];
    byAssetClass: { equities: number; options: number; futures: number };
    tradeCount: number;
    winCount: number;
    lossCount: number;
  };
  unrealized: {
    total: number;
    byAccount: { accountTag: string; pnl: number }[];
  };
  combined: {
    total: number;
    byAccount: { accountTag: string; pnl: number }[];
  };
}

export interface EquityCurvePoint {
  date: string;         // '2026-01-02'
  totalValue: number;
  dayPnL: number;
  cumulativePnL: number;
}

export interface ClosedTrade {
  tradeId: string;
  accountTag: string;
  symbol: string;
  description: string;
  assetType: AssetType;
  quantity: number;
  closeDate: string;
  proceeds: number;
  costBasis: number;
  realizedPnL: number;
  realizedPnLPercent: number;
}
```

### Phase 6: React Dashboard (Session 6)

**Components map directly to the layout in Section 3**:

| Component | Renders | Data Source |
|-----------|---------|-------------|
| `PortfolioHeader` | Total value, day P&L, open P&L | `snapshot.allocation.total` |
| `AllocationBar` | 4 segments + total with values and % | `snapshot.allocation` |
| `GreeksPanel` | Delta, Gamma, Theta, Vega, Beta-weighted | `snapshot.greeks` |
| `PositionsByAsset` | Tab container: Equities / Options / Futures | `snapshot.positions` grouped |
| `EquitiesTable` | Equity rows with account tags | `allocation.equities.positions` |
| `OptionsTable` | Options rows with Greeks columns | `allocation.options.positions` |
| `FuturesTable` | Futures rows with notional + multiplier | `allocation.futures.positions` |
| `AccountsSummary` | 5-row account breakdown | `snapshot.accounts` |
| `YtdPnLPanel` | YTD realized + unrealized by account + total | `GET /api/history/ytd` |
| `EquityCurve` | Line chart of portfolio value over time | `GET /api/history/equity` |
| `ClosedTradesTable` | Paginated recent closed trades with P&L | `GET /api/history/trades` |
| `AccountTag` | Colored badge: TS-T, SC-4k, etc. | Per-position `accountTag` |

**Sorting**: Each table sortable by symbol, market value, day P&L, open P&L, and (for options) delta/theta.

**Colors**: Green for positive P&L, red for negative. Account tags get distinct colors per broker (blue family for TS, purple family for Schwab).

---

## 10. Suggested Improvements Before Building

### A. Token Orchestrator
Both brokers use OAuth with different TTLs. Build one service that manages both token lifecycles, refreshes proactively (not on failure), and emits events when tokens are refreshed.

### B. Unified Quote Subscription
Some positions may exist in both TS and Schwab (same underlying). Don't subscribe to the same symbol twice — deduplicate quote subscriptions across brokers.

### C. Futures Allocation: Notional vs Margin
For allocation %, you have two choices for valuing futures:
- **Notional value** (price × multiplier × qty): shows true economic exposure
- **Margin value** (capital tied up): shows cash allocation

Recommend showing both: notional for exposure awareness, margin for capital allocation. The allocation bar should default to notional since that's what drives your risk.

### D. Cross-Account Position Aggregation View
Optional toggle: "Group by underlying" — shows total AAPL exposure across all accounts that hold AAPL (equity + options delta-adjusted). Useful when the same name appears in multiple accounts.

### E. Mobile Layout
Prioritize for phone: Portfolio header (total + day P&L), allocation bar, and a single scrollable position list. Greeks panel collapses to a single row.

### F. Market Hours Awareness
- Pre-market (4am-9:30am ET): Show extended hours quotes where available
- Regular hours (9:30am-4pm ET): Full streaming, 2s push interval
- After hours (4pm-8pm ET): Show AH quotes
- Closed: Show last close prices, no streaming

---

## 11. Implementation Priority

```
Priority 1 — Must ship:
  ├── Unified type system (all 5 accounts)
  ├── TradeStation auth + positions + Greeks (accounts 1-2)
  ├── Schwab auth + positions + Greeks (accounts 3-5)
  ├── Asset class grouper (equities/options/futures)
  ├── P&L calculator (day + open)
  ├── Allocation engine (equities/options/futures/cash/total with %)
  ├── Portfolio Greeks aggregator
  ├── SQLite database + schema
  ├── Closed trade sync from both APIs
  ├── YTD P&L calculator (realized + unrealized)
  ├── REST API serving DashboardSnapshot + historical endpoints
  └── React dashboard with all components from Section 3

Priority 2 — Should ship:
  ├── WebSocket real-time push
  ├── Streaming quotes (TS chunked HTTP + Schwab WS)
  ├── Daily snapshot scheduler (4:15 PM ET)
  ├── Equity curve chart (historical portfolio value)
  ├── Closed trades table in dashboard
  ├── In-memory cache with TTLs
  ├── Cross-account underlying aggregation toggle
  └── Sortable position tables

Priority 3 — Nice to have:
  ├── Token orchestrator with proactive refresh
  ├── Market hours awareness
  ├── Mobile-responsive layout
  └── Beta-weighted delta calculation
```

---

## 12. Claude Code Session Plan

```bash
# SESSION 1: Foundation
claude "Create portfolio-dashboard project. TypeScript + Express + React.
Implement the unified type system with all 5 accounts:
  TS Taxable (10000000), TS Roth IRA (10000001),
  Schwab 401k (20000001), Schwab Taxable (20000000),
  Schwab Futures (SCHFUT00).
Include AccountConfig, UnifiedPosition, DashboardSnapshot,
AllocationBreakdown, PortfolioGreeks, YtdPnLSummary,
EquityCurvePoint, and ClosedTrade types.
Include futures multiplier constants.
Set up project structure per the framework."

# SESSION 2: TradeStation API
claude "Implement TradeStation API v3 integration for accounts
10000000 (taxable) and 10000001 (Roth IRA):
- OAuth 2.0 with auto-refresh (~20 min tokens)
- Fetch positions → transform to UnifiedPosition with accountTag
- Fetch balances → cash + buying power
- Fetch option chain Greeks (delta/gamma/theta/vega/rho/IV)
- Fetch historical/filled orders for closed trade sync
- Real-time quote fetching
Base URL: https://api.tradestation.com/v3"

# SESSION 3: Schwab API
claude "Implement Schwab Trader API for 3 accounts:
  20000001 (401k), 20000000 (taxable), SCHFUT00 (futures).
- OAuth 2.0 with 30-min access / 7-day refresh tokens
- Fetch positions for all 3 accounts → classify each as
  equity, option, or future per position
- Account 20000000 can hold equities + options + futures
- Account SCHFUT00 is futures only
- Option chains with Greeks from /marketdata/v1/chains
- Fetch transactions for closed trade sync
- Futures: calculate notionalValue using multiplier lookup
- Map encrypted account hashes to AccountConfig
Rate limit: 120 req/min. Base: https://api.schwabapi.com"

# SESSION 4: Portfolio Engine
claude "Build the portfolio engine:
1. Grouper: split all positions into equities/options/futures
2. P&L: day + open, handling options×100 and futures×multiplier
3. Greeks: aggregate delta/gamma/theta/vega across ALL option
   positions from ALL 5 accounts
4. Allocation: compute equities/options/futures/cash/total
   with values and percentages. Futures use notional value.
5. Accounts: per-account summary with position counts by type
6. Cache: in-memory with TTLs (positions 5s, quotes 1s)"

# SESSION 5: Database + Historical P&L
claude "Build the SQLite database layer:
1. Schema: daily_snapshots, portfolio_snapshots, closed_trades tables
2. Trade sync: pull closed/filled trades from TradeStation
   (historicalorders) and Schwab (transactions) APIs,
   transform to unified ClosedTrade, upsert into DB
3. Snapshot scheduler: at 4:15 PM ET, snapshot all 5 accounts
   into daily_snapshots + portfolio_snapshots
4. YTD calculator: query closed_trades for YTD realized P&L
   by account and asset class, combine with current unrealized
5. API endpoints: GET /api/history/ytd, /api/history/equity,
   /api/history/trades (paginated + filterable by account/asset)"

# SESSION 6: API Server
claude "Build Express server:
- GET /api/dashboard returning full DashboardSnapshot
- GET /api/positions with assetType and accountTag filters
- GET /api/allocation, /api/greeks, /api/accounts
- GET /api/history/ytd → YtdPnLSummary
- GET /api/history/equity → EquityCurvePoint[]
- GET /api/history/trades → paginated ClosedTrade[]
- OAuth callback routes for both brokers
- WebSocket server pushing snapshots every 2s during market hours"

# SESSION 7: React Dashboard
claude "Build React dashboard matching the layout in the framework:
1. PortfolioHeader: total value, day P&L, open P&L
2. AllocationBar: equities/options/futures/cash/total with
   values, percentages, and day P&L per segment
3. GreeksPanel: delta, gamma, theta ($/day), vega, beta-weighted
4. PositionsByAsset: tabbed view — Equities, Options, Futures
   - EquitiesTable: symbol, qty, price, mkt val, day P&L, open P&L, account tag
   - OptionsTable: + strike, expiry, DTE, delta, theta, IV columns
   - FuturesTable: + notional, multiplier, margin columns
5. AccountsSummary: 5 rows showing per-account breakdown
6. YtdPnLPanel: YTD realized + unrealized P&L broken out
   by account and by asset class
7. EquityCurve: line chart of portfolio value over time (Recharts)
8. ClosedTradesTable: recent closed trades with P&L, filterable
9. AccountTag: colored badges (TS-T, TS-R, SC-4k, SC-T, SC-F)
10. WebSocket hook for real-time updates
Use TailwindCSS. Green/red P&L coloring. Sortable columns."

# SESSION 4: Portfolio Engine
claude "Build the portfolio engine:
1. Grouper: split all positions into equities/options/futures
2. P&L: day + open, handling options×100 and futures×multiplier
3. Greeks: aggregate delta/gamma/theta/vega across ALL option
   positions from ALL 5 accounts
4. Allocation: compute equities/options/futures/cash/total
   with values and percentages. Futures use notional value.
5. Accounts: per-account summary with position counts by type
6. Cache: in-memory with TTLs (positions 5s, quotes 1s)"

# SESSION 5: API Server
claude "Build Express server:
- GET /api/dashboard returning full DashboardSnapshot
- GET /api/positions with assetType and accountTag filters
- GET /api/allocation, /api/greeks, /api/accounts
- OAuth callback routes for both brokers
- WebSocket server pushing snapshots every 2s during market hours"

# SESSION 6: React Dashboard
claude "Build React dashboard matching the layout in the framework:
1. PortfolioHeader: total value, day P&L, open P&L
2. AllocationBar: equities/options/futures/cash/total with
   values, percentages, and day P&L per segment
3. GreeksPanel: delta, gamma, theta ($/day), vega, beta-weighted
4. PositionsByAsset: tabbed view — Equities, Options, Futures
   - EquitiesTable: symbol, qty, price, mkt val, day P&L, open P&L, account tag
   - OptionsTable: + strike, expiry, DTE, delta, theta, IV columns
   - FuturesTable: + notional, multiplier, margin columns
5. AccountsSummary: 5 rows showing per-account breakdown
6. AccountTag: colored badges (TS-T, TS-R, SC-4k, SC-T, SC-F)
7. WebSocket hook for real-time updates
Use TailwindCSS. Green/red P&L coloring. Sortable columns."
```

---

## 13. API Quick Reference

### TradeStation v3

| Item | Detail |
|------|--------|
| Accounts | 10000000 (taxable), 10000001 (Roth IRA) |
| Auth URL | `https://signin.tradestation.com/authorize` |
| Token URL | `https://signin.tradestation.com/oauth/token` |
| Scopes | `openid profile MarketData ReadAccount Trade` |
| Access Token | ~20 min TTL |
| Base URL | `https://api.tradestation.com/v3` |
| Greeks | Returned in option chain response |
| Streaming | Chunked HTTP on `/v3/marketdata/stream/quotes/{symbols}` |

### Schwab Trader API

| Item | Detail |
|------|--------|
| Accounts | 20000001 (401k), 20000000 (taxable), SCHFUT00 (futures) |
| Auth URL | `https://api.schwabapi.com/v1/oauth/authorize` |
| Token URL | `https://api.schwabapi.com/v1/oauth/token` |
| Login | Schwab brokerage credentials (NOT developer portal) |
| Access Token | **30 min** TTL |
| Refresh Token | **7 day** TTL |
| Rate Limit | **120 requests/minute** |
| Base URL | `https://api.schwabapi.com` |
| Account IDs | Encrypted hashes in API — map back to raw IDs |
| Greeks | Returned in `/marketdata/v1/chains` response |
| thinkorswim | Account must be TOS-enabled |
| Note | Account 20000000 may hold equities + options + futures |

---

*Live dashboard framework for 5 accounts across TradeStation and Schwab, grouped by asset class (equities/options/futures/cash/total), with real-time P&L, aggregate Greeks, and allocation breakdowns.*
