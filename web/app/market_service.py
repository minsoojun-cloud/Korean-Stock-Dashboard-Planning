"""Real-time Korean Stock Quote, Valuation (PBR/PER/ROE), News & Market Schedule Service."""

from __future__ import annotations

import asyncio
import datetime
import json
import re
import time
from typing import Any, Dict, List, Optional

import httpx

from app.database import kst_now

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
}

_VALUATION_CACHE: Dict[str, Dict[str, Any]] = {}
_NEWS_CACHE: Dict[str, Dict[str, Any]] = {}
_VOLUME_PROFILE_CACHE: Dict[str, Dict[str, Any]] = {}
_TOP_BRIEFING_CACHE: Dict[str, Any] = {"ts": 0.0, "data": None}


def _clean_number(val: Any) -> Optional[float]:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val)
    s = (
        str(val)
        .replace(",", "")
        .replace("배", "")
        .replace("원", "")
        .replace("%", "")
        .replace("+", "")
        .strip()
    )
    if not s or s == "N/A" or s == "-":
        return None
    try:
        return float(s)
    except ValueError:
        return None


async def fetch_realtime_quotes(tickers: List[str]) -> Dict[str, Dict[str, Any]]:
    """Fetch real-time quotes for a list of Korean stock tickers."""
    unique_tickers = sorted({t.strip() for t in tickers if t and t.strip()})
    if not unique_tickers:
        return {}

    results: Dict[str, Dict[str, Any]] = {}
    items_query = ",".join(unique_tickers)
    polling_url = (
        f"https://polling.finance.naver.com/api/realtime"
        f"?query=SERVICE_ITEM:{items_query}|SERVICE_INDEX:KOSPI,KOSDAQ"
    )

    async with httpx.AsyncClient(headers=HEADERS, timeout=7.0) as client:
        try:
            resp = await client.get(polling_url)
            if resp.status_code == 200:
                raw_text = resp.content.decode("euc-kr", errors="ignore")
                data = json.loads(raw_text)
                for area in data.get("result", {}).get("areas", []):
                    if area.get("name") == "SERVICE_ITEM":
                        for item in area.get("datas", []):
                            cd = str(item.get("cd", "")).strip()
                            if not cd:
                                continue
                            nv = float(item.get("nv") or item.get("sv") or 0)
                            sv = float(item.get("sv") or nv or 0)
                            cv = float(item.get("cv") or 0)
                            rf = str(item.get("rf", "3"))
                            if rf in ("4", "5") and cv > 0:
                                cv = -cv
                            cr = float(item.get("cr") or 0.0)
                            if rf in ("4", "5") and cr > 0:
                                cr = -cr
                            elif sv > 0 and nv > 0:
                                cr = round((nv - sv) / sv * 100.0, 2)

                            results[cd] = {
                                "ticker": cd,
                                "name": item.get("nm", cd),
                                "current_price": nv,
                                "prev_close": sv,
                                "change_val": cv,
                                "change_pct": cr,
                                "high_price": float(item.get("hv") or nv),
                                "low_price": float(item.get("lv") or nv),
                                "open_price": float(item.get("ov") or nv),
                                "market_status": item.get("ms", "CLOSE"),
                            }
        except Exception:
            pass

        missing = [t for t in unique_tickers if t not in results or results[t]["current_price"] <= 0]
        if missing:
            async def _fetch_single_basic(t: str) -> None:
                try:
                    r = await client.get(f"https://m.stock.naver.com/api/stock/{t}/basic")
                    if r.status_code == 200:
                        b = r.json()
                        cp = _clean_number(b.get("closePrice")) or 0.0
                        chg = _clean_number(b.get("compareToPreviousClosePrice")) or 0.0
                        ratio = _clean_number(b.get("fluctuationsRatio")) or 0.0
                        code_dir = str(b.get("compareToPreviousPrice", {}).get("code", "3"))
                        if code_dir in ("4", "5"):
                            chg = -abs(chg)
                            ratio = -abs(ratio)
                        results[t] = {
                            "ticker": t,
                            "name": b.get("stockName", t),
                            "current_price": cp,
                            "prev_close": cp - chg,
                            "change_val": chg,
                            "change_pct": ratio,
                            "high_price": cp,
                            "low_price": cp,
                            "open_price": cp,
                            "market_status": b.get("marketStatus", "CLOSE"),
                        }
                except Exception:
                    pass

            await asyncio.gather(*[_fetch_single_basic(t) for t in missing])

    return results


async def fetch_stock_valuation(
    client: httpx.AsyncClient, ticker: str, force: bool = False
) -> Dict[str, Any]:
    """Fetch PBR, PER, ROE, EPS, BPS, 52-week High/Low, and Dividend Yield for a stock."""
    now_ts = time.time()
    cached = _VALUATION_CACHE.get(ticker)
    if not force and cached and (now_ts - cached["ts"] < 600):
        return cached["data"]

    url = f"https://m.stock.naver.com/api/stock/{ticker}/integration"
    val_data: Dict[str, Any] = {
        "ticker": ticker,
        "per": None,
        "cns_per": None,
        "pbr": None,
        "roe": None,
        "eps": None,
        "bps": None,
        "dividend_yield": None,
        "high_52w": None,
        "low_52w": None,
        "market_cap": "",
        "foreign_rate": None,
        "is_etf": False,
        "nav": None,
    }
    try:
        resp = await client.get(url, timeout=6.0)
        if resp.status_code == 200:
            d = resp.json()
            end_type = str(d.get("stockEndType", "")).lower()
            val_data["is_etf"] = end_type == "etf"
            infos = {item.get("code"): item.get("value") for item in d.get("totalInfos", [])}
            val_data["per"] = _clean_number(infos.get("per"))
            val_data["cns_per"] = _clean_number(infos.get("cnsPer"))
            val_data["pbr"] = _clean_number(infos.get("pbr"))
            val_data["eps"] = _clean_number(infos.get("eps")) or _clean_number(infos.get("cnsEps"))
            val_data["bps"] = _clean_number(infos.get("bps"))
            val_data["dividend_yield"] = _clean_number(infos.get("dividendYieldRatio"))
            val_data["high_52w"] = _clean_number(infos.get("highPriceOf52Weeks"))
            val_data["low_52w"] = _clean_number(infos.get("lowPriceOf52Weeks"))
            val_data["market_cap"] = str(infos.get("marketValue") or "")
            val_data["foreign_rate"] = _clean_number(infos.get("foreignRate"))
            val_data["nav"] = _clean_number(infos.get("nav"))

            if val_data["eps"] is not None and val_data["bps"] and val_data["bps"] > 0:
                val_data["roe"] = round((val_data["eps"] / val_data["bps"]) * 100.0, 2)
            elif val_data["pbr"] is not None and val_data["per"] and val_data["per"] > 0:
                val_data["roe"] = round((val_data["pbr"] / val_data["per"]) * 100.0, 2)
            elif val_data["pbr"] is not None and val_data["cns_per"] and val_data["cns_per"] > 0:
                val_data["roe"] = round((val_data["pbr"] / val_data["cns_per"]) * 100.0, 2)
    except Exception:
        pass

    _VALUATION_CACHE[ticker] = {"ts": now_ts, "data": val_data}
    return val_data


async def fetch_stock_news(
    client: httpx.AsyncClient, ticker: str, force: bool = False
) -> List[Dict[str, str]]:
    """Fetch recent news headlines & links for a specific Korean stock."""
    now_ts = time.time()
    cached = _NEWS_CACHE.get(ticker)
    if not force and cached and (now_ts - cached["ts"] < 300):
        return cached["data"]

    url = f"https://m.stock.naver.com/api/news/stock/{ticker}?pageSize=6&page=1"
    articles: List[Dict[str, str]] = []
    try:
        resp = await client.get(url, timeout=6.0)
        if resp.status_code == 200:
            clusters = resp.json()
            for cluster in clusters:
                for item in cluster.get("items", []):
                    oid = item.get("officeId", "")
                    aid = item.get("articleId", "")
                    link = item.get("mobileNewsUrl") or (
                        f"https://n.news.naver.com/mnews/article/{oid}/{aid}"
                        if oid and aid
                        else f"https://m.stock.naver.com/domestic/stock/{ticker}/news"
                    )
                    dt_raw = str(item.get("datetime", ""))
                    dt_fmt = (
                        f"{dt_raw[4:6]}.{dt_raw[6:8]} {dt_raw[8:10]}:{dt_raw[10:12]}"
                        if len(dt_raw) >= 12
                        else dt_raw
                    )
                    title = (
                        str(item.get("titleFull") or item.get("title") or "")
                        .replace("&quot;", '"')
                        .replace("&amp;", "&")
                    )
                    body = (
                        str(item.get("body") or "")
                        .replace("&quot;", '"')
                        .replace("&amp;", "&")
                    )
                    articles.append(
                        {
                            "title": title,
                            "summary": body[:140],
                            "press": str(item.get("officeName", "증권뉴스")),
                            "published_at": dt_fmt,
                            "url": link,
                        }
                    )
                    if len(articles) >= 6:
                        break
                if len(articles) >= 6:
                    break
    except Exception:
        pass

    _NEWS_CACHE[ticker] = {"ts": now_ts, "data": articles}
    return articles


async def fetch_market_top_briefing(force: bool = False) -> Dict[str, Any]:
    """Fetch KOSPI/KOSDAQ indices, today's key market schedules/announcements, and top news links."""
    now_ts = time.time()
    if not force and _TOP_BRIEFING_CACHE["data"] and (now_ts - _TOP_BRIEFING_CACHE["ts"] < 90):
        return _TOP_BRIEFING_CACHE["data"]

    indices: Dict[str, Any] = {
        "KOSPI": {"price": "0.00", "change": "0.00", "change_pct": 0.0, "status": "CLOSE"},
        "KOSDAQ": {"price": "0.00", "change": "0.00", "change_pct": 0.0, "status": "CLOSE"},
    }
    headlines: List[Dict[str, str]] = []

    async with httpx.AsyncClient(headers=HEADERS, timeout=7.0) as client:
        for idx_code in ("KOSPI", "KOSDAQ"):
            try:
                r = await client.get(f"https://m.stock.naver.com/api/index/{idx_code}/basic")
                if r.status_code == 200:
                    d = r.json()
                    pct = _clean_number(d.get("fluctuationsRatio")) or 0.0
                    code_dir = str(d.get("compareToPreviousPrice", {}).get("code", "3"))
                    if code_dir in ("4", "5"):
                        pct = -abs(pct)
                    indices[idx_code] = {
                        "price": d.get("closePrice", "0"),
                        "change": d.get("compareToPreviousClosePrice", "0"),
                        "change_pct": pct,
                        "status": d.get("marketStatus", "CLOSE"),
                    }
            except Exception:
                pass

        for cat in ("mainnews", "flashnews"):
            try:
                r = await client.get(
                    f"https://m.stock.naver.com/api/news/list?category={cat}&pageSize=8&page=1"
                )
                if r.status_code == 200:
                    items = r.json()
                    for item in items:
                        oid = item.get("oid", "")
                        aid = item.get("aid", "")
                        tit = (
                            str(item.get("tit", ""))
                            .replace("&quot;", '"')
                            .replace("&amp;", "&")
                            .strip()
                        )
                        sub = (
                            str(item.get("subcontent", ""))
                            .replace("&quot;", '"')
                            .replace("&amp;", "&")
                            .strip()
                        )
                        if not tit or any(h["title"] == tit for h in headlines):
                            continue
                        dt_raw = str(item.get("dt", ""))
                        dt_fmt = (
                            f"{dt_raw[4:6]}.{dt_raw[6:8]} {dt_raw[8:10]}:{dt_raw[10:12]}"
                            if len(dt_raw) >= 12
                            else ""
                        )
                        url = (
                            f"https://n.news.naver.com/mnews/article/{oid}/{aid}"
                            if oid and aid
                            else "https://finance.naver.com/news/mainnews.naver"
                        )
                        headlines.append(
                            {
                                "title": tit,
                                "summary": sub[:120] + ("..." if len(sub) > 120 else ""),
                                "press": str(item.get("ohnm", "경제뉴스")),
                                "published_at": dt_fmt,
                                "url": url,
                                "category": "주요시황" if cat == "mainnews" else "실시간속보",
                            }
                        )
                        if len(headlines) >= 8:
                            break
            except Exception:
                pass

    now_kst = kst_now()
    schedules = _build_daily_schedules_and_announcements(now_kst, indices, headlines)

    briefing = {
        "updated_at": now_kst.strftime("%Y-%m-%d %H:%M:%S KST"),
        "indices": indices,
        "schedules": schedules,
        "headlines": headlines[:6],
    }
    _TOP_BRIEFING_CACHE["ts"] = now_ts
    _TOP_BRIEFING_CACHE["data"] = briefing
    return briefing


def _build_daily_schedules_and_announcements(
    now_kst: datetime.datetime,
    indices: Dict[str, Any],
    headlines: List[Dict[str, str]],
) -> List[Dict[str, str]]:
    """Synthesize today's key market schedules, announcements, and checkpoints with links."""
    kospi_pct = indices["KOSPI"]["change_pct"]
    kosdaq_pct = indices["KOSDAQ"]["change_pct"]

    mood_tag = (
        "상승 우위"
        if kospi_pct > 0.3
        else ("약세·조정" if kospi_pct < -0.3 else "보합·수급 탐색")
    )

    items: List[Dict[str, str]] = [
        {
            "badge": "당일 시황 브리핑",
            "title": (
                f"KOSPI {indices['KOSPI']['price']} ({kospi_pct:+.2f}%) · "
                f"KOSDAQ {indices['KOSDAQ']['price']} ({kosdaq_pct:+.2f}%) [{mood_tag}]"
            ),
            "summary": (
                "당일 시장 체크포인트: 지수 단기 등락에 흔들리지 말고 보유 종목의 "
                "PBR·ROE 밸류에이션과 추천 손절 금액(-10%)/추적익절(-5%) 기준을 점검하세요."
            ),
            "url": "https://finance.naver.com/sise/",
            "source": "KRX 시황 종합",
        },
        {
            "badge": "실적·공시 일정",
            "title": "국내 주요 상장사 잠정실적 발표 및 기업가치 제고(밸류업·자사주 소각) 공시 확인",
            "summary": (
                "실적 시즌 어닝 서프라이즈 여부와 주주환원책(배당 확대·자사주 소각) 발표가 "
                "주도주 수급을 결정합니다. 금융감독원 DART 실시간 주요 공시를 확인하세요."
            ),
            "url": "https://dart.fss.or.kr/dsac001/mainAll.do",
            "source": "금융감독원 DART",
        },
        {
            "badge": "거시경제·금리 일정",
            "title": "미국 국채금리·환율 동향 및 한국은행/FOMC 통화정책·물가지표 발표 일정",
            "summary": (
                "매크로 체크포인트: 시장 금리와 외국인 수급 방향성을 함께 확인하되, "
                "거시 예측보다 기업의 실질 자기자본이익률(ROE) 성장에 집중하세요."
            ),
            "url": "https://finance.naver.com/marketindex/",
            "source": "글로벌 시장지표",
        },
    ]

    if headlines:
        top_news = headlines[0]
        items.insert(
            1,
            {
                "badge": "핵심 발표·이슈",
                "title": top_news["title"],
                "summary": top_news["summary"] or "당일 시장에서 가장 주목받는 핵심 경제·증시 뉴스입니다.",
                "url": top_news["url"],
                "source": f"{top_news['press']} ({top_news['published_at']})",
            },
        )

    return items[:4]


async def fetch_stock_volume_profile(
    client: httpx.AsyncClient,
    ticker: str,
    current_price: float = 0.0,
    force: bool = False,
) -> Dict[str, Any]:
    """Analyze 90-day daily chart OHLCV to build an 8-zone Volume Profile (매물대) and Breakout Probability."""
    now_ts = time.time()
    cached = _VOLUME_PROFILE_CACHE.get(ticker)
    if not force and cached and (now_ts - cached["ts"] < 300) and cached.get("bars"):
        bars = cached["bars"]
    else:
        bars = []
        chart_url = (
            f"https://fchart.stock.naver.com/sise.nhn"
            f"?symbol={ticker}&timeframe=day&count=250&requestType=0"
        )
        try:
            resp = await client.get(chart_url, timeout=6.0)
            if resp.status_code == 200:
                raw_items = re.findall(r'data="([^"]+)"', resp.text)
                for row in raw_items:
                    parts = row.split("|")
                    if len(parts) >= 6:
                        dt_s, o_s, h_s, l_s, c_s, v_s = parts[:6]
                        c_val = float(c_s or 0)
                        h_val = float(h_s or c_val)
                        l_val = float(l_s or c_val)
                        o_val = float(o_s or c_val)
                        v_val = float(v_s or 0)
                        if c_val > 0:
                            bars.append(
                                {
                                    "date": dt_s,
                                    "open": o_val,
                                    "high": max(h_val, c_val),
                                    "low": min(l_val, c_val) if l_val > 0 else c_val,
                                    "close": c_val,
                                    "volume": max(v_val, 1.0),
                                }
                            )
                if bars:
                    _VOLUME_PROFILE_CACHE[ticker] = {"ts": now_ts, "bars": bars}
        except Exception:
            pass

    if not bars:
        cp = current_price if current_price > 0 else 50000.0
        bars = [
            {
                "date": "recent",
                "open": cp,
                "high": round(cp * 1.08),
                "low": round(cp * 0.92),
                "close": cp,
                "volume": 100000.0,
            }
        ]

    long_bars = bars  # up to ~250 trading days (approx. 1 year) for long-term overhead supply
    bars = long_bars[-90:]
    cp = current_price if current_price > 0 else bars[-1]["close"]
    chart_low = min(min(b["low"] for b in bars), cp * 0.96)
    chart_high = max(max(b["high"] for b in bars), cp * 1.04)
    if chart_high <= chart_low:
        chart_high = chart_low * 1.10

    num_zones = 8
    step = (chart_high - chart_low) / num_zones
    zone_vols = [0.0] * num_zones

    for b in bars:
        typical = (b["high"] + b["low"] + b["close"]) / 3.0
        typ_idx = int((typical - chart_low) / step)
        typ_idx = max(0, min(num_zones - 1, typ_idx))
        # 60% weight on typical price bucket, 40% spread across day's [low, high] buckets
        zone_vols[typ_idx] += b["volume"] * 0.6

        low_idx = max(0, min(num_zones - 1, int((b["low"] - chart_low) / step)))
        high_idx = max(0, min(num_zones - 1, int((b["high"] - chart_low) / step)))
        span_count = max(1, high_idx - low_idx + 1)
        for z_i in range(low_idx, high_idx + 1):
            zone_vols[z_i] += (b["volume"] * 0.4) / span_count

    total_vol = sum(zone_vols) or 1.0
    poc_idx = max(range(num_zones), key=lambda i: zone_vols[i])
    cur_idx = max(0, min(num_zones - 1, int((cp - chart_low) / step)))

    zones_asc: List[Dict[str, Any]] = []
    for i in range(num_zones):
        p_min = round(chart_low + i * step)
        p_max = round(chart_low + (i + 1) * step)
        p_mid = round((p_min + p_max) / 2.0)
        v_pct = round((zone_vols[i] / total_vol) * 100.0, 1)
        if i == cur_idx:
            role = "CURRENT"
        elif i > cur_idx:
            role = "RESISTANCE"
        else:
            role = "SUPPORT"
        zones_asc.append(
            {
                "zone_index": i,
                "price_min": p_min,
                "price_max": p_max,
                "price_mid": p_mid,
                "volume_pct": v_pct,
                "is_poc": i == poc_idx,
                "is_current": i == cur_idx,
                "role": role,
            }
        )

    # Overhead vs Support volume distribution
    overhead_zones = [z for z in zones_asc if z["zone_index"] > cur_idx]
    support_zones = [z for z in zones_asc if z["zone_index"] <= cur_idx]

    overhead_supply_pct = round(sum(z["volume_pct"] for z in overhead_zones), 1)
    support_volume_pct = round(100.0 - overhead_supply_pct, 1)

    poc_zone = zones_asc[poc_idx]
    if overhead_zones:
        resistance_zone = max(overhead_zones, key=lambda z: z["volume_pct"])
    else:
        resistance_zone = zones_asc[-1]

    if support_zones:
        support_zone = max(support_zones, key=lambda z: z["volume_pct"])
    else:
        support_zone = zones_asc[0]

    # 다음 돌파 대상 매물대 판정: 현재가가 90일 차트 최상단 구간(상단 매물 없음)에 있으면
    # 최근 약 1년(최대 250거래일) 차트에서 현재가 위에 쌓인 장기 매물대를 탐색한다.
    is_top_zone = cur_idx >= num_zones - 1 or overhead_supply_pct <= 3.0
    next_resistance_zone: Dict[str, Any] = {}
    next_resistance_source = "90일 차트"
    is_blue_sky = False
    if not is_top_zone and overhead_zones:
        next_resistance_zone = dict(min(
            [z for z in overhead_zones if z["volume_pct"] >= max(4.0, resistance_zone["volume_pct"] * 0.5)] or overhead_zones,
            key=lambda z: z["zone_index"],
        ))
    else:
        long_high = max((b["high"] for b in long_bars), default=cp)
        if long_high > cp * 1.02 and len(long_bars) > len(bars):
            lt_zones = 4
            lt_step = (long_high - cp) / lt_zones
            lt_vols = [0.0] * lt_zones
            for b in long_bars:
                typical = (b["high"] + b["low"] + b["close"]) / 3.0
                # 현재가보다 실질적으로 위(+1.5% 초과)에서 거래된 물량만 상단 대기 매물로 집계
                if typical <= cp * 1.015:
                    continue
                z_i = max(0, min(lt_zones - 1, int((typical - cp) / lt_step)))
                lt_vols[z_i] += b["volume"]
            long_total = sum(b["volume"] for b in long_bars) or 1.0
            if sum(lt_vols) > 0:
                best = max(range(lt_zones), key=lambda i: lt_vols[i])
                next_resistance_zone = {
                    "zone_index": -1,
                    "price_min": round(max(cp + best * lt_step, cp * 1.015)),
                    "price_max": round(cp + (best + 1) * lt_step),
                    "price_mid": round(cp + (best + 0.5) * lt_step),
                    "volume_pct": round(lt_vols[best] / long_total * 100.0, 1),
                    "is_poc": False,
                    "is_current": False,
                    "role": "RESISTANCE",
                }
                next_resistance_source = f"장기 {len(long_bars)}거래일 차트"
        if not next_resistance_zone and long_high > cp * 1.02:
            # 거래가 많이 쌓인 구간은 없지만, 1년 최고가 고점 꼬리 구간이 위에 남아 있는 경우
            wick_min = max(cp * 1.015, long_high * 0.97)
            long_total = sum(b["volume"] for b in long_bars) or 1.0
            wick_vol = sum(b["volume"] for b in long_bars if b["high"] >= wick_min)
            next_resistance_zone = {
                "zone_index": -1,
                "price_min": round(wick_min),
                "price_max": round(long_high),
                "price_mid": round((wick_min + long_high) / 2.0),
                "volume_pct": round(wick_vol / long_total * 100.0, 1),
                "is_poc": False,
                "is_current": False,
                "role": "RESISTANCE",
            }
            next_resistance_source = f"{len(long_bars)}거래일 최고가({int(long_high):,}원) 고점 구간"
        if not next_resistance_zone:
            is_blue_sky = True
            next_resistance_source = f"최근 {len(long_bars)}거래일 최고가 돌파 (매물 공백)"
    if next_resistance_zone:
        resistance_zone = next_resistance_zone

    res_dist_pct = (
        round(((resistance_zone["price_mid"] - cp) / cp) * 100.0, 2) if cp > 0 else 0.0
    )

    # Moving averages & Recent Volume Surge
    closes = [b["close"] for b in bars]
    vols = [b["volume"] for b in bars]
    ma20 = round(sum(closes[-20:]) / len(closes[-20:])) if closes else round(cp)
    ma60 = round(sum(closes[-60:]) / len(closes[-60:])) if closes else round(cp)
    vol_5d = sum(vols[-5:]) / max(1, len(vols[-5:]))
    vol_20d = sum(vols[-20:]) / max(1, len(vols[-20:]))
    vol_energy_ratio = vol_5d / vol_20d if vol_20d > 0 else 1.0
    vol_energy_pct = round(vol_energy_ratio * 100.0, 1)

    # Calculate Breakout Probability (매물대 돌파 가능성 %)
    # 1. Supply burden score (0~42 pts): less overhead supply = easier breakout
    supply_score = max(6.0, 42.0 - (overhead_supply_pct * 0.42))
    # 2. Volume energy score (0~25 pts): higher recent 5d/20d volume = stronger absorption
    vol_score = min(25.0, max(5.0, vol_energy_ratio * 14.5))
    # 3. Trend & POC position score (0~20 pts)
    trend_score = 8.0
    if cp >= ma20:
        trend_score += 5.0
    if cp >= ma60:
        trend_score += 3.5
    if cp >= poc_zone["price_min"]:
        trend_score += 3.5
    # 4. Resistance wall thickness score (0~13 pts)
    res_wall_pct = resistance_zone["volume_pct"] if overhead_zones else 5.0
    wall_score = max(2.0, 13.0 - (res_wall_pct * 0.35))

    breakout_prob = round(
        max(14.0, min(94.0, supply_score + vol_score + trend_score + wall_score)), 1
    )

    if breakout_prob >= 70.0:
        breakout_label = "돌파 유력 (상단 매물 소화 우위)"
        breakout_color = "#be123c"
        breakout_bg = "linear-gradient(135deg, #e11d48 0%, #fb7185 100%)"
    elif breakout_prob >= 50.0:
        breakout_label = "돌파 시도 가능 (거래량 동반 시 돌파)"
        breakout_color = "#d97706"
        breakout_bg = "linear-gradient(135deg, #d97706 0%, #f59e0b 100%)"
    else:
        breakout_label = "매물 저항 우세 (상단 매물벽 소화 필요)"
        breakout_color = "#1d4ed8"
        breakout_bg = "linear-gradient(135deg, #1e40af 0%, #3b82f6 100%)"

    if is_blue_sky:
        analysis_summary = (
            f"현재가({int(cp):,}원)가 최근 {len(long_bars)}거래일 최고가 영역에 있어 위쪽에 쌓인 매물대가 없습니다(매물 공백). "
            f"돌파해야 할 상단 매물벽이 없으므로 추가 상승 시 저항은 가볍지만, 급등 후 차익 매물이 나올 수 있어 "
            f"추적 익절선(고점 대비 -5%)과 하단 지지 매물대({support_zone['price_min']:,}~{support_zone['price_max']:,}원) 이탈 여부를 기준으로 관리하세요."
        )
    elif is_top_zone and next_resistance_zone:
        analysis_summary = (
            f"현재가({int(cp):,}원)가 최근 90거래일 차트의 최상단 구간에 있어 단기 상단 매물은 거의 없습니다. "
            f"{next_resistance_source} 기준 다음 돌파 대상 매물대는 {resistance_zone['price_min']:,}~{resistance_zone['price_max']:,}원 "
            f"(현재가 대비 {res_dist_pct:+.1f}%, 1년 거래량 비중 {resistance_zone['volume_pct']}%)이며, "
            f"이 구간을 거래량을 동반해 넘어서면 추가 상승 여력이 커집니다 (돌파 가능성 {breakout_prob}%)."
        )
    elif not overhead_zones or overhead_supply_pct <= 12.0:
        analysis_summary = (
            f"최근 90거래일 차트 분석 결과, 현재가({int(cp):,}원) 상단에 대기 중인 매물 비중이 "
            f"{overhead_supply_pct}%에 불과하여 상단 매물 저항이 매우 가볍습니다. "
            f"핵심 지지 매물대({support_zone['price_min']:,}~{support_zone['price_max']:,}원, 비중 {support_zone['volume_pct']}%)가 "
            f"하단을 든든히 받치고 있어 추세 연장 및 신고가 돌파 가능성({breakout_prob}%)이 높습니다."
        )
    elif breakout_prob >= 55.0:
        analysis_summary = (
            f"최근 90거래일 기준 상단 핵심 저항 매물대는 {resistance_zone['price_min']:,}~{resistance_zone['price_max']:,}원 "
            f"(거래량 비중 {resistance_zone['volume_pct']}%, 현재가 대비 {res_dist_pct:+.1f}%) 구간에 형성되어 있습니다. "
            f"하단 지지 매물 비중이 {support_volume_pct}%로 우세하고 최근 5일 거래량 에너지가 20일 평균 대비 {vol_energy_pct}% 수준이어서 "
            f"매물대 돌파 가능성은 {breakout_prob}%로 양호합니다."
        )
    else:
        analysis_summary = (
            f"현재가({int(cp):,}원) 위로 전체 거래량의 {overhead_supply_pct}%가 대기 중이며, 특히 "
            f"{resistance_zone['price_min']:,}~{resistance_zone['price_max']:,}원 구간(비중 {resistance_zone['volume_pct']}%)에 "
            f"두터운 저항 매물벽이 자리잡고 있습니다. 단기 반등 시 본전 매물이 출회될 수 있으므로 "
            f"20일 평균 대비 150% 이상의 대량 거래량이 동반되어야 해당 매물대를 돌파할 수 있습니다 (현재 돌파 가능성 {breakout_prob}%)."
        )

    return {
        "period_days": len(bars),
        "chart_low": round(chart_low),
        "chart_high": round(chart_high),
        "ma20": ma20,
        "ma60": ma60,
        "vol_energy_pct": vol_energy_pct,
        "overhead_supply_pct": overhead_supply_pct,
        "support_volume_pct": support_volume_pct,
        "poc_zone": poc_zone,
        "resistance_zone": resistance_zone,
        "resistance_distance_pct": res_dist_pct,
        "next_resistance_zone": next_resistance_zone,
        "next_resistance_source": next_resistance_source,
        "is_top_zone": is_top_zone,
        "is_blue_sky": is_blue_sky,
        "long_period_days": len(long_bars),
        "support_zone": support_zone,
        "breakout_probability_pct": breakout_prob,
        "breakout_label": breakout_label,
        "breakout_color": breakout_color,
        "breakout_bg_gradient": breakout_bg,
        "analysis_summary": analysis_summary,
        "zones_desc": list(reversed(zones_asc)),  # Highest price zone first for chart display
    }


# ---------------------------------------------------------------------------
# 결산 실적 (연간/분기) & 차트 OHLCV 접근 헬퍼 — 관심종목 애널리스트 리포트용
# ---------------------------------------------------------------------------

_FINANCIALS_CACHE: Dict[str, Dict[str, Any]] = {}


def _parse_finance_table(payload: Dict[str, Any], max_rows: int = 10) -> Dict[str, Any]:
    info = (payload or {}).get("financeInfo") or {}
    periods = [
        {"key": t.get("key"), "title": t.get("title"), "is_consensus": t.get("isConsensus") == "Y"}
        for t in info.get("trTitleList", [])
    ]
    rows: List[Dict[str, Any]] = []
    for row in info.get("rowList", [])[:max_rows]:
        values = {}
        for p in periods:
            raw = ((row.get("columns") or {}).get(p["key"]) or {}).get("value")
            values[p["key"]] = _clean_number(raw) if raw not in (None, "-", "") else None
        rows.append({"title": row.get("title"), "values": values})
    return {"periods": periods, "rows": rows}


async def fetch_stock_financials(
    client: httpx.AsyncClient, ticker: str, force: bool = False
) -> Dict[str, Any]:
    """Fetch annual & quarterly 결산 실적 (매출액·영업이익·순이익·이익률·ROE·EPS 등, 단위: 억원)."""
    now_ts = time.time()
    cached = _FINANCIALS_CACHE.get(ticker)
    if not force and cached and (now_ts - cached["ts"] < 3600):
        return cached["data"]
    result: Dict[str, Any] = {"annual": {"periods": [], "rows": []}, "quarter": {"periods": [], "rows": []}}
    for period in ("annual", "quarter"):
        try:
            resp = await client.get(
                f"https://m.stock.naver.com/api/stock/{ticker}/finance/{period}", timeout=6.0
            )
            if resp.status_code == 200:
                result[period] = _parse_finance_table(resp.json(), max_rows=14)
        except Exception:
            pass
    _FINANCIALS_CACHE[ticker] = {"ts": now_ts, "data": result}
    return result


def get_cached_chart_bars(ticker: str) -> List[Dict[str, Any]]:
    """Return cached daily OHLCV bars (populated by fetch_stock_volume_profile)."""
    cached = _VOLUME_PROFILE_CACHE.get(ticker) or {}
    return list(cached.get("bars") or [])
