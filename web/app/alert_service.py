"""Email Alert & Rapid Market Change Notification Service."""

from __future__ import annotations

import datetime
import os
import smtplib
import ssl
from email.header import Header
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr
from typing import Any, Dict, List, Optional

from sqlalchemy.orm import Session

from app.database import AlertLog, SessionLocal, SystemSetting, kst_now


def _can_send_alert(db: Session, alert_key: str, cooldown_minutes: int) -> bool:
    cutoff = kst_now() - datetime.timedelta(minutes=max(1, cooldown_minutes))
    recent = (
        db.query(AlertLog)
        .filter(AlertLog.alert_key == alert_key, AlertLog.created_at >= cutoff)
        .first()
    )
    return recent is None


def smtp_is_configured(setting: SystemSetting) -> bool:
    return bool(
        (setting.smtp_host or "").strip()
        and (setting.smtp_user or "").strip()
        and (os.environ.get("SMTP_PASSWORD") or setting.smtp_password)
    )


def send_smtp_email(
    setting: SystemSetting,
    recipient: str,
    subject: str,
    summary_text: str,
    html_body: str,
) -> str:
    """Send an email via the configured SMTP server. Returns an honest delivery status string.

    Status values:
      - SENT_SMTP: SMTP 서버가 메일을 정상 접수함
      - NOT_SENT_NO_RECIPIENT: 수신 주소 없음
      - NOT_SENT_SMTP_NOT_CONFIGURED: 관리 화면에 SMTP 발신 서버 설정이 없음 (메일 미발송)
      - FAILED_SMTP: <오류>: SMTP 접속/인증/발송 실패
    """
    recipient = (recipient or "").strip()
    if not recipient:
        return "NOT_SENT_NO_RECIPIENT"
    if not smtp_is_configured(setting):
        return "NOT_SENT_SMTP_NOT_CONFIGURED"

    host = setting.smtp_host.strip()
    port = int(setting.smtp_port or 587)
    user = setting.smtp_user.strip()
    password = os.environ.get("SMTP_PASSWORD") or setting.smtp_password
    recipients = [r.strip() for r in recipient.split(",") if r.strip()]
    try:
        msg = MIMEMultipart("alternative")
        msg["Subject"] = str(Header(subject, "utf-8"))
        msg["From"] = formataddr((str(Header("한국 주식관리 대시보드", "utf-8")), user))
        msg["To"] = ", ".join(recipients)
        msg.attach(MIMEText(summary_text, "plain", "utf-8"))
        msg.attach(MIMEText(html_body, "html", "utf-8"))
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=15, context=ssl.create_default_context()) as server:
                server.login(user, password)
                server.sendmail(user, recipients, msg.as_string())
        else:
            with smtplib.SMTP(host, port, timeout=15) as server:
                server.ehlo()
                server.starttls(context=ssl.create_default_context())
                server.ehlo()
                server.login(user, password)
                server.sendmail(user, recipients, msg.as_string())
        return "SENT_SMTP"
    except Exception as exc:  # noqa: BLE001
        return f"FAILED_SMTP: {type(exc).__name__}: {str(exc)[:120]}"


def _deliver_email(
    setting: SystemSetting,
    subject: str,
    summary_text: str,
    html_body: str,
) -> str:
    return send_smtp_email(setting, setting.recipient_email or "", subject, summary_text, html_body)


def _build_html_email(
    title: str,
    badge_text: str,
    badge_color: str,
    stock_line: str,
    detail_text: str,
    principle_quote: str,
    recipient_email: str,
    llm_model: str,
) -> str:
    now_str = kst_now().strftime("%Y-%m-%d %H:%M:%S KST")
    return f"""
    <div style="font-family:'Pretendard','Noto Sans KR',sans-serif;max-width:620px;margin:0 auto;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;background:#ffffff;">
      <div style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);color:#ffffff;padding:20px 24px;">
        <div style="font-size:12px;color:#94a3b8;margin-bottom:4px;">한국 주식관리 대시보드 · 급변동 및 투자원칙 알림</div>
        <div style="font-size:18px;font-weight:700;">{title}</div>
      </div>
      <div style="padding:24px;">
        <span style="display:inline-block;padding:5px 12px;border-radius:999px;background:{badge_color};color:#fff;font-size:12px;font-weight:700;margin-bottom:14px;">
          {badge_text}
        </span>
        <div style="font-size:16px;font-weight:700;color:#0f172a;margin-bottom:10px;">{stock_line}</div>
        <div style="font-size:14px;color:#334155;line-height:1.6;background:#f8fafc;padding:14px;border-radius:10px;border-left:4px solid {badge_color};margin-bottom:16px;">
          {detail_text}
        </div>
        <div style="font-size:13px;color:#475569;padding:12px;background:#fffbeb;border-radius:8px;border:1px solid #fde68a;">
          💡 <strong>투자 원칙 체크:</strong> {principle_quote}
        </div>
      </div>
      <div style="padding:14px 24px;background:#f1f5f9;font-size:12px;color:#64748b;display:flex;justify-content:space-between;">
        <span>수신 지정 이메일: {recipient_email} | 분석 모델: {llm_model}</span>
        <span>발송 시각: {now_str}</span>
      </div>
    </div>
    """.strip()


def evaluate_and_dispatch_alerts(
    holdings_evaluated: List[Dict[str, Any]],
    watchlist_evaluated: List[Dict[str, Any]],
    top_briefing: Dict[str, Any],
) -> List[Dict[str, Any]]:
    """Evaluate all portfolio & market conditions and dispatch email alerts when thresholds trigger."""
    newly_triggered: List[Dict[str, Any]] = []
    today_str = kst_now().strftime("%Y-%m-%d")

    with SessionLocal() as db:
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        if not setting or not setting.email_alerts_enabled or not (setting.recipient_email or "").strip():
            return []

        cooldown = setting.alert_cooldown_minutes or 120
        swing_thr = setting.rapid_swing_threshold_pct or 4.0
        mkt_thr = setting.market_shock_threshold_pct or 2.0
        watch_thr = setting.watchlist_buy_alert_score or 80.0

        candidates: List[Dict[str, str]] = []

        indices = top_briefing.get("indices", {})
        for idx_name in ("KOSPI", "KOSDAQ"):
            idx_info = indices.get(idx_name, {})
            idx_pct = float(idx_info.get("change_pct") or 0.0)
            if abs(idx_pct) >= mkt_thr:
                direction_str = "급등" if idx_pct > 0 else "급락"
                candidates.append(
                    {
                        "alert_key": f"MARKET_SHOCK:{idx_name}:{today_str}",
                        "alert_type": "MARKET_SHOCK",
                        "ticker": idx_name,
                        "stock_name": f"{idx_name} 지수",
                        "title": f"[시장 중요 변화 알림] {idx_name} 지수 {idx_pct:+.2f}% {direction_str} 발생",
                        "badge_text": f"시장 지수 {direction_str} ({idx_pct:+.2f}%)",
                        "badge_color": "#e11d48" if idx_pct > 0 else "#2563eb",
                        "stock_line": f"{idx_name} 현재 지수: {idx_info.get('price')} ({idx_pct:+.2f}%)",
                        "detail_text": (
                            f"당일 {idx_name} 지수가 설정하신 시장 변동 임계치(±{mkt_thr:.1f}%)를 넘어 "
                            f"{idx_pct:+.2f}% 변동했습니다. 보유 종목의 손절선과 현금 비중을 점검하세요."
                        ),
                        "principle_quote": "시장 전체가 흔들릴 때일수록 예측하지 말고 사전 설정한 손절·분할매수 원칙으로 대응하라.",
                    }
                )

        for h in holdings_evaluated:
            ticker = h["ticker"]
            name = h["name"]
            ev = h["evaluation"]
            sig = ev["signal"]
            chg_pct = float(h["quote"].get("change_pct") or 0.0)
            cur_price = ev["current_price"]

            if sig["code"] == "STOP_LOSS_TRIGGER":
                candidates.append(
                    {
                        "alert_key": f"STOP_LOSS:{ticker}:{today_str}",
                        "alert_type": "STOP_LOSS",
                        "ticker": ticker,
                        "stock_name": name,
                        "title": f"[기계적 손절 경보] {name}({ticker}) 손절 예정가 도달 ({ev['profit_pct']:+.2f}%)",
                        "badge_text": "기계적 손절매 원칙 도달",
                        "badge_color": "#be123c",
                        "stock_line": f"{name} ({ticker}) 현재가 {cur_price:,.0f}원 / 추천손절가 {ev['recommended_stop_loss_unit']:,.0f}원",
                        "detail_text": sig["detail"],
                        "principle_quote": sig["principle_quote"],
                    }
                )
            elif sig["code"] == "TRAILING_STOP_PROFIT":
                candidates.append(
                    {
                        "alert_key": f"TRAILING_STOP:{ticker}:{today_str}",
                        "alert_type": "TRAILING_STOP",
                        "ticker": ticker,
                        "stock_name": name,
                        "title": f"[추적 익절 신호] {name}({ticker}) 고점 대비 {ev['drop_from_peak_pct']:.1f}% 하락 (어깨 매도)",
                        "badge_text": "추적 손절매 (어깨 익절 신호)",
                        "badge_color": "#0284c7",
                        "stock_line": f"{name} ({ticker}) 현재가 {cur_price:,.0f}원 (최고가 {ev['updated_peak_price']:,.0f}원)",
                        "detail_text": sig["detail"],
                        "principle_quote": sig["principle_quote"],
                    }
                )

            if abs(chg_pct) >= swing_thr:
                dir_word = "급등" if chg_pct > 0 else "급락"
                candidates.append(
                    {
                        "alert_key": f"RAPID_SWING:{ticker}:{today_str}",
                        "alert_type": "RAPID_SWING",
                        "ticker": ticker,
                        "stock_name": name,
                        "title": f"[보유종목 {dir_word} 알림] {name}({ticker}) 전일대비 {chg_pct:+.2f}% 변동",
                        "badge_text": f"당일 {dir_word} ({chg_pct:+.2f}%)",
                        "badge_color": "#e11d48" if chg_pct > 0 else "#2563eb",
                        "stock_line": (
                            f"{name} ({ticker}) 현재가 {cur_price:,.0f}원 ({chg_pct:+.2f}%) · "
                            f"평가손익 {ev['diff_amount']:+,}원 ({ev['profit_pct']:+.2f}%)"
                        ),
                        "detail_text": (
                            f"보유 종목 {name}의 당일 등락률({chg_pct:+.2f}%)이 급변동 알림 기준(±{swing_thr:.1f}%)을 돌파했습니다. "
                            f"최신 시황 요약: {h['outlook']['reason_summary']}"
                        ),
                        "principle_quote": "급등락 장세에서 감정에 휘둘리지 말고 매매일지에 기록한 매수 이유와 추천 손절 기준선을 확인하세요.",
                    }
                )

        for w in watchlist_evaluated:
            score = float(w["buy_timing"]["buy_timing_score"])
            if score >= watch_thr:
                ticker = w["ticker"]
                name = w["name"]
                cur_price = w["quote"].get("current_price") or 0.0
                candidates.append(
                    {
                        "alert_key": f"WATCHLIST_BUY:{ticker}:{today_str}",
                        "alert_type": "WATCHLIST_BUY",
                        "ticker": ticker,
                        "stock_name": name,
                        "title": f"[관심종목 매수 적기 진입] {name}({ticker}) 매수 타이밍 점수 {score:.1f}점 도달",
                        "badge_text": f"매수 적절 타이밍 {score:.1f}점",
                        "badge_color": "#e11d48",
                        "stock_line": f"{name} ({ticker}) 현재가 {cur_price:,.0f}원 (희망매수가: {w['target_buy_price']:,.0f}원)",
                        "detail_text": (
                            f"관심 종목 {name}의 다중 정보 종합 매수 타이밍 점수가 {score:.1f}점(기준 {watch_thr:.0f}점)에 도달했습니다. "
                            f"분석 요약: {w['buy_timing']['synthesis_summary']}"
                        ),
                        "principle_quote": "목표 가격대에 도달했을 때 한 번에 올인하지 말고 원칙에 따라 분할 매수로 접근하세요.",
                    }
                )

        for cand in candidates:
            if _can_send_alert(db, cand["alert_key"], cooldown):
                html_body = _build_html_email(
                    title=cand["title"],
                    badge_text=cand["badge_text"],
                    badge_color=cand["badge_color"],
                    stock_line=cand["stock_line"],
                    detail_text=cand["detail_text"],
                    principle_quote=cand["principle_quote"],
                    recipient_email=setting.recipient_email,
                    llm_model=setting.llm_model,
                )
                status = _deliver_email(
                    setting=setting,
                    subject=cand["title"],
                    summary_text=cand["detail_text"],
                    html_body=html_body,
                )
                log_entry = AlertLog(
                    alert_key=cand["alert_key"],
                    alert_type=cand["alert_type"],
                    ticker=cand["ticker"],
                    stock_name=cand["stock_name"],
                    title=cand["title"],
                    recipient_email=setting.recipient_email,
                    delivery_status=status,
                    summary_text=cand["detail_text"],
                    html_body=html_body,
                )
                db.add(log_entry)
                db.commit()
                db.refresh(log_entry)
                newly_triggered.append(
                    {
                        "id": log_entry.id,
                        "alert_type": log_entry.alert_type,
                        "title": log_entry.title,
                        "recipient_email": log_entry.recipient_email,
                        "delivery_status": log_entry.delivery_status,
                        "summary_text": log_entry.summary_text,
                        "created_at": log_entry.created_at.strftime("%Y-%m-%d %H:%M:%S KST"),
                    }
                )

    return newly_triggered


def send_test_email_alert(recipient_override: Optional[str] = None) -> Dict[str, Any]:
    """Trigger an immediate test email alert from the Settings / Admin screen."""
    with SessionLocal() as db:
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        if recipient_override:
            setting.recipient_email = recipient_override.strip()
            db.commit()

        recipient = (setting.recipient_email or "minsoojun@google.com").strip()
        title = "[테스트 알림] 한국 주식관리 대시보드 급변동·원칙 알림 연동 확인"
        detail = (
            f"수신 이메일({recipient})로 급격한 주가 변동(±{setting.rapid_swing_threshold_pct:.1f}%), "
            f"시장 지수 급변(±{setting.market_shock_threshold_pct:.1f}%), 기계적 손절선(-10%) 및 "
            f"관심종목 매수 타이밍({setting.watchlist_buy_alert_score:.0f}점 이상) 도달 시 본 형식의 알림이 발송됩니다."
        )
        html_body = _build_html_email(
            title=title,
            badge_text="정상 연동 확인 (Test Alert)",
            badge_color="#e11d48",
            stock_line=f"GCP 프로젝트: {setting.gcp_project_id} · 활성 LLM: {setting.llm_model}",
            detail_text=detail,
            principle_quote="핵심 원칙: 예측은 살 때 한 번만 하고, 시장의 급변에는 사전 설정한 원칙으로 대응한다.",
            recipient_email=recipient,
            llm_model=setting.llm_model,
        )
        status = _deliver_email(
            setting=setting,
            subject=title,
            summary_text=detail,
            html_body=html_body,
        )
        log_entry = AlertLog(
            alert_key=f"TEST_ALERT:{kst_now().strftime('%Y%m%d%H%M%S')}",
            alert_type="TEST_ALERT",
            ticker="KOSPI",
            stock_name="시스템 테스트",
            title=title,
            recipient_email=recipient,
            delivery_status=status,
            summary_text=detail,
            html_body=html_body,
        )
        db.add(log_entry)
        db.commit()
        db.refresh(log_entry)
        return {
            "id": log_entry.id,
            "title": log_entry.title,
            "recipient_email": log_entry.recipient_email,
            "delivery_status": log_entry.delivery_status,
            "summary_text": log_entry.summary_text,
            "html_body": log_entry.html_body,
            "created_at": log_entry.created_at.strftime("%Y-%m-%d %H:%M:%S KST"),
        }
