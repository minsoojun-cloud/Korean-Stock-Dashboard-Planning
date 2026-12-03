"""Korean Stock Market Full Catalog & Monthly Auto-Refresh Engine.

Downloads all listed stocks on KOSPI, KOSDAQ, and ETFs (~4,300+ tickers),
persists them in the SQLAlchemy RDB (`krx_stocks` table) and local cache,
automatically refreshes at the beginning of each month (월초 자동 갱신),
and provides instant autocomplete by stock name, ticker code, or Korean Chosung.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import os
from typing import Any, Dict, List, Optional

import httpx
from sqlalchemy.orm import Session

from app.database import (
    DATA_DIR,
    CatalogSyncLog,
    KrxStock,
    SessionLocal,
    kst_now,
)

CHOSUNG_LIST = [
    "ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ",
    "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ",
]

CACHE_JSON_PATH = os.path.join(DATA_DIR, "krx_stocks.json")

# In-memory index for <2ms autocomplete suggestions
_IN_MEMORY_CATALOG: List[Dict[str, Any]] = []
_LAST_SYNC_META: Dict[str, Any] = {
    "synced_month": "",
    "total_count": 0,
    "kospi_count": 0,
    "kosdaq_count": 0,
    "etf_count": 0,
    "trigger_type": "NONE",
    "synced_at": "",
    "next_auto_sync": "",
}


def get_chosung(text: str) -> str:
    """Convert Korean Hangul syllables into Chosung (initial consonants) for search."""
    result: List[str] = []
    for ch in text:
        code = ord(ch)
        if 0xAC00 <= code <= 0xD7A3:
            cho_idx = (code - 0xAC00) // 588
            result.append(CHOSUNG_LIST[cho_idx])
        else:
            result.append(ch.upper())
    return "".join(result)


def _compute_next_month_first_kst() -> str:
    now = kst_now()
    if now.month == 12:
        nxt = datetime.datetime(now.year + 1, 1, 1, 7, 0, 0)
    else:
        nxt = datetime.datetime(now.year, now.month + 1, 1, 7, 0, 0)
    return nxt.strftime("%Y-%m-%d 07:00 KST (월초 자동 갱신)")


def _parse_float(val: Any) -> float:
    if val is None:
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).replace(",", "").replace("%", "").replace("배", "").replace("원", "").strip()
    try:
        return float(s)
    except ValueError:
        return 0.0


async def _fetch_market_page(
    client: httpx.AsyncClient, market: str, page: int, page_size: int = 100
) -> List[Dict[str, Any]]:
    url = f"https://m.stock.naver.com/api/stocks/marketValue/{market}?page={page}&pageSize={page_size}"
    try:
        resp = await client.get(url, timeout=8.0)
        if resp.status_code != 200:
            return []
        data = resp.json()
        return data.get("stocks", [])
    except Exception:
        return []


async def _fetch_all_market_stocks(
    client: httpx.AsyncClient, market: str, max_pages: int = 26
) -> List[Dict[str, Any]]:
    """Fetch all pages of KOSPI or KOSDAQ stocks concurrently in batches."""
    results: List[Dict[str, Any]] = []
    batch_size = 7
    for start_page in range(1, max_pages + 1, batch_size):
        pages = range(start_page, min(start_page + batch_size, max_pages + 1))
        batch_lists = await asyncio.gather(
            *[_fetch_market_page(client, market, p, 100) for p in pages]
        )
        empty_reached = False
        for lst in batch_lists:
            if not lst:
                empty_reached = True
            else:
                results.extend(lst)
        if empty_reached:
            break
    return results


async def _fetch_etf_list(client: httpx.AsyncClient) -> List[Dict[str, Any]]:
    url = "https://finance.naver.com/api/sise/etfItemList.nhn"
    try:
        resp = await client.get(url, timeout=8.0)
        if resp.status_code != 200:
            return []
        raw = resp.content.decode("euc-kr", errors="ignore")
        data = json.loads(raw)
        return data.get("result", {}).get("etfItemList", [])
    except Exception:
        return []


async def sync_krx_catalog(trigger_type: str = "MANUAL") -> Dict[str, Any]:
    """Download full KRX stock list (KOSPI, KOSDAQ, ETF) and upsert into RDB & cache."""
    global _IN_MEMORY_CATALOG, _LAST_SYNC_META

    now = kst_now()
    current_month = now.strftime("%Y-%m")
    headers = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0.0.0"}

    async with httpx.AsyncClient(headers=headers) as client:
        kospi_raw, kosdaq_raw, etf_raw = await asyncio.gather(
            _fetch_all_market_stocks(client, "KOSPI", max_pages=26),
            _fetch_all_market_stocks(client, "KOSDAQ", max_pages=20),
            _fetch_etf_list(client),
        )

    etf_codes = {str(item.get("itemcode", "")).strip() for item in etf_raw if item.get("itemcode")}
    catalog_map: Dict[str, Dict[str, Any]] = {}

    for item in kospi_raw:
        ticker = str(item.get("itemCode", "")).strip()
        name = str(item.get("stockName", "")).strip()
        if not ticker or not name:
            continue
        end_type = str(item.get("stockEndType", "")).lower()
        is_etf = (end_type == "etf") or (ticker in etf_codes)
        market_label = "ETF" if is_etf else "KOSPI"
        catalog_map[ticker] = {
            "ticker": ticker,
            "name": name,
            "market": market_label,
            "chosung": get_chosung(name),
            "close_price": _parse_float(item.get("closePrice", 0)),
            "market_cap_str": str(item.get("marketValueHangeul", "")),
            "synced_month": current_month,
        }

    for item in kosdaq_raw:
        ticker = str(item.get("itemCode", "")).strip()
        name = str(item.get("stockName", "")).strip()
        if not ticker or not name:
            continue
        catalog_map[ticker] = {
            "ticker": ticker,
            "name": name,
            "market": "KOSDAQ",
            "chosung": get_chosung(name),
            "close_price": _parse_float(item.get("closePrice", 0)),
            "market_cap_str": str(item.get("marketValueHangeul", "")),
            "synced_month": current_month,
        }

    for item in etf_raw:
        ticker = str(item.get("itemcode", "")).strip()
        name = str(item.get("itemname", "")).strip()
        if not ticker or not name:
            continue
        if ticker not in catalog_map:
            catalog_map[ticker] = {
                "ticker": ticker,
                "name": name,
                "market": "ETF",
                "chosung": get_chosung(name),
                "close_price": _parse_float(item.get("nowVal", 0)),
                "market_cap_str": f"{item.get('marketSum', '')}억원",
                "synced_month": current_month,
            }
        else:
            catalog_map[ticker]["market"] = "ETF"

    items_list = list(catalog_map.values())
    kospi_cnt = sum(1 for x in items_list if x["market"] == "KOSPI")
    kosdaq_cnt = sum(1 for x in items_list if x["market"] == "KOSDAQ")
    etf_cnt = sum(1 for x in items_list if x["market"] == "ETF")

    # Persist to SQLAlchemy RDB
    with SessionLocal() as db:
        existing = {row.ticker: row for row in db.query(KrxStock).all()}
        for row_data in items_list:
            t = row_data["ticker"]
            if t in existing:
                obj = existing[t]
                obj.name = row_data["name"]
                obj.market = row_data["market"]
                obj.chosung = row_data["chosung"]
                obj.close_price = row_data["close_price"]
                obj.market_cap_str = row_data["market_cap_str"]
                obj.synced_month = current_month
                obj.is_active = True
            else:
                db.add(
                    KrxStock(
                        ticker=t,
                        name=row_data["name"],
                        market=row_data["market"],
                        chosung=row_data["chosung"],
                        close_price=row_data["close_price"],
                        market_cap_str=row_data["market_cap_str"],
                        synced_month=current_month,
                        is_active=True,
                    )
                )
        sync_log = CatalogSyncLog(
            synced_month=current_month,
            total_count=len(items_list),
            kospi_count=kospi_cnt,
            kosdaq_count=kosdaq_cnt,
            etf_count=etf_cnt,
            trigger_type=trigger_type,
            synced_at=now,
        )
        db.add(sync_log)
        db.commit()

    # Save JSON snapshot for instant boot
    try:
        with open(CACHE_JSON_PATH, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "synced_month": current_month,
                    "synced_at": now.strftime("%Y-%m-%d %H:%M:%S KST"),
                    "trigger_type": trigger_type,
                    "total_count": len(items_list),
                    "kospi_count": kospi_cnt,
                    "kosdaq_count": kosdaq_cnt,
                    "etf_count": etf_cnt,
                    "stocks": items_list,
                },
                f,
                ensure_ascii=False,
            )
    except Exception:
        pass

    _IN_MEMORY_CATALOG = items_list
    _LAST_SYNC_META = {
        "synced_month": current_month,
        "total_count": len(items_list),
        "kospi_count": kospi_cnt,
        "kosdaq_count": kosdaq_cnt,
        "etf_count": etf_cnt,
        "trigger_type": trigger_type,
        "synced_at": now.strftime("%Y-%m-%d %H:%M:%S KST"),
        "next_auto_sync": _compute_next_month_first_kst(),
    }
    return _LAST_SYNC_META


async def ensure_monthly_catalog_sync() -> Dict[str, Any]:
    """Ensure the KRX catalog is loaded and automatically refreshed at the start of every month."""
    global _IN_MEMORY_CATALOG, _LAST_SYNC_META

    current_month = kst_now().strftime("%Y-%m")

    with SessionLocal() as db:
        last_log = (
            db.query(CatalogSyncLog)
            .order_by(CatalogSyncLog.id.desc())
            .first()
        )
        stock_count = db.query(KrxStock).count()

        if last_log and last_log.synced_month == current_month and stock_count >= 1000:
            if not _IN_MEMORY_CATALOG:
                rows = db.query(KrxStock).filter(KrxStock.is_active == True).all()  # noqa: E712
                _IN_MEMORY_CATALOG = [
                    {
                        "ticker": r.ticker,
                        "name": r.name,
                        "market": r.market,
                        "chosung": r.chosung,
                        "close_price": r.close_price,
                        "market_cap_str": r.market_cap_str,
                        "synced_month": r.synced_month,
                    }
                    for r in rows
                ]
            _LAST_SYNC_META = {
                "synced_month": last_log.synced_month,
                "total_count": last_log.total_count,
                "kospi_count": last_log.kospi_count,
                "kosdaq_count": last_log.kosdaq_count,
                "etf_count": last_log.etf_count,
                "trigger_type": last_log.trigger_type,
                "synced_at": last_log.synced_at.strftime("%Y-%m-%d %H:%M:%S KST"),
                "next_auto_sync": _compute_next_month_first_kst(),
            }
            return _LAST_SYNC_META

    # Either first boot or a new month has started -> run monthly auto sync!
    trigger = "MONTHLY_AUTO_REFRESH" if last_log else "INITIAL_PRELOAD"
    return await sync_krx_catalog(trigger_type=trigger)


def get_catalog_sync_status() -> Dict[str, Any]:
    """Return metadata about the last monthly catalog refresh and next scheduled run."""
    if not _LAST_SYNC_META.get("synced_month"):
        with SessionLocal() as db:
            last_log = (
                db.query(CatalogSyncLog)
                .order_by(CatalogSyncLog.id.desc())
                .first()
            )
            if last_log:
                return {
                    "synced_month": last_log.synced_month,
                    "total_count": last_log.total_count,
                    "kospi_count": last_log.kospi_count,
                    "kosdaq_count": last_log.kosdaq_count,
                    "etf_count": last_log.etf_count,
                    "trigger_type": last_log.trigger_type,
                    "synced_at": last_log.synced_at.strftime("%Y-%m-%d %H:%M:%S KST"),
                    "next_auto_sync": _compute_next_month_first_kst(),
                }
    return _LAST_SYNC_META


def search_stocks(query: str, limit: int = 25, market_filter: str = "ALL") -> List[Dict[str, Any]]:
    """Instant autocomplete search across pre-downloaded KRX stocks (name, ticker, chosung)."""
    global _IN_MEMORY_CATALOG

    if not _IN_MEMORY_CATALOG:
        with SessionLocal() as db:
            rows = db.query(KrxStock).filter(KrxStock.is_active == True).all()  # noqa: E712
            _IN_MEMORY_CATALOG = [
                {
                    "ticker": r.ticker,
                    "name": r.name,
                    "market": r.market,
                    "chosung": r.chosung,
                    "close_price": r.close_price,
                    "market_cap_str": r.market_cap_str,
                    "synced_month": r.synced_month,
                }
                for r in rows
            ]

    q = (query or "").strip().upper()
    pool = _IN_MEMORY_CATALOG
    if market_filter and market_filter.upper() != "ALL":
        pool = [s for s in pool if s["market"].upper() == market_filter.upper()]

    if not q:
        return pool[:limit]

    exact_matches: List[Dict[str, Any]] = []
    prefix_matches: List[Dict[str, Any]] = []
    substring_matches: List[Dict[str, Any]] = []

    q_cho = get_chosung(q)

    for item in pool:
        name_u = item["name"].upper()
        ticker_u = item["ticker"].upper()
        cho_u = item["chosung"].upper()

        if name_u == q or ticker_u == q:
            exact_matches.append(item)
        elif name_u.startswith(q) or ticker_u.startswith(q) or cho_u.startswith(q_cho):
            prefix_matches.append(item)
        elif q in name_u or q in ticker_u or q_cho in cho_u:
            substring_matches.append(item)

        if len(exact_matches) + len(prefix_matches) >= limit * 2:
            break

    combined = exact_matches + prefix_matches + substring_matches
    return combined[:limit]
