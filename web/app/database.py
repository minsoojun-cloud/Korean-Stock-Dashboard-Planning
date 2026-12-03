"""Low-Operating-Cost RDB Layer (SQLAlchemy 2.0 ORM).

Supports zero-idle-cost SQLite (WAL mode) by default and Cloud SQL for PostgreSQL
on GCP project `min-demo-project-512802` via `DATABASE_URL`.
"""

from __future__ import annotations

import datetime
import json
import os
from typing import Any, Dict, List

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Float,
    Integer,
    String,
    Text,
    create_engine,
    event,
    inspect,
    text,
)
from sqlalchemy.orm import DeclarativeBase, sessionmaker

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)

DEFAULT_SQLITE_URL = f"sqlite:///{os.path.join(DATA_DIR, 'stock_dashboard.db')}"
DATABASE_URL = os.environ.get("DATABASE_URL", DEFAULT_SQLITE_URL)
GCP_PROJECT_ID = os.environ.get("GOOGLE_CLOUD_PROJECT", "min-demo-project-512802")
DEFAULT_ACCESS_PIN = os.environ.get("DASHBOARD_INITIAL_PIN", "1234")
FIRESTORE_COLLECTION = "krx_dashboard"

_firestore_client = None


def get_firestore_client():
    """Return singleton Google Cloud Firestore client for min-demo-project-512802."""
    global _firestore_client
    if _firestore_client is None:
        try:
            from google.cloud import firestore
            _firestore_client = firestore.Client(project=GCP_PROJECT_ID)
        except Exception:
            _firestore_client = False
    return _firestore_client if _firestore_client is not False else None

connect_args = {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
engine = create_engine(DATABASE_URL, connect_args=connect_args, future=True)

if DATABASE_URL.startswith("sqlite"):
    @event.listens_for(engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL;")
        cursor.execute("PRAGMA synchronous=NORMAL;")
        cursor.execute("PRAGMA foreign_keys=ON;")
        cursor.close()

SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)


def kst_now() -> datetime.datetime:
    """Return current time in KST (UTC+9) as naive datetime for RDB storage."""
    return datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=9)


def is_krx_market_open(now_dt: datetime.datetime | None = None) -> bool:
    """Return True if the Korean Stock Market (KRX) is currently open (Mon-Fri 08:30~15:40 KST)."""
    dt = now_dt or kst_now()
    if dt.weekday() >= 5:  # Saturday (5) or Sunday (6)
        return False
    hhmm = dt.hour * 100 + dt.minute
    return 830 <= hhmm <= 1540


class Base(DeclarativeBase):
    pass


class KrxStock(Base):
    """Pre-downloaded Korean Stock Catalog (KOSPI, KOSDAQ, ETF), refreshed monthly."""

    __tablename__ = "krx_stocks"

    ticker = Column(String(16), primary_key=True, index=True)
    name = Column(String(120), nullable=False, index=True)
    market = Column(String(24), nullable=False, index=True)  # KOSPI | KOSDAQ | ETF
    chosung = Column(String(120), nullable=False, index=True)
    close_price = Column(Float, default=0.0)
    market_cap_str = Column(String(64), default="")
    synced_month = Column(String(10), nullable=False, index=True)  # YYYY-MM
    is_active = Column(Boolean, default=True)
    updated_at = Column(DateTime, default=kst_now, onupdate=kst_now)


class CatalogSyncLog(Base):
    """Monthly & manual sync log for the KRX listed stocks catalog."""

    __tablename__ = "catalog_sync_logs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    synced_month = Column(String(10), nullable=False, index=True)
    total_count = Column(Integer, default=0)
    kospi_count = Column(Integer, default=0)
    kosdaq_count = Column(Integer, default=0)
    etf_count = Column(Integer, default=0)
    trigger_type = Column(String(32), default="STARTUP_AUTO")
    synced_at = Column(DateTime, default=kst_now)


class Holding(Base):
    """User's portfolio holdings with stop-loss, trailing-stop, realized P&L, and completion status."""

    __tablename__ = "holdings"

    id = Column(Integer, primary_key=True, autoincrement=True)
    trade_date = Column(String(16), default="")
    ticker = Column(String(16), nullable=False, index=True)
    name = Column(String(120), nullable=False)
    market = Column(String(24), default="KOSPI")
    buy_price = Column(Float, nullable=False)
    quantity = Column(Integer, nullable=False)
    stop_loss_pct = Column(Float, default=-10.0)
    stop_loss_price = Column(Float, nullable=False)
    trailing_stop_pct = Column(Float, default=-5.0)
    peak_price = Column(Float, nullable=False)
    buy_reason = Column(Text, default="")
    memo = Column(Text, default="")
    sort_order = Column(Integer, default=0, index=True)
    status = Column(String(24), default="HOLDING", index=True)  # HOLDING | COMPLETED
    realized_pnl = Column(Float, default=0.0)
    total_buy_amount = Column(Float, default=0.0)
    total_sell_amount = Column(Float, default=0.0)
    total_sold_quantity = Column(Integer, default=0)
    avg_sell_price = Column(Float, default=0.0)
    closed_date = Column(String(16), default="")
    created_at = Column(DateTime, default=kst_now)
    updated_at = Column(DateTime, default=kst_now, onupdate=kst_now)


class WatchlistItem(Base):
    """Watchlist (관심 종목) items for multi-factor Buy Timing confidence evaluation."""

    __tablename__ = "watchlist"

    id = Column(Integer, primary_key=True, autoincrement=True)
    ticker = Column(String(16), nullable=False, index=True)
    name = Column(String(120), nullable=False)
    market = Column(String(24), default="KOSPI")
    target_buy_price = Column(Float, default=0.0)
    watch_reason = Column(Text, default="")
    last_buy_score = Column(Float, default=50.0)
    created_at = Column(DateTime, default=kst_now)
    updated_at = Column(DateTime, default=kst_now, onupdate=kst_now)


class TradeJournal(Base):
    """Integrated trading journal records (BUY, ADD_BUY, PARTIAL_SELL, FULL_SELL)."""

    __tablename__ = "trade_journal"

    id = Column(Integer, primary_key=True, autoincrement=True)
    holding_id = Column(Integer, nullable=True, index=True)
    trade_date = Column(String(16), nullable=False)
    ticker = Column(String(16), nullable=False, index=True)
    name = Column(String(120), nullable=False)
    trade_type = Column(String(24), nullable=False)  # BUY | ADD_BUY | PARTIAL_SELL | FULL_SELL | SELL
    quantity = Column(Integer, nullable=False)
    unit_price = Column(Float, nullable=False)
    total_amount = Column(Float, nullable=False)
    planned_stop_loss = Column(Float, default=0.0)
    avg_buy_price_at_trade = Column(Float, default=0.0)
    realized_pnl = Column(Float, default=0.0)
    realized_return_pct = Column(Float, default=0.0)
    remaining_quantity = Column(Integer, default=0)
    reason = Column(Text, default="")
    review_memo = Column(Text, default="")
    created_at = Column(DateTime, default=kst_now)


class SystemSetting(Base):
    """Global system, PIN security, LLM model version, and email alert settings."""

    __tablename__ = "system_settings"

    id = Column(Integer, primary_key=True)
    access_pin = Column(String(32), default=DEFAULT_ACCESS_PIN)
    gcp_project_id = Column(String(128), default=GCP_PROJECT_ID)
    llm_model = Column(String(128), default="gemini-3.8-flash")
    available_models_json = Column(Text, default="[]")
    recipient_email = Column(String(256), default="minsoojun@google.com")
    email_alerts_enabled = Column(Boolean, default=True)
    rapid_swing_threshold_pct = Column(Float, default=4.0)
    market_shock_threshold_pct = Column(Float, default=2.0)
    watchlist_buy_alert_score = Column(Float, default=80.0)
    default_stop_loss_pct = Column(Float, default=-10.0)
    default_trailing_stop_pct = Column(Float, default=-5.0)
    alert_cooldown_minutes = Column(Integer, default=120)
    auto_refresh_minutes = Column(Integer, default=0)
    smtp_host = Column(String(128), default="")
    smtp_port = Column(Integer, default=587)
    smtp_user = Column(String(128), default="")
    smtp_password = Column(String(256), default="")
    updated_at = Column(DateTime, default=kst_now, onupdate=kst_now)


class AlertLog(Base):
    """Audit and deduplication log for rapid market swing & stop-loss email alerts."""

    __tablename__ = "alert_logs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    alert_key = Column(String(128), nullable=False, index=True)
    alert_type = Column(String(48), nullable=False)
    ticker = Column(String(16), default="")
    stock_name = Column(String(120), default="")
    title = Column(String(256), nullable=False)
    recipient_email = Column(String(256), nullable=False)
    delivery_status = Column(String(32), default="RECORDED_IN_DB")
    summary_text = Column(Text, default="")
    html_body = Column(Text, default="")
    created_at = Column(DateTime, default=kst_now)


DEFAULT_MODELS: List[Dict[str, str]] = [
    {
        "id": "gemini-3.8-flash",
        "label": "Gemini 3.8 Flash (기본 · 최신 초고속 시황/뉴스 분석)",
        "description": "실시간 종목 시황 뉴스 신호등 및 매수 타이밍 고속 분석에 최적화된 최신 모델",
    },
    {
        "id": "gemini-3.8-pro",
        "label": "Gemini 3.8 Pro (심층 밸류에이션 · PBR×ROE 정밀 추론)",
        "description": "복합 재무지표 및 투자 원칙 심층 자문용 고성능 모델",
    },
    {
        "id": "gemini-4-argon",
        "label": "Gemini 4 Argon (차세대 초정밀 금융 추론 모델)",
        "description": "차세대 멀티팩터 시황 예측 및 거시경제 일정/공시 분석용 모델",
    },
    {
        "id": "gemini-3.0-flash",
        "label": "Gemini 3.0 Flash (안정형 고속 모델)",
        "description": "표준 고속 응답 및 저지연 뉴스 요약 모델",
    },
    {
        "id": "gemini-2.5-flash",
        "label": "Gemini 2.5 Flash (호환 모드)",
        "description": "레거시 Vertex AI 리전 호환용 경량 모델",
    },
]


def _ensure_schema_columns() -> None:
    """Safely add any newly introduced columns to existing RDB tables."""
    inspector = inspect(engine)
    with engine.begin() as conn:
        if "system_settings" in inspector.get_table_names():
            cols = {c["name"] for c in inspector.get_columns("system_settings")}
            if "access_pin" not in cols:
                conn.execute(
                    text(f"ALTER TABLE system_settings ADD COLUMN access_pin VARCHAR(32) DEFAULT '{DEFAULT_ACCESS_PIN}'")
                )
            if "auto_refresh_minutes" not in cols:
                conn.execute(
                    text("ALTER TABLE system_settings ADD COLUMN auto_refresh_minutes INTEGER DEFAULT 0")
                )
        if "holdings" in inspector.get_table_names():
            cols = {c["name"] for c in inspector.get_columns("holdings")}
            if "trade_date" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN trade_date VARCHAR(16) DEFAULT ''"))
            if "sort_order" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN sort_order INTEGER DEFAULT 0"))
            if "status" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN status VARCHAR(24) DEFAULT 'HOLDING'"))
            if "realized_pnl" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN realized_pnl FLOAT DEFAULT 0.0"))
            if "total_buy_amount" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN total_buy_amount FLOAT DEFAULT 0.0"))
            if "total_sell_amount" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN total_sell_amount FLOAT DEFAULT 0.0"))
            if "total_sold_quantity" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN total_sold_quantity INTEGER DEFAULT 0"))
            if "avg_sell_price" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN avg_sell_price FLOAT DEFAULT 0.0"))
            if "closed_date" not in cols:
                conn.execute(text("ALTER TABLE holdings ADD COLUMN closed_date VARCHAR(16) DEFAULT ''"))
        if "trade_journal" in inspector.get_table_names():
            cols = {c["name"] for c in inspector.get_columns("trade_journal")}
            if "holding_id" not in cols:
                conn.execute(text("ALTER TABLE trade_journal ADD COLUMN holding_id INTEGER"))
            if "avg_buy_price_at_trade" not in cols:
                conn.execute(text("ALTER TABLE trade_journal ADD COLUMN avg_buy_price_at_trade FLOAT DEFAULT 0.0"))
            if "realized_pnl" not in cols:
                conn.execute(text("ALTER TABLE trade_journal ADD COLUMN realized_pnl FLOAT DEFAULT 0.0"))
            if "realized_return_pct" not in cols:
                conn.execute(text("ALTER TABLE trade_journal ADD COLUMN realized_return_pct FLOAT DEFAULT 0.0"))
            if "remaining_quantity" not in cols:
                conn.execute(text("ALTER TABLE trade_journal ADD COLUMN remaining_quantity INTEGER DEFAULT 0"))


def build_portfolio_snapshot(db) -> Dict[str, Any]:
    """Serialize holdings, watchlist and trade journal (incl. MEMO entries) in the persisted/export format."""
    holdings_list = [
        {
            "id": h.id,
            "sort_order": h.sort_order if h.sort_order is not None else idx,
            "trade_date": h.trade_date or "",
            "ticker": h.ticker,
            "name": h.name,
            "market": h.market,
            "buy_price": h.buy_price,
            "quantity": h.quantity,
            "stop_loss_pct": h.stop_loss_pct,
            "stop_loss_price": h.stop_loss_price,
            "trailing_stop_pct": h.trailing_stop_pct,
            "peak_price": h.peak_price,
            "buy_reason": h.buy_reason or "",
            "memo": h.memo or "",
            "status": h.status or ("COMPLETED" if h.quantity <= 0 else "HOLDING"),
            "realized_pnl": h.realized_pnl or 0.0,
            "total_buy_amount": h.total_buy_amount or (h.buy_price * max(h.quantity, 0)),
            "total_sell_amount": h.total_sell_amount or 0.0,
            "total_sold_quantity": h.total_sold_quantity or 0,
            "avg_sell_price": h.avg_sell_price or 0.0,
            "closed_date": h.closed_date or "",
        }
        for idx, h in enumerate(
            db.query(Holding).order_by(Holding.sort_order.asc(), Holding.id.asc()).all()
        )
    ]
    watchlist_list = [
        {
            "id": w.id,
            "ticker": w.ticker,
            "name": w.name,
            "market": w.market,
            "target_buy_price": w.target_buy_price,
            "watch_reason": w.watch_reason or "",
            "last_buy_score": w.last_buy_score or 0.0,
        }
        for w in db.query(WatchlistItem).order_by(WatchlistItem.id.asc()).all()
    ]
    journal_list = [
        {
            "id": j.id,
            "holding_id": j.holding_id,
            "trade_date": j.trade_date or "",
            "ticker": j.ticker,
            "name": j.name,
            "trade_type": j.trade_type,
            "quantity": j.quantity,
            "unit_price": j.unit_price,
            "total_amount": j.total_amount,
            "planned_stop_loss": j.planned_stop_loss,
            "avg_buy_price_at_trade": j.avg_buy_price_at_trade or 0.0,
            "realized_pnl": j.realized_pnl or 0.0,
            "realized_return_pct": j.realized_return_pct or 0.0,
            "remaining_quantity": j.remaining_quantity if j.remaining_quantity is not None else 0,
            "reason": j.reason or "",
            "review_memo": j.review_memo or "",
        }
        for j in db.query(TradeJournal).order_by(TradeJournal.id.asc()).all()
    ]
    return {"holdings": holdings_list, "watchlist": watchlist_list, "trade_journal": journal_list}


EXPORT_FORMAT = "krx-stock-dashboard-export"
EXPORT_VERSION = 1
EXPORT_SETTINGS_KEYS = [
    "llm_model",
    "auto_refresh_minutes",
    "recipient_email",
    "email_alerts_enabled",
    "rapid_swing_threshold_pct",
    "market_shock_threshold_pct",
    "watchlist_buy_alert_score",
    "default_stop_loss_pct",
    "default_trailing_stop_pct",
    "alert_cooldown_minutes",
]


def build_export_payload(source: str = "web") -> Dict[str, Any]:
    """Build the portable backup JSON (same format the Android app imports). Secrets are never included."""
    with SessionLocal() as db:
        s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        settings = {k: getattr(s, k) for k in EXPORT_SETTINGS_KEYS} if s else {}
        snap = build_portfolio_snapshot(db)
    return {
        "format": EXPORT_FORMAT,
        "version": EXPORT_VERSION,
        "exported_at": kst_now().strftime("%Y-%m-%d %H:%M:%S KST"),
        "source": f"한국 주식관리 대시보드 ({source})",
        "notes": "PIN 번호와 SMTP 계정·비밀번호 등 보안 정보는 포함되지 않습니다. 앱에서 새로 설정하세요.",
        "settings": settings,
        "holdings": snap["holdings"],
        "watchlist": snap["watchlist"],
        "trade_journal": snap["trade_journal"],
    }


def sync_state_to_persistent_file() -> None:
    """Persist settings AND all portfolio data (holdings, watchlist, journal, alerts) to Cloud Firestore."""
    fs = get_firestore_client()
    if not fs:
        return
    try:
        with SessionLocal() as db:
            s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
            if s:
                settings_doc = {
                    "access_pin": (s.access_pin or DEFAULT_ACCESS_PIN).strip(),
                    "gcp_project_id": s.gcp_project_id,
                    "llm_model": s.llm_model,
                    "available_models_json": s.available_models_json,
                    "recipient_email": s.recipient_email,
                    "email_alerts_enabled": s.email_alerts_enabled,
                    "rapid_swing_threshold_pct": s.rapid_swing_threshold_pct,
                    "market_shock_threshold_pct": s.market_shock_threshold_pct,
                    "watchlist_buy_alert_score": s.watchlist_buy_alert_score,
                    "default_stop_loss_pct": s.default_stop_loss_pct,
                    "default_trailing_stop_pct": s.default_trailing_stop_pct,
                    "alert_cooldown_minutes": s.alert_cooldown_minutes,
                    "auto_refresh_minutes": s.auto_refresh_minutes if s.auto_refresh_minutes is not None else 0,
                    "smtp_host": s.smtp_host or "",
                    "smtp_port": s.smtp_port or 587,
                    "smtp_user": s.smtp_user or "",
                    "smtp_password": s.smtp_password or "",
                    "updated_at": kst_now().strftime("%Y-%m-%d %H:%M:%S"),
                }
                fs.collection(FIRESTORE_COLLECTION).document("settings").set(settings_doc)

            snap = build_portfolio_snapshot(db)
            fs.collection(FIRESTORE_COLLECTION).document("portfolio").set(
                {
                    "holdings": snap["holdings"],
                    "watchlist": snap["watchlist"],
                    "trade_journal": snap["trade_journal"],
                    "updated_at": kst_now().strftime("%Y-%m-%d %H:%M:%S"),
                }
            )
    except Exception:
        pass


def load_persisted_pin() -> str | None:
    """Read access_pin directly from Cloud Firestore if available."""
    fs = get_firestore_client()
    if not fs:
        return None
    try:
        doc = fs.collection(FIRESTORE_COLLECTION).document("settings").get()
        if doc.exists:
            data = doc.to_dict() or {}
            pin = str(data.get("access_pin", "")).strip()
            if len(pin) >= 4:
                return pin
    except Exception:
        pass
    return None


def init_db() -> None:
    """Create tables, migrate columns, and restore state from Cloud Firestore (or seed initial state to Firestore)."""
    Base.metadata.create_all(bind=engine)
    _ensure_schema_columns()

    fs = get_firestore_client()
    persisted_settings = {}
    persisted_portfolio = None
    if fs:
        try:
            s_doc = fs.collection(FIRESTORE_COLLECTION).document("settings").get()
            if s_doc.exists:
                persisted_settings = s_doc.to_dict() or {}
            p_doc = fs.collection(FIRESTORE_COLLECTION).document("portfolio").get()
            if p_doc.exists:
                persisted_portfolio = p_doc.to_dict() or {}
        except Exception:
            pass

    with SessionLocal() as db:
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        if not setting:
            models_path = os.path.join(BASE_DIR, "models_config.json")
            models_list = DEFAULT_MODELS
            active_model = "gemini-3.8-flash"
            if os.path.exists(models_path):
                try:
                    with open(models_path, "r", encoding="utf-8") as f:
                        cfg = json.load(f)
                        models_list = cfg.get("available_models", DEFAULT_MODELS)
                        active_model = cfg.get("active_model", "gemini-3.8-flash")
                except Exception:
                    pass
            setting = SystemSetting(
                id=1,
                access_pin=persisted_settings.get("access_pin") or DEFAULT_ACCESS_PIN,
                gcp_project_id=persisted_settings.get("gcp_project_id") or GCP_PROJECT_ID,
                llm_model=persisted_settings.get("llm_model") or active_model,
                available_models_json=persisted_settings.get("available_models_json") or json.dumps(models_list, ensure_ascii=False),
                recipient_email=persisted_settings.get("recipient_email") or "minsoojun@google.com",
                email_alerts_enabled=persisted_settings.get("email_alerts_enabled", True),
                rapid_swing_threshold_pct=persisted_settings.get("rapid_swing_threshold_pct", 4.0),
                market_shock_threshold_pct=persisted_settings.get("market_shock_threshold_pct", 2.0),
                watchlist_buy_alert_score=persisted_settings.get("watchlist_buy_alert_score", 80.0),
                default_stop_loss_pct=-10.0,
                default_trailing_stop_pct=-5.0,
                alert_cooldown_minutes=120,
                auto_refresh_minutes=int(persisted_settings.get("auto_refresh_minutes", 0)),
                smtp_host=persisted_settings.get("smtp_host") or "",
                smtp_port=int(persisted_settings.get("smtp_port") or 587),
                smtp_user=persisted_settings.get("smtp_user") or "",
                smtp_password=persisted_settings.get("smtp_password") or "",
            )
            db.add(setting)
            db.commit()
        else:
            if persisted_settings.get("access_pin"):
                setting.access_pin = str(persisted_settings["access_pin"]).strip()
            elif not setting.access_pin:
                setting.access_pin = DEFAULT_ACCESS_PIN
            if persisted_settings.get("llm_model"):
                setting.llm_model = persisted_settings["llm_model"]
            if persisted_settings.get("recipient_email"):
                setting.recipient_email = persisted_settings["recipient_email"]
            if "auto_refresh_minutes" in persisted_settings and persisted_settings["auto_refresh_minutes"] is not None:
                setting.auto_refresh_minutes = int(persisted_settings["auto_refresh_minutes"])
            elif setting.auto_refresh_minutes is None:
                setting.auto_refresh_minutes = 0
            for smtp_key in ("smtp_host", "smtp_user", "smtp_password"):
                if persisted_settings.get(smtp_key):
                    setattr(setting, smtp_key, persisted_settings[smtp_key])
            if persisted_settings.get("smtp_port"):
                setting.smtp_port = int(persisted_settings["smtp_port"])
            db.commit()

        today_str = kst_now().strftime("%Y-%m-%d")

        if persisted_portfolio is not None and "holdings" in persisted_portfolio:
            # Restore holdings, watchlist, and trade_journal from Cloud Firestore
            db.query(TradeJournal).delete()
            db.query(Holding).delete()
            db.query(WatchlistItem).delete()
            db.commit()
            for idx, h in enumerate(persisted_portfolio.get("holdings", [])):
                qty_val = int(h.get("quantity", 0))
                buy_p = float(h.get("buy_price", 0.0))
                db.add(
                    Holding(
                        id=h.get("id"),
                        sort_order=h.get("sort_order", idx),
                        trade_date=h.get("trade_date", today_str),
                        ticker=h["ticker"],
                        name=h["name"],
                        market=h.get("market", "KOSPI"),
                        buy_price=buy_p,
                        quantity=qty_val,
                        stop_loss_pct=h.get("stop_loss_pct", -10.0),
                        stop_loss_price=h.get("stop_loss_price", round(buy_p * 0.9, 0)),
                        trailing_stop_pct=h.get("trailing_stop_pct", -5.0),
                        peak_price=h.get("peak_price", buy_p),
                        buy_reason=h.get("buy_reason", ""),
                        memo=h.get("memo", ""),
                        status=h.get("status") or ("COMPLETED" if qty_val <= 0 else "HOLDING"),
                        realized_pnl=float(h.get("realized_pnl", 0.0)),
                        total_buy_amount=float(h.get("total_buy_amount") or (buy_p * max(qty_val, 0))),
                        total_sell_amount=float(h.get("total_sell_amount", 0.0)),
                        total_sold_quantity=int(h.get("total_sold_quantity", 0)),
                        avg_sell_price=float(h.get("avg_sell_price", 0.0)),
                        closed_date=h.get("closed_date", ""),
                    )
                )
            for w in persisted_portfolio.get("watchlist", []):
                db.add(
                    WatchlistItem(
                        id=w.get("id"),
                        ticker=w["ticker"],
                        name=w["name"],
                        market=w.get("market", "KOSPI"),
                        target_buy_price=w.get("target_buy_price", 0.0),
                        watch_reason=w.get("watch_reason", ""),
                        last_buy_score=w.get("last_buy_score", 0.0),
                    )
                )
            for j in persisted_portfolio.get("trade_journal", []):
                db.add(
                    TradeJournal(
                        id=j.get("id"),
                        holding_id=j.get("holding_id"),
                        trade_date=j.get("trade_date", today_str),
                        ticker=j["ticker"],
                        name=j["name"],
                        trade_type=j.get("trade_type", "BUY"),
                        quantity=j["quantity"],
                        unit_price=j["unit_price"],
                        total_amount=j.get("total_amount", j["quantity"] * j["unit_price"]),
                        planned_stop_loss=j.get("planned_stop_loss", 0.0),
                        avg_buy_price_at_trade=float(j.get("avg_buy_price_at_trade") or j.get("unit_price", 0.0)),
                        realized_pnl=float(j.get("realized_pnl", 0.0)),
                        realized_return_pct=float(j.get("realized_return_pct", 0.0)),
                        remaining_quantity=int(j.get("remaining_quantity", j.get("quantity", 0))),
                        reason=j.get("reason", ""),
                        review_memo=j.get("review_memo", ""),
                    )
                )
            db.commit()
        elif db.query(Holding).count() == 0:
            # 최초 실행 시 보여줄 가상의 데모 포트폴리오 (실제 보유 내역 아님)
            initial_holdings = [
                ("005930", "삼성전자", "KOSPI", 160000, 30, 205000),
                ("000660", "SK하이닉스", "KOSPI", 980000, 5, 1300000),
                ("028050", "삼성E&A", "KOSPI", 47800, 80, 68700),
                ("035420", "NAVER", "KOSPI", 182000, 20, 190000),
                ("069500", "KODEX 200", "ETF", 70000, 50, 86000),
            ]
            for ticker, name, market, buy_price, qty, peak_price in initial_holdings:
                stop_price = round(buy_price * 0.9, 0)
                db.add(
                    Holding(
                        trade_date=today_str,
                        ticker=ticker,
                        name=name,
                        market=market,
                        buy_price=buy_price,
                        quantity=qty,
                        stop_loss_pct=-10.0,
                        stop_loss_price=stop_price,
                        trailing_stop_pct=-5.0,
                        peak_price=peak_price,
                        buy_reason="",
                        memo="",
                        status="HOLDING",
                        realized_pnl=0.0,
                        total_buy_amount=buy_price * qty,
                    )
                )
            db.commit()

    # Ensure Firestore has the initial settings and portfolio persisted
    if fs and (not persisted_settings or persisted_portfolio is None):
        sync_state_to_persistent_file()
