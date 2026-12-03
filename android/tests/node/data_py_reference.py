"""Reference runner: executes the ORIGINAL Python market_service functions and prints JSON.

Usage (from the original web app dir, read-only):
  cd /usr/local/google/home/minsoojun/work/stock_management_dashboard_kr && \
    .venv/bin/python /path/to/tests/node/data_py_reference.py 005930,028050,233740
"""
import asyncio
import json
import os
import sys

sys.path.insert(0, os.getcwd())

import httpx  # noqa: E402

from app import market_service as ms  # noqa: E402
from app.database import is_krx_market_open  # noqa: E402
import datetime  # noqa: E402


async def main(tickers):
    out = {"quotes": await ms.fetch_realtime_quotes(tickers), "valuation": {}, "news": {},
           "volume_profile": {}, "volume_profile_nocp": {}, "financials": {}, "bars_len": {}}
    async with httpx.AsyncClient(headers=ms.HEADERS, timeout=7.0) as client:
        for t in tickers:
            cp = out["quotes"].get(t, {}).get("current_price", 0.0)
            out["valuation"][t] = await ms.fetch_stock_valuation(client, t, force=True)
            out["news"][t] = await ms.fetch_stock_news(client, t, force=True)
            out["volume_profile"][t] = await ms.fetch_stock_volume_profile(client, t, current_price=cp, force=True)
            out["volume_profile_nocp"][t] = await ms.fetch_stock_volume_profile(client, t, current_price=0.0)
            out["financials"][t] = await ms.fetch_stock_financials(client, t, force=True)
            out["bars_len"][t] = len(ms.get_cached_chart_bars(t))
    out["briefing"] = await ms.fetch_market_top_briefing(force=True)
    out["clean_number"] = [ms._clean_number(v) for v in ["1,234원", "12.5배", "+3.2%", "N/A", "-", "", None, 7, "abc"]]
    fixed = ["2026-11-23 08:29", "2026-11-23 08:30", "2026-11-23 15:40", "2026-11-23 15:41",
             "2026-11-21 10:00", "2026-11-22 10:00", "2026-11-24 12:00"]
    out["market_open"] = {s: is_krx_market_open(datetime.datetime.strptime(s, "%Y-%m-%d %H:%M")) for s in fixed}
    # Deterministic schedules builder check
    idx = {"KOSPI": {"price": "2,500.12", "change": "10", "change_pct": 0.125, "status": "OPEN"},
           "KOSDAQ": {"price": "800.00", "change": "-3", "change_pct": -0.375, "status": "OPEN"}}
    out["schedules_fixed"] = ms._build_daily_schedules_and_announcements(None, idx, [])
    out["vp_scenarios"] = await _vp_scenarios()
    print(json.dumps(out, ensure_ascii=False))


def _scenario_bars(kind):
    """Deterministic synthetic daily bars to exercise every volume-profile branch."""
    bars = []
    n = 250 if kind != "short_top" else 60
    for i in range(n):
        if kind == "long_resistance":  # high plateau a year ago, rebound to 90d top
            c = 150 - i * 0.4 if i < 160 else 86 + (i - 160) * 0.38
        elif kind == "blue_sky":  # monotonic uptrend
            c = 50 + i * 0.3
        elif kind == "wick":  # flat; one early spike with a long upper wick only
            c = 95 + (i % 5) * 0.2 if i < 200 else 95 + (i - 200) * 0.1
        elif kind == "short_top":  # < 90 bars, rising
            c = 100 + i * 0.5
        else:  # "mid": oscillating, price in middle with overhead supply
            c = 100 + 20 * ((i * 7919) % 97) / 97.0 - (5 if i > 240 else 0)
        h = c * 1.012
        lo = c * 0.988
        o = c * 0.998
        v = 100000 + (i * 7919) % 50000
        if kind == "wick" and i == 30:
            h, lo, c = 108.0, 90.0, 95.0
        bars.append(f'<item data="2025{i:04d}|{o:.0f}|{h:.0f}|{lo:.0f}|{c:.0f}|{v}" />')
    return "<chartdata>\n" + "\n".join(bars) + "\n</chartdata>"


async def _vp_scenarios():
    res = {}
    for kind in ("long_resistance", "blue_sky", "wick", "short_top", "mid"):
        xml = _scenario_bars(kind)
        for cp in (0.0, 123.0):
            transport = httpx.MockTransport(lambda req, xml=xml: httpx.Response(200, text=xml))
            async with httpx.AsyncClient(transport=transport) as client:
                r = await ms.fetch_stock_volume_profile(client, f"SCN_{kind}", current_price=cp, force=True)
            res[f"{kind}@{cp:g}"] = {"xml": xml, "cp": cp, "result": r}
    return res


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1].split(",")))
