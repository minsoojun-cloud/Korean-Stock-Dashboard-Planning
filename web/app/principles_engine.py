""" Core Investment Philosophy, Confidence Gradient, Stop-Loss Recommendation & LLM Engine.

Implements:
1. Confidence-based multi-stop CSS Gradients for Today's Expected Market Outlook Badge.
2. Multi-factor Buy Timing Score (0~100) + Full-Row/Card Background CSS Gradients for Watchlist.
3. Mechanical Stop-Loss (-10%) & Recommended Stop-Loss Amount calculation,
   Trailing Stop Take-Profit (어깨 매도), PBR = PER * ROE Value-Trap detection,
   and 'No Blind Averaging Down' rules.
4. Vertex AI Gemini (`gemini-3.8-flash` default, dynamically configurable in Admin UI)
   with instant Korean financial sentiment lexicon hybrid analysis.
"""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

from app.database import GCP_PROJECT_ID

BULLISH_KEYWORDS: List[Tuple[str, float]] = [
    ("역대급", 18.0),
    ("어닝 서프라이즈", 22.0),
    ("서프라이즈", 16.0),
    ("사상 최대", 20.0),
    ("최대 실적", 20.0),
    ("영업익", 10.0),
    ("흑자전환", 20.0),
    ("자사주 소각", 24.0),
    ("자사주 매입", 18.0),
    ("주주환원", 18.0),
    ("밸류업", 15.0),
    ("배당 확대", 18.0),
    ("목표가 상향", 20.0),
    ("수주", 16.0),
    ("공급계약", 18.0),
    ("급등", 14.0),
    ("반등", 12.0),
    ("상승", 10.0),
    ("불기둥", 16.0),
    ("훈풍", 14.0),
    ("돌파", 12.0),
    ("신고가", 16.0),
    ("호조", 14.0),
    ("철회", 10.0),
]

BEARISH_KEYWORDS: List[Tuple[str, float]] = [
    ("실적 쇼크", -24.0),
    ("어닝 쇼크", -24.0),
    ("적자전환", -22.0),
    ("적자", -15.0),
    ("급락", -18.0),
    ("하락", -10.0),
    ("붕괴", -18.0),
    ("사이드카", -14.0),
    ("유상증자", -22.0),
    ("중복상장", -18.0),
    ("목표가 하향", -20.0),
    ("우려", -10.0),
    ("불안", -10.0),
    ("실망감", -15.0),
    ("약세", -12.0),
    ("매도", -8.0),
    ("삭풍", -14.0),
    ("충격", -14.0),
    ("하회", -12.0),
]

_LLM_OUTLOOK_CACHE: Dict[str, Dict[str, Any]] = {}


def compute_outlook_gradient(direction: str, confidence_pct: float) -> Dict[str, str]:
    """Generate a confidence-scaled multi-stop CSS gradient for the '예상 시황 신호등' badge."""
    conf = max(25.0, min(99.0, float(confidence_pct)))
    norm = (conf - 25.0) / 74.0  # 0.0 ~ 1.0

    if direction == "상승":
        r1 = int(244 - norm * 85)
        g1 = int(63 - norm * 45)
        b1 = int(94 - norm * 37)
        r2 = int(251 - norm * 26)
        g2 = int(113 - norm * 84)
        b2 = int(133 - norm * 61)
        r3 = int(254 - norm * 3)
        g3 = int(205 - norm * 92)
        b3 = int(211 - norm * 78)
        alpha_glow = round(0.18 + norm * 0.35, 2)
        badge_bg = (
            f"linear-gradient(135deg, rgb({r1},{g1},{b1}) 0%, "
            f"rgb({r2},{g2},{b2}) 52%, rgb({r3},{g3},{b3}) 100%)"
        )
        text_color = "#ffffff" if conf >= 52 else "#881337"
        box_shadow = f"0 4px 14px rgba(225, 29, 72, {alpha_glow})"
        border_color = f"rgba(244, 63, 94, {round(0.4 + norm * 0.5, 2)})"
    elif direction == "하락":
        r1 = int(96 - norm * 66)
        g1 = int(165 - norm * 107)
        b1 = int(250 - norm * 112)
        r2 = int(59 - norm * 22)
        g2 = int(130 - norm * 31)
        b2 = int(246 - norm * 11)
        r3 = int(191 - norm * 135)
        g3 = int(219 - norm * 30)
        b3 = int(254 - norm * 6)
        alpha_glow = round(0.18 + norm * 0.35, 2)
        badge_bg = (
            f"linear-gradient(135deg, rgb({r1},{g1},{b1}) 0%, "
            f"rgb({r2},{g2},{b2}) 52%, rgb({r3},{g3},{b3}) 100%)"
        )
        text_color = "#ffffff" if conf >= 52 else "#1e3a8a"
        box_shadow = f"0 4px 14px rgba(37, 99, 235, {alpha_glow})"
        border_color = f"rgba(59, 130, 246, {round(0.4 + norm * 0.5, 2)})"
    else:
        r1 = int(100 - norm * 29)
        g1 = int(116 - norm * 31)
        b1 = int(139 - norm * 34)
        badge_bg = (
            f"linear-gradient(135deg, rgb({r1},{g1},{b1}) 0%, "
            f"rgb(100, 116, 139) 55%, rgb(148, 163, 184) 100%)"
        )
        text_color = "#ffffff"
        box_shadow = "0 3px 10px rgba(100, 116, 139, 0.22)"
        border_color = "rgba(148, 163, 184, 0.55)"

    return {
        "badge_bg_gradient": badge_bg,
        "text_color": text_color,
        "box_shadow": box_shadow,
        "border_color": border_color,
    }


def compute_buy_timing_bg_gradient(buy_score: float) -> Dict[str, str]:
    """Generate a full-card/row background CSS gradient for Watchlist items based on Buy Timing score (0~100)."""
    score = max(0.0, min(100.0, float(buy_score)))

    if score >= 70.0:
        intensity = (score - 70.0) / 30.0
        a1 = round(0.14 + intensity * 0.22, 3)
        a2 = round(0.07 + intensity * 0.14, 3)
        a3 = round(0.02 + intensity * 0.06, 3)
        card_bg = (
            f"linear-gradient(110deg, rgba(225, 29, 72, {a1}) 0%, "
            f"rgba(244, 63, 94, {a2}) 48%, rgba(254, 242, 242, {a3}) 100%)"
        )
        border_css = f"rgba(225, 29, 72, {round(0.35 + intensity * 0.45, 2)})"
        badge_grad = compute_outlook_gradient("상승", score)["badge_bg_gradient"]
        status_label = "적극 분할매수 적기" if score >= 80 else "매수 타이밍 진입"
    elif score >= 48.0:
        intensity = (score - 48.0) / 22.0
        a1 = round(0.10 + intensity * 0.12, 3)
        a2 = round(0.05 + intensity * 0.07, 3)
        card_bg = (
            f"linear-gradient(110deg, rgba(217, 119, 6, {a1}) 0%, "
            f"rgba(245, 158, 11, {a2}) 50%, rgba(248, 250, 252, 0.03) 100%)"
        )
        border_css = f"rgba(217, 119, 6, {round(0.28 + intensity * 0.25, 2)})"
        badge_grad = "linear-gradient(135deg, #b45309 0%, #d97706 52%, #fbbf24 100%)"
        status_label = "눌림목·분할매수 관찰"
    else:
        intensity = (48.0 - score) / 48.0
        a1 = round(0.12 + intensity * 0.20, 3)
        a2 = round(0.06 + intensity * 0.12, 3)
        card_bg = (
            f"linear-gradient(110deg, rgba(37, 99, 235, {a1}) 0%, "
            f"rgba(59, 130, 246, {a2}) 50%, rgba(239, 246, 255, 0.04) 100%)"
        )
        border_css = f"rgba(37, 99, 235, {round(0.30 + intensity * 0.40, 2)})"
        badge_grad = compute_outlook_gradient("하락", 50.0 + intensity * 45.0)["badge_bg_gradient"]
        status_label = "매수 보류 (모멘텀·ROE 확인)"

    return {
        "card_bg_gradient": card_bg,
        "border_color": border_css,
        "badge_bg_gradient": badge_grad,
        "status_label": status_label,
    }


def analyze_stock_news_outlook(
    ticker: str,
    stock_name: str,
    change_pct: float,
    news_list: List[Dict[str, str]],
    llm_model: str = "gemini-3.8-flash",
    use_llm: bool = False,
) -> Dict[str, Any]:
    """Analyze recent news + intraday price flow to produce direction, confidence (%), and gradient."""
    price_score = max(-30.0, min(30.0, change_pct * 6.5))
    raw_score = price_score
    matched_reasons: List[str] = []
    bull_hits: Dict[str, float] = {}
    bear_hits: Dict[str, float] = {}

    for art in news_list[:6]:
        text = f"{art.get('title', '')} {art.get('summary', '')}"
        for kw, weight in BULLISH_KEYWORDS:
            if kw in text:
                raw_score += weight * 0.55
                bull_hits[kw] = bull_hits.get(kw, 0.0) + weight * 0.55
                if len(matched_reasons) < 3 and kw not in matched_reasons:
                    matched_reasons.append(kw)
        for kw, weight in BEARISH_KEYWORDS:
            if kw in text:
                raw_score += weight * 0.55
                bear_hits[kw] = bear_hits.get(kw, 0.0) + weight * 0.55
                if len(matched_reasons) < 3 and kw not in matched_reasons:
                    matched_reasons.append(kw)
    news_score = raw_score - price_score

    llm_summary = None
    cache_key = f"{ticker}:{llm_model}:{news_list[0]['title'] if news_list else 'none'}"
    if use_llm and cache_key in _LLM_OUTLOOK_CACHE:
        cached_llm = _LLM_OUTLOOK_CACHE[cache_key]
        raw_score = cached_llm.get("raw_score", raw_score)
        llm_summary = cached_llm.get("summary")
    elif use_llm and news_list:
        try:
            from google import genai  # type: ignore

            client = genai.Client(vertexai=True, project=GCP_PROJECT_ID, location="global")
            headlines_txt = "\n".join(f"- {n['title']}" for n in news_list[:5])
            prompt = (
                f"한국 주식 종목 '{stock_name}({ticker})'의 당일 등락률은 {change_pct:+.2f}%이며 최근 뉴스는 다음과 같습니다:\n"
                f"{headlines_txt}\n"
                "오늘 예상 시황을 한 문장(50자 이내)으로 요약해 주세요."
            )
            resp = client.models.generate_content(model=llm_model, contents=prompt)
            if resp and resp.text:
                llm_summary = resp.text.strip()[:90]
                _LLM_OUTLOOK_CACHE[cache_key] = {"raw_score": raw_score, "summary": llm_summary}
        except Exception:
            pass

    if raw_score >= 10.0:
        direction = "상승"
        confidence = min(96.0, round(54.0 + min(42.0, abs(raw_score) * 0.85), 1))
    elif raw_score <= -10.0:
        direction = "하락"
        confidence = min(96.0, round(54.0 + min(42.0, abs(raw_score) * 0.85), 1))
    else:
        direction = "보합"
        confidence = round(42.0 + (10.0 - abs(raw_score)) * 1.5, 1)

    grad = compute_outlook_gradient(direction, confidence)

    if llm_summary:
        reason_summary = llm_summary
    elif news_list:
        top_title = news_list[0]["title"]
        kw_str = f" (핵심키워드: {', '.join(matched_reasons)})" if matched_reasons else ""
        reason_summary = f"[{news_list[0]['press']}] {top_title}{kw_str}"
    else:
        reason_summary = f"당일 주가 흐름({change_pct:+.2f}%) 및 수급 기반 {direction} 전망"

    # 판단 근거 상세 설명 (왜 이런 판단을 했는지)
    reason_details: List[str] = []
    reason_details.append(
        f"① 당일 주가 흐름: 등락률 {change_pct:+.2f}% → 가격 모멘텀 점수 {price_score:+.1f}점 "
        f"(등락률 × 6.5, 최대 ±30점 반영)"
    )
    if bull_hits or bear_hits:
        bull_txt = ", ".join(f"'{k}'({v:+.1f})" for k, v in sorted(bull_hits.items(), key=lambda x: -abs(x[1]))[:4])
        bear_txt = ", ".join(f"'{k}'({v:+.1f})" for k, v in sorted(bear_hits.items(), key=lambda x: -abs(x[1]))[:4])
        reason_details.append(
            f"② 최근 뉴스 {min(len(news_list), 6)}건 키워드 분석: 뉴스 점수 {news_score:+.1f}점"
            + (f" · 호재 키워드 {bull_txt}" if bull_txt else "")
            + (f" · 악재 키워드 {bear_txt}" if bear_txt else "")
        )
    elif news_list:
        reason_details.append(
            f"② 최근 뉴스 {min(len(news_list), 6)}건에서 뚜렷한 호재/악재 키워드가 발견되지 않아 뉴스 점수는 0점으로 중립 처리했습니다."
        )
    else:
        reason_details.append("② 최근 관련 뉴스가 없어 가격 흐름 위주로 판단했습니다.")
    reason_details.append(
        f"③ 종합 점수 {raw_score:+.1f}점 → "
        + ("+10점 이상이므로 '상승' 예상" if direction == "상승" else ("-10점 이하이므로 '하락' 예상" if direction == "하락" else "-10~+10점 범위이므로 '보합' 예상"))
        + f" · 점수 절대값이 클수록 확신도가 높아집니다 (현재 확신도 {confidence}%)."
    )
    if llm_summary:
        reason_details.append(f"④ {llm_model} 요약: {llm_summary}")
    if news_list:
        reason_details.append(f"📰 대표 뉴스: [{news_list[0].get('press', '')}] {news_list[0].get('title', '')}")

    return {
        "direction": direction,
        "confidence_pct": confidence,
        "raw_score": round(raw_score, 1),
        "price_score": round(price_score, 1),
        "news_score": round(news_score, 1),
        "reason_details": reason_details,
        "reason_summary": reason_summary,
        "llm_model_used": llm_model,
        "gradient": grad,
        "news": news_list[:5],
    }


GLOBAL_PEER_PBR_CATALOG: Dict[str, Dict[str, Any]] = {
    "005930": {
        "sector": "글로벌 메모리·시스템 반도체",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Micron (MU)", "pbr": 3.40},
            {"country": "일본", "flag": "🇯🇵", "company": "Tokyo Electron (8035)", "pbr": 6.80},
            {"country": "대만", "flag": "🇹🇼", "company": "TSMC (2330)", "pbr": 6.90},
        ],
    },
    "000660": {
        "sector": "AI HBM·메모리 반도체",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Micron (MU)", "pbr": 3.40},
            {"country": "일본", "flag": "🇯🇵", "company": "Advantest (6857)", "pbr": 11.20},
            {"country": "대만", "flag": "🇹🇼", "company": "TSMC (2330)", "pbr": 6.90},
        ],
    },
    "005490": {
        "sector": "글로벌 철강·이차전지소재",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Nucor (NUE)", "pbr": 1.80},
            {"country": "일본", "flag": "🇯🇵", "company": "일본제철 (5401)", "pbr": 0.65},
            {"country": "대만", "flag": "🇹🇼", "company": "중화강철 (2002)", "pbr": 1.05},
        ],
    },
    "009150": {
        "sector": "MLCC·고부가 패키지기판",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "TE Connectivity (TEL)", "pbr": 3.70},
            {"country": "일본", "flag": "🇯🇵", "company": "무라타제작소 (6981)", "pbr": 2.35},
            {"country": "대만", "flag": "🇹🇼", "company": "야교 Yageo (2327)", "pbr": 1.95},
        ],
    },
    "011000": {
        "sector": "유전자백신·플라스미드 CDMO",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Moderna (MRNA)", "pbr": 1.85},
            {"country": "일본", "flag": "🇯🇵", "company": "다카라바이오 (4974)", "pbr": 1.15},
            {"country": "대만", "flag": "🇹🇼", "company": "고단백신 Medigen (6547)", "pbr": 2.30},
        ],
    },
    "028050": {
        "sector": "글로벌 화공·에너지 플랜트 EPC",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Fluor (FLR)", "pbr": 3.40},
            {"country": "일본", "flag": "🇯🇵", "company": "일휘홀딩스 JGC (1963)", "pbr": 0.78},
            {"country": "대만", "flag": "🇹🇼", "company": "중정공정 CTCI (9933)", "pbr": 2.15},
        ],
    },
    "042660": {
        "sector": "조선·LNG선·특수선 해양방산",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Huntington Ingalls (HII)", "pbr": 2.35},
            {"country": "일본", "flag": "🇯🇵", "company": "미쓰비시중공업 (7011)", "pbr": 3.45},
            {"country": "대만", "flag": "🇹🇼", "company": "대만국제조선 CSBC (2208)", "pbr": 1.52},
        ],
    },
    "045390": {
        "sector": "철도신호제어·스마트모빌리티",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Wabtec (WAB)", "pbr": 3.30},
            {"country": "일본", "flag": "🇯🇵", "company": "일본신호 (6741)", "pbr": 0.75},
            {"country": "대만", "flag": "🇹🇼", "company": "대만고속철도 THSR (2633)", "pbr": 2.35},
        ],
    },
    "064260": {
        "sector": "전자결제(PG)·디지털핀테크",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "PayPal (PYPL)", "pbr": 3.95},
            {"country": "일본", "flag": "🇯🇵", "company": "GMO페이먼트 (3769)", "pbr": 6.20},
            {"country": "대만", "flag": "🇹🇼", "company": "녹계과기 ECPay (6763)", "pbr": 3.10},
        ],
    },
    "088800": {
        "sector": "5G 통신안테나·RF 전장부품",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "CommScope (COMM)", "pbr": 2.10},
            {"country": "일본", "flag": "🇯🇵", "company": "NEC (6701)", "pbr": 1.85},
            {"country": "대만", "flag": "🇹🇼", "company": "계기과기 WNC (6285)", "pbr": 2.65},
        ],
    },
    "102710": {
        "sector": "반도체 식각액·프로세스케미칼",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Entegris (ENTG)", "pbr": 4.45},
            {"country": "일본", "flag": "🇯🇵", "company": "동경응화공업 TOK (4186)", "pbr": 2.30},
            {"country": "대만", "flag": "🇹🇼", "company": "교력화공 Sunlit (4764)", "pbr": 2.85},
        ],
    },
    "196170": {
        "sector": "SC 제형변환 바이오 플랫폼",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Halozyme (HALO)", "pbr": 18.50},
            {"country": "일본", "flag": "🇯🇵", "company": "쥬가이제약 (4519)", "pbr": 6.70},
            {"country": "대만", "flag": "🇹🇼", "company": "약화국신 PharmaEssentia (6446)", "pbr": 8.90},
        ],
    },
    "233740": {
        "sector": "기술·성장주 지수 레버리지 ETF",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "ProShares Ultra QQQ (QLD)", "pbr": 7.20},
            {"country": "일본", "flag": "🇯🇵", "company": "TSE Growth 250 ETF (2516)", "pbr": 2.85},
            {"country": "대만", "flag": "🇹🇼", "company": "Yuanta TPEx 50 ETF", "pbr": 2.95},
        ],
    },
    "290650": {
        "sector": "인체조직 재생의학·의료기기",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Integra LifeSciences (IART)", "pbr": 1.35},
            {"country": "일본", "flag": "🇯🇵", "company": "Olympus (7733)", "pbr": 3.95},
            {"country": "대만", "flag": "🇹🇼", "company": "화광생기 Bionime (4736)", "pbr": 1.80},
        ],
    },
    "416180": {
        "sector": "이차전지·ESS 버스바 전장부품",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "Littelfuse (LFUS)", "pbr": 2.55},
            {"country": "일본", "flag": "🇯🇵", "company": "스미토모전공 (5802)", "pbr": 0.95},
            {"country": "대만", "flag": "🇹🇼", "company": "무련-KY BizLink (3665)", "pbr": 3.45},
        ],
    },
    "449450": {
        "sector": "글로벌 방위산업·항공우주 ETF",
        "peers": [
            {"country": "미국", "flag": "🇺🇸", "company": "iShares Defense ETF (ITA)", "pbr": 4.80},
            {"country": "일본", "flag": "🇯🇵", "company": "미쓰비시중공업 (7011)", "pbr": 3.45},
            {"country": "대만", "flag": "🇹🇼", "company": "한상항공 AIDC (2634)", "pbr": 2.90},
        ],
    },
}


def get_global_peer_pbr_reference(
    ticker: str,
    stock_name: str,
    market: str = "KOSPI",
    kr_pbr: float | None = None,
    is_etf: bool = False,
) -> Dict[str, Any]:
    """Return US, Japan, and Taiwan comparable peer PBR reference numbers for a Korean stock."""
    t_code = (ticker or "").strip()
    name_txt = (stock_name or "").strip()

    if t_code in GLOBAL_PEER_PBR_CATALOG:
        entry = GLOBAL_PEER_PBR_CATALOG[t_code]
        sector = entry["sector"]
        peers = entry["peers"]
    elif is_etf or market == "ETF" or any(k in name_txt for k in ("KODEX", "TIGER", "PLUS", "ACE", "RISE", "SOL")):
        sector = "글로벌 대표지수·섹터 ETF"
        peers = [
            {"country": "미국", "flag": "🇺🇸", "company": "SPDR S&P 500 (SPY)", "pbr": 4.85},
            {"country": "일본", "flag": "🇯🇵", "company": "NEXT FUNDS TOPIX (1306)", "pbr": 1.45},
            {"country": "대만", "flag": "🇹🇼", "company": "Yuanta Taiwan 50 (0050)", "pbr": 2.65},
        ]
    elif any(k in name_txt for k in ("바이오", "제약", "생명", "젠", "셀", "파마", "메디")):
        sector = "글로벌 바이오·헬스케어"
        peers = [
            {"country": "미국", "flag": "🇺🇸", "company": "Amgen (AMGN)", "pbr": 8.40},
            {"country": "일본", "flag": "🇯🇵", "company": "다이이찌산쿄 (4568)", "pbr": 5.40},
            {"country": "대만", "flag": "🇹🇼", "company": "약화국신 PharmaEssentia (6446)", "pbr": 8.90},
        ]
    elif any(k in name_txt for k in ("반도체", "전자", "하이닉스", "테크", "칩", "소재")):
        sector = "글로벌 반도체·IT 소부장"
        peers = [
            {"country": "미국", "flag": "🇺🇸", "company": "Applied Materials (AMAT)", "pbr": 7.60},
            {"country": "일본", "flag": "🇯🇵", "company": "Tokyo Electron (8035)", "pbr": 6.80},
            {"country": "대만", "flag": "🇹🇼", "company": "TSMC (2330)", "pbr": 6.90},
        ]
    elif any(k in name_txt for k in ("차", "모비스", "오토", "에코", "배터리", "에너지")):
        sector = "글로벌 모빌리티·이차전지"
        peers = [
            {"country": "미국", "flag": "🇺🇸", "company": "GM (GM) / Tesla", "pbr": 2.85},
            {"country": "일본", "flag": "🇯🇵", "company": "Toyota (7203)", "pbr": 1.15},
            {"country": "대만", "flag": "🇹🇼", "company": "Delta Electronics (2308)", "pbr": 4.50},
        ]
    elif any(k in name_txt for k in ("금융", "지주", "은행", "증권", "화재", "보험")):
        sector = "글로벌 금융·지주"
        peers = [
            {"country": "미국", "flag": "🇺🇸", "company": "JPMorgan (JPM)", "pbr": 1.95},
            {"country": "일본", "flag": "🇯🇵", "company": "미쓰비시UFJ (8306)", "pbr": 0.98},
            {"country": "대만", "flag": "🇹🇼", "company": "푸방금융 Fubon (2881)", "pbr": 1.35},
        ]
    else:
        sector = "글로벌 동종 산업군 대표기업"
        peers = [
            {"country": "미국", "flag": "🇺🇸", "company": "Honeywell (HON)", "pbr": 7.80},
            {"country": "일본", "flag": "🇯🇵", "company": "Hitachi 히타치 (6501)", "pbr": 3.10},
            {"country": "대만", "flag": "🇹🇼", "company": "Foxconn 홍하이 (2317)", "pbr": 1.85},
        ]

    peer_avg_pbr = round(sum(float(p["pbr"]) for p in peers) / len(peers), 2)
    if kr_pbr is not None and kr_pbr > 0:
        gap_pct = round(((kr_pbr - peer_avg_pbr) / peer_avg_pbr) * 100.0, 1)
        if gap_pct <= -15.0:
            comparison_note = f"글로벌 피어 평균({peer_avg_pbr:.2f}배) 대비 {gap_pct:+.1f}% 저평가"
        elif gap_pct >= 15.0:
            comparison_note = f"글로벌 피어 평균({peer_avg_pbr:.2f}배) 대비 {gap_pct:+.1f}% 프리미엄"
        else:
            comparison_note = f"글로벌 피어 평균({peer_avg_pbr:.2f}배) 유사 수준 ({gap_pct:+.1f}%)"
    else:
        comparison_note = f"글로벌 피어 평균 PBR {peer_avg_pbr:.2f}배 참고"

    return {
        "sector": sector,
        "kr_pbr": kr_pbr,
        "peer_avg_pbr": peer_avg_pbr,
        "comparison_note": comparison_note,
        "peers": peers,
    }


def evaluate_holding_principles(
    buy_price: float,
    quantity: int,
    stop_loss_price: float,
    stop_loss_pct: float,
    trailing_stop_pct: float,
    peak_price: float,
    current_price: float,
    valuation: Dict[str, Any],
    outlook: Dict[str, Any],
    stock_name: str = "",
    buy_reason: str = "",
    memo: str = "",
    ticker: str = "",
    market: str = "KOSPI",
) -> Dict[str, Any]:
    """Evaluate a portfolio holding and compute Recommended Stop-Loss & Trailing-Stop amounts."""
    effective_price = current_price if current_price > 0 else buy_price
    updated_peak = max(peak_price or buy_price, effective_price, buy_price)

    invested_amount = round(buy_price * quantity)
    valuation_amount = round(effective_price * quantity)
    diff_amount = valuation_amount - invested_amount
    profit_pct = round(((effective_price - buy_price) / buy_price) * 100.0, 2) if buy_price > 0 else 0.0

    # Recommended Stop-Loss (-10% standard rule) & Configured Stop-Loss amounts
    recommended_stop_loss_unit = round(buy_price * 0.90)
    recommended_stop_loss_total = round(recommended_stop_loss_unit * quantity)
    recommended_stop_loss_diff = recommended_stop_loss_total - invested_amount

    configured_stop_unit = round(stop_loss_price) if stop_loss_price > 0 else recommended_stop_loss_unit
    configured_stop_total = round(configured_stop_unit * quantity)
    stop_loss_buffer_pct = (
        round(((effective_price - configured_stop_unit) / effective_price) * 100.0, 2)
        if effective_price > 0
        else 0.0
    )

    peak_profit_pct = round(((updated_peak - buy_price) / buy_price) * 100.0, 2) if buy_price > 0 else 0.0
    drop_from_peak_pct = (
        round(((effective_price - updated_peak) / updated_peak) * 100.0, 2)
        if updated_peak > 0
        else 0.0
    )
    trailing_trigger_price = round(updated_peak * (1.0 + trailing_stop_pct / 100.0))
    trailing_trigger_total = round(trailing_trigger_price * quantity)

    pbr = valuation.get("pbr")
    roe = valuation.get("roe")
    is_etf = valuation.get("is_etf", False)

    # 1. Mechanical Stop-Loss Check
    if effective_price <= configured_stop_unit or profit_pct <= stop_loss_pct:
        signal = {
            "code": "STOP_LOSS_TRIGGER",
            "action": "기계적 손절매 권고",
            "badge_style": "critical_sell",
            "principle_quote": "핵심 원칙 1: 치명적 손실을 피해야 다음 기회가 옵니다. 손실은 짧게 끊어내세요.",
            "detail": (
                f"현재가({effective_price:,.0f}원)가 손절 기준가({configured_stop_unit:,.0f}원, {profit_pct:+.2f}%)에 "
                "도달했습니다. 감정을 배제하고 기계적으로 손실을 확정하세요."
            ),
        }
    # 2. Approaching Stop-Loss & No Blind Averaging Down
    elif stop_loss_pct < profit_pct <= -5.0:
        signal = {
            "code": "STOP_LOSS_WARNING",
            "action": "손절선 접근 · 물타기 금지",
            "badge_style": "warning",
            "principle_quote": "핵심 원칙 2: 예측이 빗나갔을 때 근거 없는 물타기는 계좌를 위험에 빠뜨립니다.",
            "detail": (
                f"손절 기준선({configured_stop_unit:,.0f}원)까지 1주당 {effective_price - configured_stop_unit:,.0f}원 남았습니다. "
                "실적 턴어라운드 등 명확한 근거 없이 평단가를 낮추기 위한 추가 매수를 자제하세요."
            ),
        }
    # 3. Trailing Stop Take-Profit
    elif peak_profit_pct >= 10.0 and drop_from_peak_pct <= trailing_stop_pct and profit_pct > 0:
        signal = {
            "code": "TRAILING_STOP_PROFIT",
            "action": "추적 익절 신호 (어깨 매도)",
            "badge_style": "take_profit",
            "principle_quote": "핵심 원칙 3: 오르는 주식은 추세를 타되, 고점을 찍고 꺾이는 어깨에서 분할 익절하라.",
            "detail": (
                f"매수 후 최고가({updated_peak:,.0f}원, +{peak_profit_pct:.1f}%) 대비 {drop_from_peak_pct:.1f}% 하락하여 "
                f"추적익절선({trailing_trigger_price:,.0f}원)에 도달했습니다. 이익 실현(분할 매도) 적기입니다."
            ),
        }
    # 4. Value Trap Warning (Low PBR but poor ROE < 5%)
    elif (not is_etf) and (pbr is not None and pbr < 1.0) and (roe is not None and roe < 5.0):
        signal = {
            "code": "VALUE_TRAP_CAUTION",
            "action": "저PBR 밸류트랩 점검",
            "badge_style": "caution",
            "principle_quote": "밸류에이션 원칙: PBR = PER × ROE. ROE가 낮은 만년 저PBR 함정을 경계하라.",
            "detail": (
                f"PBR {pbr:.2f}배로 자산 대비 저평가처럼 보이나 ROE가 {roe:.1f}%로 낮습니다. "
                "수익성 개선 또는 주주환원(자사주 소각·배당)이 동반되는지 점검하세요."
            ),
        }
    # 5. Strong Winner Trend Riding
    elif profit_pct >= 8.0 and outlook.get("direction") == "상승":
        signal = {
            "code": "TREND_HOLD_WINNER",
            "action": "주도주 추세 홀딩 (이익 극대화)",
            "badge_style": "winner_hold",
            "principle_quote": "수익 극대화 원칙: 수익이 날 때 조급하게 팔지 말고 고점 대비 -5% 꺾일 때까지 길게 가져가라.",
            "detail": (
                f"수익률 {profit_pct:+.2f}% 구간에서 시황도 호조입니다. 목표가를 미리 제한하지 말고 "
                f"추적익절선({trailing_trigger_price:,.0f}원) 위에서는 추세를 끝까지 누리세요."
            ),
        }
    else:
        signal = {
            "code": "NORMAL_HOLD",
            "action": "원칙 준수 보유 (분할 대응)",
            "badge_style": "normal_hold",
            "principle_quote": "대응 원칙: 예측은 매수할 때 한 번만 하고, 이후에는 사전 설정한 원칙대로 대응한다.",
            "detail": (
                f"손절선({configured_stop_unit:,.0f}원) 위에서 안정적으로 유지 중입니다. "
                f"추적익절 기준가는 {trailing_trigger_price:,.0f}원입니다."
            ),
        }

    # Evaluate 6 Core Investment Principles (1 ~ 6) per holding
    reason_txt = (buy_reason or "").strip()
    memo_txt = (memo or "").strip()
    name_txt = (stock_name or "").strip()

    # Principle 1: 치명적 손실 회피와 5종목 이내 집중 (과도한 레버리지 및 -20% 이상 치명적 손실 회피)
    p1_passed = ("레버리지" not in name_txt) and (profit_pct > -20.0)
    p1_reason = (
        "치명적 손실(-20% 초과) 및 과도한 레버리지 회피 준수"
        if p1_passed
        else "치명적 손실 구간(-20% 이하) 또는 레버리지 종목 주의"
    )

    # Principle 2: 주가가 아닌 기업 가치를 사라 (PBR = PER × ROE, 밸류트랩 회피)
    is_val_trap = (not is_etf) and (pbr is not None and pbr < 1.0) and (roe is not None and roe < 5.0)
    is_neg_roe = (not is_etf) and (roe is not None and roe < 0.0)
    p2_passed = (not is_val_trap) and (not is_neg_roe)
    p2_reason = (
        "PBR·ROE 가치 기준 부합 (저수익 밸류트랩 아님)"
        if p2_passed
        else "ROE 부진 또는 만년 저PBR 밸류트랩 점검 필요"
    )

    # Principle 3: 예측은 매수할 때 한 번, 무작정 물타기 금지 (매수 이유 기록 & 물타기 금지)
    has_multagi = ("물타기" in reason_txt) or ("물타기" in memo_txt)
    p3_passed = bool(reason_txt) and (not has_multagi)
    p3_reason = (
        "매수 이유 기록 완료 및 무작정 물타기 금지 준수"
        if p3_passed
        else ("무작정 물타기 주의" if has_multagi else "매매일지에 구체적 매수 이유를 기록해 주세요")
    )

    # Principle 4: 기계적 손절매 (-10% 손절단가 준수 & 비자발적 장기투자 금지)
    p4_passed = (effective_price > configured_stop_unit) and (profit_pct > stop_loss_pct)
    p4_reason = (
        f"손절단가({configured_stop_unit:,.0f}원) 위에서 안정 유지 중"
        if p4_passed
        else f"손절단가({configured_stop_unit:,.0f}원) 하회 — 비자발적 장기투자 방치 주의"
    )

    # Principle 5: 추세 홀딩과 어깨 분할 익절 (고점 대비 -5% 추적 매도)
    p5_passed = (signal["code"] != "TRAILING_STOP_PROFIT") and (profit_pct > stop_loss_pct)
    p5_reason = (
        f"추세 홀딩 및 추적익절 기준({trailing_trigger_price:,.0f}원) 준수"
        if p5_passed
        else "고점 대비 하락 추적익절 신호 또는 추세 이탈 점검"
    )

    # Principle 6: 약한 종목 우선 축소 리밸런싱 & 매매일지 복기
    p6_passed = (profit_pct >= 0.0) or (bool(reason_txt) and bool(memo_txt))
    p6_reason = (
        "수익 우위 주도주 유지 또는 매매일지 복기 기록 완료"
        if p6_passed
        else "손실 약세 종목(리밸런싱 점검 대상) · 복기 메모 기록 필요"
    )

    principle_checks = [
        {"num": 1, "title": "치명적 손실 회피·집중", "passed": p1_passed, "reason": p1_reason},
        {"num": 2, "title": "PBR×ROE 가치 분석", "passed": p2_passed, "reason": p2_reason},
        {"num": 3, "title": "매수이유 기록·물타기 금지", "passed": p3_passed, "reason": p3_reason},
        {"num": 4, "title": "-10% 기계적 손절 준수", "passed": p4_passed, "reason": p4_reason},
        {"num": 5, "title": "추세 홀딩·어깨 익절", "passed": p5_passed, "reason": p5_reason},
        {"num": 6, "title": "강한종목 유지·일지 복기", "passed": p6_passed, "reason": p6_reason},
    ]

    # 5-Tile Timing Spectrum Stage & Straddling Gradient Calculation
    # Stages: 0=즉시손절, 1=손절주의, 2=원칙보유, 3=추세홀딩, 4=어깨익절
    stage_defs = [
        {"idx": 0, "title": "🚨 즉시손절", "sub": "(-10% 이하)", "solid_bg": "#e11d48", "soft_bg": "#ffe4e6", "border": "#f43f5e", "text": "#881337"},
        {"idx": 1, "title": "⚠️ 손절주의", "sub": "(경계 구간)", "solid_bg": "#d97706", "soft_bg": "#fef3c7", "border": "#f59e0b", "text": "#92400e"},
        {"idx": 2, "title": "🟢 원칙보유", "sub": "(정상 구간)", "solid_bg": "#059669", "soft_bg": "#d1fae5", "border": "#10b981", "text": "#065f46"},
        {"idx": 3, "title": "🔥 추세홀딩", "sub": "(주도주 상승)", "solid_bg": "#7c3aed", "soft_bg": "#ede9fe", "border": "#8b5cf6", "text": "#4c1d95"},
        {"idx": 4, "title": "💰 어깨익절", "sub": "(고점 -5%↓)", "solid_bg": "#2563eb", "soft_bg": "#dbeafe", "border": "#3b82f6", "text": "#1e40af"},
    ]

    if effective_price <= configured_stop_unit or profit_pct <= stop_loss_pct:
        if profit_pct >= stop_loss_pct - 1.5:
            active_stages = [0, 1]
        else:
            active_stages = [0]
    elif stop_loss_pct < profit_pct <= -5.0:
        if profit_pct <= stop_loss_pct + 2.5 or stop_loss_buffer_pct <= 2.5:
            active_stages = [0, 1]
        elif profit_pct >= -6.5:
            active_stages = [1, 2]
        else:
            active_stages = [1]
    elif signal["code"] == "TRAILING_STOP_PROFIT":
        if profit_pct >= 8.0:
            active_stages = [3, 4]
        else:
            active_stages = [4]
    elif signal["code"] == "VALUE_TRAP_CAUTION":
        active_stages = [1, 2]
    elif profit_pct >= 8.0:
        if drop_from_peak_pct <= -2.0:
            active_stages = [3, 4]
        elif profit_pct < 12.0 or outlook.get("direction") != "상승":
            active_stages = [2, 3]
        else:
            active_stages = [3]
    else:
        if -5.0 < profit_pct <= -2.5:
            active_stages = [1, 2]
        elif 4.0 <= profit_pct < 8.0:
            active_stages = [2, 3]
        else:
            active_stages = [2]

    is_straddling = len(active_stages) == 2
    if is_straddling:
        s_a = stage_defs[active_stages[0]]
        s_b = stage_defs[active_stages[1]]
        container_bg = f"linear-gradient(135deg, {s_a['soft_bg']} 0%, {s_b['soft_bg']} 100%)"
        container_border = s_b["border"]
        active_tile_bg = f"linear-gradient(135deg, {s_a['solid_bg']} 0%, {s_b['solid_bg']} 100%)"
        stage_summary_label = f"{s_a['title']} ↔ {s_b['title']} (두 구간 걸침 · 그라데이션)"
    else:
        s_only = stage_defs[active_stages[0]]
        container_bg = f"linear-gradient(135deg, {s_only['soft_bg']} 0%, #ffffff 100%)"
        container_border = s_only["border"]
        active_tile_bg = f"linear-gradient(135deg, {s_only['solid_bg']} 0%, {s_only['border']} 100%)"
        stage_summary_label = f"{s_only['title']} 구간"

    timing_spectrum = {
        "active_stages": active_stages,
        "is_straddling": is_straddling,
        "stage_summary_label": stage_summary_label,
        "container_bg": container_bg,
        "container_border": container_border,
        "active_tile_bg": active_tile_bg,
        "stages": stage_defs,
    }

    global_peer_pbr = get_global_peer_pbr_reference(
        ticker=ticker,
        stock_name=stock_name,
        market=market,
        kr_pbr=pbr,
        is_etf=is_etf,
    )

    return {
        "current_price": effective_price,
        "updated_peak_price": updated_peak,
        "invested_amount": invested_amount,
        "valuation_amount": valuation_amount,
        "diff_amount": diff_amount,
        "profit_pct": profit_pct,
        "recommended_stop_loss_unit": recommended_stop_loss_unit,
        "recommended_stop_loss_total": recommended_stop_loss_total,
        "recommended_stop_loss_diff": recommended_stop_loss_diff,
        "configured_stop_loss_unit": configured_stop_unit,
        "configured_stop_loss_total": configured_stop_total,
        "stop_loss_buffer_pct": stop_loss_buffer_pct,
        "peak_profit_pct": peak_profit_pct,
        "drop_from_peak_pct": drop_from_peak_pct,
        "trailing_trigger_price": trailing_trigger_price,
        "trailing_trigger_total": trailing_trigger_total,
        "signal": signal,
        "timing_spectrum": timing_spectrum,
        "global_peer_pbr": global_peer_pbr,
        "principle_checks": principle_checks,
        "passed_principles_count": sum(1 for c in principle_checks if c["passed"]),
    }


def evaluate_watchlist_buy_timing(
    target_buy_price: float,
    quote: Dict[str, Any],
    valuation: Dict[str, Any],
    outlook: Dict[str, Any],
) -> Dict[str, Any]:
    """Synthesize multiple signals to compute Watchlist Buy Timing Score (0~100) and background CSS gradient."""
    current_price = quote.get("current_price") or 0.0
    change_pct = quote.get("change_pct") or 0.0
    pbr = valuation.get("pbr")
    roe = valuation.get("roe")
    per = valuation.get("per")
    is_etf = valuation.get("is_etf", False)
    high_52w = valuation.get("high_52w")
    low_52w = valuation.get("low_52w")

    if is_etf:
        val_score = 28.0
        val_note = "시장 대표 ETF (분할·적립식 매수 적합)"
    elif pbr is not None and roe is not None:
        if roe >= 12.0 and pbr <= 1.5:
            val_score = 35.0
            val_note = f"최적 저평가 우량주 (ROE {roe:.1f}% · PBR {pbr:.2f}배)"
        elif roe >= 10.0 and pbr <= 2.8:
            val_score = 30.0
            val_note = f"고수익 주도주 (ROE {roe:.1f}% · PBR {pbr:.2f}배)"
        elif roe >= 7.0 and pbr <= 1.2:
            val_score = 26.0
            val_note = f"자산가치 저평가 양호 (ROE {roe:.1f}% · PBR {pbr:.2f}배)"
        elif pbr < 1.0 and roe < 5.0:
            val_score = 9.0
            val_note = f"만년 저PBR 가치함정 주의 (PBR {pbr:.2f}배이나 ROE {roe:.1f}% 부진)"
        else:
            val_score = 19.0
            val_note = f"밸류에이션 중립 (ROE {roe:.1f}% · PBR {pbr:.2f}배)"
    else:
        val_score = 20.0
        val_note = f"PER {per or '-'}배 / PBR {pbr or '-'}배"

    price_score = 15.0
    price_note = "현재가 흐름 관찰 구간"
    if target_buy_price and target_buy_price > 0 and current_price > 0:
        gap_pct = ((current_price - target_buy_price) / target_buy_price) * 100.0
        if gap_pct <= 0:
            price_score = 25.0
            price_note = f"희망 매수가({target_buy_price:,.0f}원) 이하 도달 ({gap_pct:+.1f}%)"
        elif gap_pct <= 3.5:
            price_score = 22.0
            price_note = f"희망 매수가({target_buy_price:,.0f}원) 근접 ({gap_pct:+.1f}%)"
        elif gap_pct <= 8.0:
            price_score = 16.0
            price_note = f"희망 매수가 대비 {gap_pct:+.1f}% 상회 (분할 접근)"
        else:
            price_score = 9.0
            price_note = f"희망 매수가 대비 {gap_pct:+.1f}% 높음 (추격매수 주의)"
    elif high_52w and low_52w and high_52w > low_52w and current_price > 0:
        pos_52w = (current_price - low_52w) / (high_52w - low_52w)
        if 0.12 <= pos_52w <= 0.48:
            price_score = 23.0
            price_note = f"52주 바닥 확인 후 무릎 구간 (위치 {pos_52w*100:.0f}%)"
        elif pos_52w < 0.12:
            price_score = 14.0
            price_note = f"52주 신저가 부근 ({pos_52w*100:.0f}%) — 바닥 지지 확인 필요"
        else:
            price_score = 16.0
            price_note = f"52주 가격 위치 {pos_52w*100:.0f}%"

    direction = outlook.get("direction", "보합")
    conf = outlook.get("confidence_pct", 50.0)
    if direction == "상승":
        news_score = min(25.0, round(15.0 + (conf - 50.0) * 0.22, 1))
        news_note = f"시황·뉴스 호조 (상승 확신 {conf:.0f}%)"
    elif direction == "하락":
        news_score = max(4.0, round(12.0 - (conf - 50.0) * 0.18, 1))
        news_note = f"단기 악재·조정 뉴스 우세 (하락 주의 {conf:.0f}%)"
    else:
        news_score = 14.0
        news_note = "시황 뉴스 중립·보합"

    if -1.5 <= change_pct <= 3.0:
        trend_score = 13.5
        trend_note = f"과열 없는 안정적 수급 ({change_pct:+.2f}%)"
    elif change_pct > 6.0:
        trend_score = 8.0
        trend_note = f"단기 급등({change_pct:+.2f}%)으로 추격매수(FOMO) 주의"
    elif change_pct < -4.0:
        trend_score = 7.5
        trend_note = f"당일 낙폭 확대({change_pct:+.2f}%) — 진정 확인 후 진입"
    else:
        trend_score = 11.5
        trend_note = f"당일 등락 {change_pct:+.2f}%"

    total_score = round(min(99.0, max(5.0, val_score + price_score + news_score + trend_score)), 1)
    bg_grad = compute_buy_timing_bg_gradient(total_score)

    return {
        "buy_timing_score": total_score,
        "status_label": bg_grad["status_label"],
        "card_bg_gradient": bg_grad["card_bg_gradient"],
        "border_color": bg_grad["border_color"],
        "badge_bg_gradient": bg_grad["badge_bg_gradient"],
        "factors": {
            "valuation": {"score": val_score, "max": 35, "note": val_note},
            "price_position": {"score": price_score, "max": 25, "note": price_note},
            "news_sentiment": {"score": news_score, "max": 25, "note": news_note},
            "market_trend": {"score": trend_score, "max": 15, "note": trend_note},
        },
        "synthesis_summary": f"{val_note} · {price_note} · {news_note}",
    }


def compute_portfolio_compliance(holdings_evaluated: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Calculate overall investment principle compliance score (0~100)."""
    if not holdings_evaluated:
        return {
            "score": 100,
            "grade": "A+",
            "concentration_ok": True,
            "weakest_holding": None,
            "coaching_messages": [
                "보유 종목을 등록하고 매수 이유와 손절 예정가를 기록해 보세요."
            ],
        }

    score = 100
    messages: List[str] = []
    count = len(holdings_evaluated)

    concentration_ok = count <= 5
    if not concentration_ok:
        score -= min(20, (count - 5) * 5)
        messages.append(
            f"현재 보유 종목이 {count}개입니다. 리스크 집중 관리를 위해 5개 이내로 압축을 권장합니다."
        )
    else:
        messages.append(f"보유 종목 수({count}개)가 '5종목 이내 집중 투자' 원칙에 부합합니다.")

    stop_breaches = [
        h["name"]
        for h in holdings_evaluated
        if h["evaluation"]["signal"]["code"] == "STOP_LOSS_TRIGGER"
    ]
    if stop_breaches:
        score -= 25 * len(stop_breaches)
        messages.append(
            f"⚠️ 손절 기준선 이탈 종목({', '.join(stop_breaches)})이 있습니다! 큰 손실 방지를 위해 기계적 손절 원칙을 실행하세요."
        )

    missing_reasons = [h["name"] for h in holdings_evaluated if not (h.get("buy_reason") or "").strip()]
    if missing_reasons:
        score -= min(15, 5 * len(missing_reasons))
        messages.append(
            f"매매일지 매수 이유가 비어 있는 종목({', '.join(missing_reasons)})이 있습니다. 왜 매수했는지 기록하세요."
        )

    sorted_by_return = sorted(holdings_evaluated, key=lambda x: x["evaluation"]["profit_pct"])
    weakest = sorted_by_return[0] if sorted_by_return else None
    weakest_info = None
    if weakest and len(holdings_evaluated) >= 2:
        weakest_info = {
            "ticker": weakest["ticker"],
            "name": weakest["name"],
            "profit_pct": weakest["evaluation"]["profit_pct"],
            "advice": (
                f"리밸런싱/현금 확보 1순위: '{weakest['name']}' ({weakest['evaluation']['profit_pct']:+.2f}%) — "
                "포트폴리오 조정 시 수익이 가장 덜 난 종목부터 점검하세요."
            ),
        }

    score = max(10, min(100, score))
    grade = "S" if score >= 95 else ("A" if score >= 85 else ("B" if score >= 70 else "C"))

    return {
        "score": score,
        "grade": grade,
        "concentration_ok": concentration_ok,
        "weakest_holding": weakest_info,
        "coaching_messages": messages,
    }


# ---------------------------------------------------------------------------
# 적정 매수 / 매도 가격 분석 (LLM + 규칙 기반 Fallback)
# ---------------------------------------------------------------------------

def _round_krx_tick(price: float) -> int:
    """Round price to a valid KRX tick size."""
    p = max(1.0, float(price))
    if p < 2000:
        tick = 1
    elif p < 5000:
        tick = 5
    elif p < 20000:
        tick = 10
    elif p < 50000:
        tick = 50
    elif p < 200000:
        tick = 100
    elif p < 500000:
        tick = 500
    else:
        tick = 1000
    return int(round(p / tick) * tick)


def _rule_based_price_strategy(
    holding: Dict[str, Any],
    cur: float,
    valuation: Dict[str, Any],
    volume_profile: Dict[str, Any],
    market_indices: Dict[str, Any],
) -> Dict[str, Any]:
    buy_price = float(holding.get("buy_price") or cur)
    stop_pct = float(holding.get("stop_loss_pct") or -10.0)
    stop_price = float(holding.get("stop_loss_price") or 0.0) or buy_price * (1 + stop_pct / 100.0)
    peak = max(float(holding.get("peak_price") or 0.0), cur, buy_price)
    trail_pct = float(holding.get("trailing_stop_pct") or -5.0)

    sup = volume_profile.get("support_zone") or {}
    res = volume_profile.get("next_resistance_zone") or volume_profile.get("resistance_zone") or {}
    ma20 = float(volume_profile.get("ma20") or cur)
    ma60 = float(volume_profile.get("ma60") or cur)
    blue_sky = bool(volume_profile.get("is_blue_sky"))

    sup_min = float(sup.get("price_min") or cur * 0.93)
    sup_max = float(sup.get("price_max") or cur * 0.97)
    if sup_max >= cur:
        sup_max = min(cur * 0.985, ma20 if ma20 < cur else cur * 0.97)
        sup_min = min(sup_min, sup_max * 0.96)
    buy_low = _round_krx_tick(max(sup_min, stop_price * 1.02))
    buy_high = _round_krx_tick(max(buy_low, min(sup_max, cur * 0.99)))

    if blue_sky or not res or float(res.get("price_min") or 0) <= cur:
        sell_low = _round_krx_tick(cur * 1.08)
        sell_high = _round_krx_tick(cur * 1.15)
    else:
        sell_low = _round_krx_tick(max(cur * 1.01, float(res.get("price_min"))))
        sell_high = _round_krx_tick(max(sell_low, float(res.get("price_max") or sell_low * 1.04)))

    trailing_stop = _round_krx_tick(peak * (1 + trail_pct / 100.0))
    kosdaq = float((market_indices.get("KOSDAQ") or {}).get("change_pct") or 0.0)
    kospi = float((market_indices.get("KOSPI") or {}).get("change_pct") or 0.0)
    mkt_tone = "강세" if (kosdaq + kospi) / 2 > 0.7 else ("약세" if (kosdaq + kospi) / 2 < -0.7 else "중립")
    pbr = valuation.get("pbr")

    profit_pct = (cur - buy_price) / buy_price * 100.0 if buy_price > 0 else 0.0
    if cur <= stop_price:
        action = "원칙 손절 우선 (추가 매수 금지)"
    elif profit_pct >= 15 and cur < trailing_stop * 1.01:
        action = "어깨 익절 구간 · 분할 매도 고려"
    elif mkt_tone == "약세":
        action = "관망 우선 · 지지 매물대 확인 후 분할 접근"
    else:
        action = "보유 유지 · 지지 구간 분할 매수 / 저항 구간 분할 매도"

    return {
        "action": action,
        "buy_zone": {"low": buy_low, "high": buy_high},
        "sell_zone": {"low": sell_low, "high": sell_high},
        "stop_loss": _round_krx_tick(stop_price),
        "trailing_stop": trailing_stop,
        "market_tone": mkt_tone,
        "rationale": [
            f"시장: KOSPI {kospi:+.2f}% / KOSDAQ {kosdaq:+.2f}% → {mkt_tone} 흐름",
            f"하단 지지 매물대 {int(sup_min):,}~{int(sup_max):,}원 · 20일선 {int(ma20):,}원 · 60일선 {int(ma60):,}원 근처를 매수 후보로 설정",
            (
                "현재가가 최근 차트 최고 구간(매물 공백)에 있어 상단 매물대가 없으므로 +8~15% 목표 구간을 분할 매도 후보로 설정"
                if blue_sky
                else f"상단 저항 매물대 {sell_low:,}~{sell_high:,}원 구간을 분할 매도 후보로 설정"
            ),
            f"원칙 손절선 {int(stop_price):,}원 · 고점 대비 {trail_pct:.0f}% 추적 익절선 {trailing_stop:,}원",
            f"PBR {pbr}배" if pbr else "PBR 정보 없음 (ETF 또는 데이터 미제공)",
        ],
    }


def build_price_strategy(
    holding: Dict[str, Any],
    quote: Dict[str, Any],
    valuation: Dict[str, Any],
    news: List[Dict[str, str]],
    volume_profile: Dict[str, Any],
    market_indices: Dict[str, Any],
    llm_model: str = "gemini-3.8-flash",
) -> Dict[str, Any]:
    """Combine market/volume-profile/news context and ask the LLM for 적정 매수/매도 가격. Falls back to rules."""
    import json as _json
    import re as _re

    cur = float(quote.get("current_price") or holding.get("buy_price") or 0.0)
    rule = _rule_based_price_strategy(holding, cur, valuation, volume_profile, market_indices)

    context = {
        "종목": f"{holding.get('name')}({holding.get('ticker')})",
        "현재가": cur,
        "당일등락률": quote.get("change_pct"),
        "매수평단가": holding.get("buy_price"),
        "보유수량": holding.get("quantity"),
        "원칙손절가": rule["stop_loss"],
        "추적익절가": rule["trailing_stop"],
        "PBR": valuation.get("pbr"),
        "PER": valuation.get("per"),
        "ROE": valuation.get("roe"),
        "52주최고": valuation.get("high_52w"),
        "52주최저": valuation.get("low_52w"),
        "20일평균가": volume_profile.get("ma20"),
        "60일평균가": volume_profile.get("ma60"),
        "지지매물대": volume_profile.get("support_zone"),
        "다음저항매물대": volume_profile.get("next_resistance_zone") or volume_profile.get("resistance_zone"),
        "상단매물비중": volume_profile.get("overhead_supply_pct"),
        "매물공백(신고가권)": volume_profile.get("is_blue_sky"),
        "돌파가능성": volume_profile.get("breakout_probability_pct"),
        "시장지수": {k: {"price": v.get("price"), "change_pct": v.get("change_pct")} for k, v in (market_indices or {}).items()},
        "최근뉴스": [n.get("title") for n in (news or [])[:5]],
        "매수이유": holding.get("buy_reason"),
    }

    result: Dict[str, Any] = {
        "source": "rule",
        "llm_model": llm_model,
        "current_price": cur,
        **rule,
        "summary": f"{rule['action']} — 매수 {rule['buy_zone']['low']:,}~{rule['buy_zone']['high']:,}원 / 매도 {rule['sell_zone']['low']:,}~{rule['sell_zone']['high']:,}원",
    }

    try:
        from google import genai  # type: ignore

        client = genai.Client(vertexai=True, project=GCP_PROJECT_ID, location="global")
        prompt = (
            "당신은 한국 주식 리스크 관리 중심의 애널리스트입니다. 아래 데이터(JSON)를 종합하여 "
            "이 종목을 지금 추가 매수한다면 적정 매수 가격대, 매도(익절)한다면 적정 매도 가격대를 분석해 주세요. "
            "원칙: 손실 -10% 기계적 손절, 물타기 금지, 추세 홀딩 후 고점 대비 하락 시 분할 익절, 매물대(지지/저항) 고려.\n"
            f"데이터: {_json.dumps(context, ensure_ascii=False, default=str)}\n"
            "반드시 아래 JSON 형식으로만 답하세요 (가격은 원 단위 정수):\n"
            '{"action": "한 줄 행동 제안", "buy_zone": {"low": 0, "high": 0}, "sell_zone": {"low": 0, "high": 0}, '
            '"stop_loss": 0, "market_tone": "강세|중립|약세", "rationale": ["근거1", "근거2", "근거3"], "summary": "2~3문장 종합 의견"}'
        )
        resp = client.models.generate_content(model=llm_model, contents=prompt)
        txt = (resp.text or "").strip() if resp else ""
        m = _re.search(r"\{.*\}", txt, _re.S)
        if m:
            data = _json.loads(m.group(0))
            bz = data.get("buy_zone") or {}
            sz = data.get("sell_zone") or {}
            if bz.get("low") and sz.get("low"):
                result.update(
                    {
                        "source": "llm",
                        "action": str(data.get("action") or rule["action"]),
                        "buy_zone": {"low": _round_krx_tick(bz["low"]), "high": _round_krx_tick(bz.get("high") or bz["low"])},
                        "sell_zone": {"low": _round_krx_tick(sz["low"]), "high": _round_krx_tick(sz.get("high") or sz["low"])},
                        "stop_loss": _round_krx_tick(data.get("stop_loss") or rule["stop_loss"]),
                        "market_tone": str(data.get("market_tone") or rule["market_tone"]),
                        "rationale": [str(x) for x in (data.get("rationale") or rule["rationale"])][:6],
                        "summary": str(data.get("summary") or result["summary"]),
                    }
                )
    except Exception as exc:  # noqa: BLE001
        result["llm_error"] = f"LLM 호출 실패로 규칙 기반 분석 결과를 표시합니다 ({type(exc).__name__})"

    return result
