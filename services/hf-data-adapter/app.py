"""
hf-data-adapter — translates calls from ai-hedge-fund (financialdatasets.ai schema)
to massive.com / polygon.io API calls, then back.

ai-hedge-fund calls https://api.financialdatasets.ai/<path> with X-API-KEY.
This service intercepts those calls (via build-time URL patch in upstream),
issues equivalent massive.com requests, and returns financialdatasets-shaped JSON.

Endpoints exposed (matching upstream's calls in src/tools/api.py):
- GET  /prices/?ticker=&interval=day&interval_multiplier=1&start_date=&end_date=
- GET  /financial-metrics/?ticker=&report_period_lte=&limit=&period=
- POST /financials/search/line-items                (body: {tickers, line_items, end_date, period, limit})
- GET  /insider-trades/?ticker=&filing_date_lte=&filing_date_gte=&limit=
- GET  /news/?ticker=&end_date=&start_date=&limit=
- GET  /company/facts/?ticker=

The upstream sends X-API-KEY but we ignore it; we use MASSIVE_API_KEY from env.
"""
from __future__ import annotations

import logging
import os
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import httpx
from cachetools import TTLCache
from fastapi import Body, FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse

MASSIVE_BASE = os.environ.get("MASSIVE_BASE_URL", "https://api.polygon.io").rstrip("/")
MASSIVE_KEY = os.environ.get("MASSIVE_API_KEY", "")
HTTP_TIMEOUT = float(os.environ.get("HF_ADAPTER_HTTP_TIMEOUT", "30"))

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
log = logging.getLogger("hf-adapter")

app = FastAPI(title="hf-data-adapter", version="0.1.0")

# Shared HTTP client (reused across requests)
_client: Optional[httpx.AsyncClient] = None

# Cache the massive financials response per (ticker, end_date, period, limit)
# so repeated line-items lookups in a single agent run don't refetch.
_financials_cache: TTLCache = TTLCache(maxsize=512, ttl=15 * 60)


@app.on_event("startup")
async def startup() -> None:
    global _client
    _client = httpx.AsyncClient(timeout=HTTP_TIMEOUT)
    if not MASSIVE_API_KEY_set():
        log.warning("MASSIVE_API_KEY not set — adapter will return 401 for all calls")


@app.on_event("shutdown")
async def shutdown() -> None:
    global _client
    if _client:
        await _client.aclose()


def MASSIVE_API_KEY_set() -> bool:
    return bool(MASSIVE_KEY)


@app.get("/")
async def root() -> Dict[str, Any]:
    return {
        "service": "hf-data-adapter",
        "massive_base": MASSIVE_BASE,
        "key_configured": MASSIVE_API_KEY_set(),
    }


async def massive_get(path: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """GET helper for massive.com. Adds apiKey to query params."""
    if not MASSIVE_API_KEY_set():
        raise HTTPException(status_code=401, detail="MASSIVE_API_KEY not configured in adapter")
    if not _client:
        raise HTTPException(status_code=500, detail="HTTP client not initialized")
    qp = dict(params or {})
    qp["apiKey"] = MASSIVE_KEY
    url = f"{MASSIVE_BASE}{path}"
    try:
        r = await _client.get(url, params=qp)
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"upstream request failed: {e!s}")
    if r.status_code == 429:
        # Pass through so upstream's retry logic kicks in
        raise HTTPException(status_code=429, detail="rate limited by massive.com")
    if r.status_code >= 400:
        raise HTTPException(status_code=r.status_code, detail=f"massive error: {r.text[:300]}")
    return r.json()


# ─────────────────────────────────────────────────────────────────────────────
# /prices/ — daily OHLC
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/prices/")
async def get_prices(
    ticker: str = Query(...),
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    interval: str = Query("day"),
    interval_multiplier: int = Query(1),
) -> Dict[str, Any]:
    """
    fdai response shape: {"ticker": str, "prices": [{open, close, high, low, volume, time}]}
    massive aggregates path: /v2/aggs/ticker/{T}/range/{mult}/{interval}/{from}/{to}
    """
    # Upstream's risk manager sometimes sends literal "None" or omits dates.
    # Default to a 1-year lookback ending today.
    def _clean(d: Optional[str]) -> Optional[str]:
        if d is None or d == "" or d.lower() == "none":
            return None
        return d
    end_date_v = _clean(end_date) or datetime.utcnow().strftime("%Y-%m-%d")
    start_date_v = _clean(start_date)
    if start_date_v is None:
        # 1-year lookback
        from datetime import timedelta
        start_date_v = (datetime.strptime(end_date_v, "%Y-%m-%d") - timedelta(days=365)).strftime("%Y-%m-%d")

    # Map fdai interval ("day", "minute", etc.) to massive timespan keyword
    timespan = interval if interval in ("minute", "hour", "day", "week", "month", "quarter", "year") else "day"
    path = f"/v2/aggs/ticker/{ticker.upper()}/range/{interval_multiplier}/{timespan}/{start_date_v}/{end_date_v}"
    data = await massive_get(path, {"adjusted": "true", "sort": "asc", "limit": 50000})
    results = data.get("results") or []
    prices: List[Dict[str, Any]] = []
    for row in results:
        t = row.get("t")
        if t is None:
            continue
        iso = datetime.fromtimestamp(t / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
        prices.append({
            "open": row.get("o"),
            "close": row.get("c"),
            "high": row.get("h"),
            "low": row.get("l"),
            "volume": int(row.get("v") or 0),
            "time": iso,
        })
    return {"ticker": ticker.upper(), "prices": prices}


# ─────────────────────────────────────────────────────────────────────────────
# /news/ — company news with insights → sentiment
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/news/")
async def get_news(
    ticker: str = Query(...),
    end_date: Optional[str] = Query(None),
    start_date: Optional[str] = Query(None),
    limit: int = Query(100),
) -> Dict[str, Any]:
    """
    fdai response shape: {"news": [{ticker, title, author, source, date, url, sentiment}]}
    massive path: /v2/reference/news?ticker=&published_utc.lte=&published_utc.gte=&limit=
    """
    params: Dict[str, Any] = {"ticker": ticker.upper(), "limit": min(limit, 1000), "order": "desc", "sort": "published_utc"}
    if end_date:
        params["published_utc.lte"] = end_date
    if start_date:
        params["published_utc.gte"] = start_date

    data = await massive_get("/v2/reference/news", params)
    results = data.get("results") or []
    news: List[Dict[str, Any]] = []
    for row in results:
        # Pull per-ticker sentiment from insights[] (massive includes all tickers mentioned)
        sentiment: Optional[str] = None
        for ins in (row.get("insights") or []):
            if str(ins.get("ticker", "")).upper() == ticker.upper():
                sentiment = ins.get("sentiment")
                break
        pub_utc = row.get("published_utc") or ""
        date_str = pub_utc.split("T")[0] if pub_utc else ""
        news.append({
            "ticker": ticker.upper(),
            "title": row.get("title") or "",
            "author": row.get("author"),
            "source": ((row.get("publisher") or {}).get("name")) or "",
            "date": date_str,
            "url": row.get("article_url") or "",
            "sentiment": sentiment,
        })
    return {"news": news}


# ─────────────────────────────────────────────────────────────────────────────
# /company/facts/ — ticker reference
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/company/facts/")
async def get_company_facts(ticker: str = Query(...)) -> Dict[str, Any]:
    """
    fdai response shape: {"company_facts": {ticker, name, cik, industry, sector, ..., market_cap, ...}}
    massive path: /v3/reference/tickers/{T}
    """
    data = await massive_get(f"/v3/reference/tickers/{ticker.upper()}")
    r = (data.get("results") or {})
    facts = {
        "ticker": r.get("ticker", ticker.upper()),
        "name": r.get("name") or "",
        "cik": r.get("cik"),
        "industry": r.get("sic_description"),
        "sector": r.get("sic_description"),
        "category": r.get("type"),
        "exchange": r.get("primary_exchange"),
        "is_active": r.get("active"),
        "listing_date": r.get("list_date"),
        "location": ((r.get("address") or {}).get("city")) or None,
        "market_cap": r.get("market_cap"),
        "number_of_employees": r.get("total_employees"),
        "sec_filings_url": None,
        "sic_code": (str(r.get("sic_code")) if r.get("sic_code") is not None else None),
        "sic_industry": r.get("sic_description"),
        "sic_sector": r.get("sic_description"),
        "website_url": r.get("homepage_url"),
        "weighted_average_shares": r.get("weighted_shares_outstanding") or r.get("share_class_shares_outstanding"),
    }
    return {"company_facts": facts}


# ─────────────────────────────────────────────────────────────────────────────
# /insider-trades/ — Form 4 transactions
# ─────────────────────────────────────────────────────────────────────────────

@app.get("/insider-trades/")
async def get_insider_trades(
    ticker: str = Query(...),
    filing_date_lte: Optional[str] = Query(None),
    filing_date_gte: Optional[str] = Query(None),
    limit: int = Query(100),
) -> Dict[str, Any]:
    """
    fdai shape: {"insider_trades": [{ticker, issuer, name, title, is_board_director,
      transaction_date, transaction_shares, transaction_price_per_share, transaction_value,
      shares_owned_before_transaction, shares_owned_after_transaction, security_title, filing_date}]}
    massive path: /stocks/filings/vX/form-4?tickers=&filing_date.lte=&filing_date.gte=&limit=
    """
    params: Dict[str, Any] = {"tickers": ticker.upper(), "limit": min(limit, 10000), "sort": "filing_date.desc"}
    if filing_date_lte:
        params["filing_date.lte"] = filing_date_lte
    if filing_date_gte:
        params["filing_date.gte"] = filing_date_gte

    data = await massive_get("/stocks/filings/vX/form-4", params)
    results = data.get("results") or []
    trades: List[Dict[str, Any]] = []
    for row in results:
        shares = row.get("transaction_shares")
        price = row.get("transaction_price_per_share")
        value = row.get("transaction_value")
        after = row.get("shares_owned_following_transaction")
        # If acquired ("A"), sign the shares positive; if disposed ("D"), negative — matches fdai convention
        # Some upstream agents look at sign; preserve direction.
        disp = (row.get("transaction_acquired_disposed") or "").upper()
        if shares is not None and disp == "D":
            shares = -abs(shares)
        if value is not None and disp == "D":
            value = -abs(value)

        before: Optional[float] = None
        if after is not None and shares is not None:
            before = after - shares

        trades.append({
            "ticker": ticker.upper(),
            "issuer": row.get("issuer_name"),
            "name": row.get("owner_name"),
            "title": None,  # massive form-4 doesn't include officer title directly
            "is_board_director": row.get("is_director"),
            "transaction_date": row.get("transaction_date"),
            "transaction_shares": shares,
            "transaction_price_per_share": price,
            "transaction_value": value,
            "shares_owned_before_transaction": before,
            "shares_owned_after_transaction": after,
            "security_title": row.get("security_title"),
            "filing_date": row.get("filing_date") or "",
        })
    return {"insider_trades": trades}


# ─────────────────────────────────────────────────────────────────────────────
# /financial-metrics/ — pre-computed ratios from raw statements
# ─────────────────────────────────────────────────────────────────────────────

def _safe_div(num: Optional[float], den: Optional[float]) -> Optional[float]:
    if num is None or den is None:
        return None
    try:
        if den == 0:
            return None
        return num / den
    except Exception:
        return None


def _fld(section: Optional[Dict[str, Any]], key: str) -> Optional[float]:
    """Pull a value from a massive financials sub-section. Each field is {value, unit, label, order}."""
    if not section:
        return None
    item = section.get(key)
    if not item:
        return None
    if isinstance(item, dict):
        v = item.get("value")
        return float(v) if v is not None else None
    return float(item) if item is not None else None


def _growth(curr: Optional[float], prev: Optional[float]) -> Optional[float]:
    if curr is None or prev is None or prev == 0:
        return None
    try:
        return (curr - prev) / abs(prev)
    except Exception:
        return None


def _compute_metrics_for_period(period_row: Dict[str, Any], market_cap: Optional[float], prev_row: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Compute the ~40 financialdatasets metric fields from a single massive financials period."""
    f = period_row.get("financials") or {}
    income = f.get("income_statement") or {}
    bs = f.get("balance_sheet") or {}
    cf = f.get("cash_flow_statement") or {}

    revenues = _fld(income, "revenues")
    gross_profit = _fld(income, "gross_profit")
    operating_income = _fld(income, "operating_income_loss")
    net_income = _fld(income, "net_income_loss")
    eps_basic = _fld(income, "basic_earnings_per_share")
    eps_diluted = _fld(income, "diluted_earnings_per_share")
    interest_exp_pretax = _fld(income, "income_loss_from_continuing_operations_before_tax")
    diluted_shares = _fld(income, "diluted_average_shares")

    assets = _fld(bs, "assets")
    current_assets = _fld(bs, "current_assets")
    current_liab = _fld(bs, "current_liabilities")
    liabilities = _fld(bs, "liabilities")
    equity = _fld(bs, "equity") or _fld(bs, "equity_attributable_to_parent")
    long_term_debt = _fld(bs, "long_term_debt")
    inventory = _fld(bs, "inventory")

    ocf = _fld(cf, "net_cash_flow_from_operating_activities") or _fld(cf, "net_cash_flow_from_operating_activities_continuing")

    # Previous-period values for growth metrics
    prev_f = (prev_row or {}).get("financials") or {}
    prev_income = prev_f.get("income_statement") or {}
    prev_bs = prev_f.get("balance_sheet") or {}
    prev_revenues = _fld(prev_income, "revenues")
    prev_net_income = _fld(prev_income, "net_income_loss")
    prev_ocf = _fld((prev_f.get("cash_flow_statement") or {}), "net_cash_flow_from_operating_activities")
    prev_equity = _fld(prev_bs, "equity") or _fld(prev_bs, "equity_attributable_to_parent")
    prev_operating_income = _fld(prev_income, "operating_income_loss")
    prev_eps = _fld(prev_income, "diluted_earnings_per_share")
    prev_diluted_shares = _fld(prev_income, "diluted_average_shares")

    book_value_per_share = _safe_div(equity, diluted_shares)
    prev_book_value_per_share = _safe_div(prev_equity, prev_diluted_shares)

    # Massive doesn't break out capex from cash flow — agents handle None
    free_cash_flow = None
    free_cash_flow_per_share = None

    return {
        "ticker": (period_row.get("tickers") or [None])[0],
        "report_period": period_row.get("end_date"),
        "period": (period_row.get("timeframe") or "ttm").lower(),
        "currency": "USD",
        "market_cap": market_cap,
        "enterprise_value": None,
        "price_to_earnings_ratio": _safe_div(market_cap, net_income),
        "price_to_book_ratio": _safe_div(market_cap, equity),
        "price_to_sales_ratio": _safe_div(market_cap, revenues),
        "enterprise_value_to_ebitda_ratio": None,
        "enterprise_value_to_revenue_ratio": None,
        "free_cash_flow_yield": None,
        "peg_ratio": None,
        "gross_margin": _safe_div(gross_profit, revenues),
        "operating_margin": _safe_div(operating_income, revenues),
        "net_margin": _safe_div(net_income, revenues),
        "return_on_equity": _safe_div(net_income, equity),
        "return_on_assets": _safe_div(net_income, assets),
        "return_on_invested_capital": _safe_div(operating_income, ((equity or 0) + (long_term_debt or 0)) or None),
        "asset_turnover": _safe_div(revenues, assets),
        "inventory_turnover": _safe_div(revenues, inventory),
        "receivables_turnover": None,
        "days_sales_outstanding": None,
        "operating_cycle": None,
        "working_capital_turnover": None,
        "current_ratio": _safe_div(current_assets, current_liab),
        "quick_ratio": _safe_div((current_assets or 0) - (inventory or 0), current_liab) if current_assets is not None and current_liab else None,
        "cash_ratio": None,
        "operating_cash_flow_ratio": _safe_div(ocf, current_liab),
        "debt_to_equity": _safe_div(long_term_debt, equity),
        "debt_to_assets": _safe_div(long_term_debt, assets),
        "interest_coverage": None,
        "revenue_growth": _growth(revenues, prev_revenues),
        "earnings_growth": _growth(net_income, prev_net_income),
        "book_value_growth": _growth(book_value_per_share, prev_book_value_per_share),
        "earnings_per_share_growth": _growth(eps_diluted, prev_eps),
        "free_cash_flow_growth": _growth(ocf, prev_ocf),
        "operating_income_growth": _growth(operating_income, prev_operating_income),
        "ebitda_growth": None,
        "payout_ratio": None,
        "earnings_per_share": eps_diluted or eps_basic,
        "book_value_per_share": book_value_per_share,
        "free_cash_flow_per_share": free_cash_flow_per_share,
    }


def _massive_timeframe(period: str) -> str:
    """Map fdai period to massive timeframe param."""
    p = (period or "ttm").lower()
    if p == "ttm":
        return "ttm"
    if p in ("annual", "yearly", "fy"):
        return "annual"
    if p in ("quarterly", "quarter", "q"):
        return "quarterly"
    return "ttm"


async def _fetch_financials(ticker: str, end_date: str, period: str, limit: int) -> List[Dict[str, Any]]:
    """Cached helper: massive vX/reference/financials. Returns list of period rows, newest first."""
    cache_key = f"{ticker.upper()}|{end_date}|{period}|{limit}"
    cached = _financials_cache.get(cache_key)
    if cached is not None:
        return cached
    params: Dict[str, Any] = {
        "ticker": ticker.upper(),
        "limit": min(max(limit, 1), 100),
        "timeframe": _massive_timeframe(period),
        "order": "desc",
        "sort": "filing_date",
    }
    if end_date:
        params["period_of_report_date.lte"] = end_date
    data = await massive_get("/vX/reference/financials", params)
    results = data.get("results") or []
    _financials_cache[cache_key] = results
    return results


@app.get("/financial-metrics/")
async def get_financial_metrics(
    ticker: str = Query(...),
    report_period_lte: Optional[str] = Query(None),
    limit: int = Query(10),
    period: str = Query("ttm"),
) -> Dict[str, Any]:
    end_date = report_period_lte or datetime.utcnow().strftime("%Y-%m-%d")
    periods = await _fetch_financials(ticker, end_date, period, limit)
    # Fetch market_cap once
    market_cap = None
    try:
        tk = await massive_get(f"/v3/reference/tickers/{ticker.upper()}")
        market_cap = (tk.get("results") or {}).get("market_cap")
    except HTTPException:
        pass

    metrics: List[Dict[str, Any]] = []
    for i, row in enumerate(periods):
        prev = periods[i + 1] if (i + 1) < len(periods) else None
        # Apply market_cap only to the most-recent period (others are historical snapshots)
        mc = market_cap if i == 0 else None
        metrics.append(_compute_metrics_for_period(row, mc, prev))
    return {"financial_metrics": metrics}


# ─────────────────────────────────────────────────────────────────────────────
# POST /financials/search/line-items — extract requested line items from financials
# ─────────────────────────────────────────────────────────────────────────────

# Map fdai line item names to (section, massive field name, optional transform)
# section ∈ {"income", "bs", "cf"}; transform = None means direct passthrough.
LINE_ITEM_MAP: Dict[str, tuple] = {
    # Income statement
    "revenue": ("income", "revenues", None),
    "gross_profit": ("income", "gross_profit", None),
    "operating_income": ("income", "operating_income_loss", None),
    "ebit": ("income", "operating_income_loss", None),
    "net_income": ("income", "net_income_loss", None),
    "research_and_development": ("income", "research_and_development", None),
    "selling_general_and_administrative": ("income", "selling_general_and_administrative_expenses", None),
    "cost_of_revenue": ("income", "cost_of_revenue", None),
    "earnings_per_share": ("income", "diluted_earnings_per_share", None),
    "outstanding_shares": ("income", "diluted_average_shares", None),
    "weighted_average_shares": ("income", "diluted_average_shares", None),
    "income_tax_expense": ("income", "income_tax_expense_benefit", None),
    # Balance sheet
    "total_assets": ("bs", "assets", None),
    "current_assets": ("bs", "current_assets", None),
    "total_liabilities": ("bs", "liabilities", None),
    "current_liabilities": ("bs", "current_liabilities", None),
    "long_term_debt": ("bs", "long_term_debt", None),
    "total_debt": ("bs", "long_term_debt", None),  # closest available — agents tolerate
    "shareholders_equity": ("bs", "equity", None),
    "inventory": ("bs", "inventory", None),
    "intangible_assets": ("bs", "intangible_assets", None),
    "accounts_payable": ("bs", "accounts_payable", None),
    "fixed_assets": ("bs", "fixed_assets", None),
    # Cash flow
    "operating_cash_flow": ("cf", "net_cash_flow_from_operating_activities", None),
    "free_cash_flow": ("cf", "net_cash_flow_from_operating_activities", None),  # approximation: massive doesn't break out capex
    "cash_and_equivalents": ("bs", "current_assets", None),  # rough proxy when no dedicated field exists
}


def _val(period_row: Dict[str, Any], section_key: str, field: str) -> Optional[float]:
    f = period_row.get("financials") or {}
    section = {
        "income": f.get("income_statement"),
        "bs": f.get("balance_sheet"),
        "cf": f.get("cash_flow_statement"),
    }.get(section_key)
    return _fld(section, field)


def _derived(period_row: Dict[str, Any], name: str) -> Optional[float]:
    """Compute derived line items not directly available."""
    if name == "working_capital":
        ca = _val(period_row, "bs", "current_assets")
        cl = _val(period_row, "bs", "current_liabilities")
        if ca is None or cl is None:
            return None
        return ca - cl
    return None


@app.post("/financials/search/line-items")
async def search_line_items(payload: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    """
    Body: {"tickers": [str], "line_items": [str], "end_date": str, "period": str, "limit": int}
    fdai shape: {"search_results": [{ticker, report_period, period, currency, <dynamic line items>}]}
    """
    tickers = payload.get("tickers") or []
    line_items = payload.get("line_items") or []
    end_date = payload.get("end_date") or datetime.utcnow().strftime("%Y-%m-%d")
    period = payload.get("period") or "ttm"
    limit = int(payload.get("limit") or 10)

    out: List[Dict[str, Any]] = []
    for tk in tickers:
        periods = await _fetch_financials(tk, end_date, period, limit)
        for row in periods:
            entry: Dict[str, Any] = {
                "ticker": (row.get("tickers") or [tk])[0],
                "report_period": row.get("end_date"),
                "period": (row.get("timeframe") or period).lower(),
                "currency": "USD",
            }
            for li in line_items:
                if li in LINE_ITEM_MAP:
                    section, field, _ = LINE_ITEM_MAP[li]
                    entry[li] = _val(row, section, field)
                else:
                    entry[li] = _derived(row, li)
            out.append(entry)
    return {"search_results": out}


# ─────────────────────────────────────────────────────────────────────────────
# Error handler so upstream sees fdai-style errors
# ─────────────────────────────────────────────────────────────────────────────

@app.exception_handler(HTTPException)
async def http_exception_handler(_request, exc: HTTPException) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"error": exc.detail})
