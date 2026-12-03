"""Automated Verification Suite for Korean Stock Management Dashboard."""

from __future__ import annotations

import json
import pytest
from fastapi.testclient import TestClient

from app.database import init_db
from app.main import app, get_current_pin_from_db
from app.principles_engine import (
    compute_buy_timing_bg_gradient,
    compute_outlook_gradient,
    evaluate_holding_principles,
    evaluate_watchlist_buy_timing,
)
from app.stock_catalog import get_chosung


@pytest.fixture(scope="module", autouse=True)
def setup_database():
    init_db()


client = TestClient(app)


def get_auth_headers():
    return {"X-Dashboard-Pin": get_current_pin_from_db()}

FORBIDDEN_TERMS = [
    "12시에 만나요",
    "이광수",
    "박시동",
    "김광수",
    "이재동",
    "김재동",
    "겸손은힘들다",
    "겸손은 힘들다",
    "밥친구",
    "youtube.com/playlist",
]


def test_chosung_extraction():
    assert get_chosung("삼성전자") == "ㅅㅅㅈㅈ"
    assert get_chosung("SK하이닉스") == "SKㅎㅇㄴㅅ"
    assert get_chosung("현대차") == "ㅎㄷㅊ"


def test_confidence_outlook_gradient():
    bull_high = compute_outlook_gradient("상승", 92.0)
    bull_low = compute_outlook_gradient("상승", 45.0)
    bear_high = compute_outlook_gradient("하락", 88.0)

    assert "linear-gradient" in bull_high["badge_bg_gradient"]
    assert bull_high["badge_bg_gradient"] != bull_low["badge_bg_gradient"]
    assert "linear-gradient" in bear_high["badge_bg_gradient"]
    assert bull_high["badge_bg_gradient"] != bear_high["badge_bg_gradient"]


def test_holding_stop_loss_recommended_amount_and_trailing_stop():
    # 1. Mechanical Stop-Loss (-10% rule) + Recommended Stop-Loss Amounts
    res_stop = evaluate_holding_principles(
        buy_price=100000,
        quantity=10,
        stop_loss_price=90000,
        stop_loss_pct=-10.0,
        trailing_stop_pct=-5.0,
        peak_price=102000,
        current_price=89500,
        valuation={"pbr": 1.2, "roe": 12.0, "is_etf": False},
        outlook={"direction": "하락", "confidence_pct": 80.0},
    )
    assert res_stop["signal"]["code"] == "STOP_LOSS_TRIGGER"
    assert res_stop["diff_amount"] == -105000
    assert res_stop["profit_pct"] == -10.5
    assert res_stop["recommended_stop_loss_unit"] == 90000.0
    assert res_stop["recommended_stop_loss_total"] == 900000.0

    # 2. Trailing Stop Take-Profit (peaked at +20%, dropped -6.67% from peak -> 어깨 분할 익절)
    res_trail = evaluate_holding_principles(
        buy_price=100000,
        quantity=10,
        stop_loss_price=90000,
        stop_loss_pct=-10.0,
        trailing_stop_pct=-5.0,
        peak_price=120000,
        current_price=112000,
        valuation={"pbr": 1.1, "roe": 15.0, "is_etf": False},
        outlook={"direction": "보합", "confidence_pct": 55.0},
    )
    assert res_trail["signal"]["code"] == "TRAILING_STOP_PROFIT"
    assert res_trail["profit_pct"] == 12.0

    # 3. Low-PBR + Low-ROE Value Trap Caution
    res_trap = evaluate_holding_principles(
        buy_price=50000,
        quantity=10,
        stop_loss_price=45000,
        stop_loss_pct=-10.0,
        trailing_stop_pct=-5.0,
        peak_price=51000,
        current_price=50500,
        valuation={"pbr": 0.45, "roe": 2.1, "is_etf": False},
        outlook={"direction": "보합", "confidence_pct": 50.0},
    )
    assert res_trap["signal"]["code"] == "VALUE_TRAP_CAUTION"


def test_watchlist_buy_timing_and_bg_gradient():
    strong_buy = evaluate_watchlist_buy_timing(
        target_buy_price=250000,
        quote={"current_price": 240000, "change_pct": 1.2},
        valuation={"pbr": 0.65, "roe": 13.5, "per": 5.0, "is_etf": False},
        outlook={"direction": "상승", "confidence_pct": 88.0},
    )
    weak_buy = evaluate_watchlist_buy_timing(
        target_buy_price=100000,
        quote={"current_price": 130000, "change_pct": -5.5},
        valuation={"pbr": 0.5, "roe": 1.8, "per": 30.0, "is_etf": False},
        outlook={"direction": "하락", "confidence_pct": 85.0},
    )
    assert strong_buy["buy_timing_score"] >= 80.0
    assert weak_buy["buy_timing_score"] < 50.0
    assert "linear-gradient" in strong_buy["card_bg_gradient"]
    assert strong_buy["card_bg_gradient"] != weak_buy["card_bg_gradient"]


def test_pin_security_and_admin_pin_change():
    orig_pin = get_current_pin_from_db()
    # 1. Calling protected API without PIN must fail with 401
    r_unauth = client.get("/api/dashboard")
    assert r_unauth.status_code == 401

    # 2. Calling /api/auth/verify with wrong PIN must fail with 401
    r_bad = client.post("/api/auth/verify", json={"pin": "99999999"})
    assert r_bad.status_code == 401

    # 3. Calling /api/auth/verify with valid current PIN succeeds
    r_ok = client.post("/api/auth/verify", json={"pin": orig_pin})
    assert r_ok.status_code == 200
    assert r_ok.json()["status"] == "authenticated"

    # 4. Change PIN to temporary "567890" in Admin settings, verify, and restore to orig_pin
    r_change = client.put(
        "/api/settings/pin",
        headers={"X-Dashboard-Pin": orig_pin},
        json={"current_pin": orig_pin, "new_pin": "567890"},
    )
    assert r_change.status_code == 200

    # Old PIN now fails
    assert client.post("/api/auth/verify", json={"pin": orig_pin}).status_code == 401
    # New PIN succeeds
    assert client.post("/api/auth/verify", json={"pin": "567890"}).status_code == 200

    # Restore PIN to orig_pin
    r_restore = client.put(
        "/api/settings/pin",
        headers={"X-Dashboard-Pin": "567890"},
        json={"current_pin": "567890", "new_pin": orig_pin},
    )
    assert r_restore.status_code == 200


def test_llm_version_admin_and_email_alert_settings():
    auth_headers = get_auth_headers()
    r = client.get("/api/settings", headers=auth_headers)
    assert r.status_code == 200
    data = r.json()
    assert data["gcp_project_id"] == "min-demo-project-512802"
    assert data["llm_model"] == "gemini-3.8-flash"
    assert "active_pin" not in data
    assert "Firestore" in data["rdb_engine"]

    # Add a new custom LLM version in Admin screen
    r_add = client.post(
        "/api/settings/models",
        headers=auth_headers,
        json={
            "id": "gemini-3.9-flash-preview",
            "label": "Gemini 3.9 Flash Preview",
            "description": "관리 화면 추가 모델",
            "set_active": True,
        },
    )
    assert r_add.status_code == 200
    assert r_add.json()["active_model"] == "gemini-3.9-flash-preview"

    # Switch back to gemini-3.8-flash and test auto_refresh_minutes (1, 3, 5, 10, 0) via PUT /api/settings
    for interval in [1, 3, 5, 10, 0]:
        r_interval = client.put(
            "/api/settings",
            headers=auth_headers,
            json={"auto_refresh_minutes": interval},
        )
        assert r_interval.status_code == 200
        assert r_interval.json()["auto_refresh_minutes"] == interval

    r_put = client.put(
        "/api/settings",
        headers=auth_headers,
        json={"llm_model": "gemini-3.8-flash", "auto_refresh_minutes": 0, "recipient_email": "minsoojun@google.com"},
    )
    assert r_put.status_code == 200
    assert r_put.json()["llm_model"] == "gemini-3.8-flash"
    assert r_put.json()["auto_refresh_minutes"] == 0

    # Test email alert trigger
    r_mail = client.post(
        "/api/settings/test-email?recipient_email=minsoojun@google.com",
        headers=auth_headers,
    )
    assert r_mail.status_code == 200
    assert r_mail.json()["alert"]["recipient_email"] == "minsoojun@google.com"

    # Clean up test alert log
    from app.database import AlertLog, SessionLocal
    with SessionLocal() as db:
        db.query(AlertLog).delete()
        db.commit()


def test_unified_holding_journal_and_dashboard_no_forbidden_names():
    auth_headers = get_auth_headers()
    # 1. Create a holding and verify TradeJournal is automatically created at the same time
    r_h = client.post(
        "/api/holdings",
        headers=auth_headers,
        json={
            "ticker": "005490",
            "name": "POSCO홀딩스",
            "market": "KOSPI",
            "buy_price": 295000,
            "quantity": 5,
            "stop_loss_pct": -10.0,
            "trailing_stop_pct": -5.0,
            "buy_reason": "PBR 0.5배 저평가 구간 분할 매수 및 매매일지 통합 기록",
            "trade_date": "2026-10-31",
        },
    )
    assert r_h.status_code == 200
    hid = r_h.json()["id"]
    jid = r_h.json()["journal_id"]
    assert jid is not None

    # 2. Fetch unified dashboard
    r_dash = client.get("/api/dashboard", headers=auth_headers)
    assert r_dash.status_code == 200
    dash = r_dash.json()
    assert dash["gcp_project_id"] == "min-demo-project-512802"
    assert dash["active_llm_model"] == "gemini-3.8-flash"
    assert dash["portfolio_summary"]["total_recommended_stop_loss"] > 0
    assert len(dash["holdings"]) >= 1
    assert len(dash["journal_entries"]) >= 1
    for h in dash["holdings"]:
        assert "recommended_stop_loss_unit" in h["evaluation"]
        assert "recommended_stop_loss_total" in h["evaluation"]
        assert "principle_checks" in h["evaluation"]
        assert [c["num"] for c in h["evaluation"]["principle_checks"]] == [1, 2, 3, 4, 5, 6]
        assert "timing_spectrum" in h["evaluation"]
        ts = h["evaluation"]["timing_spectrum"]
        assert "active_stages" in ts and len(ts["active_stages"]) in (1, 2)
        assert "active_tile_bg" in ts and "linear-gradient" in ts["active_tile_bg"]
        assert len(ts.get("stages", [])) == 5
        assert "global_peer_pbr" in h["evaluation"]
        gp = h["evaluation"]["global_peer_pbr"]
        assert [p["country"] for p in gp.get("peers", [])] == ["미국", "일본", "대만"]
        assert "reason_details" in h["outlook"] and len(h["outlook"]["reason_details"]) >= 3
        assert "memos" in h
        assert "volume_profile" in h
        assert "breakout_probability_pct" in h["volume_profile"]
        assert "is_blue_sky" in h["volume_profile"]
        assert "next_resistance_source" in h["volume_profile"]
        assert len(h["volume_profile"].get("zones_desc", [])) == 8

    # 3. Verify zero forbidden names or playlist links or PIN length hints exist in dashboard JSON or HTML
    dash_str = json.dumps(dash, ensure_ascii=False)
    html_str = client.get("/").text
    assert dash.get("auto_refresh_minutes") == 0
    assert "is_market_open" in dash
    assert "stop-loss-breached" in html_str
    assert "principle-circle" in html_str
    assert "const achievedChecks = pChecks.filter(c => c.passed);" in html_str
    assert "pChecksNumbersOnlyHtml" in html_str
    assert "현재가 · 추천 손절단가" in html_str
    assert "미국 · 일본 · 대만 유사 회사 PBR 참고 비교" in html_str
    assert "지금까지의 확정 손익" in html_str
    assert "timingSpectrumTilesHtml" in html_str
    assert '<div class="card-trade-actions-row"' not in html_str
    assert "switchMainTab" in html_str
    assert "뉴스 및 전망" in html_str
    assert "보유종목" in html_str
    assert "거래완료" in html_str
    assert "관심 종목" in html_str
    assert "통합 실전 매매일지" in html_str
    assert "kpi-total-realized-pnl" in html_str
    assert "main-tab-completed" in html_str
    assert "openTradeActionModal" in html_str
    assert "switchDetailModalTab" in html_str
    assert "detail-modal-tabs" in html_str
    assert "investment-principles-bottom-section" in html_str
    assert "매수가 · 보유수량" in html_str
    # 전체 수정사항: PIN 숫자 키패드 제거, 프로젝트 ID/전종목 자동갱신 헤더 제거, KOSDAQ 무드 스티커 로고
    assert "pin-keypad" not in html_str.split("</style>")[1]
    assert "appendPinDigit" not in html_str
    assert "hdr-project-id" not in html_str
    assert "전종목 월초 자동갱신" not in html_str
    assert "updateBrandStickerByKosdaq" in html_str
    assert "/static/stickers/" in html_str
    # 보유종목 상세: 접이식 시황 근거, PBR 표시, 종목 메모, 적정가 분석, 바깥 클릭 닫기
    assert "outlook-collapsible" in html_str
    assert "detail-title-pbr" in html_str
    assert "addHoldingMemo" in html_str
    assert "runPriceStrategyAnalysis" in html_str
    assert "openWatchlistReport" in html_str and "emailWatchlistReport" in html_str
    assert "set-smtp-host" in html_str
    assert 'e.target === detailBackdrop' in html_str
    for mood in ("happy", "sad", "serious"):
        assert client.get(f"/static/stickers/{mood}.png").status_code == 200
    assert 'placeholder="••••"' not in html_str
    assert 'placeholder="****"' not in html_str
    for term in FORBIDDEN_TERMS:
        assert term not in dash_str, f"Forbidden term '{term}' found in /api/dashboard response"
        assert term not in html_str, f"Forbidden term '{term}' found in index.html"

    # Clean up test holding
    client.delete(f"/api/holdings/{hid}", headers=auth_headers)

    # 4. Test holdings card reorder API (PUT /api/holdings/reorder) and restore original order
    dash_before = client.get("/api/dashboard", headers=auth_headers).json()
    orig_ids = [h["id"] for h in dash_before["holdings"]]
    if len(orig_ids) >= 2:
        swapped_ids = [orig_ids[1], orig_ids[0]] + orig_ids[2:]
        r_reord = client.put(
            "/api/holdings/reorder",
            headers=auth_headers,
            json={"holding_ids": swapped_ids},
        )
        assert r_reord.status_code == 200
        dash_after = client.get("/api/dashboard", headers=auth_headers).json()
        assert [h["id"] for h in dash_after["holdings"][:2]] == [orig_ids[1], orig_ids[0]]

        # Restore original order
        r_restore_ord = client.put(
            "/api/holdings/reorder",
            headers=auth_headers,
            json={"holding_ids": orig_ids},
        )
        assert r_restore_ord.status_code == 200


def test_add_buy_partial_sell_full_sell_and_completed_tab():
    auth_headers = get_auth_headers()

    # Clean up any leftover test NAVER (035420) holdings before starting
    dash_pre = client.get("/api/dashboard", headers=auth_headers).json()
    for item in (dash_pre.get("holdings", []) + dash_pre.get("completed_holdings", [])):
        if item.get("ticker") == "035420" and item.get("buy_reason") in ("1차 분할 매수", "실적 확인 후 2차 추매"):
            client.delete(f"/api/holdings/{item['id']}", headers=auth_headers)

    # 1. Create initial holding: 10 shares @ 100,000 KRW
    r_init = client.post(
        "/api/holdings",
        headers=auth_headers,
        json={
            "ticker": "035420",
            "name": "NAVER",
            "market": "KOSPI",
            "buy_price": 100000,
            "quantity": 10,
            "stop_loss_pct": -10.0,
            "buy_reason": "1차 분할 매수",
            "trade_date": "2026-10-25",
        },
    )
    assert r_init.status_code == 200
    hid = r_init.json()["id"]

    # 2. Record ADD_BUY (추매): 10 shares @ 120,000 KRW -> new avg buy price = 110,000 KRW, total qty = 20
    r_add = client.post(
        f"/api/holdings/{hid}/trade",
        headers=auth_headers,
        json={
            "trade_type": "ADD_BUY",
            "trade_date": "2026-10-27",
            "unit_price": 120000,
            "quantity": 10,
            "stop_loss_pct": -10.0,
            "reason": "실적 확인 후 2차 추매",
            "memo": "평단가 110,000원",
        },
    )
    assert r_add.status_code == 200
    add_res = r_add.json()
    assert add_res["avg_buy_price"] == 110000.0
    assert add_res["remaining_quantity"] == 20
    assert add_res["status"] == "HOLDING"

    # 3. Record PARTIAL_SELL (분할 매도): 8 shares @ 132,000 KRW
    # Realized P&L = (132,000 - 110,000) * 8 = +176,000 KRW (+20.0%), remaining qty = 12
    r_part = client.post(
        f"/api/holdings/{hid}/trade",
        headers=auth_headers,
        json={
            "trade_type": "PARTIAL_SELL",
            "trade_date": "2026-10-29",
            "unit_price": 132000,
            "quantity": 8,
            "reason": "어깨 구간 1차 분할 익절",
            "memo": "8주 분할 익절 확정",
        },
    )
    assert r_part.status_code == 200
    part_res = r_part.json()
    assert part_res["realized_pnl"] == 176000.0
    assert part_res["realized_return_pct"] == 20.0
    assert part_res["total_realized_pnl"] == 176000.0
    assert part_res["remaining_quantity"] == 12
    assert part_res["status"] == "HOLDING"

    # Verify partial sell is reflected in /api/dashboard while stock is still in active holdings
    dash_mid = client.get("/api/dashboard", headers=auth_headers).json()
    assert dash_mid["portfolio_summary"]["partial_realized_pnl"] >= 176000.0
    assert dash_mid["portfolio_summary"]["total_realized_pnl"] >= 176000.0

    # 4. Record FULL_SELL (전량 매도): remaining 12 shares @ 121,000 KRW
    # Realized P&L on this trade = (121,000 - 110,000) * 12 = +132,000 KRW (+10.0%)
    # Cumulative realized P&L = 176,000 + 132,000 = +308,000 KRW, remaining qty = 0 -> status = COMPLETED
    r_full = client.post(
        f"/api/holdings/{hid}/trade",
        headers=auth_headers,
        json={
            "trade_type": "FULL_SELL",
            "trade_date": "2026-11-01",
            "unit_price": 121000,
            "quantity": 12,
            "reason": "고점 대비 -5% 추적익절 도달로 전량 매도",
            "memo": "전량 익절 거래완료",
        },
    )
    assert r_full.status_code == 200
    full_res = r_full.json()
    assert full_res["realized_pnl"] == 132000.0
    assert full_res["total_realized_pnl"] == 308000.0
    assert full_res["remaining_quantity"] == 0
    assert full_res["status"] == "COMPLETED"

    # 5. Verify the stock moved from active `holdings` to `completed_holdings` (거래완료 탭)
    dash_final = client.get("/api/dashboard", headers=auth_headers).json()
    active_ids = [h["id"] for h in dash_final["holdings"]]
    completed_map = {c["id"]: c for c in dash_final["completed_holdings"]}
    assert hid not in active_ids
    assert hid in completed_map
    comp_item = completed_map[hid]
    assert comp_item["status"] == "COMPLETED"
    assert comp_item["realized_pnl"] == 308000.0
    assert comp_item["total_sold_quantity"] == 20
    assert len(comp_item["trade_history"]) == 4
    assert [t["trade_type"] for t in comp_item["trade_history"]] == [
        "BUY",
        "ADD_BUY",
        "PARTIAL_SELL",
        "FULL_SELL",
    ]
    assert dash_final["portfolio_summary"]["completed_realized_pnl"] >= 308000.0
    assert dash_final["portfolio_summary"]["total_realized_pnl"] >= 308000.0

    # Clean up test completed holding and its journal rows
    client.delete(f"/api/holdings/{hid}", headers=auth_headers)



def test_holding_memo_and_price_strategy():
    auth_headers = get_auth_headers()
    r_h = client.post(
        "/api/holdings",
        headers=auth_headers,
        json={
            "ticker": "028050",
            "name": "삼성E&A",
            "market": "KOSPI",
            "buy_price": 30000,
            "quantity": 3,
            "buy_reason": "메모 및 적정가 분석 테스트",
            "trade_date": "2026-11-02",
        },
    )
    assert r_h.status_code == 200
    hid = r_h.json()["id"]
    try:
        r_m = client.post(f"/api/holdings/{hid}/memos", headers=auth_headers, json={"text": "테스트 메모 기록"})
        assert r_m.status_code == 200
        memo_id = r_m.json()["id"]

        dash = client.get("/api/dashboard", headers=auth_headers).json()
        target = next(h for h in dash["holdings"] if h["id"] == hid)
        assert any(m["text"] == "테스트 메모 기록" for m in target["memos"])
        assert all(t["trade_type"] != "MEMO" for t in target["trade_history"])
        assert all(j["trade_type"] != "MEMO" for j in dash["journal_entries"])

        r_s = client.post(f"/api/holdings/{hid}/price-strategy", headers=auth_headers)
        assert r_s.status_code == 200
        st = r_s.json()
        assert st["source"] in ("llm", "rule")
        assert st["buy_zone"]["low"] > 0 and st["sell_zone"]["low"] > 0
        assert st["stop_loss"] > 0
        assert isinstance(st["rationale"], list) and st["rationale"]

        r_d = client.delete(f"/api/holdings/{hid}/memos/{memo_id}", headers=auth_headers)
        assert r_d.status_code == 200
    finally:
        client.delete(f"/api/holdings/{hid}", headers=auth_headers)


def test_watchlist_analyst_report_and_email(monkeypatch):
    auth_headers = get_auth_headers()
    r_w = client.post(
        "/api/watchlist",
        headers=auth_headers,
        json={"ticker": "000660", "name": "SK하이닉스", "market": "KOSPI", "target_buy_price": 0, "watch_reason": "HBM 주도주 눌림목 관찰"},
    )
    assert r_w.status_code == 200
    wid = r_w.json()["id"]
    try:
        r = client.post(f"/api/watchlist/{wid}/analyst-report?force_refresh=true", headers=auth_headers)
        assert r.status_code == 200
        rep = r.json()
        assert rep["source"] in ("llm", "rule")
        assert rep["rating"] in ("적극 매수", "분할 매수", "관망 · 눌림 대기", "매수 보류")
        assert set(rep["scores"]) == {"technical", "fundamental", "market", "news", "expert"}
        assert len(rep["plan"]["entries"]) >= 1 and rep["plan"]["stop_loss"] > 0
        assert len(rep["expert"]["checks"]) == 6
        assert rep["technicals"]["ma20"] is not None
        for section in ("Investment Points", "Technical", "Fundamental", "News", "Expert Advice", "Trading Plan", "Risks"):
            assert section in rep["html"], section
        for term in FORBIDDEN_TERMS:
            assert term not in rep["html"], f"Forbidden term '{term}' in report"

        sent_calls = []

        def fake_send(setting, recipient, subject, text, html_body):
            sent_calls.append((recipient, subject))
            return "SENT_SMTP"

        import app.main as main_mod
        monkeypatch.setattr(main_mod, "send_smtp_email", fake_send)
        r_e = client.post(f"/api/watchlist/{wid}/analyst-report/email", headers=auth_headers, json={"recipient_email": "test@example.com"})
        assert r_e.status_code == 200
        d = r_e.json()
        assert d["sent"] is True and d["recipient_email"] == "test@example.com"
        assert sent_calls and "SK하이닉스" in sent_calls[0][1]

        monkeypatch.setattr(main_mod, "send_smtp_email", lambda *a, **k: "NOT_SENT_SMTP_NOT_CONFIGURED")
        d2 = client.post(f"/api/watchlist/{wid}/analyst-report/email", headers=auth_headers, json={}).json()
        assert d2["sent"] is False and "SMTP" in d2["message"]
    finally:
        client.delete(f"/api/watchlist/{wid}", headers=auth_headers)
        from app.database import AlertLog, SessionLocal
        with SessionLocal() as db:
            db.query(AlertLog).filter(AlertLog.alert_type == "WATCHLIST_REPORT", AlertLog.ticker == "000660").delete()
            db.commit()


def test_smtp_delivery_status_is_honest():
    from app.alert_service import send_smtp_email
    from app.database import SystemSetting

    s = SystemSetting(smtp_host="", smtp_user="", smtp_password="", smtp_port=587)
    assert send_smtp_email(s, "a@example.com", "t", "x", "<b>x</b>") == "NOT_SENT_SMTP_NOT_CONFIGURED"
    assert send_smtp_email(s, "", "t", "x", "<b>x</b>") == "NOT_SENT_NO_RECIPIENT"
    bad = SystemSetting(smtp_host="127.0.0.1", smtp_user="u@example.com", smtp_password="pw", smtp_port=1)
    assert send_smtp_email(bad, "a@example.com", "t", "x", "<b>x</b>").startswith("FAILED_SMTP")


def test_web_data_backup_export_for_android_restore():
    auth_headers = get_auth_headers()
    assert client.get("/api/data/export").status_code == 401
    r = client.get("/api/data/export", headers=auth_headers)
    assert r.status_code == 200
    assert "attachment" in r.headers.get("content-disposition", "")
    d = r.json()
    assert d["format"] == "krx-stock-dashboard-export" and d["version"] == 1
    for k in ("settings", "holdings", "watchlist", "trade_journal"):
        assert k in d
    body = r.text
    for secret in ("access_pin", "smtp_password", "smtp_user", get_current_pin_from_db()):
        assert f'"{secret}"' not in body
    if d["holdings"]:
        h = d["holdings"][0]
        for k in ("ticker", "name", "buy_price", "quantity", "stop_loss_price", "peak_price", "status", "realized_pnl"):
            assert k in h
    html_str = client.get("/").text
    assert "downloadDataBackup" in html_str and "shoulder-amount" in html_str
