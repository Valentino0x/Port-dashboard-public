# Basket Builder

Sizes a basket of stocks by **% of buying power**, pulls **live account equity and
quotes from the TradeStation v3 API**, and writes a **TradeStation trade-list `.txt`**
you load into the Basket Order window.

## What it does / doesn't do

- **Does:** pull balances + live prices, compute share counts per name from your
  percentages, show you the basket with margin utilization and warnings, and write
  the trade-list file.
- **Does not:** place orders. You load the generated file into TradeStation
  **Apps → Basket Order**, review it, and click execute. That manual step is the
  review checkpoint — it's where you catch a bad quote or a fat-fingered percentage
  before it becomes fills.

## Files

| File | Role |
|------|------|
| `sizing.js` | Pure sizing math + trade-list rendering. No network, no orders. |
| `tradestation.js` | Read-only TradeStation v3 client (balances + quotes only). |
| `route.js` | Express router: `/preview`, `/write`, and serves the panel. |
| `panel.html` | Review UI — the human checkpoint before writing the file. |

## Integration into your dashboard

```js
const basket = require('./basket-generator/route');

app.use('/basket', basket({
  // Reuse your existing TradeStation OAuth token source:
  getAccessToken: async () => myTokenStore.getAccessToken(),
  accountId: 'YOUR_TS_ACCOUNT_ID',
  environment: 'sim',          // 'sim' or 'live'
  tradeListDir: 'C:\\Users\\<you>\\Documents\\TradeStation 10.0\\TradeLists',
}));
```

Then open `/basket` in your dashboard.

## Endpoints

- `POST /basket/preview` — sizes the basket and returns it. **Writes nothing.**
- `POST /basket/write` — re-pulls fresh prices/balances, sizes, and writes the
  `.txt`. Returns the path + file body. **Still places no orders.**

Body for both:
```json
{
  "allocations": [
    { "symbol": "AAPL", "percent": 30, "exchange": "NASDAQ" },
    { "symbol": "MSFT", "percent": 30, "exchange": "NASDAQ" },
    { "symbol": "NVDA", "percent": 40, "exchange": "NASDAQ" }
  ],
  "includeMargin": true,
  "leftoverMode": "largest",
  "filename": "basket.txt"
}
```

## Trade-list format produced

Per TradeStation's spec: `Symbol, ExchangeID, #Quantity, OrderType`
```
AAPL, 25, #150, Market
MSFT, 25, #75, Market
NVDA, 25, #266, Market
```

## Things to know

- **Cash vs margin:** `includeMargin: false` sizes off `CashBalance`; `true` sizes
  off `BuyingPower` (includes margin). When using margin, watch the utilization bar —
  it's showing how much of buying power you're deploying.
- **Basket minimum:** TradeStation requires the **average** order across the basket
  to be ≥ 100 shares. The tool warns if you're under.
- **Near-simultaneous sizing:** each line is sized off the same starting buying
  power — this is a one-shot deployment, not sequential "what's left after each buy."
- **Sim first:** run against `environment: 'sim'` until you've confirmed the share
  counts look right against a few known names.
```
