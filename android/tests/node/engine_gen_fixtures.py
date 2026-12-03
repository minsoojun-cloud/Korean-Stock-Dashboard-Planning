"""Fixture generator for the S3 Node tests (engine_*.test.mjs).

Runs the ORIGINAL Python implementation (read-only import from the web app directory) on
real Naver market inputs (captured once) plus synthetic scenarios, and writes inputs+outputs to
tests/node/engine_fixtures.json so the JavaScript port can be compared 1:1 offline.

Usage (from the web app directory, so `app.*` imports resolve):
  cd /usr/local/google/home/minsoojun/work/stock_management_dashboard_kr
  .venv/bin/python /usr/local/google/home/minsoojun/work/stock_dashboard_android/tests/node/engine_gen_fixtures.py

LLM calls are routed to an in-process fake `google.genai` module whose responses are recorded in
the fixtures, so the JS side can replay identical texts through a mocked LlmClient.
"""

from __future__ import annotations

import asyncio
import copy
import datetime
import gzip
import json
import os
import sys
import types

sys.path.insert(0, os.getcwd())

# ---------------------------------------------------------------- fake google.genai
_FAKE = {"mode": "text", "text": "", "exc": RuntimeError}


class _FakeResp:
    def __init__(self, text):
        self.text = text


class _FakeModels:
    def generate_content(self, model=None, contents=None):
        if _FAKE["mode"] == "raise":
            raise _FAKE["exc"]("fake failure")
        return _FakeResp(_FAKE["text"])


class _FakeClient:
    def __init__(self, *a, **k):
        self.models = _FakeModels()


fake_genai = types.ModuleType("google.genai")
fake_genai.Client = _FakeClient
import google  # noqa: E402  (namespace package present in the venv)

sys.modules["google.genai"] = fake_genai
setattr(google, "genai", fake_genai)

import httpx  # noqa: E402

import app.analyst_report as ar  # noqa: E402
import app.principles_engine as pe  # noqa: E402
from app import market_service as ms  # noqa: E402

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "engine_fixtures.json.gz")
TICKERS = [
    ("005930", "삼성전자", "KOSPI"),
    ("069500", "KODEX 200", "ETF"),
    ("196170", "알테오젠", "KOSDAQ"),
    ("035720", "카카오", "KOSPI"),
    ("003280", "흥아해운", "KOSPI"),
]


async def capture_inputs():
    tickers = [t for t, _, _ in TICKERS]
    quotes = await ms.fetch_realtime_quotes(tickers)
    briefing = await ms.fetch_market_top_briefing(force=True)
    data = {}
    async with httpx.AsyncClient(headers=ms.HEADERS, timeout=10.0) as client:
        for t, name, market in TICKERS:
            q = quotes.get(t) or {}
            cur = float(q.get("current_price") or 0.0)
            valuation, news, vp, fin = await asyncio.gather(
                ms.fetch_stock_valuation(client, t),
                ms.fetch_stock_news(client, t),
                ms.fetch_stock_volume_profile(client, t, current_price=cur),
                ms.fetch_stock_financials(client, t),
            )
            bars = ms.get_cached_chart_bars(t)
            data[t] = {
                "name": name, "market": market, "quote": q, "valuation": valuation, "news": news,
                "volume_profile": vp, "financials": fin, "bars": bars,
            }
    return {"briefing": briefing, "stocks": data}


def jsonable(o):
    return json.loads(json.dumps(o, ensure_ascii=False, default=str))


def main():
    inputs = asyncio.run(capture_inputs())
    stocks = inputs["stocks"]
    briefing = inputs["briefing"]
    indices = briefing.get("indices", {})
    fx = {"inputs": inputs, "cases": {}}
    C = fx["cases"]

    # constants
    C["constants"] = {
        "BULLISH_KEYWORDS": pe.BULLISH_KEYWORDS,
        "BEARISH_KEYWORDS": pe.BEARISH_KEYWORDS,
        "GLOBAL_PEER_PBR_CATALOG": pe.GLOBAL_PEER_PBR_CATALOG,
        "EXPERT_PRINCIPLES": ar.EXPERT_PRINCIPLES,
    }

    # gradients
    C["outlook_gradient"] = []
    for d in ("상승", "하락", "보합"):
        for c in [0, 10, 25, 30, 33.3, 42.5, 50, 51.9, 52, 54.7, 60.1, 75, 88.8, 96, 99, 120]:
            C["outlook_gradient"].append({"args": [d, c], "out": pe.compute_outlook_gradient(d, c)})
    C["buy_gradient"] = []
    s = -5.0
    while s <= 105:
        C["buy_gradient"].append({"args": [s], "out": pe.compute_buy_timing_bg_gradient(s)})
        s = round(s + 0.7, 1)
    for s in (47.99, 48, 69.99, 70, 79.9, 80, 33.33):
        C["buy_gradient"].append({"args": [s], "out": pe.compute_buy_timing_bg_gradient(s)})

    # outlook (rule)
    synth_news = [
        [],
        [{"title": "삼성전자 어닝 서프라이즈 사상 최대 실적", "summary": "자사주 소각 발표", "press": "한경"}],
        [{"title": "적자전환 우려 확대", "summary": "유상증자 결정 급락", "press": "매경"},
         {"title": "목표가 하향 잇따라", "summary": "실망감", "press": "연합"}],
        [{"title": "특별한 이슈 없음", "summary": "", "press": "뉴스1"}] * 7,
        [{"title": "반등 시도 상승 돌파", "summary": "하락 우려도", "press": "이데일리"},
         {"title": "수주 공급계약 체결 신고가", "summary": "호조", "press": "서울경제"},
         {"title": "상승 반등", "summary": "급등 불기둥", "press": "머니투데이"}],
    ]
    C["outlook_rule"] = []
    for t, info in stocks.items():
        for chg in (0.0, info["quote"].get("change_pct") or 0.0, 1.37, -2.15, 5.5, -7.25):
            out = pe.analyze_stock_news_outlook(t, info["name"], chg, info["news"], "gemini-3.8-flash", False)
            C["outlook_rule"].append({"args": [t, info["name"], chg, info["news"], "gemini-3.8-flash"], "out": out})
    for i, nl in enumerate(synth_news):
        for chg in (0.0, 0.33, -1.1, 3.0, -6.0, 10.0):
            out = pe.analyze_stock_news_outlook("000000", "테스트", chg, nl, "gemini-2.5-flash", False)
            C["outlook_rule"].append({"args": ["000000", "테스트", chg, nl, "gemini-2.5-flash"], "out": out})

    # outlook (LLM via fake)
    C["outlook_llm"] = []
    for text in ("  반도체 업황 회복 기대감에 상승 출발이 예상됩니다.  ", "가" * 120, ""):
        pe._LLM_OUTLOOK_CACHE.clear()
        _FAKE.update(mode="text", text=text)
        nl = synth_news[1]
        out = pe.analyze_stock_news_outlook("005930", "삼성전자", 1.25, nl, "gemini-2.5-flash", True)
        C["outlook_llm"].append({"llm_text": text, "args": ["005930", "삼성전자", 1.25, nl, "gemini-2.5-flash"], "out": out})
    pe._LLM_OUTLOOK_CACHE.clear()

    # peer pbr
    C["peer_pbr"] = []
    names = [("005930", "삼성전자", "KOSPI", False), ("123456", "KODEX 반도체", "KOSPI", False),
             ("123457", "아무거나", "ETF", False), ("123458", "아무거나", "KOSPI", True),
             ("123459", "셀트리온제약", "KOSDAQ", False), ("123460", "LG전자", "KOSPI", False),
             ("123461", "현대차", "KOSPI", False), ("123462", "KB금융", "KOSPI", False),
             ("123463", "흥아해운", "KOSPI", False), ("", "", "KOSPI", False)]
    for t in pe.GLOBAL_PEER_PBR_CATALOG:
        names.append((t, "x", "KOSPI", False))
    for (t, n, m, e) in names:
        for kp in (None, 0, 0.45, 1.0, 2.03, 3.4, 9.9):
            out = pe.get_global_peer_pbr_reference(ticker=t, stock_name=n, market=m, kr_pbr=kp, is_etf=e)
            C["peer_pbr"].append({"args": {"ticker": t, "stockName": n, "market": m, "krPbr": kp, "isEtf": e}, "out": out})

    # holdings grid
    vals = {t: info["valuation"] for t, info in stocks.items()}
    vals["trap"] = {"pbr": 0.55, "roe": 2.1, "per": 26.0, "is_etf": False}
    vals["neg"] = {"pbr": 1.4, "roe": -3.5, "per": None, "is_etf": False}
    vals["none"] = {}
    outlooks = [{"direction": "상승", "confidence_pct": 80.0}, {"direction": "보합", "confidence_pct": 45.0},
                {"direction": "하락", "confidence_pct": 70.0}]
    C["holdings"] = []
    hid = 0
    for vkey, val in vals.items():
        info = stocks.get(vkey)
        tk = vkey if info else "999999"
        nm = info["name"] if info else {"trap": "저PBR지주", "neg": "적자바이오", "none": "KODEX 레버리지"}[vkey]
        mk = info["market"] if info else "KOSPI"
        for buy in (10000.0, 61500.0, 1234.0):
            for pct in (-25, -20, -12, -10.5, -10, -9.2, -8.6, -7.6, -7.0, -6.5, -6.0, -5.0, -4.0, -2.5, -1.0, 0, 2.0, 4.0, 7.9, 8.0, 10.0, 12.0, 15.0, 33.3):
                cur = round(buy * (1 + pct / 100.0), 2)
                for peak_mult in (0, 1.0, 1.06, 1.25):
                    peak = round(buy * peak_mult * (1 + max(pct, 0) / 100.0) if peak_mult else 0.0, 2)
                    for stop_price in (0.0, round(buy * 0.92)):
                        hid += 1
                        o = outlooks[hid % 3]
                        reason = ["", "실적 개선 기대", "물타기 예정"][hid % 3]
                        memo = ["", "복기 메모", ""][(hid // 3) % 3]
                        kwargs = dict(
                            buy_price=buy, quantity=[10, 3, 157][hid % 3], stop_loss_price=stop_price,
                            stop_loss_pct=-10.0, trailing_stop_pct=-5.0, peak_price=peak, current_price=cur,
                            valuation=val, outlook=o, stock_name=nm, buy_reason=reason, memo=memo, ticker=tk, market=mk,
                        )
                        out = pe.evaluate_holding_principles(**kwargs)
                        C["holdings"].append({"kwargs": kwargs, "out": out})

    # watchlist timing grid
    C["watchlist"] = []
    wvals = list(vals.values()) + [
        {"pbr": 1.2, "roe": 13.0}, {"pbr": 2.5, "roe": 11.0}, {"pbr": 1.1, "roe": 7.5},
        {"pbr": None, "roe": None, "per": 12.5, "high_52w": 20000.0, "low_52w": 10000.0},
        {"per": 0.0, "pbr": 0.0, "roe": None, "high_52w": 20000.0, "low_52w": 10000.0},
    ]
    for wv in wvals:
        for target in (0.0, None, 9000.0, 10000.0, 10300.0, 10700.0, 12000.0):
            for cur, chg in ((10000.0, 0.5), (11000.0, 7.2), (10500.0, -5.1), (11500.0, 4.5), (0.0, 0.0), (19500.0, -1.5)):
                for o in outlooks + [{}]:
                    q = {"current_price": cur, "change_pct": chg}
                    out = pe.evaluate_watchlist_buy_timing(target, q, wv, o)
                    C["watchlist"].append({"args": [target, q, wv, o], "out": out})

    # compliance
    C["compliance"] = []
    evs = C["holdings"]
    groups = [[], evs[:1], evs[:3], evs[100:107], evs[5:10], [evs[0], evs[400], evs[800], evs[1200]]]
    for g in groups:
        hl = [{"ticker": h["kwargs"]["ticker"], "name": h["kwargs"]["stock_name"] + str(i), "buy_reason": h["kwargs"]["buy_reason"],
               "evaluation": h["out"]} for i, h in enumerate(g)]
        C["compliance"].append({"args": hl, "out": pe.compute_portfolio_compliance(hl)})

    # ticks
    C["ticks"] = []
    for p in [0, -5, 0.4, 1, 1.5, 2.5, 999.5, 1999.4, 1999.5, 2000, 2002.5, 2007.5, 4997.5, 5005, 5015, 19995, 20025, 20075,
              49975, 50050, 50150, 199950, 200250, 200750, 499750, 500500, 501500, 1234567.8, "70000", 61499.99]:
        C["ticks"].append({"args": [p], "out": pe._round_krx_tick(p)})

    # price strategy
    C["price_strategy"] = []
    synth_vps = [
        {},
        {"support_zone": {"price_min": 9000, "price_max": 10500}, "ma20": 9800.0, "ma60": 9500.0, "is_blue_sky": True},
        {"support_zone": {"price_min": 9100, "price_max": 9600}, "resistance_zone": {"price_min": 10800, "price_max": 11500},
         "ma20": 9900.0, "ma60": 9400.0, "is_blue_sky": False},
        {"support_zone": {"price_min": 9100, "price_max": 9600}, "next_resistance_zone": {"price_min": 9900, "price_max": None},
         "ma20": 10200.0, "ma60": 0, "is_blue_sky": False, "breakout_probability_pct": 55.5},
    ]
    llm_modes = [
        ("raise", None),
        ("text", "분석 결과입니다: {\"action\": \"분할 매수\", \"buy_zone\": {\"low\": 9512, \"high\": 9788}, \"sell_zone\": {\"low\": 11020, \"high\": \"11800\"}, "
                 "\"stop_loss\": 8990, \"market_tone\": \"중립\", \"rationale\": [\"근거1\", 2, \"근거3\", \"4\", \"5\", \"6\", \"7\"], \"summary\": \"요약\"} 끝"),
        ("text", "JSON 없음"),
        ("text", "{\"buy_zone\": {\"low\": 0}, \"sell_zone\": {\"low\": 1}}"),
        ("text", "{\"action\": 1, broken json}"),
    ]
    holdings_ps = [
        {"ticker": "005930", "name": "삼성전자", "buy_price": 10000.0, "quantity": 10, "stop_loss_price": 0.0,
         "stop_loss_pct": -10.0, "trailing_stop_pct": -5.0, "peak_price": 0.0, "buy_reason": "실적"},
        {"ticker": "005930", "name": "삼성전자", "buy_price": 8000.0, "quantity": 3, "stop_loss_price": 7300.0,
         "stop_loss_pct": -10.0, "trailing_stop_pct": -5.0, "peak_price": 10800.0, "buy_reason": ""},
        {"ticker": "005930", "name": "삼성전자", "buy_price": 11500.0, "quantity": 3, "stop_loss_price": 0.0,
         "stop_loss_pct": 0, "trailing_stop_pct": 0, "peak_price": 0.0, "buy_reason": ""},
    ]
    idx_variants = [indices, {"KOSPI": {"price": "2,500.00", "change_pct": -1.2}, "KOSDAQ": {"price": "800.00", "change_pct": -0.9}},
                    {"KOSPI": {"change_pct": 1.0}, "KOSDAQ": {"change_pct": 0.8}}, {}]
    for hi, h in enumerate(holdings_ps):
        for vi, vp in enumerate(synth_vps):
            for ii, idx in enumerate(idx_variants):
                for cur in (10000.0, 7000.0, 12000.0):
                    mode, text = llm_modes[(hi + vi + ii) % len(llm_modes)]
                    _FAKE.update(mode=mode, text=text or "")
                    q = {"current_price": cur, "change_pct": 0.5}
                    val = {"pbr": [1.23, None, 0.0][vi % 3], "per": 10.0, "roe": 12.0}
                    out = pe.build_price_strategy(h, q, val, synth_news[4], vp, idx, "gemini-2.5-flash")
                    rule = pe._rule_based_price_strategy(h, cur, val, vp, idx)
                    C["price_strategy"].append({"llm_mode": mode, "llm_text": text, "args": {
                        "holding": h, "quote": q, "valuation": val, "news": synth_news[4], "volumeProfile": vp,
                        "marketIndices": idx, "llmModel": "gemini-2.5-flash"}, "rule": rule, "out": out})
    for t, info in stocks.items():
        h = dict(holdings_ps[0], ticker=t, name=info["name"], buy_price=float(info["quote"].get("current_price") or 1000) * 0.93)
        _FAKE.update(mode="raise")
        cur = float(info["quote"].get("current_price") or h["buy_price"])
        out = pe.build_price_strategy(h, info["quote"], info["valuation"], info["news"], info["volume_profile"], indices, "gemini-2.5-flash")
        C["price_strategy"].append({"llm_mode": "raise", "llm_text": None, "args": {
            "holding": h, "quote": info["quote"], "valuation": info["valuation"], "news": info["news"],
            "volumeProfile": info["volume_profile"], "marketIndices": indices, "llmModel": "gemini-2.5-flash"},
            "rule": pe._rule_based_price_strategy(h, cur, info["valuation"], info["volume_profile"], indices), "out": out})

    # analyst report pieces
    C["technicals"] = []
    for t, info in stocks.items():
        cur0 = float(info["quote"].get("current_price") or 0.0)
        for cur in (cur0, cur0 * 1.05, 0.0):
            for bars in (info["bars"], info["bars"][:30], info["bars"][:10], []):
                C["technicals"].append({"args": [bars, cur, info["valuation"]], "out": ar.compute_technicals(bars, cur, info["valuation"])})
    flat = [{"close": 100.0, "high": 100.0, "low": 100.0}] * 25
    C["technicals"].append({"args": [flat, 100.0, {}], "out": ar.compute_technicals(flat, 100.0, {})})

    C["financials"] = []
    for t, info in stocks.items():
        C["financials"].append({"args": [info["financials"], info["valuation"]], "out": ar.summarize_financials(info["financials"], info["valuation"])})
    C["financials"].append({"args": [{}, {}], "out": ar.summarize_financials({}, {})})

    C["market"] = [{"args": [briefing], "out": ar.summarize_market(briefing)}, {"args": [None], "out": ar.summarize_market(None)},
                   {"args": [{"indices": {"KOSPI": {"change_pct": 1.5}}, "headlines": [{"title": "a", "source": "s"}]}],
                    "out": ar.summarize_market({"indices": {"KOSPI": {"change_pct": 1.5}}, "headlines": [{"title": "a", "source": "s"}]})}]

    C["news_summary"] = []
    for t, info in stocks.items():
        o = pe.analyze_stock_news_outlook(t, info["name"], 0.5, info["news"], "m", False)
        C["news_summary"].append({"args": [info["news"], o], "out": ar.summarize_news(info["news"], o)})
    for nl in synth_news:
        C["news_summary"].append({"args": [nl, {}], "out": ar.summarize_news(nl, {})})

    C["expert"] = []
    C["plan"] = []
    for t, info in stocks.items():
        cur = float(info["quote"].get("current_price") or 0.0)
        tech = ar.compute_technicals(info["bars"], cur, info["valuation"])
        fund = ar.summarize_financials(info["financials"], info["valuation"])
        mkt = ar.summarize_market(briefing)
        for tb in (0.0, cur * 0.9):
            plan = ar.build_rule_based_plan(cur, tech, info["volume_profile"], tb)
            C["plan"].append({"args": [cur, tech, info["volume_profile"], tb], "out": plan})
        for hc in (0, 4, 5, 7):
            for wr in ("", "  반도체 업황 회복과 HBM 수요 증가로 장기 성장 기대, 분할 매수로 접근 예정입니다  "):
                C["expert"].append({"args": [tech, fund, mkt, wr, hc, cur * 0.9, cur],
                                    "out": ar.evaluate_expert_principles(tech, fund, mkt, wr, hc, cur * 0.9, cur)})

    # full reports with stubbed fetchers
    fixed_now = datetime.datetime(2026, 11, 24, 17, 41, 0)  # KST-naive like kst_now()
    ar.kst_now = lambda: fixed_now

    def make_stubs(t):
        info = stocks[t]

        async def q(tickers):
            return {t: info["quote"]} if info["quote"] else {}

        async def b(force=False):
            return briefing

        async def v(client, tk):
            return info["valuation"]

        async def n(client, tk):
            return info["news"]

        async def vpf(client, tk, current_price=0.0):
            return info["volume_profile"]

        async def f(client, tk):
            return info["financials"]

        ar.fetch_realtime_quotes = q
        ar.fetch_market_top_briefing = b
        ar.fetch_stock_valuation = v
        ar.fetch_stock_news = n
        ar.fetch_stock_volume_profile = vpf
        ar.fetch_stock_financials = f
        ar.get_cached_chart_bars = lambda tk: info["bars"]

    report_llm_texts = [
        ("raise", None),
        ("text", json.dumps({
            "rating": "분할 매수", "headline": "업황 회복 초입, 분할 매수 유효", "one_line": "눌림목에서 분할 매수를 권합니다.",
            "investment_points": ["포인트 A", "포인트 B", "포인트 C", "D", "E", "F"], "market_view": "시장 <중립> & 관망",
            "technical_view": "정배열 유지", "fundamental_view": "실적 개선", "news_view": "호재 우세", "expert_view": "원칙 준수",
            "entries": [{"label": "1차 (40%)", "price": 61234, "weight": 40}, {"label": "2차", "price": "60110", "weight": 30.7},
                        {"label": None, "price": 0, "weight": 30}],
            "stop_loss": 55555, "target_price": 72345, "risks": ["리스크'1'", "리스크\"2\""], "catalysts": []}, ensure_ascii=False)),
        ("text", "{\"rating\": \"없는등급\", \"headline\": \"\", \"entries\": [{\"price\": \"abc\"}], \"stop_loss\": 9000}"),
        ("text", "{\"entries\": [], \"stop_loss\": 9000, \"target_price\": \"x\"}"),
    ]
    C["reports"] = []
    wid = 0
    for t, info in stocks.items():
        for mode, text in report_llm_texts:
            wid += 1
            make_stubs(t)
            _FAKE.update(mode=mode, text=text or "")
            item = {"id": wid, "ticker": t, "name": info["name"], "market": info["market"],
                    "target_buy_price": [0.0, float(info["quote"].get("current_price") or 0) * 0.95][wid % 2],
                    "watch_reason": ["", "HBM & AI <수혜> '기대'"][wid % 2]}
            hc = wid % 7
            rep = asyncio.run(ar.generate_watchlist_report(item, hc, "gemini-2.5-flash", force=True))
            C["reports"].append({"llm_mode": mode, "llm_text": text, "item": item, "holdings_count": hc,
                                 "now_utc_ms": int((fixed_now - datetime.timedelta(hours=9)).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000),
                                 "report": copy.deepcopy(rep), "plain_text": ar.report_plain_text(rep)})

    with gzip.open(OUT, "wt", encoding="utf-8") as fh:
        json.dump(jsonable(fx), fh, ensure_ascii=False)
    print("wrote", OUT, {k: len(v) if isinstance(v, list) else 1 for k, v in C.items()})


if __name__ == "__main__":
    main()
