from __future__ import annotations

import json
import math
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

VN_TZ = timezone(timedelta(hours=7))

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Referer": "https://banggia.dnse.com.vn/",
}

SECTOR_MAP: dict[str, list[str]] = {
    "Điện & Xây lắp / KCN": ["PC1", "KBC", "SZC", "VGC", "GVR", "PHR", "DPR", "REE", "POW", "HDG", "GEX", "VCG", "HHV", "CTD", "CII"],
    "Bán lẻ & Tiêu dùng": ["FRT", "MWG", "DGW", "PET", "PNJ", "TLG", "VNM", "MSN", "SBT", "DBC", "HAG", "PAN"],
    "Công nghệ & Viễn thông": ["FPT", "CMG", "CTR", "ELC", "VTP"],
    "Hóa chất & Phân bón": ["DGC", "DCM", "DPM", "CSV", "BFC"],
    "Thép & Vật liệu": ["HPG", "HSG", "NKG", "BMP", "KSB", "HT1"],
    "Ngân hàng": ["VPB", "VCB", "BID", "CTG", "MBB", "TCB", "STB", "ACB", "HDB", "EIB", "TPB"],
    "Chứng khoán": ["TCX", "SSI", "VCI", "HCM", "VND", "BSI", "CTS", "FTS", "ORS"],
    "Dầu khí & Vận tải": ["BSR", "PVD", "PVS", "PLX", "GAS", "PVT", "GMD", "HAH", "VSC"],
    "Bất động sản": ["VIC", "VHM", "VRE", "NLG", "KDH", "PDR", "DXG", "DIG", "VPI"],
    "Thủy sản & Dệt may": ["ANV", "VHC", "TCM", "MSH", "FMC"],
}

TICKER_TO_SECTOR: dict[str, str] = {}
ALL_TICKERS: list[str] = []
for _sec, _syms in SECTOR_MAP.items():
    for _s in _syms:
        if _s not in TICKER_TO_SECTOR:
            TICKER_TO_SECTOR[_s] = _sec
            ALL_TICKERS.append(_s)

PRIORITY_RADAR_TICKERS = [
    "HPG", "VPB", "TCX", "DGC",
    "PC1", "FRT", "MWG", "FPT", "CTR", "PHR", "VCG", "CII", "KBC",
    "HSG", "BSR", "VIC", "VHM", "SSI", "MBB", "STB", "GMD", "HAH", "PET", "VPI", "CMG"
]

LARGE_CAP_SET = {
    "VCB", "BID", "CTG", "MBB", "TCB", "VPB", "ACB", "STB", "HDB",
    "VIC", "VHM", "VRE", "HPG", "FPT", "MWG", "GAS", "VNM", "MSN", "SSI", "BSR", "PLX"
}


def is_vn_market_open(now: datetime | None = None) -> tuple[bool, str]:
    dt = now or datetime.now(VN_TZ)
    if dt.weekday() >= 5:
        return False, "Cuối tuần (Tự ngủ)"
    hm = dt.hour * 60 + dt.minute
    if 9 * 60 <= hm <= 11 * 60 + 32:
        return True, "Phiên Sáng (Live 20s)"
    if 13 * 60 <= hm <= 14 * 60 + 50:
        return True, "Phiên Chiều (Live 20s)"
    if 11 * 60 + 32 < hm < 13 * 60:
        return False, "Nghỉ trưa (Tự ngủ)"
    return False, "Ngoài giờ GD (Tự ngủ)"


def get_market_status() -> dict[str, Any]:
    now = datetime.now(VN_TZ)
    is_open, label = is_vn_market_open(now)
    return {
        "is_open": is_open,
        "label": label,
        "server_time": now.strftime("%H:%M:%S %d/%m/%Y"),
    }


def _safe_float(v: Any, default: float = 0.0) -> float:
    try:
        f = float(v)
        if math.isnan(f) or math.isinf(f):
            return default
        return f
    except Exception:
        return default


def _round(v: Any, digits: int = 2) -> float:
    return round(_safe_float(v), digits)


class TTLCache:
    def __init__(self) -> None:
        self._store: dict[str, tuple[float, Any]] = {}

    def get(self, key: str) -> Any:
        item = self._store.get(key)
        if not item:
            return None
        exp, val = item
        if time.time() > exp:
            self._store.pop(key, None)
            return None
        return val

    def set(self, key: str, val: Any, ttl: float) -> Any:
        self._store[key] = (time.time() + ttl, val)
        return val


class MarketEngine:
    def __init__(self, portfolio_path: Path) -> None:
        self.portfolio_path = portfolio_path
        self.cache = TTLCache()
        self.session = requests.Session()
        self.session.headers.update(HEADERS)

    # ---------- Portfolio Persistence ----------
    def load_portfolio(self) -> dict[str, Any]:
        if not self.portfolio_path.exists():
            return {"cash": 0, "watchlist": [], "holdings": []}
        return json.loads(self.portfolio_path.read_text(encoding="utf-8"))

    def save_portfolio(self, data: dict[str, Any]) -> dict[str, Any]:
        self.portfolio_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        return data

    # ---------- Low-level Data Fetchers ----------
    def fetch_dnse_ohlc(self, symbol: str, resolution: str = "1D", days: int = 260, is_index: bool = False) -> pd.DataFrame:
        cache_key = f"dnse:{'idx' if is_index else 'stk'}:{symbol}:{resolution}:{days}"
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached

        now_ts = int(time.time()) + 86400
        from_ts = int(time.time()) - days * 86400
        kind = "index" if is_index else "stock"
        url = f"https://services.entrade.com.vn/chart-api/v2/ohlcs/{kind}?from={from_ts}&to={now_ts}&symbol={symbol}&resolution={resolution}"
        try:
            r = self.session.get(url, timeout=8)
            if r.status_code != 200:
                return pd.DataFrame()
            j = r.json()
            if not j or not j.get("t"):
                return pd.DataFrame()
            df = pd.DataFrame({
                "t": j["t"],
                "open": j["o"],
                "high": j["h"],
                "low": j["l"],
                "close": j["c"],
                "volume": j["v"],
            })
            df = df.dropna(subset=["close"]).copy()
            # DNSE stock prices are in thousand VND (e.g., 19.80), index is raw points (e.g., 1660.10)
            df["dt"] = pd.to_datetime(df["t"], unit="s", utc=True).dt.tz_convert(VN_TZ)
            df = df.sort_values("t").reset_index(drop=True)
            is_open, _ = is_vn_market_open()
            ttl = (15 if is_open else 120) if resolution in ("1", "15") else (45 if is_open else 240)
            return self.cache.set(cache_key, df, ttl)
        except Exception:
            return pd.DataFrame()

    def fetch_simplize_summary(self, symbol: str) -> dict[str, Any]:
        sym = symbol.upper().strip()
        cache_key = f"simplize:{sym}"
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached
        url = f"https://api.simplize.vn/api/company/summary/{sym}"
        try:
            r = self.session.get(url, timeout=7)
            if r.status_code != 200:
                return {}
            data = r.json().get("data") or {}
            return self.cache.set(cache_key, data, 120)
        except Exception:
            return {}

    def fetch_cafef_foreign(self, symbol: str, size: int = 10) -> list[dict[str, Any]]:
        sym = symbol.upper().strip()
        cache_key = f"cafef_nn:{sym}:{size}"
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached
        url = f"https://cafef.vn/du-lieu/Ajax/PageNew/DataHistory/GDKhoiNgoai.ashx?Symbol={sym}&StartDate=&EndDate=&PageIndex=1&PageSize={size}"
        try:
            r = self.session.get(url, timeout=10)
            if r.status_code != 200:
                return []
            rows = (r.json().get("Data") or {}).get("Data") or []
            parsed = []
            for row in rows:
                parsed.append({
                    "date": row.get("Ngay", ""),
                    "net_vol": int(_safe_float(row.get("KLGDRong"))),
                    "net_val_bn": _round(_safe_float(row.get("GTDGRong")) / 1e9, 2),
                    "buy_val_bn": _round(_safe_float(row.get("GtMua")) / 1e9, 2),
                    "sell_val_bn": _round(_safe_float(row.get("GtBan")) / 1e9, 2),
                    "room_left": int(_safe_float(row.get("RoomConLai"))),
                    "own_pct": _round(row.get("DangSoHuu"), 2),
                })
            return self.cache.set(cache_key, parsed, 600)
        except Exception:
            return []

    def fetch_cafef_prop(self, symbol: str, size: int = 10) -> list[dict[str, Any]]:
        sym = symbol.upper().strip()
        cache_key = f"cafef_td:{sym}:{size}"
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached
        url = f"https://cafef.vn/du-lieu/Ajax/PageNew/DataHistory/GDTuDoanh.ashx?Symbol={sym}&StartDate=&EndDate=&PageIndex=1&PageSize={size}"
        try:
            r = self.session.get(url, timeout=10)
            if r.status_code != 200:
                return []
            rows = ((r.json().get("Data") or {}).get("Data") or {}).get("ListDataTudoanh") or []
            parsed = []
            for row in rows:
                buy_v = _safe_float(row.get("GtMua"))
                sell_v = _safe_float(row.get("GtBan"))
                parsed.append({
                    "date": row.get("Date", ""),
                    "buy_val_bn": _round(buy_v / 1e9, 2),
                    "sell_val_bn": _round(sell_v / 1e9, 2),
                    "net_val_bn": _round((buy_v - sell_v) / 1e9, 2),
                    "net_vol": int(_safe_float(row.get("KLcpMua")) - _safe_float(row.get("KlcpBan"))),
                })
            return self.cache.set(cache_key, parsed, 600)
        except Exception:
            return []

    # ---------- Market Overview (VNINDEX & VN30) ----------
    def get_market_indices(self) -> dict[str, Any]:
        cached = self.cache.get("market_indices")
        if cached is not None:
            return cached

        out: dict[str, Any] = {}
        for idx in ("VNINDEX", "VN30", "HNX"):
            df = self.fetch_dnse_ohlc(idx, resolution="1D", days=140, is_index=True)
            if df.empty or len(df) < 2:
                continue
            last = df.iloc[-1]
            prev = df.iloc[-2]
            c = _safe_float(last["close"])
            p = _safe_float(prev["close"])
            chg = c - p
            pct = (chg / p * 100) if p > 0 else 0.0
            ret20 = ((c / _safe_float(df["close"].iloc[-21]) - 1) * 100) if len(df) > 21 else 0.0
            ret60 = ((c / _safe_float(df["close"].iloc[-61]) - 1) * 100) if len(df) > 61 else ret20
            ma20 = _safe_float(df["close"].rolling(20).mean().iloc[-1])
            ma50 = _safe_float(df["close"].rolling(50).mean().iloc[-1])
            vol_last = _safe_float(last["volume"])
            vol_tb20 = _safe_float(df["volume"].iloc[-21:-1].mean()) if len(df) > 21 else vol_last
            out[idx] = {
                "symbol": idx,
                "close": _round(c, 2),
                "change": _round(chg, 2),
                "pct": _round(pct, 2),
                "open": _round(last["open"], 2),
                "high": _round(last["high"], 2),
                "low": _round(last["low"], 2),
                "volume": int(vol_last),
                "vol_vs_tb20_pct": _round(((vol_last / vol_tb20) - 1) * 100, 1) if vol_tb20 > 0 else 0.0,
                "ma20": _round(ma20, 2),
                "ma50": _round(ma50, 2),
                "ret20": _round(ret20, 2),
                "ret60": _round(ret60, 2),
                "date": last["dt"].strftime("%d/%m/%Y"),
                "sparkline": [_round(x, 2) for x in df["close"].tail(30).tolist()],
            }
        is_open, _ = is_vn_market_open()
        return self.cache.set("market_indices", out, 20 if is_open else 180)

    # ---------- Single Ticker Quantitative 5-Legends + 1H Analysis ----------
    def analyze_ticker(self, symbol: str, vni_ret20: float = 0.0, vni_ret60: float = 0.0) -> dict[str, Any] | None:
        sym = symbol.upper().strip()
        df = self.fetch_dnse_ohlc(sym, resolution="1D", days=260, is_index=False)
        if df.empty or len(df) < 35:
            return None

        close = df["close"].astype(float)
        high = df["high"].astype(float)
        low = df["low"].astype(float)
        open_ = df["open"].astype(float)
        vol = df["volume"].astype(float)

        last_c = float(close.iloc[-1])
        prev_c = float(close.iloc[-2])
        last_o = float(open_.iloc[-1])
        last_h = float(high.iloc[-1])
        last_l = float(low.iloc[-1])
        last_v = float(vol.iloc[-1])
        last_date = df["dt"].iloc[-1].strftime("%d/%m/%Y")

        pct_1d = ((last_c / prev_c) - 1) * 100 if prev_c > 0 else 0.0
        chg_1d = last_c - prev_c

        # DNSE stock price is in thousand VND -> value in tỷ VND = price(k) * vol / 1e6
        val_bn = (close * vol) / 1e6
        gtgd_today = float(val_bn.iloc[-1])
        gtgd_tb10 = float(val_bn.iloc[-11:-1].mean()) if len(df) > 11 else gtgd_today
        vol_tb10 = float(vol.iloc[-11:-1].mean()) if len(df) > 11 else last_v
        vol_ratio = (last_v / vol_tb10) if vol_tb10 > 0 else 1.0
        vol_vs_tb10_pct = (vol_ratio - 1) * 100

        ma10 = float(close.rolling(10).mean().iloc[-1])
        ma20 = float(close.rolling(20).mean().iloc[-1])
        ma20_prev5 = float(close.rolling(20).mean().iloc[-6]) if len(df) > 25 else ma20
        ma50 = float(close.rolling(50).mean().iloc[-1]) if len(df) >= 50 else ma20
        ma150 = float(close.rolling(150).mean().iloc[-1]) if len(df) >= 150 else ma50
        ma200 = float(close.rolling(200).mean().iloc[-1]) if len(df) >= 200 else ma150
        ma150_prev20 = float(close.rolling(150).mean().iloc[-21]) if len(df) >= 171 else ma150

        # Weinstein 4 Stages
        if last_c > ma150 and ma150 >= ma150_prev20 * 0.998 and last_c > ma50:
            stage = "S2_UP"
            stage_label = "GĐ 2: Đẩy giá"
        elif last_c >= ma150 * 0.97 and last_c <= ma150 * 1.05 and abs(ma150 - ma150_prev20) / max(ma150, 1) < 0.03:
            stage = "S1_BASE"
            stage_label = "GĐ 1: Tích lũy"
        elif last_c > ma150 and last_c < ma50:
            stage = "S3_TOP"
            stage_label = "GĐ 3: Phân phối"
        else:
            stage = "S4_DOWN"
            stage_label = "GĐ 4: Đè giá"

        # Minervini Channel
        if last_c > ma50 > ma150 > ma200 and last_c > ma20:
            channel = "FULL_SEPA"
            channel_label = "Chuẩn SEPA"
        elif last_c > ma20 and last_c > ma50:
            channel = "UPPER_CH"
            channel_label = "Kênh trên"
        elif last_c > ma20:
            channel = "MID_CH"
            channel_label = "Kênh giữa"
        else:
            channel = "LOWER_CH"
            channel_label = "Kênh dưới"

        # RS vs VNINDEX
        ret20 = ((last_c / float(close.iloc[-21])) - 1) * 100 if len(df) > 21 else 0.0
        ret60 = ((last_c / float(close.iloc[-61])) - 1) * 100 if len(df) > 61 else ret20
        rs20 = ret20 - vni_ret20
        rs60 = ret60 - vni_ret60

        # RSI14 & MFI14 Daily
        delta = close.diff()
        gain = delta.clip(lower=0).rolling(14).mean()
        loss = (-delta.clip(upper=0)).rolling(14).mean()
        rsi14 = float((100 - (100 / (1 + gain / loss.replace(0, np.nan)))).iloc[-1])
        if math.isnan(rsi14):
            rsi14 = 50.0

        tp_s = (high + low + close) / 3.0
        mf = tp_s * vol
        pos_mf = mf.where(tp_s > tp_s.shift(1), 0.0).rolling(14).sum()
        neg_mf = mf.where(tp_s < tp_s.shift(1), 0.0).rolling(14).sum()
        mfi14 = float((100 - (100 / (1 + pos_mf / neg_mf.replace(0, np.nan)))).iloc[-1])
        if math.isnan(mfi14):
            mfi14 = 50.0

        # Candle anatomy & VCP tightness
        day_range = max(last_h - last_l, 1e-6)
        close_pos = (last_c - last_l) / day_range
        upper_wick = (last_h - max(last_c, last_o)) / day_range
        lower_wick = (min(last_c, last_o) - last_l) / day_range

        r5 = (float(high.iloc[-5:].max()) / max(float(low.iloc[-5:].min()), 1e-6) - 1) * 100
        r15 = (float(high.iloc[-20:-5].max()) / max(float(low.iloc[-20:-5].min()), 1e-6) - 1) * 100 if len(df) >= 20 else r5
        is_vcp = r5 <= 7.5 and r5 < r15 * 0.78 and last_c >= ma20 * 0.99
        is_dry_up = vol_ratio <= 0.75 and -1.2 <= pct_1d <= 2.0 and last_c >= ma20 * 0.99
        is_spring = lower_wick >= 0.45 and close_pos >= 0.65 and vol_ratio >= 1.15
        is_early_bo = (1.0 <= pct_1d <= 3.8) and vol_ratio >= 1.35 and close_pos >= 0.65 and upper_wick < 0.35 and gtgd_today >= 10.0 and last_c >= 8.0
        is_bull_trap = (upper_wick >= 0.45 and vol_ratio >= 1.35 and pct_1d > 0) or (pct_1d > 5.8 and rsi14 > 74)
        is_light_midcap = (12.0 <= gtgd_tb10 <= 95.0) and last_c >= 8.0

        # Auto SL / TP / R:R
        low10 = float(low.iloc[-10:].min())
        high60 = float(high.iloc[-60:].max()) if len(df) >= 60 else float(high.max())
        sl = max(low10 * 0.99, ma20 * 0.97)
        if sl >= last_c * 0.975 or sl <= last_c * 0.88:
            sl = last_c * 0.945
        tp_target = high60 if high60 > last_c * 1.045 else last_c * 1.09
        risk_pct = max((1 - sl / last_c) * 100, 1.0)
        reward_pct = max((tp_target / last_c - 1) * 100, 1.0)
        rr = reward_pct / risk_pct

        # Composite 0-100 Score
        score = 25.0
        if channel == "FULL_SEPA":
            score += 24
        elif channel == "UPPER_CH":
            score += 18
        elif channel == "MID_CH":
            score += 9
        else:
            score -= 6

        if stage == "S2_UP":
            score += 12
        elif stage == "S1_BASE":
            score += 8
        elif stage == "S4_DOWN":
            score -= 6

        if ma20 > ma20_prev5:
            score += 6
        if rs20 > 3:
            score += 10
        elif rs20 > 0:
            score += 5
        elif rs20 < -5:
            score -= 5

        if is_early_bo:
            score += 16
        elif is_spring:
            score += 13
        elif is_vcp:
            score += 12
        elif is_dry_up:
            score += 8

        if 48 <= rsi14 <= 68:
            score += 5
        elif rsi14 > 75:
            score -= 6

        if rr >= 2.0:
            score += 5
        if is_bull_trap:
            score -= 15

        score = max(5.0, min(98.0, score))

        tags: list[str] = []
        if is_early_bo:
            tags.append("CHỚM NỔ 5/5")
        if is_spring:
            tags.append("SPRING RÚT CHÂN")
        if is_vcp:
            tags.append("VCP SIẾT NỀN")
        if is_dry_up:
            tags.append("CẠN CUNG")
        if is_light_midcap:
            tags.append("NHẸ MÔNG")
        if is_bull_trap:
            tags.append("CẢNH BÁO RÂU TRÊN")

        # Verdict
        if score >= 74 and not is_bull_trap and channel in ("FULL_SEPA", "UPPER_CH"):
            signal = "MUA MẠNH"
            signal_code = "BUY"
        elif score >= 60 and not is_bull_trap:
            signal = "CANH MUA NỀN"
            signal_code = "WATCH"
        elif score >= 45:
            signal = "NẮM GIỮ"
            signal_code = "HOLD"
        else:
            signal = "TRÁNH / CẢNH BÁO"
            signal_code = "AVOID"

        return {
            "ticker": sym,
            "sector": TICKER_TO_SECTOR.get(sym, "Khác"),
            "date": last_date,
            "price": _round(last_c, 2),
            "change": _round(chg_1d, 2),
            "pct": _round(pct_1d, 2),
            "open": _round(last_o, 2),
            "high": _round(last_h, 2),
            "low": _round(last_l, 2),
            "volume": int(last_v),
            "vol_tb10": int(vol_tb10),
            "vol_ratio": _round(vol_ratio, 2),
            "vol_vs_tb10_pct": _round(vol_vs_tb10_pct, 1),
            "gtgd_today": _round(gtgd_today, 1),
            "gtgd_tb10": _round(gtgd_tb10, 1),
            "ma10": _round(ma10, 2),
            "ma20": _round(ma20, 2),
            "ma50": _round(ma50, 2),
            "ma200": _round(ma200, 2),
            "ma20_slope_up": bool(ma20 > ma20_prev5),
            "stage": stage,
            "stage_label": stage_label,
            "channel": channel,
            "channel_label": channel_label,
            "rs20": _round(rs20, 1),
            "rs60": _round(rs60, 1),
            "rsi14": _round(rsi14, 1),
            "mfi14": _round(mfi14, 1),
            "tight5": _round(r5, 1),
            "close_pos": _round(close_pos * 100, 0),
            "upper_wick_pct": _round(upper_wick * 100, 0),
            "sl": _round(sl, 2),
            "tp": _round(tp_target, 2),
            "risk_pct": _round(risk_pct, 1),
            "reward_pct": _round(reward_pct, 1),
            "rr": _round(rr, 2),
            "score": int(round(score)),
            "signal": signal,
            "signal_code": signal_code,
            "tags": tags,
            "is_early_bo": bool(is_early_bo),
            "is_vcp": bool(is_vcp),
            "is_dry_up": bool(is_dry_up),
            "is_spring": bool(is_spring),
            "is_light_midcap": bool(is_light_midcap),
            "is_bull_trap": bool(is_bull_trap),
        }

    # ---------- Full Market Scan (Cached) ----------
    def scan_universe(self, force: bool = False) -> list[dict[str, Any]]:
        if not force:
            cached = self.cache.get("universe_scan")
            if cached is not None:
                return cached

        indices = self.get_market_indices()
        vni = indices.get("VNINDEX", {})
        vni_r20 = _safe_float(vni.get("ret20"), 0.0)
        vni_r60 = _safe_float(vni.get("ret60"), 0.0)

        port = self.load_portfolio()
        extra = [h["ticker"].upper() for h in port.get("holdings", [])] + [w.upper() for w in port.get("watchlist", [])]
        tickers = list(dict.fromkeys(ALL_TICKERS + extra))

        rows: list[dict[str, Any]] = []
        with ThreadPoolExecutor(max_workers=14) as ex:
            futs = {ex.submit(self.analyze_ticker, t, vni_r20, vni_r60): t for t in tickers}
            for fut in as_completed(futs):
                try:
                    res = fut.result()
                    if res:
                        rows.append(res)
                except Exception:
                    pass

        rows.sort(key=lambda x: (x["score"], x["rs20"]), reverse=True)
        is_open, _ = is_vn_market_open()
        return self.cache.set("universe_scan", rows, 45 if is_open else 240)

    # ---------- Sector Ranking ----------
    def get_sector_ranking(self) -> list[dict[str, Any]]:
        rows = self.scan_universe()
        by_sec: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            by_sec.setdefault(r["sector"], []).append(r)

        sectors = []
        for sec, items in by_sec.items():
            if not items:
                continue
            avg_pct = sum(i["pct"] for i in items) / len(items)
            avg_rs20 = sum(i["rs20"] for i in items) / len(items)
            avg_score = sum(i["score"] for i in items) / len(items)
            tot_gtgd = sum(i["gtgd_today"] for i in items)
            up_cnt = sum(1 for i in items if i["pct"] > 0)
            dn_cnt = sum(1 for i in items if i["pct"] < 0)
            leader = max(items, key=lambda x: (x["score"], x["pct"]))
            sectors.append({
                "sector": sec,
                "count": len(items),
                "up": up_cnt,
                "down": dn_cnt,
                "avg_pct": _round(avg_pct, 2),
                "avg_rs20": _round(avg_rs20, 1),
                "avg_score": _round(avg_score, 1),
                "total_gtgd_bn": _round(tot_gtgd, 1),
                "leader_ticker": leader["ticker"],
                "leader_pct": leader["pct"],
                "leader_score": leader["score"],
                "top_tickers": [
                    {"ticker": x["ticker"], "pct": x["pct"], "score": x["score"], "price": x["price"]}
                    for x in sorted(items, key=lambda k: k["score"], reverse=True)[:4]
                ],
            })
        sectors.sort(key=lambda x: (x["avg_rs20"], x["avg_pct"]), reverse=True)
        return sectors

    # ---------- Intraday 1m Shark Radar & Active Flow ----------
    def analyze_intraday_1m(self, symbol: str) -> dict[str, Any]:
        sym = symbol.upper().strip()
        cache_key = f"intraday_1m_summary:{sym}"
        cached = self.cache.get(cache_key)
        if cached is not None:
            return cached

        df = self.fetch_dnse_ohlc(sym, resolution="1", days=5, is_index=False)
        if df.empty:
            return {"ticker": sym, "blocks": [], "active_buy_pct": 50.0, "vwap": 0.0, "poc": 0.0, "shark_net_bn": 0.0, "retail_net_bn": 0.0}

        # Filter strictly to the most recent trading session
        df["day"] = df["dt"].dt.strftime("%Y-%m-%d")
        last_day = df["day"].iloc[-1]
        day_df = df[df["day"] == last_day].copy().reset_index(drop=True)
        if day_df.empty:
            return {"ticker": sym, "blocks": [], "active_buy_pct": 50.0, "vwap": 0.0, "poc": 0.0, "shark_net_bn": 0.0, "retail_net_bn": 0.0}

        # Value in million VND (price in k VND * vol / 1e3)
        day_df["val_m"] = day_df["close"] * day_df["volume"] / 1000.0
        day_df["prev_c"] = day_df["close"].shift(1).fillna(day_df["open"])

        # Infer Active Buy vs Active Sell ratio per 1m bar
        buy_vols = []
        sell_vols = []
        sides = []
        for _, row in day_df.iterrows():
            c, o, h, l, pc, v = row["close"], row["open"], row["high"], row["low"], row["prev_c"], row["volume"]
            if c > o or (c == o and c > pc):
                side = "BUY"
                ratio = 0.72 if h > l else 0.80
                if h > l:
                    ratio = max(0.55, min(0.92, (c - l) / (h - l)))
            elif c < o or (c == o and c < pc):
                side = "SELL"
                ratio = 0.28 if h > l else 0.20
                if h > l:
                    ratio = max(0.08, min(0.45, (c - l) / (h - l)))
            else:
                side = "BUY" if c >= pc else "SELL"
                ratio = 0.55 if side == "BUY" else 0.45
            sides.append(side)
            buy_vols.append(v * ratio)
            sell_vols.append(v * (1.0 - ratio))

        day_df["side"] = sides
        day_df["buy_vol"] = buy_vols
        day_df["sell_vol"] = sell_vols

        tot_vol = float(day_df["volume"].sum())
        tot_buy = float(day_df["buy_vol"].sum())
        active_buy_pct = (tot_buy / tot_vol * 100.0) if tot_vol > 0 else 50.0
        delta_vol = int(tot_buy - (tot_vol - tot_buy))

        # VWAP & POC
        typical = (day_df["high"] + day_df["low"] + day_df["close"]) / 3.0
        vwap = float((typical * day_df["volume"]).sum() / tot_vol) if tot_vol > 0 else float(day_df["close"].iloc[-1])
        poc_series = day_df.groupby(day_df["close"].round(2))["volume"].sum()
        poc = float(poc_series.idxmax()) if not poc_series.empty else float(day_df["close"].iloc[-1])

        # Shark threshold: 1,000 triệu (1 tỷ) for large cap, 300 triệu for midcap
        threshold_m = 1000.0 if sym in LARGE_CAP_SET else 300.0
        shark_df = day_df[day_df["val_m"] >= threshold_m]
        retail_df = day_df[day_df["val_m"] < threshold_m]

        shark_buy_bn = float((shark_df["buy_vol"] * shark_df["close"]).sum()) / 1e6
        shark_sell_bn = float((shark_df["sell_vol"] * shark_df["close"]).sum()) / 1e6
        retail_buy_bn = float((retail_df["buy_vol"] * retail_df["close"]).sum()) / 1e6
        retail_sell_bn = float((retail_df["sell_vol"] * retail_df["close"]).sum()) / 1e6

        blocks = []
        for _, row in shark_df.tail(12).iloc[::-1].iterrows():
            blocks.append({
                "ticker": sym,
                "sector": TICKER_TO_SECTOR.get(sym, "Khác"),
                "time": row["dt"].strftime("%H:%M"),
                "date": row["dt"].strftime("%d/%m"),
                "ts": int(row["t"]),
                "price": _round(row["close"], 2),
                "volume": int(row["volume"]),
                "value_bn": _round(row["val_m"] / 1000.0, 2),
                "side": row["side"],
                "above_vwap": bool(row["close"] >= vwap),
                "active_buy_pct": _round(active_buy_pct, 1),
            })

        res = {
            "ticker": sym,
            "session_date": day_df["dt"].iloc[-1].strftime("%d/%m/%Y"),
            "last_price": _round(day_df["close"].iloc[-1], 2),
            "vwap": _round(vwap, 2),
            "poc": _round(poc, 2),
            "above_vwap": bool(day_df["close"].iloc[-1] >= vwap),
            "above_poc": bool(day_df["close"].iloc[-1] >= poc),
            "active_buy_pct": _round(active_buy_pct, 1),
            "active_sell_pct": _round(100.0 - active_buy_pct, 1),
            "delta_vol": delta_vol,
            "threshold_m": int(threshold_m),
            "shark_buy_bn": _round(shark_buy_bn, 2),
            "shark_sell_bn": _round(shark_sell_bn, 2),
            "shark_net_bn": _round(shark_buy_bn - shark_sell_bn, 2),
            "retail_buy_bn": _round(retail_buy_bn, 2),
            "retail_sell_bn": _round(retail_sell_bn, 2),
            "retail_net_bn": _round(retail_buy_bn - retail_sell_bn, 2),
            "blocks": blocks,
        }
        is_open, _ = is_vn_market_open()
        return self.cache.set(cache_key, res, 15 if is_open else 120)

    def get_shark_radar_feed(self, extra_tickers: list[str] | None = None) -> dict[str, Any]:
        cached = self.cache.get("shark_radar_feed")
        if cached is not None and not extra_tickers:
            return cached

        port = self.load_portfolio()
        targets = list(dict.fromkeys(
            [h["ticker"].upper() for h in port.get("holdings", [])]
            + [w.upper() for w in port.get("watchlist", [])]
            + PRIORITY_RADAR_TICKERS
            + (extra_tickers or [])
        ))[:28]

        all_blocks: list[dict[str, Any]] = []
        summaries: list[dict[str, Any]] = []
        with ThreadPoolExecutor(max_workers=10) as ex:
            futs = {ex.submit(self.analyze_intraday_1m, t): t for t in targets}
            for fut in as_completed(futs):
                try:
                    item = fut.result()
                    if item and item.get("vwap", 0) > 0:
                        summaries.append({k: v for k, v in item.items() if k != "blocks"})
                        all_blocks.extend(item.get("blocks", []))
                except Exception:
                    pass

        all_blocks.sort(key=lambda x: (x["ts"], x["value_bn"]), reverse=True)
        summaries.sort(key=lambda x: x["shark_net_bn"], reverse=True)
        result = {
            "updated_at": datetime.now(VN_TZ).strftime("%H:%M:%S %d/%m/%Y"),
            "market_status": get_market_status(),
            "blocks": all_blocks[:80],
            "summaries": summaries,
        }
        if not extra_tickers:
            is_open, _ = is_vn_market_open()
            self.cache.set("shark_radar_feed", result, 15 if is_open else 120)
        return result

    # ---------- Chart Candles (1D / 1H / 15m) ----------
    def get_chart_data(self, symbol: str, tf: str = "1D") -> dict[str, Any]:
        sym = symbol.upper().strip()
        is_index = sym in ("VNINDEX", "VN30", "HNX")
        if tf == "15m":
            df = self.fetch_dnse_ohlc(sym, resolution="15", days=18, is_index=is_index)
        elif tf == "1H":
            df15 = self.fetch_dnse_ohlc(sym, resolution="15", days=35, is_index=is_index)
            if df15.empty:
                df = pd.DataFrame()
            else:
                df15 = df15.set_index("dt")
                agg = df15.resample("60min", label="left", closed="left").agg({
                    "open": "first",
                    "high": "max",
                    "low": "min",
                    "close": "last",
                    "volume": "sum",
                }).dropna(subset=["open", "close"])
                agg = agg[agg["volume"] > 0].reset_index()
                agg["t"] = (agg["dt"].astype("int64") // 10**9).astype(int)
                df = agg
        else:
            df = self.fetch_dnse_ohlc(sym, resolution="1D", days=260, is_index=is_index)

        if df.empty:
            return {"ticker": sym, "tf": tf, "candles": [], "ma20": [], "ma50": [], "vwap": []}

        close = df["close"].astype(float)
        ma20 = close.rolling(20).mean()
        ma50 = close.rolling(50).mean()
        typical = (df["high"] + df["low"] + df["close"]) / 3.0
        # Session VWAP for intraday, 20-bar VWAP for daily
        if tf in ("15m", "1H"):
            day_key = df["dt"].dt.strftime("%Y-%m-%d")
            cum_pv = (typical * df["volume"]).groupby(day_key).cumsum()
            cum_v = df["volume"].groupby(day_key).cumsum().replace(0, np.nan)
            vwap_s = cum_pv / cum_v
        else:
            cum_pv = (typical * df["volume"]).rolling(20).sum()
            cum_v = df["volume"].rolling(20).sum().replace(0, np.nan)
            vwap_s = cum_pv / cum_v

        candles, ma20_pts, ma50_pts, vwap_pts = [], [], [], []
        for idx, row in df.iterrows():
            # Lightweight charts uses YYYY-MM-DD for daily, unix timestamp (+7h visual offset) for intraday
            t_val: Any = row["dt"].strftime("%Y-%m-%d") if tf == "1D" else int(row["t"]) + 7 * 3600
            candles.append({
                "time": t_val,
                "open": _round(row["open"], 2),
                "high": _round(row["high"], 2),
                "low": _round(row["low"], 2),
                "close": _round(row["close"], 2),
                "volume": int(_safe_float(row["volume"])),
            })
            if not math.isnan(ma20.iloc[idx]):
                ma20_pts.append({"time": t_val, "value": _round(ma20.iloc[idx], 2)})
            if not math.isnan(ma50.iloc[idx]):
                ma50_pts.append({"time": t_val, "value": _round(ma50.iloc[idx], 2)})
            if not math.isnan(vwap_s.iloc[idx]):
                vwap_pts.append({"time": t_val, "value": _round(vwap_s.iloc[idx], 2)})

        return {
            "ticker": sym,
            "tf": tf,
            "candles": candles,
            "ma20": ma20_pts,
            "ma50": ma50_pts,
            "vwap": vwap_pts,
        }

    # ---------- Full Single-Stock Deep Dossier ----------
    def get_stock_detail(self, symbol: str) -> dict[str, Any]:
        sym = symbol.upper().strip()
        indices = self.get_market_indices()
        vni = indices.get("VNINDEX", {})
        with ThreadPoolExecutor(max_workers=5) as ex:
            f_tech = ex.submit(self.analyze_ticker, sym, _safe_float(vni.get("ret20")), _safe_float(vni.get("ret60")))
            f_intra = ex.submit(self.analyze_intraday_1m, sym)
            f_simp = ex.submit(self.fetch_simplize_summary, sym)
            f_nn = ex.submit(self.fetch_cafef_foreign, sym, 7)
            f_td = ex.submit(self.fetch_cafef_prop, sym, 7)

            tech = f_tech.result()
            intra = f_intra.result()
            simp = f_simp.result()
            nn = f_nn.result()
            td = f_td.result()

        fundamentals = {
            "name_vi": simp.get("nameVi") or sym,
            "exchange": simp.get("stockExchange") or "HOSE",
            "sector_vi": simp.get("bcEconomicSectorName") or TICKER_TO_SECTOR.get(sym, "Khác"),
            "industry_vi": simp.get("industryActivity") or "",
            "market_cap_bn": _round(_safe_float(simp.get("marketCap")) / 1e9, 0),
            "pe": _round(simp.get("peRatio"), 2),
            "pb": _round(simp.get("pbRatio"), 2),
            "roe": _round(simp.get("roe"), 2),
            "roa": _round(simp.get("roa"), 2),
            "eps": int(_safe_float(simp.get("epsRatio"))),
            "div_yield": _round(simp.get("dividendYieldCurrent"), 2),
            "beta": _round(simp.get("beta5y"), 2),
            "rev_growth_yoy": _round(simp.get("revenueLtmGrowth"), 1),
            "ni_growth_yoy": _round(simp.get("netIncomeLtmGrowth"), 1),
            "rev_growth_qoq": _round(simp.get("revenueGrowthQoq"), 1),
            "ni_growth_qoq": _round(simp.get("netIncomeGrowthQoq"), 1),
            "valuation_point": simp.get("valuationPoint"),
            "growth_point": simp.get("growthPoint"),
            "dividend_point": simp.get("dividendPoint"),
            "ceiling": _round(_safe_float(simp.get("priceCeiling")) / 1000.0, 2) if simp.get("priceCeiling") else None,
            "floor": _round(_safe_float(simp.get("priceFloor")) / 1000.0, 2) if simp.get("priceFloor") else None,
            "ref": _round(_safe_float(simp.get("priceReferrance")) / 1000.0, 2) if simp.get("priceReferrance") else None,
            "business_overview": (lambda txt: (txt[:900].rsplit(" ", 1)[0] + "...") if len(txt) > 900 else txt)(
                (simp.get("businessOverall") or simp.get("mainService") or "").strip()
            ),
        }

        return {
            "ticker": sym,
            "technical": tech,
            "intraday": intra,
            "fundamentals": fundamentals,
            "foreign_history": nn,
            "prop_history": td,
        }

    # ---------- Enriched Portfolio View ----------
    def get_portfolio_enriched(self) -> dict[str, Any]:
        port = self.load_portfolio()
        scan = {r["ticker"]: r for r in self.scan_universe()}
        holdings_out = []
        tot_cost = 0.0
        tot_mkt = 0.0

        for h in port.get("holdings", []):
            t = h["ticker"].upper()
            qty = int(h["qty"])
            cost = _safe_float(h["cost"])
            tech = scan.get(t) or self.analyze_ticker(t) or {}
            price = _safe_float(tech.get("price"), cost)
            pct_1d = _safe_float(tech.get("pct"), 0.0)
            cost_val = qty * cost * 1000.0
            mkt_val = qty * price * 1000.0
            pnl = mkt_val - cost_val
            pnl_pct = (pnl / cost_val * 100.0) if cost_val > 0 else 0.0
            tot_cost += cost_val
            tot_mkt += mkt_val
            holdings_out.append({
                "ticker": t,
                "qty": qty,
                "cost": _round(cost, 2),
                "price": _round(price, 2),
                "pct_1d": _round(pct_1d, 2),
                "cost_val": round(cost_val),
                "mkt_val": round(mkt_val),
                "pnl": round(pnl),
                "pnl_pct": _round(pnl_pct, 2),
                "sl": _round(h.get("sl") or tech.get("sl") or cost * 0.94, 2),
                "tp": _round(h.get("tp") or tech.get("tp") or cost * 1.08, 2),
                "note": h.get("note", ""),
                "score": tech.get("score", 50),
                "signal": tech.get("signal", "NẮM GIỮ"),
                "channel_label": tech.get("channel_label", ""),
                "vol_vs_tb10_pct": tech.get("vol_vs_tb10_pct", 0.0),
            })

        cash = _safe_float(port.get("cash"), 0.0)
        nav = tot_mkt + cash
        tot_pnl = tot_mkt - tot_cost
        tot_pnl_pct = (tot_pnl / tot_cost * 100.0) if tot_cost > 0 else 0.0
        cash_pct = (cash / nav * 100.0) if nav > 0 else 100.0

        return {
            "cash": round(cash),
            "stock_value": round(tot_mkt),
            "cost_value": round(tot_cost),
            "nav": round(nav),
            "pnl": round(tot_pnl),
            "pnl_pct": _round(tot_pnl_pct, 2),
            "cash_pct": _round(cash_pct, 1),
            "watchlist": port.get("watchlist", []),
            "holdings": holdings_out,
        }
