"""관심종목 매수 타이밍 LLM 애널리스트 리포트 엔진.

시장 상황 · 차트 기술적 분석 · 결산 실적(펀더멘털) · 뉴스/시장 조사 · 방송 전문가 조언(실전 투자 원칙)을
모두 취합하여 증권사 리서치 리포트 형식의 구조화 데이터와 이메일/화면 공용 HTML을 생성한다.
"""

from __future__ import annotations

import asyncio
import html
import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from app.database import GCP_PROJECT_ID, kst_now
from app.market_service import (
    HEADERS,
    fetch_market_top_briefing,
    fetch_realtime_quotes,
    fetch_stock_financials,
    fetch_stock_news,
    fetch_stock_valuation,
    fetch_stock_volume_profile,
    get_cached_chart_bars,
)
from app.principles_engine import (
    BEARISH_KEYWORDS,
    BULLISH_KEYWORDS,
    _round_krx_tick,
    analyze_stock_news_outlook,
)

_REPORT_CACHE: Dict[int, Dict[str, Any]] = {}
REPORT_CACHE_TTL_SEC = 1800

# 방송 전문가 조언 — 실전 투자 원칙 (매수 관점으로 적용)
EXPERT_PRINCIPLES = [
    (1, "치명적 손실 회피 · 집중 투자", "관리 가능한 5종목 이내로 압축하고, 한 번의 실수로 회복 불가능한 손실을 내지 않는다."),
    (2, "PBR × ROE 가치 분석", "PBR이 낮으면서 ROE가 높은(자본 대비 이익을 잘 내는) 기업을 싸게 산다."),
    (3, "매수 이유 기록 · 물타기 금지", "왜 사는지 한 줄로 설명할 수 있어야 하며, 떨어진다고 무작정 추가 매수하지 않는다."),
    (4, "-10% 기계적 손절 계획", "매수 전에 손절가를 먼저 정하고, 도달 시 감정 없이 실행한다."),
    (5, "추세 확인 후 진입", "떨어지는 칼날을 잡지 말고, 이동평균선 정배열·지지 확인 등 추세가 살아있을 때 분할 진입한다."),
    (6, "강한 종목 선택", "시장보다 강한(상대강도가 높은) 주도주를 고르고, 약한 종목은 피한다."),
]


# ---------------------------------------------------------------------------
# 기술적 지표 계산
# ---------------------------------------------------------------------------

def _sma(vals: List[float], n: int) -> Optional[float]:
    if len(vals) < n or n <= 0:
        return None
    return sum(vals[-n:]) / n


def _ema_series(vals: List[float], n: int) -> List[float]:
    if not vals:
        return []
    k = 2.0 / (n + 1)
    out = [vals[0]]
    for v in vals[1:]:
        out.append(v * k + out[-1] * (1 - k))
    return out


def _rsi(closes: List[float], n: int = 14) -> Optional[float]:
    if len(closes) <= n:
        return None
    gains, losses = 0.0, 0.0
    for i in range(-n, 0):
        diff = closes[i] - closes[i - 1]
        if diff >= 0:
            gains += diff
        else:
            losses -= diff
    if losses == 0:
        return 100.0
    rs = (gains / n) / (losses / n)
    return round(100.0 - 100.0 / (1 + rs), 1)


def compute_technicals(bars: List[Dict[str, Any]], cur: float, valuation: Dict[str, Any]) -> Dict[str, Any]:
    closes = [float(b["close"]) for b in bars] or [cur]
    if cur > 0:
        closes = closes[:-1] + [cur] if closes else [cur]
    highs = [float(b["high"]) for b in bars] or [cur]
    lows = [float(b["low"]) for b in bars] or [cur]

    ma5, ma20, ma60, ma120 = (_sma(closes, n) for n in (5, 20, 60, 120))
    rsi14 = _rsi(closes, 14)

    ema12 = _ema_series(closes, 12)
    ema26 = _ema_series(closes, 26)
    macd_line = [a - b for a, b in zip(ema12, ema26)]
    signal = _ema_series(macd_line, 9) if macd_line else []
    macd = round(macd_line[-1], 2) if macd_line else None
    macd_signal = round(signal[-1], 2) if signal else None
    macd_hist = round(macd - macd_signal, 2) if (macd is not None and macd_signal is not None) else None

    bb_mid = ma20
    bb_pos = None
    if len(closes) >= 20:
        window = closes[-20:]
        mean = sum(window) / 20
        std = (sum((x - mean) ** 2 for x in window) / 20) ** 0.5
        upper, lower = mean + 2 * std, mean - 2 * std
        bb_pos = round((cur - lower) / (upper - lower) * 100.0, 1) if upper > lower else 50.0
    else:
        upper = lower = None

    trs = []
    for i in range(1, len(bars)):
        h, l, pc = highs[i], lows[i], closes[i - 1]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    atr = sum(trs[-14:]) / min(14, len(trs)) if trs else cur * 0.03
    atr_pct = round(atr / cur * 100.0, 2) if cur else None

    def _ret(n: int) -> Optional[float]:
        if len(closes) > n and closes[-n - 1] > 0:
            return round((cur / closes[-n - 1] - 1) * 100.0, 2)
        return None

    hi52 = float(valuation.get("high_52w") or max(highs))
    lo52 = float(valuation.get("low_52w") or min(lows))
    pos52 = round((cur - lo52) / (hi52 - lo52) * 100.0, 1) if hi52 > lo52 else 50.0

    alignment = "판단 불가"
    if ma5 and ma20 and ma60:
        if ma5 > ma20 > ma60:
            alignment = "정배열 (상승 추세)"
        elif ma5 < ma20 < ma60:
            alignment = "역배열 (하락 추세)"
        else:
            alignment = "혼조 (추세 전환 구간)"

    disparity20 = round(cur / ma20 * 100.0, 1) if ma20 else None

    # 기술적 점수 (0~100)
    score = 50.0
    if alignment.startswith("정배열"):
        score += 15
    elif alignment.startswith("역배열"):
        score -= 15
    if ma20 and cur >= ma20:
        score += 6
    if ma60 and cur >= ma60:
        score += 6
    if rsi14 is not None:
        if rsi14 < 30:
            score += 8  # 과매도 반등 여지
        elif rsi14 > 75:
            score -= 12  # 과열
        elif 45 <= rsi14 <= 65:
            score += 5
    if macd_hist is not None:
        score += 6 if macd_hist > 0 else -6
    if pos52 > 92:
        score -= 6
    elif pos52 < 20:
        score -= 4
    score = max(5.0, min(95.0, score))

    return {
        "ma5": round(ma5) if ma5 else None,
        "ma20": round(ma20) if ma20 else None,
        "ma60": round(ma60) if ma60 else None,
        "ma120": round(ma120) if ma120 else None,
        "alignment": alignment,
        "rsi14": rsi14,
        "macd": macd,
        "macd_signal": macd_signal,
        "macd_hist": macd_hist,
        "bb_upper": round(upper) if upper else None,
        "bb_lower": round(lower) if lower else None,
        "bb_position_pct": bb_pos,
        "atr": round(atr),
        "atr_pct": atr_pct,
        "ret_5d": _ret(5),
        "ret_20d": _ret(20),
        "ret_60d": _ret(60),
        "high_52w": round(hi52),
        "low_52w": round(lo52),
        "pos_52w_pct": pos52,
        "disparity20": disparity20,
        "score": round(score, 1),
    }


# ---------------------------------------------------------------------------
# 펀더멘털 · 결산 분석
# ---------------------------------------------------------------------------

def _row(fin_block: Dict[str, Any], title: str) -> Dict[str, Optional[float]]:
    for r in fin_block.get("rows", []):
        if r.get("title") == title:
            return r.get("values") or {}
    return {}


def summarize_financials(fin: Dict[str, Any], valuation: Dict[str, Any]) -> Dict[str, Any]:
    annual = fin.get("annual") or {}
    quarter = fin.get("quarter") or {}
    periods = annual.get("periods", [])
    q_periods = quarter.get("periods", [])

    def series(block: Dict[str, Any], ps: List[Dict[str, Any]], title: str) -> List[Dict[str, Any]]:
        vals = _row(block, title)
        return [
            {"period": p["title"], "value": vals.get(p["key"]), "is_consensus": p["is_consensus"]}
            for p in ps
        ]

    rev = series(annual, periods, "매출액")
    op = series(annual, periods, "영업이익")
    ni = series(annual, periods, "당기순이익")
    opm = series(annual, periods, "영업이익률")
    q_rev = series(quarter, q_periods, "매출액")
    q_op = series(quarter, q_periods, "영업이익")

    def _growth(s: List[Dict[str, Any]]) -> Optional[float]:
        actual = [x for x in s if x["value"] is not None and not x["is_consensus"]]
        if len(actual) >= 2 and actual[-2]["value"]:
            prev, last = actual[-2]["value"], actual[-1]["value"]
            if prev and prev > 0:
                return round((last / prev - 1) * 100.0, 1)
        return None

    pbr = valuation.get("pbr")
    roe = valuation.get("roe")
    per = valuation.get("per")
    is_etf = bool(valuation.get("is_etf"))

    score = 50.0
    if not is_etf:
        if pbr is not None:
            score += 12 if pbr < 1.0 else (5 if pbr < 2.0 else (-5 if pbr > 5 else 0))
        if roe is not None:
            score += 14 if roe >= 15 else (7 if roe >= 8 else (-10 if roe < 0 else 0))
        if per is not None:
            score += 6 if 0 < per < 12 else (-8 if per <= 0 or per > 60 else 0)
        g = _growth(op)
        if g is not None:
            score += 8 if g > 20 else (3 if g > 0 else -8)
    score = max(5.0, min(95.0, score))

    return {
        "is_etf": is_etf,
        "pbr": pbr,
        "per": per,
        "cns_per": valuation.get("cns_per"),
        "roe": roe,
        "eps": valuation.get("eps"),
        "bps": valuation.get("bps"),
        "dividend_yield": valuation.get("dividend_yield"),
        "market_cap": valuation.get("market_cap"),
        "foreign_rate": valuation.get("foreign_rate"),
        "annual_revenue": rev,
        "annual_op_income": op,
        "annual_net_income": ni,
        "annual_op_margin": opm,
        "quarter_revenue": q_rev,
        "quarter_op_income": q_op,
        "revenue_growth_pct": _growth(rev),
        "op_income_growth_pct": _growth(op),
        "score": round(score, 1),
    }


# ---------------------------------------------------------------------------
# 시장 · 뉴스 · 전문가 원칙 분석
# ---------------------------------------------------------------------------

def summarize_market(briefing: Dict[str, Any]) -> Dict[str, Any]:
    idx = (briefing or {}).get("indices") or {}
    kospi = float((idx.get("KOSPI") or {}).get("change_pct") or 0.0)
    kosdaq = float((idx.get("KOSDAQ") or {}).get("change_pct") or 0.0)
    avg = (kospi + kosdaq) / 2
    tone = "강세" if avg > 0.7 else ("약세" if avg < -0.7 else "중립")
    score = max(10.0, min(90.0, 50.0 + avg * 12.0))
    return {
        "kospi": idx.get("KOSPI") or {},
        "kosdaq": idx.get("KOSDAQ") or {},
        "tone": tone,
        "headlines": [
            {"title": h.get("title"), "url": h.get("url"), "press": h.get("press") or h.get("source", "")}
            for h in (briefing or {}).get("headlines", [])[:5]
        ],
        "score": round(score, 1),
    }


def summarize_news(news: List[Dict[str, str]], outlook: Dict[str, Any]) -> Dict[str, Any]:
    items = []
    for n in news[:6]:
        text = f"{n.get('title', '')} {n.get('summary', '')}"
        s = sum(w for k, w in BULLISH_KEYWORDS if k in text) + sum(w for k, w in BEARISH_KEYWORDS if k in text)
        tag = "호재" if s > 3 else ("악재" if s < -3 else "중립")
        items.append(
            {
                "title": n.get("title"),
                "press": n.get("press"),
                "url": n.get("url"),
                "published_at": n.get("published_at"),
                "sentiment": tag,
            }
        )
    pos = sum(1 for i in items if i["sentiment"] == "호재")
    neg = sum(1 for i in items if i["sentiment"] == "악재")
    score = max(10.0, min(90.0, 50.0 + (pos - neg) * 8.0))
    return {
        "items": items,
        "positive": pos,
        "negative": neg,
        "neutral": len(items) - pos - neg,
        "outlook_direction": outlook.get("direction"),
        "outlook_confidence": outlook.get("confidence_pct"),
        "score": round(score, 1),
    }


def evaluate_expert_principles(
    tech: Dict[str, Any],
    fund: Dict[str, Any],
    market: Dict[str, Any],
    watch_reason: str,
    holdings_count: int,
    stop_loss: float,
    cur: float,
) -> Dict[str, Any]:
    kospi_pct = float((market.get("kospi") or {}).get("change_pct") or 0.0)
    rel_strength = (tech.get("ret_20d") or 0.0)
    checks = []
    checks.append((1, holdings_count < 5, f"현재 보유 {holdings_count}종목 — " + ("신규 편입 여력 있음" if holdings_count < 5 else "5종목 초과, 교체 매매로만 접근 권장")))
    pbr, roe = fund.get("pbr"), fund.get("roe")
    if fund.get("is_etf"):
        checks.append((2, True, "ETF — 지수 분산 상품으로 개별 밸류에이션 대신 추세 기준 적용"))
    else:
        ok = pbr is not None and roe is not None and roe >= 8 and pbr <= max(1.5, roe / 8)
        checks.append((2, ok, f"PBR {pbr if pbr is not None else '-'}배 · ROE {roe if roe is not None else '-'}% — " + ("자본 효율 대비 저평가" if ok else "가치 매력 제한적")))
    checks.append((3, bool((watch_reason or "").strip()), "관심 이유 기록됨: " + (watch_reason.strip()[:40] if (watch_reason or "").strip() else "기록 없음 → 매수 전 한 줄 이유 작성 필요")))
    checks.append((4, True, f"매수 시 손절가 {int(stop_loss):,}원(-10%) 사전 설정"))
    trend_ok = str(tech.get("alignment", "")).startswith("정배열") or (tech.get("ma20") and cur >= tech["ma20"])
    checks.append((5, bool(trend_ok), f"이동평균 {tech.get('alignment')} · 20일선 {tech.get('ma20') or '-'}원 " + ("위 (추세 살아있음)" if trend_ok else "아래 (떨어지는 칼날 주의)")))
    strong = rel_strength > 0
    checks.append((6, strong, f"최근 20일 수익률 {rel_strength:+.1f}% (오늘 KOSPI {kospi_pct:+.2f}%) — " + ("시장 대비 강세" if strong else "상대 약세")))

    out = []
    for num, ok, note in checks:
        title = next(t for n, t, _ in EXPERT_PRINCIPLES if n == num)
        advice = next(a for n, _, a in EXPERT_PRINCIPLES if n == num)
        out.append({"num": num, "title": title, "advice": advice, "passed": bool(ok), "note": note})
    passed = sum(1 for c in out if c["passed"])
    return {"checks": out, "passed": passed, "score": round(15 + passed * 13.5, 1)}


# ---------------------------------------------------------------------------
# 매수 시나리오 (규칙 기반) & LLM 종합
# ---------------------------------------------------------------------------

def _rating_from_score(score: float) -> Tuple[str, str]:
    if score >= 72:
        return "적극 매수", "#be123c"
    if score >= 60:
        return "분할 매수", "#e11d48"
    if score >= 47:
        return "관망 · 눌림 대기", "#d97706"
    return "매수 보류", "#1d4ed8"


def build_rule_based_plan(cur: float, tech: Dict[str, Any], vp: Dict[str, Any], target_buy: float) -> Dict[str, Any]:
    sup = vp.get("support_zone") or {}
    res = vp.get("next_resistance_zone") or vp.get("resistance_zone") or {}
    ma20 = tech.get("ma20") or cur
    sup_mid = float(sup.get("price_mid") or cur * 0.93)
    t1 = cur if (tech.get("rsi14") or 50) < 60 else min(cur, ma20 * 1.01)
    t2 = min(cur * 0.97, max(ma20, sup_mid))
    t3 = min(t2 * 0.97, sup_mid)
    if target_buy and target_buy > 0:
        t3 = min(t3, target_buy)
    entries = [
        {"label": "1차 (40%)", "price": _round_krx_tick(t1), "weight": 40},
        {"label": "2차 (30%)", "price": _round_krx_tick(t2), "weight": 30},
        {"label": "3차 (30%)", "price": _round_krx_tick(t3), "weight": 30},
    ]
    avg = sum(e["price"] * e["weight"] for e in entries) / 100.0
    stop = _round_krx_tick(avg * 0.9)
    if res and float(res.get("price_min") or 0) > cur * 1.03:
        target = _round_krx_tick(float(res.get("price_mid")))
    else:
        target = _round_krx_tick(max(cur * 1.15, (tech.get("high_52w") or cur) * 1.02))
    rr = round((target - avg) / max(1.0, avg - stop), 2)
    return {
        "entries": entries,
        "avg_entry": _round_krx_tick(avg),
        "stop_loss": stop,
        "target_price": target,
        "upside_pct": round((target / cur - 1) * 100.0, 1) if cur else None,
        "risk_reward": rr,
    }


def _call_llm(llm_model: str, context: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    try:
        from google import genai  # type: ignore

        client = genai.Client(vertexai=True, project=GCP_PROJECT_ID, location="global")
        prompt = (
            "당신은 한국 증권사 리서치센터의 시니어 애널리스트입니다. 아래 JSON 데이터(시장 상황, 차트 기술적 지표, "
            "결산 실적, 뉴스, 방송 전문가의 실전 투자 원칙 점검 결과, 규칙 기반 매수 시나리오)를 모두 종합하여 "
            "'관심 종목 매수 타이밍 분석 리포트'를 작성하세요. 전문가 원칙: 집중 투자, PBR×ROE 가치, 매수 이유 기록, "
            "-10% 기계적 손절, 추세 확인 후 분할 진입, 강한 종목 선택. 개인 이름은 절대 언급하지 마세요.\n"
            f"데이터: {json.dumps(context, ensure_ascii=False, default=str)}\n"
            "반드시 아래 JSON 형식으로만 답하세요 (가격은 원 단위 정수, 문장은 한국어 존댓말):\n"
            '{"rating": "적극 매수|분할 매수|관망 · 눌림 대기|매수 보류", "headline": "리포트 제목 한 줄(30자 내외)", '
            '"one_line": "핵심 결론 한 문장", "investment_points": ["투자 포인트1", "2", "3"], '
            '"market_view": "시장 상황 분석 2~3문장", "technical_view": "차트·기술적 분석 2~3문장", '
            '"fundamental_view": "결산·밸류에이션 분석 2~3문장", "news_view": "뉴스·시장 조사 분석 2문장", '
            '"expert_view": "방송 전문가 원칙 관점 조언 2문장", '
            '"entries": [{"label": "1차 (40%)", "price": 0, "weight": 40}, {"label": "2차 (30%)", "price": 0, "weight": 30}, {"label": "3차 (30%)", "price": 0, "weight": 30}], '
            '"stop_loss": 0, "target_price": 0, "risks": ["리스크1", "리스크2", "리스크3"], "catalysts": ["상승 촉매1", "2"]}'
        )
        resp = client.models.generate_content(model=llm_model, contents=prompt)
        txt = (resp.text or "").strip() if resp else ""
        m = re.search(r"\{.*\}", txt, re.S)
        if not m:
            return None
        return json.loads(m.group(0))
    except Exception:
        return None


async def generate_watchlist_report(
    item: Dict[str, Any], holdings_count: int, llm_model: str, force: bool = False
) -> Dict[str, Any]:
    wid = int(item["id"])
    cached = _REPORT_CACHE.get(wid)
    if not force and cached and time.time() - cached["ts"] < REPORT_CACHE_TTL_SEC:
        return cached["report"]

    t = item["ticker"]
    quotes_map, briefing = await asyncio.gather(fetch_realtime_quotes([t]), fetch_market_top_briefing())
    q = quotes_map.get(t) or {}
    cur = float(q.get("current_price") or item.get("target_buy_price") or 0.0)
    async with httpx.AsyncClient(headers=HEADERS, timeout=8.0) as client:
        valuation, news, vp, fin = await asyncio.gather(
            fetch_stock_valuation(client, t),
            fetch_stock_news(client, t),
            fetch_stock_volume_profile(client, t, current_price=cur),
            fetch_stock_financials(client, t),
        )
    bars = get_cached_chart_bars(t)
    outlook = analyze_stock_news_outlook(t, item["name"], float(q.get("change_pct") or 0.0), news, llm_model, False)

    tech = compute_technicals(bars, cur, valuation)
    fund = summarize_financials(fin, valuation)
    market = summarize_market(briefing)
    news_s = summarize_news(news, outlook)
    plan = build_rule_based_plan(cur, tech, vp, float(item.get("target_buy_price") or 0.0))
    expert = evaluate_expert_principles(
        tech, fund, market, item.get("watch_reason") or "", holdings_count, plan["stop_loss"], cur
    )

    weights = {"technical": 0.30, "fundamental": 0.25, "market": 0.15, "news": 0.10, "expert": 0.20}
    scores = {
        "technical": tech["score"],
        "fundamental": fund["score"],
        "market": market["score"],
        "news": news_s["score"],
        "expert": expert["score"],
    }
    overall = round(sum(scores[k] * w for k, w in weights.items()), 1)
    rating, rating_color = _rating_from_score(overall)

    report: Dict[str, Any] = {
        "watchlist_id": wid,
        "ticker": t,
        "name": item["name"],
        "exchange": item.get("market"),
        "generated_at": kst_now().strftime("%Y-%m-%d %H:%M KST"),
        "llm_model": llm_model,
        "source": "rule",
        "current_price": cur,
        "change_pct": q.get("change_pct"),
        "target_buy_price": item.get("target_buy_price"),
        "watch_reason": item.get("watch_reason") or "",
        "scores": scores,
        "overall_score": overall,
        "rating": rating,
        "rating_color": rating_color,
        "technicals": tech,
        "fundamentals": fund,
        "market": market,
        "news": news_s,
        "expert": expert,
        "volume_profile": {
            k: vp.get(k)
            for k in (
                "support_zone", "resistance_zone", "next_resistance_source", "is_blue_sky",
                "overhead_supply_pct", "support_volume_pct", "breakout_probability_pct",
                "breakout_label", "analysis_summary", "zones_desc", "vol_energy_pct",
            )
        },
        "plan": plan,
        "headline": f"{item['name']}, {rating} — 종합 {overall}점",
        "one_line": f"종합 점수 {overall}점으로 '{rating}' 의견입니다. 1차 매수 {plan['entries'][0]['price']:,}원, 손절 {plan['stop_loss']:,}원, 목표 {plan['target_price']:,}원.",
        "investment_points": [
            f"차트: {tech['alignment']}, RSI {tech['rsi14']}, 52주 위치 {tech['pos_52w_pct']}%",
            f"밸류에이션: PBR {fund['pbr']}배 · ROE {fund['roe']}% · PER {fund['per']}배",
            f"매물대: {vp.get('breakout_label', '-')} (돌파 가능성 {vp.get('breakout_probability_pct', '-')}%)",
        ],
        "market_view": f"KOSPI {market['kospi'].get('change_pct', 0):+}% / KOSDAQ {market['kosdaq'].get('change_pct', 0):+}%로 시장은 {market['tone']} 흐름입니다.",
        "technical_view": vp.get("analysis_summary") or "",
        "fundamental_view": (
            f"최근 결산 기준 영업이익 증가율 {fund['op_income_growth_pct']}%, 매출 증가율 {fund['revenue_growth_pct']}%입니다."
            if not fund["is_etf"] else "ETF 상품으로 기초지수 추세와 괴리율 중심으로 판단합니다."
        ),
        "news_view": f"최근 뉴스 {len(news_s['items'])}건 중 호재 {news_s['positive']}건 · 악재 {news_s['negative']}건, 단기 시황 '{outlook.get('direction')}' 예상입니다.",
        "expert_view": f"실전 투자 원칙 6개 중 {expert['passed']}개를 충족합니다. 손절가를 먼저 정하고 분할로 접근하세요.",
        "risks": ["시장 전체 변동성 확대 시 동반 하락 가능성", "상단 매물대 소화 과정에서의 단기 조정", "실적 발표 결과가 기대에 못 미칠 가능성"],
        "catalysts": ["실적 개선 확인", "수급(외국인·기관) 유입"],
    }

    llm_context = {
        "종목": f"{item['name']}({t})",
        "현재가": cur,
        "당일등락률": q.get("change_pct"),
        "희망매수가": item.get("target_buy_price"),
        "관심이유": item.get("watch_reason"),
        "시장": {"KOSPI": market["kospi"], "KOSDAQ": market["kosdaq"], "톤": market["tone"], "주요뉴스": [h["title"] for h in market["headlines"]]},
        "기술적지표": tech,
        "매물대": report["volume_profile"] | {"zones_desc": None},
        "결산실적_억원": {
            "연간매출": fund["annual_revenue"], "연간영업이익": fund["annual_op_income"],
            "연간순이익": fund["annual_net_income"], "분기영업이익": fund["quarter_op_income"],
        },
        "밸류에이션": {k: fund[k] for k in ("pbr", "per", "cns_per", "roe", "eps", "bps", "dividend_yield", "market_cap", "foreign_rate")},
        "종목뉴스": [f"[{n['sentiment']}] {n['title']}" for n in news_s["items"]],
        "방송전문가원칙점검": [f"{c['num']}. {c['title']}: {'충족' if c['passed'] else '미충족'} ({c['note']})" for c in expert["checks"]],
        "카테고리점수": scores,
        "종합점수": overall,
        "규칙기반시나리오": plan,
    }
    llm = await asyncio.to_thread(_call_llm, llm_model, llm_context)
    if llm:
        report["source"] = "llm"
        for key in ("headline", "one_line", "market_view", "technical_view", "fundamental_view", "news_view", "expert_view"):
            if llm.get(key):
                report[key] = str(llm[key])
        for key in ("investment_points", "risks", "catalysts"):
            if isinstance(llm.get(key), list) and llm[key]:
                report[key] = [str(x) for x in llm[key]][:5]
        if llm.get("rating") in ("적극 매수", "분할 매수", "관망 · 눌림 대기", "매수 보류"):
            report["rating"] = llm["rating"]
            report["rating_color"] = {"적극 매수": "#be123c", "분할 매수": "#e11d48", "관망 · 눌림 대기": "#d97706", "매수 보류": "#1d4ed8"}[llm["rating"]]
        try:
            entries = [
                {"label": str(e.get("label")), "price": _round_krx_tick(float(e["price"])), "weight": int(e.get("weight") or 0)}
                for e in (llm.get("entries") or []) if e.get("price")
            ]
            if entries:
                plan = dict(plan)
                plan["entries"] = entries
                tw = sum(e["weight"] for e in entries) or 1
                plan["avg_entry"] = _round_krx_tick(sum(e["price"] * e["weight"] for e in entries) / tw)
            if llm.get("stop_loss"):
                plan["stop_loss"] = _round_krx_tick(float(llm["stop_loss"]))
            if llm.get("target_price"):
                plan["target_price"] = _round_krx_tick(float(llm["target_price"]))
            plan["upside_pct"] = round((plan["target_price"] / cur - 1) * 100.0, 1) if cur else None
            plan["risk_reward"] = round(
                (plan["target_price"] - plan["avg_entry"]) / max(1.0, plan["avg_entry"] - plan["stop_loss"]), 2
            )
            report["plan"] = plan
        except Exception:
            pass
    else:
        report["llm_error"] = "LLM 응답을 받지 못해 규칙 기반 분석으로 작성되었습니다."

    report["html"] = render_report_html(report)
    _REPORT_CACHE[wid] = {"ts": time.time(), "report": report}
    return report


# ---------------------------------------------------------------------------
# 이메일 · 화면 공용 HTML 렌더러 (인라인 스타일 · 테이블 레이아웃 — Gmail 호환)
# ---------------------------------------------------------------------------

def _e(v: Any) -> str:
    return html.escape("" if v is None else str(v))


def _won(v: Any) -> str:
    try:
        return f"{int(round(float(v))):,}원"
    except Exception:
        return "-"


def _num(v: Any, suffix: str = "", digits: int = 2) -> str:
    if v is None:
        return "-"
    try:
        f = float(v)
        return f"{f:,.{digits}f}{suffix}" if digits else f"{int(round(f)):,}{suffix}"
    except Exception:
        return f"{_e(v)}{suffix}"


def _bar(pct: float, color: str, height: int = 10, bg: str = "#e2e8f0") -> str:
    pct = max(0.0, min(100.0, float(pct or 0)))
    return (
        f'<div style="background:{bg};border-radius:999px;height:{height}px;width:100%;overflow:hidden;">'
        f'<div style="background:{color};width:{pct:.1f}%;height:{height}px;border-radius:999px;"></div></div>'
    )


def _score_color(s: float) -> str:
    return "#be123c" if s >= 70 else ("#e11d48" if s >= 58 else ("#d97706" if s >= 45 else "#2563eb"))


def _section(title: str, body: str, accent: str = "#0f172a") -> str:
    return (
        f'<tr><td style="padding:18px 26px 4px;">'
        f'<div style="font-size:15px;font-weight:800;color:{accent};border-left:4px solid {accent};padding-left:9px;margin-bottom:10px;">{title}</div>'
        f"{body}</td></tr>"
    )


def _fin_table(series_list: List[Tuple[str, List[Dict[str, Any]]]], unit: str = "억원") -> str:
    if not series_list or not series_list[0][1]:
        return '<div style="font-size:12px;color:#64748b;">결산 실적 데이터가 제공되지 않는 종목입니다 (ETF 등).</div>'
    periods = series_list[0][1]
    head = "".join(
        f'<th style="padding:6px 8px;font-size:11px;color:#475569;background:#f1f5f9;text-align:right;">{_e(p["period"])}{" (E)" if p["is_consensus"] else ""}</th>'
        for p in periods
    )
    body = ""
    for title, s in series_list:
        vals = [x["value"] for x in s if x["value"] is not None]
        mx = max([abs(v) for v in vals] or [1])
        cells = ""
        for x in s:
            v = x["value"]
            if v is None:
                cells += '<td style="padding:6px 8px;font-size:12px;text-align:right;color:#94a3b8;">-</td>'
                continue
            color = "#e11d48" if v >= 0 else "#2563eb"
            w = abs(v) / mx * 100 if mx else 0
            txt = f"{v:,.2f}%" if "률" in title else f"{v:,.0f}"
            cells += (
                f'<td style="padding:6px 8px;font-size:12px;text-align:right;color:#0f172a;{"background:#fffbeb;" if x["is_consensus"] else ""}">'
                f'{txt}<div style="margin-top:3px;">{_bar(w, color, 5)}</div></td>'
            )
        body += f'<tr><td style="padding:6px 8px;font-size:12px;font-weight:700;color:#334155;white-space:nowrap;">{_e(title)}</td>{cells}</tr>'
    return (
        f'<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid #e2e8f0;">'
        f'<tr><th style="padding:6px 8px;font-size:11px;color:#475569;background:#f1f5f9;text-align:left;">항목 ({unit})</th>{head}</tr>{body}</table>'
        f'<div style="font-size:10.5px;color:#94a3b8;margin-top:4px;">(E) = 증권사 컨센서스 추정치</div>'
    )


def render_report_html(r: Dict[str, Any]) -> str:
    tech, fund, mkt, news, expert, plan, vp = (
        r["technicals"], r["fundamentals"], r["market"], r["news"], r["expert"], r["plan"], r["volume_profile"]
    )
    cur = r["current_price"]
    chg = float(r.get("change_pct") or 0.0)
    chg_color = "#e11d48" if chg > 0 else ("#2563eb" if chg < 0 else "#475569")
    rc = r["rating_color"]
    src_label = f"🤖 {r['llm_model']} LLM 종합 분석" if r["source"] == "llm" else "📐 규칙 기반 분석"

    # Header
    header = f"""
    <tr><td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);background-color:#0f172a;padding:22px 26px;color:#ffffff;">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="vertical-align:top;">
          <div style="font-size:11.5px;color:#94a3b8;letter-spacing:0.04em;">EQUITY RESEARCH · 관심종목 매수 타이밍 리포트 · {_e(r['generated_at'])}</div>
          <div style="font-size:22px;font-weight:900;margin-top:6px;">{_e(r['name'])} <span style="font-size:13px;color:#cbd5e1;font-weight:600;">{_e(r['ticker'])} · {_e(r.get('exchange') or '')}</span></div>
          <div style="font-size:15px;font-weight:700;color:#fda4af;margin-top:6px;">{_e(r['headline'])}</div>
        </td>
        <td style="vertical-align:top;text-align:right;width:170px;">
          <div style="display:inline-block;background:{rc};color:#ffffff;font-weight:900;font-size:16px;padding:9px 16px;border-radius:10px;">{_e(r['rating'])}</div>
          <div style="font-size:11px;color:#cbd5e1;margin-top:6px;">{_e(src_label)}</div>
        </td>
      </tr></table>
    </td></tr>"""

    # Key metrics strip
    def kcell(label: str, value: str, sub: str = "", color: str = "#0f172a") -> str:
        return (
            f'<td style="padding:10px 8px;border:1px solid #e2e8f0;text-align:center;width:20%;">'
            f'<div style="font-size:10.5px;color:#64748b;font-weight:700;">{label}</div>'
            f'<div style="font-size:16px;font-weight:900;color:{color};margin-top:2px;">{value}</div>'
            f'<div style="font-size:10.5px;color:#64748b;">{sub}</div></td>'
        )

    upside = plan.get("upside_pct")
    keys = f"""
    <tr><td style="padding:16px 26px 0;">
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>
        {kcell('현재가', _won(cur), f'<span style="color:{chg_color};font-weight:800;">{chg:+.2f}%</span>')}
        {kcell('종합 점수', f"{r['overall_score']}점", '100점 만점', _score_color(r['overall_score']))}
        {kcell('평균 매수 목표가', _won(plan.get('avg_entry')), '분할 매수 평균')}
        {kcell('목표 주가', _won(plan.get('target_price')), f"상승여력 {upside:+.1f}%" if upside is not None else '', '#be123c')}
        {kcell('손절가', _won(plan.get('stop_loss')), f"손익비 {plan.get('risk_reward')} : 1", '#1d4ed8')}
      </tr></table>
      <div style="margin-top:12px;padding:12px 14px;background:#fff1f2;border:1px solid #fecdd3;border-radius:10px;font-size:13.5px;font-weight:700;color:#881337;line-height:1.55;">
        📌 {_e(r['one_line'])}
      </div>
    </td></tr>"""

    # Investment points
    points = "".join(
        f'<tr><td style="vertical-align:top;padding:4px 8px 4px 0;width:22px;"><div style="background:#0f172a;color:#fff;border-radius:50%;width:20px;height:20px;line-height:20px;text-align:center;font-size:11px;font-weight:800;">{i}</div></td>'
        f'<td style="font-size:13px;color:#1e293b;padding:4px 0;line-height:1.5;">{_e(p)}</td></tr>'
        for i, p in enumerate(r["investment_points"], 1)
    )
    sec_points = _section("Investment Points · 핵심 투자 포인트", f'<table cellpadding="0" cellspacing="0" width="100%">{points}</table>')

    # Score breakdown
    labels = {"technical": "차트 · 기술적 분석", "fundamental": "결산 · 밸류에이션", "market": "시장 상황", "news": "뉴스 · 시장 조사", "expert": "방송 전문가 원칙"}
    score_rows = "".join(
        f'<tr><td style="font-size:12px;font-weight:700;color:#334155;padding:5px 8px 5px 0;width:130px;white-space:nowrap;">{labels[k]}</td>'
        f'<td style="padding:5px 0;">{_bar(v, _score_color(v), 12)}</td>'
        f'<td style="font-size:12px;font-weight:800;color:{_score_color(v)};padding:5px 0 5px 8px;width:48px;text-align:right;">{v:.0f}점</td></tr>'
        for k, v in r["scores"].items()
    )
    sec_scores = _section("Scorecard · 항목별 매수 매력도", f'<table cellpadding="0" cellspacing="0" width="100%">{score_rows}</table>')

    # Market
    def idx_cell(name: str, d: Dict[str, Any]) -> str:
        p = float(d.get("change_pct") or 0)
        c = "#e11d48" if p > 0 else ("#2563eb" if p < 0 else "#475569")
        return (
            f'<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;width:33%;">'
            f'<div style="font-size:11px;color:#64748b;font-weight:700;">{name}</div>'
            f'<div style="font-size:15px;font-weight:900;">{_e(d.get("price", "-"))}</div>'
            f'<div style="font-size:12px;font-weight:800;color:{c};">{"▲" if p > 0 else ("▼" if p < 0 else "-")} {p:+.2f}%</div></td>'
        )

    tone_c = {"강세": "#e11d48", "약세": "#2563eb"}.get(mkt["tone"], "#475569")
    heads = "".join(f'<li style="margin-bottom:3px;">{_e(h["title"])}</li>' for h in mkt["headlines"][:4])
    sec_market = _section(
        "Market · 시장 상황 분석",
        f'<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>{idx_cell("KOSPI", mkt["kospi"])}{idx_cell("KOSDAQ", mkt["kosdaq"])}'
        f'<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:11px;color:#64748b;font-weight:700;">시장 톤</div>'
        f'<div style="font-size:17px;font-weight:900;color:{tone_c};">{_e(mkt["tone"])}</div></td></tr></table>'
        f'<div style="font-size:13px;color:#334155;line-height:1.6;margin-top:10px;">{_e(r["market_view"])}</div>'
        + (f'<ul style="font-size:12px;color:#475569;padding-left:18px;margin:8px 0 0;">{heads}</ul>' if heads else ""),
    )

    # Technical
    pos52 = tech.get("pos_52w_pct") or 0
    rsi = tech.get("rsi14")
    rsi_c = "#2563eb" if (rsi or 50) < 30 else ("#be123c" if (rsi or 50) > 70 else "#059669")
    ma_rows = "".join(
        f'<tr><td style="font-size:12px;color:#475569;padding:3px 6px;">{n}</td><td style="font-size:12px;font-weight:700;text-align:right;padding:3px 6px;">{_won(v)}</td>'
        f'<td style="font-size:11.5px;text-align:right;padding:3px 6px;color:{"#e11d48" if (v and cur >= v) else "#2563eb"};">{("현재가 위" if cur >= v else "현재가 아래") if v else "-"}</td></tr>'
        for n, v in (("5일선", tech.get("ma5")), ("20일선", tech.get("ma20")), ("60일선", tech.get("ma60")), ("120일선", tech.get("ma120")))
    )
    zones = vp.get("zones_desc") or []
    mx_z = max([float(z.get("volume_pct") or 0) for z in zones] or [1])
    zone_rows = "".join(
        f'<tr><td style="font-size:11.5px;color:#334155;padding:3px 6px;white-space:nowrap;{"font-weight:800;" if z.get("is_current") else ""}">{int(z["price_min"]):,}~{int(z["price_max"]):,}</td>'
        f'<td style="padding:3px 0;width:60%;">{_bar(float(z.get("volume_pct") or 0) / mx_z * 100, "#2563eb" if z.get("is_current") else ("#e11d48" if z.get("is_poc") else ("#f59e0b" if z.get("role") == "RESISTANCE" else "#10b981")), 9)}</td>'
        f'<td style="font-size:11px;padding:3px 6px;text-align:right;color:#475569;white-space:nowrap;">{"📍현재 " if z.get("is_current") else ""}{z.get("volume_pct")}%</td></tr>'
        for z in zones
    )
    res = vp.get("resistance_zone") or {}
    sup = vp.get("support_zone") or {}
    sec_tech = _section(
        "Technical · 차트 기술적 분석",
        f"""
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td style="vertical-align:top;width:50%;padding-right:10px;">
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:4px;">이동평균선 · <span style="color:#be123c;">{_e(tech.get('alignment'))}</span></div>
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;">{ma_rows}</table>
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin:10px 0 4px;">52주 가격 위치 {pos52}%</div>
            {_bar(pos52, 'linear-gradient(90deg,#3b82f6,#e11d48)', 12)}
            <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="font-size:10.5px;color:#2563eb;">최저 {_won(tech.get('low_52w'))}</td><td style="font-size:10.5px;color:#e11d48;text-align:right;">최고 {_won(tech.get('high_52w'))}</td></tr></table>
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin:10px 0 4px;">RSI(14) <span style="color:{rsi_c};">{_num(rsi, '', 1)}</span> <span style="font-size:10.5px;color:#64748b;">(30↓ 과매도 · 70↑ 과열)</span></div>
            {_bar(rsi or 0, rsi_c, 12)}
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px;border-collapse:collapse;">
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">MACD 히스토그램</td><td style="font-size:11.5px;font-weight:800;text-align:right;color:{'#e11d48' if (tech.get('macd_hist') or 0) > 0 else '#2563eb'};">{_num(tech.get('macd_hist'))} ({'매수 우위' if (tech.get('macd_hist') or 0) > 0 else '매도 우위'})</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">볼린저밴드 위치</td><td style="font-size:11.5px;font-weight:800;text-align:right;">{_num(tech.get('bb_position_pct'), '%', 1)}</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">20일 이격도</td><td style="font-size:11.5px;font-weight:800;text-align:right;">{_num(tech.get('disparity20'), '%', 1)}</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">일평균 변동폭(ATR)</td><td style="font-size:11.5px;font-weight:800;text-align:right;">{_won(tech.get('atr'))} ({_num(tech.get('atr_pct'), '%')})</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">수익률 5일 / 20일 / 60일</td><td style="font-size:11.5px;font-weight:800;text-align:right;">{_num(tech.get('ret_5d'), '%', 1)} / {_num(tech.get('ret_20d'), '%', 1)} / {_num(tech.get('ret_60d'), '%', 1)}</td></tr>
            </table>
          </td>
          <td style="vertical-align:top;width:50%;padding-left:10px;">
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:4px;">가격대별 매물대 (최근 90거래일)</div>
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;">{zone_rows}</table>
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;"><tr>
              <td style="background:#fffbeb;border:1px solid #fde68a;padding:7px;font-size:11px;color:#92400e;width:50%;">🧱 다음 저항<br/><strong>{'매물 공백' if vp.get('is_blue_sky') else f"{_won(res.get('price_min'))}~{_won(res.get('price_max'))}"}</strong></td>
              <td style="background:#ecfdf5;border:1px solid #a7f3d0;padding:7px;font-size:11px;color:#065f46;">🛡️ 핵심 지지<br/><strong>{_won(sup.get('price_min'))}~{_won(sup.get('price_max'))}</strong></td>
            </tr></table>
            <div style="font-size:12px;font-weight:800;margin-top:8px;">돌파 가능성 {vp.get('breakout_probability_pct', '-')}% · {_e(vp.get('breakout_label', ''))}</div>
            {_bar(vp.get('breakout_probability_pct') or 0, '#e11d48', 9)}
          </td>
        </tr></table>
        <div style="font-size:13px;color:#334155;line-height:1.6;margin-top:10px;background:#f8fafc;padding:10px 12px;border-radius:8px;">{_e(r['technical_view'])}</div>
        """,
    )

    # Fundamental
    val_cells = "".join(
        f'<td style="padding:8px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:10.5px;color:#64748b;font-weight:700;">{lbl}</div><div style="font-size:14px;font-weight:900;">{val}</div></td>'
        for lbl, val in (
            ("PBR", _num(fund.get("pbr"), "배")),
            ("PER", _num(fund.get("per"), "배")),
            ("ROE", _num(fund.get("roe"), "%")),
            ("EPS", _num(fund.get("eps"), "원", 0)),
            ("배당수익률", _num(fund.get("dividend_yield"), "%")),
            ("외국인 비중", _num(fund.get("foreign_rate"), "%")),
        )
    )
    fin_html = _fin_table(
        [
            ("매출액", fund.get("annual_revenue") or []),
            ("영업이익", fund.get("annual_op_income") or []),
            ("당기순이익", fund.get("annual_net_income") or []),
            ("영업이익률", fund.get("annual_op_margin") or []),
        ]
    )
    q_html = _fin_table([("분기 매출액", fund.get("quarter_revenue") or []), ("분기 영업이익", fund.get("quarter_op_income") or [])])
    sec_fund = _section(
        "Fundamental · 결산 실적 & 밸류에이션",
        f'<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:10px;"><tr>{val_cells}</tr></table>'
        f'<div style="font-size:12px;font-weight:800;margin:6px 0 4px;">연간 결산 실적 · 시가총액 {_e(fund.get("market_cap") or "-")}</div>{fin_html}'
        f'<div style="font-size:12px;font-weight:800;margin:10px 0 4px;">분기 실적 추이</div>{q_html}'
        f'<div style="font-size:13px;color:#334155;line-height:1.6;margin-top:10px;background:#f8fafc;padding:10px 12px;border-radius:8px;">{_e(r["fundamental_view"])}</div>',
    )

    # News
    tag_style = {"호재": "background:#ffe4e6;color:#be123c;", "악재": "background:#dbeafe;color:#1d4ed8;", "중립": "background:#f1f5f9;color:#475569;"}
    news_rows = "".join(
        f'<tr><td style="padding:5px 6px 5px 0;width:44px;vertical-align:top;"><span style="{tag_style[n["sentiment"]]}font-size:10.5px;font-weight:800;padding:2px 6px;border-radius:6px;">{n["sentiment"]}</span></td>'
        f'<td style="font-size:12.5px;padding:5px 0;color:#1e293b;"><a href="{_e(n.get("url"))}" style="color:#1e293b;text-decoration:none;">{_e(n["title"])}</a>'
        f' <span style="font-size:10.5px;color:#94a3b8;">{_e(n.get("press"))} · {_e(n.get("published_at"))}</span></td></tr>'
        for n in news["items"]
    )
    total_n = max(1, len(news["items"]))
    sentiment_bar = (
        f'<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:8px;"><tr>'
        f'<td style="background:#e11d48;height:10px;width:{news["positive"] / total_n * 100:.0f}%;"></td>'
        f'<td style="background:#cbd5e1;height:10px;width:{news["neutral"] / total_n * 100:.0f}%;"></td>'
        f'<td style="background:#2563eb;height:10px;width:{news["negative"] / total_n * 100:.0f}%;"></td></tr></table>'
        f'<div style="font-size:11.5px;color:#475569;margin-bottom:6px;">호재 {news["positive"]} · 중립 {news["neutral"]} · 악재 {news["negative"]} | 단기 시황 예상: <strong>{_e(news.get("outlook_direction"))}</strong> (확신도 {news.get("outlook_confidence")}%)</div>'
    )
    sec_news = _section(
        "News & Research · 뉴스 · 시장 조사",
        sentiment_bar + f'<table width="100%" cellpadding="0" cellspacing="0">{news_rows}</table>'
        f'<div style="font-size:13px;color:#334155;line-height:1.6;margin-top:8px;">{_e(r["news_view"])}</div>',
    )

    # Expert principles
    exp_rows = "".join(
        f'<tr><td style="padding:6px 8px 6px 0;width:28px;vertical-align:top;"><div style="width:24px;height:24px;line-height:24px;border-radius:50%;text-align:center;font-size:12px;font-weight:900;'
        f'{"background:#059669;color:#fff;" if c["passed"] else "background:#e2e8f0;color:#64748b;"}">{c["num"]}</div></td>'
        f'<td style="padding:6px 0;"><div style="font-size:12.5px;font-weight:800;color:{"#065f46" if c["passed"] else "#475569"};">{_e(c["title"])} {"✅" if c["passed"] else "⚠️"}</div>'
        f'<div style="font-size:11.5px;color:#475569;">{_e(c["note"])}</div>'
        f'<div style="font-size:11px;color:#94a3b8;">💬 {_e(c["advice"])}</div></td></tr>'
        for c in expert["checks"]
    )
    sec_expert = _section(
        f"Expert Advice · 방송 전문가 조언 (실전 투자 원칙 {expert['passed']}/6 충족)",
        f'<table width="100%" cellpadding="0" cellspacing="0">{exp_rows}</table>'
        f'<div style="font-size:13px;color:#78350f;line-height:1.6;margin-top:8px;background:#fffbeb;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;">🎙️ {_e(r["expert_view"])}</div>',
        "#b45309",
    )

    # Trading plan
    entry_rows = "".join(
        f'<tr><td style="padding:8px;border:1px solid #e2e8f0;font-size:12.5px;font-weight:800;">{_e(e["label"])}</td>'
        f'<td style="padding:8px;border:1px solid #e2e8f0;font-size:14px;font-weight:900;color:#be123c;text-align:right;">{_won(e["price"])}</td>'
        f'<td style="padding:8px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#475569;">현재가 대비 {((e["price"] / cur - 1) * 100 if cur else 0):+.1f}%</td></tr>'
        for e in plan["entries"]
    )
    sec_plan = _section(
        "Trading Plan · 분할 매수 시나리오",
        f'<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">'
        f'<tr><th style="padding:7px;background:#f1f5f9;font-size:11px;text-align:left;">구분</th><th style="padding:7px;background:#f1f5f9;font-size:11px;text-align:right;">매수가</th><th style="padding:7px;background:#f1f5f9;font-size:11px;text-align:right;">괴리</th></tr>'
        f'{entry_rows}'
        f'<tr><td style="padding:8px;border:1px solid #e2e8f0;font-size:12.5px;font-weight:800;color:#1d4ed8;">🚨 손절가 (-10% 원칙)</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:14px;font-weight:900;color:#1d4ed8;text-align:right;">{_won(plan["stop_loss"])}</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#475569;">평균 매수가 {_won(plan["avg_entry"])}</td></tr>'
        f'<tr><td style="padding:8px;border:1px solid #e2e8f0;font-size:12.5px;font-weight:800;color:#be123c;">🎯 목표 주가</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:14px;font-weight:900;color:#be123c;text-align:right;">{_won(plan["target_price"])}</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#475569;">손익비 {plan.get("risk_reward")} : 1</td></tr>'
        f"</table>",
        "#be123c",
    )

    # Risks & catalysts
    risk_li = "".join(f'<li style="margin-bottom:4px;">{_e(x)}</li>' for x in r.get("risks", []))
    cat_li = "".join(f'<li style="margin-bottom:4px;">{_e(x)}</li>' for x in r.get("catalysts", []))
    sec_risk = _section(
        "Risks & Catalysts · 리스크 요인 및 상승 촉매",
        f'<table width="100%" cellpadding="0" cellspacing="0"><tr>'
        f'<td style="vertical-align:top;width:50%;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px;"><div style="font-size:12px;font-weight:800;color:#1d4ed8;">⚠️ 리스크 요인</div><ul style="font-size:12px;color:#1e3a8a;padding-left:18px;margin:6px 0 0;">{risk_li}</ul></td>'
        f'<td style="width:10px;"></td>'
        f'<td style="vertical-align:top;width:50%;background:#fff1f2;border:1px solid #fecdd3;border-radius:8px;padding:10px;"><div style="font-size:12px;font-weight:800;color:#be123c;">🚀 상승 촉매</div><ul style="font-size:12px;color:#881337;padding-left:18px;margin:6px 0 0;">{cat_li}</ul></td>'
        f"</tr></table>",
    )

    footer = f"""
    <tr><td style="padding:18px 26px;background:#f1f5f9;font-size:10.5px;color:#64748b;line-height:1.6;">
      {"⚠️ " + _e(r.get("llm_error")) + "<br/>" if r.get("llm_error") else ""}
      본 리포트는 한국 주식관리 대시보드가 공개 시세·결산·뉴스 데이터와 {_e(r['llm_model'])} 모델을 활용해 자동 생성한 참고 자료이며,
      투자 권유가 아닙니다. 최종 투자 판단과 책임은 투자자 본인에게 있습니다. · 생성 시각 {_e(r['generated_at'])}
    </td></tr>"""

    return (
        '<div style="background:#eef2f7;padding:16px 0;font-family:\'Pretendard\',\'Apple SD Gothic Neo\',\'Noto Sans KR\',\'Malgun Gothic\',sans-serif;">'
        '<table width="100%" cellpadding="0" cellspacing="0" style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">'
        + header + keys + sec_points + sec_scores + sec_market + sec_tech + sec_fund + sec_news + sec_expert + sec_plan + sec_risk + footer
        + "</table></div>"
    )


def report_plain_text(r: Dict[str, Any]) -> str:
    plan = r["plan"]
    lines = [
        f"[{r['rating']}] {r['name']}({r['ticker']}) 관심종목 매수 타이밍 리포트 — {r['generated_at']}",
        r["one_line"],
        f"현재가 {_won(r['current_price'])} / 종합 {r['overall_score']}점",
        "분할 매수: " + ", ".join(f"{e['label']} {_won(e['price'])}" for e in plan["entries"]),
        f"손절 {_won(plan['stop_loss'])} / 목표 {_won(plan['target_price'])}",
        "",
        "투자 포인트:",
        *[f"- {p}" for p in r["investment_points"]],
    ]
    return "\n".join(lines)
