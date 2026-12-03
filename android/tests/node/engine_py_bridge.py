"""Python reference bridge for engine_live_integration.test.js.

Reads JSON inputs (captured by the JS MarketService port) from stdin, runs the ORIGINAL Python
principles_engine / analyst_report on exactly those inputs (network fetchers stubbed, LLM forced to
fail), and prints the results as JSON. Run with cwd = the original web app directory.
"""

from __future__ import annotations

import asyncio
import datetime
import json
import os
import sys
import types

sys.path.insert(0, os.getcwd())


class _Boom(RuntimeError):
    pass


class _FakeModels:
    def generate_content(self, model=None, contents=None):
        raise RuntimeError("fake failure")


class _FakeClient:
    def __init__(self, *a, **k):
        self.models = _FakeModels()


fake_genai = types.ModuleType("google.genai")
fake_genai.Client = _FakeClient
import google  # noqa: E402

sys.modules["google.genai"] = fake_genai
setattr(google, "genai", fake_genai)

import app.analyst_report as ar  # noqa: E402
import app.principles_engine as pe  # noqa: E402


def _floatify(o):
    """JSON loses Python's int/float distinction (12.0 -> 12). The real Python market_service returns
    floats for every numeric market field, so restore that before running the reference engine."""
    if type(o) is int:
        return float(o)
    if isinstance(o, list):
        return [_floatify(x) for x in o]
    if isinstance(o, dict):
        return {k: _floatify(v) for k, v in o.items()}
    return o


def main():
    inp = json.load(sys.stdin)
    for k in ("quotes", "briefing", "valuation", "volume_profile", "financials", "bars"):
        inp[k] = _floatify(inp[k])
    qty = inp["holding"]["quantity"]
    inp["holding"] = _floatify(inp["holding"])
    inp["holding"]["quantity"] = int(qty)
    inp["item"]["target_buy_price"] = float(inp["item"]["target_buy_price"])
    t = inp["item"]["ticker"]
    fixed_now = datetime.datetime.utcfromtimestamp(inp["now_utc_ms"] / 1000.0) + datetime.timedelta(hours=9)
    ar.kst_now = lambda: fixed_now

    async def q(tickers):
        return inp["quotes"]

    async def b(force=False):
        return inp["briefing"]

    async def v(client, tk):
        return inp["valuation"]

    async def n(client, tk):
        return inp["news"]

    async def vpf(client, tk, current_price=0.0):
        return inp["volume_profile"]

    async def f(client, tk):
        return inp["financials"]

    ar.fetch_realtime_quotes = q
    ar.fetch_market_top_briefing = b
    ar.fetch_stock_valuation = v
    ar.fetch_stock_news = n
    ar.fetch_stock_volume_profile = vpf
    ar.fetch_stock_financials = f
    ar.get_cached_chart_bars = lambda tk: inp["bars"]

    report = asyncio.run(ar.generate_watchlist_report(inp["item"], inp["holdings_count"], "gemini-2.5-flash", force=True))
    quote = inp["quotes"].get(t) or {}
    outlook = pe.analyze_stock_news_outlook(t, inp["item"]["name"], quote.get("change_pct", 0.0), inp["news"], "gemini-2.5-flash", False)
    h = inp["holding"]
    holding_eval = pe.evaluate_holding_principles(
        buy_price=h["buy_price"], quantity=h["quantity"], stop_loss_price=h["stop_loss_price"], stop_loss_pct=h["stop_loss_pct"],
        trailing_stop_pct=h["trailing_stop_pct"], peak_price=h["peak_price"],
        current_price=quote.get("current_price") or h["buy_price"], valuation=inp["valuation"], outlook=outlook,
        stock_name=h["name"], buy_reason=h["buy_reason"], memo="", ticker=t, market=inp["item"]["market"],
    )
    watch = pe.evaluate_watchlist_buy_timing(inp["item"]["target_buy_price"], quote, inp["valuation"], outlook)
    strategy = pe.build_price_strategy(h, quote, inp["valuation"], inp["news"], inp["volume_profile"],
                                       (inp["briefing"] or {}).get("indices", {}), "gemini-2.5-flash")
    print(json.dumps({"report": report, "outlook": outlook, "holding_eval": holding_eval, "watch": watch,
                      "strategy": strategy}, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
