from __future__ import annotations

from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from market_engine import MarketEngine, get_market_status

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
PORTFOLIO_PATH = BASE_DIR / "portfolio.json"

engine = MarketEngine(PORTFOLIO_PATH)

app = FastAPI(title="VN-Stock Radar Pro", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class HoldingIn(BaseModel):
    ticker: str
    qty: int
    cost: float
    sl: Optional[float] = None
    tp: Optional[float] = None
    note: str = ""


class CashUpdate(BaseModel):
    cash: float


class WatchlistUpdate(BaseModel):
    ticker: str


class PortfolioSync(BaseModel):
    cash: float
    holdings: list[HoldingIn]
    watchlist: Optional[list[str]] = None


@app.get("/")
def serve_home() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "index.html"))


@app.get("/health")
def health_check():
    return {"status": "ok"}


@app.get("/api/overview")
def api_overview():
    indices = engine.get_market_indices()
    universe = engine.scan_universe()
    portfolio = engine.get_portfolio_enriched()
    up_cnt = sum(1 for r in universe if r["pct"] > 0)
    flat_cnt = sum(1 for r in universe if r["pct"] == 0)
    dn_cnt = sum(1 for r in universe if r["pct"] < 0)
    top_signals = [r for r in universe if r["signal_code"] in ("BUY", "WATCH") and not r["is_bull_trap"]][:8]
    midcap_lights = [r for r in universe if r["is_light_midcap"] and r["score"] >= 55][:8]
    return {
        "market_status": get_market_status(),
        "indices": indices,
        "breadth": {"up": up_cnt, "flat": flat_cnt, "down": dn_cnt, "total": len(universe)},
        "portfolio": portfolio,
        "top_signals": top_signals,
        "midcap_lights": midcap_lights,
    }


@app.get("/api/scanner")
def api_scanner(
    mode: str = Query("all", description="all | breakout | midcap | vcp | strong"),
    sector: str = Query("", description="Optional sector filter"),
    force: bool = Query(False),
):
    rows = engine.scan_universe(force=force)
    if sector:
        rows = [r for r in rows if r["sector"] == sector]
    if mode == "breakout":
        rows = [r for r in rows if r["is_early_bo"] or (r["vol_ratio"] >= 1.3 and r["pct"] > 0.5)]
        rows.sort(key=lambda x: (x["is_early_bo"], x["vol_ratio"], x["score"]), reverse=True)
    elif mode == "midcap":
        rows = [r for r in rows if r["is_light_midcap"]]
        rows.sort(key=lambda x: (x["score"], x["rs20"]), reverse=True)
    elif mode == "vcp":
        rows = [r for r in rows if r["is_vcp"] or r["is_dry_up"] or r["is_spring"]]
    elif mode == "strong":
        rows = [r for r in rows if r["signal_code"] in ("BUY", "WATCH")]
    return {"count": len(rows), "items": rows}


@app.get("/api/radar")
def api_radar(
    ticker: str = Query("", description="Optional single ticker to prioritize"),
    min_val_m: float = Query(0.0, description="Min shark block value in million VND (0 = auto)"),
):
    extra = [ticker.upper().strip()] if ticker.strip() else None
    return engine.get_shark_radar_feed(extra_tickers=extra, min_val_m=min_val_m)


@app.get("/api/sectors")
def api_sectors():
    return {"sectors": engine.get_sector_ranking()}


@app.get("/api/stock/{symbol}")
def api_stock_detail(symbol: str):
    data = engine.get_stock_detail(symbol)
    if not data.get("technical") and not data.get("fundamentals", {}).get("pe"):
        raise HTTPException(status_code=404, detail=f"Không tìm thấy dữ liệu cho mã {symbol.upper()}")
    return data


@app.get("/api/chart/{symbol}")
def api_chart(symbol: str, tf: str = Query("1D", description="1D | 1H | 15m")):
    return engine.get_chart_data(symbol, tf=tf)


@app.get("/api/portfolio")
def api_get_portfolio():
    return engine.get_portfolio_enriched()


@app.post("/api/portfolio/holding")
def api_upsert_holding(item: HoldingIn):
    port = engine.load_portfolio()
    t = item.ticker.upper().strip()
    if not t or item.qty <= 0 or item.cost <= 0:
        raise HTTPException(status_code=400, detail="Mã, khối lượng và giá vốn phải hợp lệ.")
    holdings = [h for h in port.get("holdings", []) if h["ticker"].upper() != t]
    holdings.append({
        "ticker": t,
        "qty": item.qty,
        "cost": round(item.cost, 2),
        "sl": round(item.sl, 2) if item.sl else round(item.cost * 0.94, 2),
        "tp": round(item.tp, 2) if item.tp else round(item.cost * 1.08, 2),
        "note": item.note.strip(),
    })
    port["holdings"] = holdings
    engine.save_portfolio(port)
    return engine.get_portfolio_enriched()


@app.delete("/api/portfolio/holding/{symbol}")
def api_delete_holding(symbol: str):
    port = engine.load_portfolio()
    t = symbol.upper().strip()
    port["holdings"] = [h for h in port.get("holdings", []) if h["ticker"].upper() != t]
    engine.save_portfolio(port)
    return engine.get_portfolio_enriched()


@app.post("/api/portfolio/cash")
def api_update_cash(payload: CashUpdate):
    port = engine.load_portfolio()
    port["cash"] = max(0, round(payload.cash))
    engine.save_portfolio(port)
    return engine.get_portfolio_enriched()


@app.post("/api/portfolio/watchlist")
def api_toggle_watchlist(payload: WatchlistUpdate):
    port = engine.load_portfolio()
    t = payload.ticker.upper().strip()
    wl = [x.upper() for x in port.get("watchlist", [])]
    if t in wl:
        wl.remove(t)
    else:
        wl.insert(0, t)
    port["watchlist"] = wl
    engine.save_portfolio(port)
    return {"watchlist": wl}


@app.post("/api/portfolio/sync")
def api_sync_portfolio(payload: PortfolioSync):
    port = engine.load_portfolio()
    port["cash"] = max(0, round(payload.cash))
    port["holdings"] = [
        {
            "ticker": h.ticker.upper().strip(),
            "qty": h.qty,
            "cost": round(h.cost, 2),
            "sl": round(h.sl, 2) if h.sl else round(h.cost * 0.94, 2),
            "tp": round(h.tp, 2) if h.tp else round(h.cost * 1.08, 2),
            "note": h.note.strip(),
        }
        for h in payload.holdings
    ]
    if payload.watchlist is not None:
        port["watchlist"] = [x.upper().strip() for x in payload.watchlist if x.strip()]
    engine.save_portfolio(port)
    return engine.get_portfolio_enriched()
