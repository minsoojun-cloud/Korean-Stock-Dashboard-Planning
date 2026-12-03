"""FastAPI Backend for Korean Stock Management Dashboard."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
from typing import Any, Dict, List, Optional, Tuple

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.alert_service import (
    evaluate_and_dispatch_alerts,
    send_smtp_email,
    send_test_email_alert,
    smtp_is_configured,
)
from app.analyst_report import generate_watchlist_report, report_plain_text
from app.database import (
    BASE_DIR,
    DEFAULT_ACCESS_PIN,
    DEFAULT_MODELS,
    AlertLog,
    Holding,
    SessionLocal,
    SystemSetting,
    TradeJournal,
    WatchlistItem,
    build_export_payload,
    init_db,
    is_krx_market_open,
    kst_now,
    load_persisted_pin,
    sync_state_to_persistent_file,
)
from app.market_service import (
    HEADERS,
    fetch_market_top_briefing,
    fetch_realtime_quotes,
    fetch_stock_news,
    fetch_stock_valuation,
    fetch_stock_volume_profile,
)
from app.principles_engine import (
    analyze_stock_news_outlook,
    build_price_strategy,
    compute_portfolio_compliance,
    evaluate_holding_principles,
    evaluate_watchlist_buy_timing,
)
from app.stock_catalog import (
    ensure_monthly_catalog_sync,
    get_catalog_sync_status,
    search_stocks,
    sync_krx_catalog,
)


async def _monthly_catalog_scheduler_loop() -> None:
    """Background task that checks every 30 minutes and auto-refreshes KRX stocks on month start."""
    while True:
        try:
            await ensure_monthly_catalog_sync()
        except Exception:
            pass
        await asyncio.sleep(1800)


@contextlib.asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    bg_sync = asyncio.create_task(ensure_monthly_catalog_sync())
    bg_loop = asyncio.create_task(_monthly_catalog_scheduler_loop())
    yield
    bg_sync.cancel()
    bg_loop.cancel()


app = FastAPI(
    title="한국 주식관리 대시보드",
    description="가치·원칙 기반 실시간 한국 주식 포트폴리오·관심종목 매수타이밍·매매일지 통합 관리 대시보드",
    version="3.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

STATIC_DIR = os.path.join(BASE_DIR, "static")
os.makedirs(STATIC_DIR, exist_ok=True)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---------------------------------------------------------------------------
# PIN Security Dependency
# ---------------------------------------------------------------------------

def get_current_pin_from_db() -> str:
    persisted = load_persisted_pin()
    with SessionLocal() as db:
        s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        if s:
            if persisted and s.access_pin != persisted:
                s.access_pin = persisted
                db.commit()
                return persisted
            if s.access_pin:
                return str(s.access_pin).strip()
    return persisted or DEFAULT_ACCESS_PIN


def require_pin(
    x_dashboard_pin: Optional[str] = Header(default=None, alias="X-Dashboard-Pin"),
    pin: Optional[str] = Query(default=None),
) -> str:
    """Validate that the request supplies the valid PIN code in X-Dashboard-Pin header or pin query."""
    supplied = (x_dashboard_pin or pin or "").strip()
    expected = get_current_pin_from_db()
    if not supplied or supplied != expected:
        raise HTTPException(
            status_code=401,
            detail="권한이 없습니다. 올바른 PIN 번호를 입력해 주세요.",
        )
    return supplied


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------

class PinVerifyRequest(BaseModel):
    pin: str = Field(..., min_length=1)


class PinChangeRequest(BaseModel):
    current_pin: Optional[str] = None
    new_pin: str = Field(..., min_length=4, max_length=16)


class HoldingCreate(BaseModel):
    trade_date: Optional[str] = None
    ticker: str = Field(..., min_length=1)
    name: str = Field(..., min_length=1)
    market: str = Field(default="KOSPI")
    buy_price: float = Field(..., gt=0)
    quantity: int = Field(..., gt=0)
    stop_loss_pct: float = Field(default=-10.0)
    stop_loss_price: Optional[float] = None
    trailing_stop_pct: float = Field(default=-5.0)
    buy_reason: str = Field(default="")
    memo: str = Field(default="")
    merge_if_exists: bool = Field(default=False)


class HoldingTradeRequest(BaseModel):
    trade_type: str = Field(..., description="ADD_BUY | PARTIAL_SELL | FULL_SELL")
    trade_date: Optional[str] = None
    quantity: int = Field(default=0, ge=0)
    unit_price: float = Field(..., gt=0)
    stop_loss_pct: Optional[float] = None
    stop_loss_price: Optional[float] = None
    reason: str = Field(default="")
    review_memo: str = Field(default="")
    memo: str = Field(default="")


class HoldingsReorderRequest(BaseModel):
    holding_ids: List[int] = Field(..., min_length=1)


class HoldingUpdate(BaseModel):
    trade_date: Optional[str] = None
    buy_price: Optional[float] = None
    quantity: Optional[int] = None
    stop_loss_pct: Optional[float] = None
    stop_loss_price: Optional[float] = None
    trailing_stop_pct: Optional[float] = None
    peak_price: Optional[float] = None
    buy_reason: Optional[str] = None
    memo: Optional[str] = None


class WatchlistCreate(BaseModel):
    ticker: str = Field(..., min_length=1)
    name: str = Field(..., min_length=1)
    market: str = Field(default="KOSPI")
    target_buy_price: float = Field(default=0.0)
    watch_reason: str = Field(default="")


class WatchlistConvert(BaseModel):
    trade_date: Optional[str] = None
    buy_price: float = Field(..., gt=0)
    quantity: int = Field(..., gt=0)
    stop_loss_pct: float = Field(default=-10.0)
    buy_reason: str = Field(default="")
    memo: str = Field(default="")


class JournalCreate(BaseModel):
    trade_date: Optional[str] = None
    ticker: str
    name: str
    trade_type: str = Field(default="BUY")
    quantity: int = Field(..., gt=0)
    unit_price: float = Field(..., gt=0)
    planned_stop_loss: float = Field(default=0.0)
    reason: str = Field(default="")
    review_memo: str = Field(default="")


class HoldingMemoCreate(BaseModel):
    text: str = Field(..., min_length=1, max_length=2000)
    memo_date: Optional[str] = None


class ReportEmailRequest(BaseModel):
    recipient_email: Optional[str] = None
    force_refresh: bool = False


class SettingsUpdate(BaseModel):
    gcp_project_id: Optional[str] = None
    llm_model: Optional[str] = None
    recipient_email: Optional[str] = None
    email_alerts_enabled: Optional[bool] = None
    rapid_swing_threshold_pct: Optional[float] = None
    market_shock_threshold_pct: Optional[float] = None
    watchlist_buy_alert_score: Optional[float] = None
    default_stop_loss_pct: Optional[float] = None
    default_trailing_stop_pct: Optional[float] = None
    alert_cooldown_minutes: Optional[int] = None
    auto_refresh_minutes: Optional[int] = None
    new_pin: Optional[str] = None
    smtp_host: Optional[str] = None
    smtp_port: Optional[int] = None
    smtp_user: Optional[str] = None
    smtp_password: Optional[str] = None


class CustomModelAdd(BaseModel):
    id: str = Field(..., min_length=2)
    label: str = Field(..., min_length=2)
    description: str = Field(default="사용자 지정 LLM 모델")
    set_active: bool = Field(default=True)


# ---------------------------------------------------------------------------
# Public / Auth Routes
# ---------------------------------------------------------------------------

@app.get("/")
async def serve_index():
    index_path = os.path.join(STATIC_DIR, "index.html")
    return FileResponse(index_path)


@app.get("/healthz")
async def healthz():
    return {"status": "ok"}


@app.post("/api/auth/verify")
async def api_verify_pin(payload: PinVerifyRequest):
    expected = get_current_pin_from_db()
    if payload.pin.strip() != expected:
        raise HTTPException(status_code=401, detail="PIN 번호가 일치하지 않습니다.")
    return {"status": "authenticated"}


@app.put("/api/settings/pin", dependencies=[Depends(require_pin)])
async def api_change_pin(payload: PinChangeRequest):
    expected = get_current_pin_from_db()
    if payload.current_pin and payload.current_pin.strip() != expected:
        raise HTTPException(status_code=400, detail="현재 PIN 번호가 일치하지 않습니다.")
    new_pin = payload.new_pin.strip()
    if len(new_pin) < 4:
        raise HTTPException(status_code=400, detail="새 PIN 번호는 4자리 이상이어야 합니다.")
    with SessionLocal() as db:
        s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        s.access_pin = new_pin
        db.commit()
    sync_state_to_persistent_file()
    return {"status": "pin_updated", "active_pin": new_pin}


# ---------------------------------------------------------------------------
# PIN-Protected Routes
# ---------------------------------------------------------------------------

@app.get("/api/stocks/search", dependencies=[Depends(require_pin)])
async def api_search_stocks(
    q: str = Query(default="", description="종목명, 종목코드, 또는 초성(예: ㅅㅅㅈㅈ)"),
    market: str = Query(default="ALL"),
    limit: int = Query(default=25, ge=1, le=100),
):
    items = search_stocks(query=q, limit=limit, market_filter=market)
    sync_status = get_catalog_sync_status()
    return {
        "query": q,
        "count": len(items),
        "sync_status": sync_status,
        "items": items,
    }


@app.get("/api/stocks/sync-status", dependencies=[Depends(require_pin)])
async def api_catalog_sync_status():
    return get_catalog_sync_status()


@app.post("/api/stocks/sync", dependencies=[Depends(require_pin)])
async def api_trigger_catalog_sync():
    meta = await sync_krx_catalog(trigger_type="MANUAL_ADMIN")
    return {"status": "ok", "sync_meta": meta}


@app.get("/api/dashboard", dependencies=[Depends(require_pin)])
async def api_get_dashboard(
    force_refresh: bool = Query(default=False),
    use_llm: bool = Query(default=False),
):
    """Unified 1-minute auto-refresh endpoint returning holdings, watchlist, journal, top briefing, and alerts."""
    with SessionLocal() as db:
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        llm_model = setting.llm_model if setting else "gemini-3.8-flash"
        gcp_project = setting.gcp_project_id if setting else "min-demo-project-512802"
        auto_refresh_min = (
            setting.auto_refresh_minutes
            if (setting and setting.auto_refresh_minutes is not None)
            else 0
        )

        holdings_rows = db.query(Holding).order_by(Holding.sort_order.asc(), Holding.id.asc()).all()
        watchlist_rows = db.query(WatchlistItem).order_by(WatchlistItem.id.asc()).all()
        all_journal_rows = db.query(TradeJournal).order_by(TradeJournal.id.asc()).all()

        journal_by_holding: Dict[int, List[Dict[str, Any]]] = {}
        journal_by_ticker: Dict[str, List[Dict[str, Any]]] = {}
        all_journal_serialized: List[Dict[str, Any]] = []

        memo_by_holding: Dict[int, List[Dict[str, Any]]] = {}
        for r in all_journal_rows:
            if str(r.trade_type or "").upper() == "MEMO":
                if r.holding_id:
                    memo_by_holding.setdefault(r.holding_id, []).append(
                        {
                            "id": r.id,
                            "memo_date": r.trade_date,
                            "text": r.review_memo or r.reason or "",
                            "created_at": r.created_at.strftime("%Y-%m-%d %H:%M") if r.created_at else "",
                        }
                    )
                continue
            j_dict = {
                "id": r.id,
                "holding_id": r.holding_id,
                "trade_date": r.trade_date,
                "ticker": r.ticker,
                "name": r.name,
                "trade_type": r.trade_type,
                "quantity": r.quantity,
                "unit_price": r.unit_price,
                "total_amount": r.total_amount,
                "planned_stop_loss": r.planned_stop_loss,
                "avg_buy_price_at_trade": r.avg_buy_price_at_trade or r.unit_price,
                "realized_pnl": r.realized_pnl or 0.0,
                "realized_return_pct": r.realized_return_pct or 0.0,
                "remaining_quantity": r.remaining_quantity if r.remaining_quantity is not None else 0,
                "reason": r.reason,
                "review_memo": r.review_memo,
                "created_at": r.created_at.strftime("%Y-%m-%d %H:%M") if r.created_at else "",
            }
            all_journal_serialized.append(j_dict)
            if r.holding_id:
                journal_by_holding.setdefault(r.holding_id, []).append(j_dict)
            journal_by_ticker.setdefault(r.ticker, []).append(j_dict)

        journal_data = list(reversed(all_journal_serialized))[:100]

        holdings_data: List[Dict[str, Any]] = []
        completed_holdings_data: List[Dict[str, Any]] = []

        for idx, h in enumerate(holdings_rows):
            t_date_str = h.trade_date or (h.created_at.strftime("%Y-%m-%d") if h.created_at else "")
            h_status = h.status or ("COMPLETED" if h.quantity <= 0 else "HOLDING")
            if h.quantity <= 0:
                h_status = "COMPLETED"

            history = list(journal_by_holding.get(h.id, []))
            if not history and h.ticker in journal_by_ticker:
                history = [j for j in journal_by_ticker[h.ticker] if j.get("holding_id") in (None, h.id)]
            if not history:
                init_qty = h.quantity if h.quantity > 0 else (h.total_sold_quantity or 0)
                history = [
                    {
                        "id": 0,
                        "holding_id": h.id,
                        "trade_date": t_date_str,
                        "ticker": h.ticker,
                        "name": h.name,
                        "trade_type": "BUY",
                        "quantity": init_qty,
                        "unit_price": h.buy_price,
                        "total_amount": round(h.buy_price * init_qty, 0),
                        "planned_stop_loss": h.stop_loss_price,
                        "avg_buy_price_at_trade": h.buy_price,
                        "realized_pnl": 0.0,
                        "realized_return_pct": 0.0,
                        "remaining_quantity": init_qty,
                        "reason": h.buy_reason or "초기 보유 등록",
                        "review_memo": h.memo or "",
                        "created_at": t_date_str,
                    }
                ]

            tot_buy_amt = h.total_buy_amount if (h.total_buy_amount and h.total_buy_amount > 0) else round(
                h.buy_price * (h.quantity + (h.total_sold_quantity or 0)), 0
            )
            tot_sell_amt = h.total_sell_amount or 0.0
            tot_sold_qty = h.total_sold_quantity or 0
            avg_sell_p = h.avg_sell_price or (round(tot_sell_amt / tot_sold_qty, 0) if tot_sold_qty > 0 else 0.0)
            realized_val = round(h.realized_pnl or 0.0, 0)
            sold_cost_basis = round(h.buy_price * tot_sold_qty, 0) if tot_sold_qty > 0 else tot_buy_amt
            realized_ret_pct = (
                round((realized_val / sold_cost_basis) * 100.0, 2) if sold_cost_basis > 0 else 0.0
            )

            h_item = {
                "id": h.id,
                "sort_order": h.sort_order if h.sort_order is not None else idx,
                "trade_date": t_date_str,
                "closed_date": h.closed_date or "",
                "status": h_status,
                "ticker": h.ticker,
                "name": h.name,
                "market": h.market,
                "buy_price": h.buy_price,
                "quantity": h.quantity,
                "stop_loss_pct": h.stop_loss_pct,
                "stop_loss_price": h.stop_loss_price,
                "trailing_stop_pct": h.trailing_stop_pct,
                "peak_price": h.peak_price,
                "buy_reason": h.buy_reason,
                "memo": h.memo,
                "realized_pnl": realized_val,
                "realized_return_pct": realized_ret_pct,
                "total_buy_amount": tot_buy_amt,
                "total_sell_amount": tot_sell_amt,
                "total_sold_quantity": tot_sold_qty,
                "avg_sell_price": avg_sell_p,
                "trade_history": history,
                "memos": list(reversed(memo_by_holding.get(h.id, []))),
            }

            if h_status == "COMPLETED":
                completed_holdings_data.append(h_item)
            else:
                holdings_data.append(h_item)

        completed_holdings_data.sort(
            key=lambda x: (x.get("closed_date") or "", x.get("id") or 0), reverse=True
        )

        watchlist_data = [
            {
                "id": w.id,
                "ticker": w.ticker,
                "name": w.name,
                "market": w.market,
                "target_buy_price": w.target_buy_price,
                "watch_reason": w.watch_reason,
            }
            for w in watchlist_rows
        ]

    all_tickers = list({h["ticker"] for h in holdings_data} | {w["ticker"] for w in watchlist_data})

    quotes_task = fetch_realtime_quotes(all_tickers)
    briefing_task = fetch_market_top_briefing(force=force_refresh)

    quotes_map, top_briefing = await asyncio.gather(quotes_task, briefing_task)

    async with httpx.AsyncClient(headers=HEADERS, timeout=7.0) as client:
        val_tasks = {
            t: fetch_stock_valuation(client, t, force=force_refresh) for t in all_tickers
        }
        news_tasks = {
            t: fetch_stock_news(client, t, force=force_refresh) for t in all_tickers
        }
        vp_tasks = {
            t: fetch_stock_volume_profile(
                client,
                t,
                current_price=(quotes_map.get(t, {}).get("current_price") or 0.0),
                force=force_refresh,
            )
            for t in all_tickers
        }
        val_list, news_list, vp_list = await asyncio.gather(
            asyncio.gather(*val_tasks.values()),
            asyncio.gather(*news_tasks.values()),
            asyncio.gather(*vp_tasks.values()),
        )

    valuations_map = dict(zip(val_tasks.keys(), val_list))
    news_map = dict(zip(news_tasks.keys(), news_list))
    vp_map = dict(zip(vp_tasks.keys(), vp_list))

    holdings_evaluated: List[Dict[str, Any]] = []
    peak_updates: Dict[int, float] = {}

    for h in holdings_data:
        t = h["ticker"]
        q_info = quotes_map.get(
            t,
            {
                "ticker": t,
                "name": h["name"],
                "current_price": h["buy_price"],
                "prev_close": h["buy_price"],
                "change_val": 0.0,
                "change_pct": 0.0,
                "market_status": "CLOSE",
            },
        )
        v_info = valuations_map.get(t, {})
        n_info = news_map.get(t, [])

        outlook = analyze_stock_news_outlook(
            ticker=t,
            stock_name=h["name"],
            change_pct=q_info.get("change_pct", 0.0),
            news_list=n_info,
            llm_model=llm_model,
            use_llm=use_llm,
        )

        eval_res = evaluate_holding_principles(
            buy_price=h["buy_price"],
            quantity=h["quantity"],
            stop_loss_price=h["stop_loss_price"],
            stop_loss_pct=h["stop_loss_pct"],
            trailing_stop_pct=h["trailing_stop_pct"],
            peak_price=h["peak_price"],
            current_price=q_info.get("current_price") or h["buy_price"],
            valuation=v_info,
            outlook=outlook,
            stock_name=h["name"],
            buy_reason=h.get("buy_reason") or "",
            memo=h.get("memo") or "",
            ticker=t,
            market=h.get("market") or "KOSPI",
        )

        if eval_res["updated_peak_price"] > h["peak_price"]:
            peak_updates[h["id"]] = eval_res["updated_peak_price"]
            h["peak_price"] = eval_res["updated_peak_price"]

        holdings_evaluated.append(
            {
                **h,
                "quote": q_info,
                "valuation": v_info,
                "outlook": outlook,
                "evaluation": eval_res,
                "volume_profile": vp_map.get(t, {}),
            }
        )

    watchlist_evaluated: List[Dict[str, Any]] = []
    watchlist_score_updates: Dict[int, float] = {}

    for w in watchlist_data:
        t = w["ticker"]
        q_info = quotes_map.get(
            t,
            {
                "ticker": t,
                "name": w["name"],
                "current_price": w["target_buy_price"] or 0.0,
                "prev_close": w["target_buy_price"] or 0.0,
                "change_val": 0.0,
                "change_pct": 0.0,
                "market_status": "CLOSE",
            },
        )
        v_info = valuations_map.get(t, {})
        n_info = news_map.get(t, [])

        outlook = analyze_stock_news_outlook(
            ticker=t,
            stock_name=w["name"],
            change_pct=q_info.get("change_pct", 0.0),
            news_list=n_info,
            llm_model=llm_model,
            use_llm=use_llm,
        )

        buy_timing = evaluate_watchlist_buy_timing(
            target_buy_price=w["target_buy_price"],
            quote=q_info,
            valuation=v_info,
            outlook=outlook,
        )
        watchlist_score_updates[w["id"]] = buy_timing["buy_timing_score"]

        watchlist_evaluated.append(
            {
                **w,
                "quote": q_info,
                "valuation": v_info,
                "outlook": outlook,
                "buy_timing": buy_timing,
            }
        )

    watchlist_evaluated.sort(key=lambda x: x["buy_timing"]["buy_timing_score"], reverse=True)

    if peak_updates or watchlist_score_updates:
        with SessionLocal() as db:
            for hid, new_peak in peak_updates.items():
                obj = db.query(Holding).filter(Holding.id == hid).first()
                if obj:
                    obj.peak_price = new_peak
            for wid, new_score in watchlist_score_updates.items():
                wobj = db.query(WatchlistItem).filter(WatchlistItem.id == wid).first()
                if wobj:
                    wobj.last_buy_score = new_score
            db.commit()

    total_invested = sum(h["evaluation"]["invested_amount"] for h in holdings_evaluated)
    total_valuation = sum(h["evaluation"]["valuation_amount"] for h in holdings_evaluated)
    total_recommended_stop_loss = sum(
        h["evaluation"]["recommended_stop_loss_total"] for h in holdings_evaluated
    )
    total_diff = total_valuation - total_invested
    total_return_pct = (
        round((total_diff / total_invested) * 100.0, 2) if total_invested > 0 else 0.0
    )

    # Realized P&L Aggregation across partial sells (active holdings) and full sells (completed holdings)
    partial_realized_pnl = round(sum(float(h.get("realized_pnl") or 0.0) for h in holdings_evaluated), 0)
    completed_realized_pnl = round(sum(float(c.get("realized_pnl") or 0.0) for c in completed_holdings_data), 0)
    total_realized_pnl = round(partial_realized_pnl + completed_realized_pnl, 0)

    total_sell_proceeds = round(
        sum(float(h.get("total_sell_amount") or 0.0) for h in holdings_evaluated)
        + sum(float(c.get("total_sell_amount") or 0.0) for c in completed_holdings_data),
        0,
    )
    total_realized_cost = round(total_sell_proceeds - total_realized_pnl, 0)
    total_realized_return_pct = (
        round((total_realized_pnl / total_realized_cost) * 100.0, 2) if total_realized_cost > 0 else 0.0
    )

    sell_journals = [
        j for j in all_journal_serialized
        if str(j.get("trade_type") or "").upper() in ("PARTIAL_SELL", "FULL_SELL", "SELL")
    ]
    win_count = sum(1 for j in sell_journals if float(j.get("realized_pnl") or 0.0) > 0)
    loss_count = sum(1 for j in sell_journals if float(j.get("realized_pnl") or 0.0) < 0)
    if win_count == 0 and loss_count == 0 and completed_holdings_data:
        win_count = sum(1 for c in completed_holdings_data if float(c.get("realized_pnl") or 0.0) > 0)
        loss_count = sum(1 for c in completed_holdings_data if float(c.get("realized_pnl") or 0.0) < 0)
    win_rate_pct = (
        round((win_count / (win_count + loss_count)) * 100.0, 1) if (win_count + loss_count) > 0 else 0.0
    )

    compliance = compute_portfolio_compliance(holdings_evaluated)
    triggered_alerts = evaluate_and_dispatch_alerts(
        holdings_evaluated=holdings_evaluated,
        watchlist_evaluated=watchlist_evaluated,
        top_briefing=top_briefing,
    )

    market_open = is_krx_market_open() or any(
        str(q.get("market_status", "")).upper() in ("OPEN", "TRADING")
        for q in quotes_map.values()
    )

    return {
        "refreshed_at": kst_now().strftime("%Y-%m-%d %H:%M:%S KST"),
        "auto_refresh_minutes": auto_refresh_min,
        "refresh_interval_seconds": auto_refresh_min * 60,
        "is_market_open": market_open,
        "gcp_project_id": gcp_project,
        "active_llm_model": llm_model,
        "catalog_sync": get_catalog_sync_status(),
        "top_briefing": top_briefing,
        "portfolio_summary": {
            "holdings_count": len(holdings_evaluated),
            "completed_count": len(completed_holdings_data),
            "watchlist_count": len(watchlist_evaluated),
            "total_invested": total_invested,
            "total_valuation": total_valuation,
            "total_recommended_stop_loss": total_recommended_stop_loss,
            "total_diff": total_diff,
            "total_return_pct": total_return_pct,
            "total_realized_pnl": total_realized_pnl,
            "partial_realized_pnl": partial_realized_pnl,
            "completed_realized_pnl": completed_realized_pnl,
            "total_sell_proceeds": total_sell_proceeds,
            "total_realized_cost": total_realized_cost,
            "total_realized_return_pct": total_realized_return_pct,
            "win_count": win_count,
            "loss_count": loss_count,
            "win_rate_pct": win_rate_pct,
            "compliance": compliance,
        },
        "holdings": holdings_evaluated,
        "completed_holdings": completed_holdings_data,
        "watchlist": watchlist_evaluated,
        "journal_entries": journal_data,
        "newly_triggered_alerts": triggered_alerts,
    }


# ---------------------------------------------------------------------------
# Holdings + Trading Journal Integrated CRUD & Trade History (ADD_BUY / PARTIAL_SELL / FULL_SELL)
# ---------------------------------------------------------------------------

@app.post("/api/holdings", dependencies=[Depends(require_pin)])
async def api_create_holding(payload: HoldingCreate):
    """Register a holding and its Trading Journal entry simultaneously (or merge as ADD_BUY if merge_if_exists=True)."""
    stop_price = payload.stop_loss_price
    if not stop_price or stop_price <= 0:
        stop_price = round(payload.buy_price * (1.0 + payload.stop_loss_pct / 100.0))

    t_date = (payload.trade_date or "").strip() or kst_now().strftime("%Y-%m-%d")

    with SessionLocal() as db:
        if payload.merge_if_exists:
            existing = (
                db.query(Holding)
                .filter(Holding.ticker == payload.ticker.strip(), Holding.status == "HOLDING", Holding.quantity > 0)
                .first()
            )
            if existing:
                old_qty = existing.quantity
                old_price = existing.buy_price
                add_qty = payload.quantity
                add_price = payload.buy_price
                new_qty = old_qty + add_qty
                new_avg_price = round(((old_price * old_qty) + (add_price * add_qty)) / new_qty, 0)
                existing.buy_price = new_avg_price
                existing.quantity = new_qty
                existing.total_buy_amount = (existing.total_buy_amount or (old_price * old_qty)) + (add_price * add_qty)
                existing.stop_loss_pct = payload.stop_loss_pct
                existing.stop_loss_price = (
                    payload.stop_loss_price
                    if (payload.stop_loss_price and payload.stop_loss_price > 0)
                    else round(new_avg_price * (1.0 + payload.stop_loss_pct / 100.0))
                )
                if payload.buy_reason.strip():
                    existing.buy_reason = payload.buy_reason.strip()
                if payload.memo.strip():
                    existing.memo = payload.memo.strip()
                j = TradeJournal(
                    holding_id=existing.id,
                    trade_date=t_date,
                    ticker=existing.ticker,
                    name=existing.name,
                    trade_type="ADD_BUY",
                    quantity=add_qty,
                    unit_price=add_price,
                    total_amount=add_price * add_qty,
                    planned_stop_loss=existing.stop_loss_price,
                    avg_buy_price_at_trade=new_avg_price,
                    realized_pnl=0.0,
                    realized_return_pct=0.0,
                    remaining_quantity=new_qty,
                    reason=payload.buy_reason.strip() or f"추매 ({add_qty}주 @ {int(add_price):,}원 → 평단가 {int(new_avg_price):,}원)",
                    review_memo=payload.memo.strip(),
                )
                db.add(j)
                db.commit()
                h_id, j_id, h_ticker, h_name = existing.id, j.id, existing.ticker, existing.name
                sync_state_to_persistent_file()
                return {
                    "status": "merged_add_buy",
                    "id": h_id,
                    "journal_id": j_id,
                    "ticker": h_ticker,
                    "name": h_name,
                }

        next_order = db.query(Holding).count()
        h = Holding(
            sort_order=next_order,
            trade_date=t_date,
            ticker=payload.ticker.strip(),
            name=payload.name.strip(),
            market=payload.market.strip(),
            buy_price=payload.buy_price,
            quantity=payload.quantity,
            stop_loss_pct=payload.stop_loss_pct,
            stop_loss_price=stop_price,
            trailing_stop_pct=payload.trailing_stop_pct,
            peak_price=payload.buy_price,
            buy_reason=payload.buy_reason.strip(),
            memo=payload.memo.strip(),
            status="HOLDING",
            realized_pnl=0.0,
            total_buy_amount=payload.buy_price * payload.quantity,
            total_sell_amount=0.0,
            total_sold_quantity=0,
            avg_sell_price=0.0,
            closed_date="",
        )
        db.add(h)
        db.flush()
        j = TradeJournal(
            holding_id=h.id,
            trade_date=t_date,
            ticker=h.ticker,
            name=h.name,
            trade_type="BUY",
            quantity=h.quantity,
            unit_price=h.buy_price,
            total_amount=h.buy_price * h.quantity,
            planned_stop_loss=stop_price,
            avg_buy_price_at_trade=h.buy_price,
            realized_pnl=0.0,
            realized_return_pct=0.0,
            remaining_quantity=h.quantity,
            reason=h.buy_reason or "보유 종목 및 매매일지 통합 등록",
            review_memo=h.memo,
        )
        db.add(j)
        db.commit()
        db.refresh(h)
        h_id, j_id, h_ticker, h_name = h.id, j.id, h.ticker, h.name
    sync_state_to_persistent_file()
    return {
        "status": "created",
        "id": h_id,
        "journal_id": j_id,
        "ticker": h_ticker,
        "name": h_name,
    }


@app.post("/api/holdings/{holding_id}/trade", dependencies=[Depends(require_pin)])
async def api_record_holding_trade(holding_id: int, payload: HoldingTradeRequest):
    """Record an additional buy (ADD_BUY), partial sell (PARTIAL_SELL), or full sell (FULL_SELL) for a holding."""
    t_type = payload.trade_type.strip().upper()
    if t_type not in ("ADD_BUY", "PARTIAL_SELL", "FULL_SELL", "BUY", "SELL"):
        raise HTTPException(status_code=400, detail="유효하지 않은 거래 유형입니다. (ADD_BUY, PARTIAL_SELL, FULL_SELL)")

    t_date = (payload.trade_date or "").strip() or kst_now().strftime("%Y-%m-%d")

    with SessionLocal() as db:
        h = db.query(Holding).filter(Holding.id == holding_id).first()
        if not h:
            raise HTTPException(status_code=404, detail="보유 종목을 찾을 수 없습니다.")

        # Ensure initial BUY history exists in TradeJournal before appending subsequent trades
        existing_journals = (
            db.query(TradeJournal)
            .filter(TradeJournal.holding_id == h.id, TradeJournal.trade_type != "MEMO")
            .count()
        )
        if existing_journals == 0 and h.quantity > 0:
            db.add(
                TradeJournal(
                    holding_id=h.id,
                    trade_date=h.trade_date or t_date,
                    ticker=h.ticker,
                    name=h.name,
                    trade_type="BUY",
                    quantity=h.quantity,
                    unit_price=h.buy_price,
                    total_amount=round(h.buy_price * h.quantity, 0),
                    planned_stop_loss=h.stop_loss_price,
                    avg_buy_price_at_trade=h.buy_price,
                    realized_pnl=0.0,
                    realized_return_pct=0.0,
                    remaining_quantity=h.quantity,
                    reason=h.buy_reason or "초기 매수 보유분",
                    review_memo=h.memo or "",
                )
            )
            db.flush()

        if t_type in ("ADD_BUY", "BUY"):
            add_qty = int(payload.quantity)
            if add_qty <= 0:
                raise HTTPException(status_code=400, detail="추매 수량은 1주 이상이어야 합니다.")
            old_qty = max(int(h.quantity or 0), 0)
            old_price = float(h.buy_price or 0.0)
            add_price = float(payload.unit_price)

            new_qty = old_qty + add_qty
            new_avg_price = (
                round(((old_price * old_qty) + (add_price * add_qty)) / new_qty, 0)
                if old_qty > 0
                else round(add_price, 0)
            )
            prev_total_buy = h.total_buy_amount if (h.total_buy_amount and h.total_buy_amount > 0) else (old_price * old_qty)
            h.total_buy_amount = round(prev_total_buy + (add_price * add_qty), 0)
            h.buy_price = new_avg_price
            h.quantity = new_qty
            h.status = "HOLDING"
            h.closed_date = ""
            if payload.stop_loss_pct is not None:
                h.stop_loss_pct = payload.stop_loss_pct
            if payload.stop_loss_price is not None and payload.stop_loss_price > 0:
                h.stop_loss_price = payload.stop_loss_price
            else:
                h.stop_loss_price = round(new_avg_price * (1.0 + (h.stop_loss_pct or -10.0) / 100.0), 0)
            if add_price > (h.peak_price or 0):
                h.peak_price = add_price
            memo_text = (payload.review_memo or payload.memo or "").strip()
            if payload.reason.strip():
                h.buy_reason = payload.reason.strip()
            if memo_text:
                h.memo = memo_text

            j = TradeJournal(
                holding_id=h.id,
                trade_date=t_date,
                ticker=h.ticker,
                name=h.name,
                trade_type="ADD_BUY",
                quantity=add_qty,
                unit_price=add_price,
                total_amount=round(add_price * add_qty, 0),
                planned_stop_loss=h.stop_loss_price,
                avg_buy_price_at_trade=new_avg_price,
                realized_pnl=0.0,
                realized_return_pct=0.0,
                remaining_quantity=new_qty,
                reason=payload.reason.strip() or f"추가 매수(추매) {add_qty}주 @ {int(add_price):,}원 (갱신 평단가 {int(new_avg_price):,}원)",
                review_memo=memo_text,
            )
            db.add(j)
            db.commit()
            db.refresh(h)
            result = {
                "status": h.status,
                "holding_status": h.status,
                "holding_id": h.id,
                "journal_id": j.id,
                "trade_type": "ADD_BUY",
                "avg_buy_price": h.buy_price,
                "new_buy_price": h.buy_price,
                "remaining_quantity": h.quantity,
                "realized_pnl": 0.0,
                "total_realized_pnl": h.realized_pnl or 0.0,
                "total_holding_realized_pnl": h.realized_pnl or 0.0,
            }
        else:
            # PARTIAL_SELL or FULL_SELL
            cur_qty = int(h.quantity or 0)
            if cur_qty <= 0:
                raise HTTPException(status_code=400, detail="현재 매도 가능한 보유 수량이 없습니다.")
            sell_qty = cur_qty if t_type == "FULL_SELL" or int(payload.quantity or 0) <= 0 else int(payload.quantity)
            if sell_qty > cur_qty:
                raise HTTPException(
                    status_code=400,
                    detail=f"매도 수량({sell_qty}주)이 현재 보유 수량({cur_qty}주)을 초과할 수 없습니다.",
                )

            sell_price = float(payload.unit_price)
            avg_buy = float(h.buy_price)
            sell_proceeds = round(sell_price * sell_qty, 0)
            cost_basis = round(avg_buy * sell_qty, 0)
            trade_realized_pnl = round(sell_proceeds - cost_basis, 0)
            trade_realized_pct = round(((sell_price - avg_buy) / avg_buy) * 100.0, 2) if avg_buy > 0 else 0.0

            remaining_qty = cur_qty - sell_qty
            actual_type = "FULL_SELL" if remaining_qty <= 0 else "PARTIAL_SELL"

            prev_total_buy = h.total_buy_amount if (h.total_buy_amount and h.total_buy_amount > 0) else round(
                avg_buy * (cur_qty + (h.total_sold_quantity or 0)), 0
            )
            h.total_buy_amount = prev_total_buy
            h.realized_pnl = round((h.realized_pnl or 0.0) + trade_realized_pnl, 0)
            h.total_sell_amount = round((h.total_sell_amount or 0.0) + sell_proceeds, 0)
            h.total_sold_quantity = int(h.total_sold_quantity or 0) + sell_qty
            h.avg_sell_price = (
                round(h.total_sell_amount / h.total_sold_quantity, 0)
                if h.total_sold_quantity > 0
                else round(sell_price, 0)
            )
            h.quantity = remaining_qty

            if remaining_qty <= 0:
                h.status = "COMPLETED"
                h.closed_date = t_date
            else:
                h.status = "HOLDING"

            memo_text = (payload.review_memo or payload.memo or "").strip()
            if memo_text:
                h.memo = memo_text

            default_reason = (
                f"전량 매도 ({sell_qty}주 @ {int(sell_price):,}원 · 확정손익 {int(trade_realized_pnl):+,}원)"
                if actual_type == "FULL_SELL"
                else f"분할 매도 ({sell_qty}주 @ {int(sell_price):,}원 · 확정손익 {int(trade_realized_pnl):+,}원 · 잔여 {remaining_qty}주)"
            )
            j = TradeJournal(
                holding_id=h.id,
                trade_date=t_date,
                ticker=h.ticker,
                name=h.name,
                trade_type=actual_type,
                quantity=sell_qty,
                unit_price=sell_price,
                total_amount=sell_proceeds,
                planned_stop_loss=h.stop_loss_price,
                avg_buy_price_at_trade=avg_buy,
                realized_pnl=trade_realized_pnl,
                realized_return_pct=trade_realized_pct,
                remaining_quantity=remaining_qty,
                reason=payload.reason.strip() or default_reason,
                review_memo=memo_text,
            )
            db.add(j)
            db.commit()
            db.refresh(h)
            result = {
                "status": h.status,
                "holding_status": h.status,
                "holding_id": h.id,
                "journal_id": j.id,
                "trade_type": actual_type,
                "sold_quantity": sell_qty,
                "remaining_quantity": h.quantity,
                "avg_buy_price": h.buy_price,
                "realized_pnl": trade_realized_pnl,
                "realized_return_pct": trade_realized_pct,
                "total_realized_pnl": h.realized_pnl,
                "total_holding_realized_pnl": h.realized_pnl,
            }

    sync_state_to_persistent_file()
    return result


@app.put("/api/holdings/reorder", dependencies=[Depends(require_pin)])
async def api_reorder_holdings(payload: HoldingsReorderRequest):
    """Save the user's custom card display order (from long-press/drag) to DB and Cloud Firestore."""
    with SessionLocal() as db:
        rows = db.query(Holding).all()
        row_map = {r.id: r for r in rows}
        for idx, hid in enumerate(payload.holding_ids):
            if hid in row_map:
                row_map[hid].sort_order = idx
        db.commit()
    sync_state_to_persistent_file()
    return {"status": "reordered", "holding_ids": payload.holding_ids}


@app.put("/api/holdings/{holding_id}", dependencies=[Depends(require_pin)])
async def api_update_holding(holding_id: int, payload: HoldingUpdate):
    """Update both the holding and its linked Trading Journal entry."""
    with SessionLocal() as db:
        h = db.query(Holding).filter(Holding.id == holding_id).first()
        if not h:
            raise HTTPException(status_code=404, detail="보유 종목을 찾을 수 없습니다.")
        if payload.trade_date is not None and payload.trade_date.strip():
            h.trade_date = payload.trade_date.strip()
        if payload.buy_price is not None and payload.buy_price > 0:
            h.buy_price = payload.buy_price
            if payload.stop_loss_price is None:
                h.stop_loss_price = round(h.buy_price * (1.0 + h.stop_loss_pct / 100.0))
        if payload.quantity is not None and payload.quantity > 0:
            h.quantity = payload.quantity
        if payload.stop_loss_pct is not None:
            h.stop_loss_pct = payload.stop_loss_pct
        if payload.stop_loss_price is not None and payload.stop_loss_price > 0:
            h.stop_loss_price = payload.stop_loss_price
        if payload.trailing_stop_pct is not None:
            h.trailing_stop_pct = payload.trailing_stop_pct
        if payload.peak_price is not None and payload.peak_price > 0:
            h.peak_price = payload.peak_price
        if payload.buy_reason is not None:
            h.buy_reason = payload.buy_reason
        if payload.memo is not None:
            h.memo = payload.memo

        # Sync associated trading journal entry
        j = (
            db.query(TradeJournal)
            .filter(TradeJournal.holding_id == h.id, TradeJournal.trade_type != "MEMO")
            .order_by(TradeJournal.id.desc())
            .first()
        )
        if j:
            if h.trade_date:
                j.trade_date = h.trade_date
            j.quantity = h.quantity
            j.unit_price = h.buy_price
            j.total_amount = h.buy_price * h.quantity
            j.planned_stop_loss = h.stop_loss_price
            j.reason = h.buy_reason
            j.review_memo = h.memo
        else:
            db.add(
                TradeJournal(
                    holding_id=h.id,
                    trade_date=h.trade_date or kst_now().strftime("%Y-%m-%d"),
                    ticker=h.ticker,
                    name=h.name,
                    trade_type="BUY",
                    quantity=h.quantity,
                    unit_price=h.buy_price,
                    total_amount=h.buy_price * h.quantity,
                    planned_stop_loss=h.stop_loss_price,
                    reason=h.buy_reason,
                    review_memo=h.memo,
                )
            )

        db.commit()
        updated_id = h.id
    sync_state_to_persistent_file()
    return {"status": "updated", "id": updated_id}


@app.delete("/api/holdings/{holding_id}", dependencies=[Depends(require_pin)])
async def api_delete_holding(holding_id: int):
    with SessionLocal() as db:
        h = db.query(Holding).filter(Holding.id == holding_id).first()
        if not h:
            raise HTTPException(status_code=404, detail="보유 종목을 찾을 수 없습니다.")
        db.query(TradeJournal).filter(TradeJournal.holding_id == holding_id).delete()
        db.delete(h)
        db.commit()
    sync_state_to_persistent_file()
    return {"status": "deleted", "id": holding_id}


# ---------------------------------------------------------------------------
# Watchlist (관심 종목) CRUD & 1-Click Conversion to Holding + Journal
# ---------------------------------------------------------------------------

@app.post("/api/watchlist", dependencies=[Depends(require_pin)])
async def api_create_watchlist(payload: WatchlistCreate):
    with SessionLocal() as db:
        w = WatchlistItem(
            ticker=payload.ticker.strip(),
            name=payload.name.strip(),
            market=payload.market.strip(),
            target_buy_price=payload.target_buy_price,
            watch_reason=payload.watch_reason.strip(),
        )
        db.add(w)
        db.commit()
        db.refresh(w)
        w_id, w_ticker, w_name = w.id, w.ticker, w.name
    sync_state_to_persistent_file()
    return {"status": "created", "id": w_id, "ticker": w_ticker, "name": w_name}


@app.delete("/api/watchlist/{watchlist_id}", dependencies=[Depends(require_pin)])
async def api_delete_watchlist(watchlist_id: int):
    with SessionLocal() as db:
        w = db.query(WatchlistItem).filter(WatchlistItem.id == watchlist_id).first()
        if not w:
            raise HTTPException(status_code=404, detail="관심 종목을 찾을 수 없습니다.")
        db.delete(w)
        db.commit()
    sync_state_to_persistent_file()
    return {"status": "deleted", "id": watchlist_id}


@app.post("/api/watchlist/{watchlist_id}/convert", dependencies=[Depends(require_pin)])
async def api_convert_watchlist_to_holding(watchlist_id: int, payload: WatchlistConvert):
    """Convert a Watchlist item into a Portfolio Holding and record in Trading Journal."""
    with SessionLocal() as db:
        w = db.query(WatchlistItem).filter(WatchlistItem.id == watchlist_id).first()
        if not w:
            raise HTTPException(status_code=404, detail="관심 종목을 찾을 수 없습니다.")

        stop_price = round(payload.buy_price * (1.0 + payload.stop_loss_pct / 100.0))
        reason = payload.buy_reason.strip() or w.watch_reason or "관심 종목 매수 타이밍 포착 전환"
        memo = payload.memo.strip() or f"관심종목(매수타이밍 점수 {w.last_buy_score:.1f}점)에서 전환"
        t_date = (payload.trade_date or "").strip() or kst_now().strftime("%Y-%m-%d")

        h = Holding(
            trade_date=t_date,
            ticker=w.ticker,
            name=w.name,
            market=w.market,
            buy_price=payload.buy_price,
            quantity=payload.quantity,
            stop_loss_pct=payload.stop_loss_pct,
            stop_loss_price=stop_price,
            trailing_stop_pct=-5.0,
            peak_price=payload.buy_price,
            buy_reason=reason,
            memo=memo,
        )
        db.add(h)
        db.flush()
        db.add(
            TradeJournal(
                holding_id=h.id,
                trade_date=t_date,
                ticker=w.ticker,
                name=w.name,
                trade_type="BUY",
                quantity=payload.quantity,
                unit_price=payload.buy_price,
                total_amount=payload.buy_price * payload.quantity,
                planned_stop_loss=stop_price,
                reason=reason,
                review_memo=memo,
            )
        )
        db.delete(w)
        db.commit()
        db.refresh(h)
        h_id, h_ticker, h_name = h.id, h.ticker, h.name
    sync_state_to_persistent_file()
    return {"status": "converted", "holding_id": h_id, "ticker": h_ticker, "name": h_name}


# ---------------------------------------------------------------------------
# Holding Memo (종목 메모 · 간편 매매일지) Routes
# ---------------------------------------------------------------------------

@app.post("/api/holdings/{holding_id}/memos", dependencies=[Depends(require_pin)])
async def api_add_holding_memo(holding_id: int, payload: HoldingMemoCreate):
    text_val = payload.text.strip()
    if not text_val:
        raise HTTPException(status_code=400, detail="메모 내용을 입력해 주세요.")
    with SessionLocal() as db:
        h = db.query(Holding).filter(Holding.id == holding_id).first()
        if not h:
            raise HTTPException(status_code=404, detail="보유 종목을 찾을 수 없습니다.")
        entry = TradeJournal(
            holding_id=h.id,
            trade_date=payload.memo_date or kst_now().strftime("%Y-%m-%d"),
            ticker=h.ticker,
            name=h.name,
            trade_type="MEMO",
            quantity=0,
            unit_price=0.0,
            total_amount=0.0,
            remaining_quantity=h.quantity,
            reason="",
            review_memo=text_val,
        )
        db.add(entry)
        db.commit()
        db.refresh(entry)
        memo_id = entry.id
        memo_date = entry.trade_date
    sync_state_to_persistent_file()
    return {"status": "created", "id": memo_id, "memo_date": memo_date, "text": text_val}


@app.delete("/api/holdings/{holding_id}/memos/{memo_id}", dependencies=[Depends(require_pin)])
async def api_delete_holding_memo(holding_id: int, memo_id: int):
    with SessionLocal() as db:
        row = (
            db.query(TradeJournal)
            .filter(
                TradeJournal.id == memo_id,
                TradeJournal.holding_id == holding_id,
                TradeJournal.trade_type == "MEMO",
            )
            .first()
        )
        if not row:
            raise HTTPException(status_code=404, detail="메모를 찾을 수 없습니다.")
        db.delete(row)
        db.commit()
    sync_state_to_persistent_file()
    return {"status": "deleted", "id": memo_id}


@app.post("/api/holdings/{holding_id}/price-strategy", dependencies=[Depends(require_pin)])
async def api_holding_price_strategy(holding_id: int):
    """LLM-based 적정 매수/매도 가격 분석 (시장 상황 + 매물대 + 뉴스 + 원칙 손절선 취합)."""
    with SessionLocal() as db:
        h = db.query(Holding).filter(Holding.id == holding_id).first()
        if not h:
            raise HTTPException(status_code=404, detail="보유 종목을 찾을 수 없습니다.")
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        llm_model = setting.llm_model if setting else "gemini-3.8-flash"
        h_info = {
            "ticker": h.ticker,
            "name": h.name,
            "buy_price": float(h.buy_price or 0.0),
            "quantity": int(h.quantity or 0),
            "stop_loss_price": float(h.stop_loss_price or 0.0),
            "stop_loss_pct": float(h.stop_loss_pct or -10.0),
            "trailing_stop_pct": float(h.trailing_stop_pct or -5.0),
            "peak_price": float(h.peak_price or 0.0),
            "buy_reason": h.buy_reason or "",
        }

    t = h_info["ticker"]
    quotes_map, top_briefing = await asyncio.gather(
        fetch_realtime_quotes([t]), fetch_market_top_briefing(force=False)
    )
    q_info = quotes_map.get(t, {}) or {}
    cur_price = float(q_info.get("current_price") or h_info["buy_price"])
    async with httpx.AsyncClient(headers=HEADERS, timeout=7.0) as client:
        v_info, n_info, vp_info = await asyncio.gather(
            fetch_stock_valuation(client, t),
            fetch_stock_news(client, t),
            fetch_stock_volume_profile(client, t, current_price=cur_price),
        )

    strategy = build_price_strategy(
        holding=h_info,
        quote=q_info,
        valuation=v_info,
        news=n_info,
        volume_profile=vp_info,
        market_indices=(top_briefing or {}).get("indices", {}),
        llm_model=llm_model,
    )
    return strategy


# ---------------------------------------------------------------------------
# Trading Journal Routes
# ---------------------------------------------------------------------------

@app.get("/api/journal", dependencies=[Depends(require_pin)])
async def api_get_journal():
    with SessionLocal() as db:
        rows = (
            db.query(TradeJournal)
            .filter(TradeJournal.trade_type != "MEMO")
            .order_by(TradeJournal.id.desc())
            .limit(200)
            .all()
        )
        return [
            {
                "id": r.id,
                "holding_id": r.holding_id,
                "trade_date": r.trade_date,
                "ticker": r.ticker,
                "name": r.name,
                "trade_type": r.trade_type,
                "quantity": r.quantity,
                "unit_price": r.unit_price,
                "total_amount": r.total_amount,
                "planned_stop_loss": r.planned_stop_loss,
                "avg_buy_price_at_trade": r.avg_buy_price_at_trade or r.unit_price,
                "realized_pnl": r.realized_pnl or 0.0,
                "realized_return_pct": r.realized_return_pct or 0.0,
                "remaining_quantity": r.remaining_quantity if r.remaining_quantity is not None else 0,
                "reason": r.reason,
                "review_memo": r.review_memo,
                "created_at": r.created_at.strftime("%Y-%m-%d %H:%M") if r.created_at else "",
            }
            for r in rows
        ]


@app.post("/api/journal", dependencies=[Depends(require_pin)])
async def api_create_journal(payload: JournalCreate):
    with SessionLocal() as db:
        entry = TradeJournal(
            trade_date=payload.trade_date or kst_now().strftime("%Y-%m-%d"),
            ticker=payload.ticker.strip(),
            name=payload.name.strip(),
            trade_type=payload.trade_type.upper(),
            quantity=payload.quantity,
            unit_price=payload.unit_price,
            total_amount=payload.unit_price * payload.quantity,
            planned_stop_loss=payload.planned_stop_loss,
            reason=payload.reason.strip(),
            review_memo=payload.review_memo.strip(),
        )
        db.add(entry)
        db.commit()
        db.refresh(entry)
        entry_id = entry.id
    sync_state_to_persistent_file()
    return {"status": "created", "id": entry_id}


@app.delete("/api/journal/{journal_id}", dependencies=[Depends(require_pin)])
async def api_delete_journal(journal_id: int):
    with SessionLocal() as db:
        row = db.query(TradeJournal).filter(TradeJournal.id == journal_id).first()
        if not row:
            raise HTTPException(status_code=404, detail="매매일지 항목을 찾을 수 없습니다.")
        db.delete(row)
        db.commit()
    sync_state_to_persistent_file()
    return {"status": "deleted", "id": journal_id}


# ---------------------------------------------------------------------------
# Admin / System Settings (PIN, LLM Version Management & Email Alerts)
# ---------------------------------------------------------------------------

def _sync_models_config_file(
    gcp_project_id: str, active_model: str, models_list: List[Dict[str, str]]
) -> None:
    models_path = os.path.join(BASE_DIR, "models_config.json")
    try:
        with open(models_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "provider": "Google Cloud Vertex AI",
                    "project_id": gcp_project_id,
                    "location": "global",
                    "updated_at": kst_now().strftime("%Y-%m-%d %H:%M:%S"),
                    "active_model": active_model,
                    "available_models": models_list,
                },
                f,
                ensure_ascii=False,
                indent=2,
            )
    except Exception:
        pass


@app.get("/api/settings", dependencies=[Depends(require_pin)])
async def api_get_settings():
    with SessionLocal() as db:
        s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        if not s:
            init_db()
            s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()

        try:
            avail_models = json.loads(s.available_models_json or "[]")
        except Exception:
            avail_models = DEFAULT_MODELS

        logs = db.query(AlertLog).order_by(AlertLog.id.desc()).limit(30).all()
        alert_logs = [
            {
                "id": l.id,
                "alert_type": l.alert_type,
                "ticker": l.ticker,
                "stock_name": l.stock_name,
                "title": l.title,
                "recipient_email": l.recipient_email,
                "delivery_status": l.delivery_status,
                "summary_text": l.summary_text,
                "html_body": l.html_body,
                "created_at": l.created_at.strftime("%Y-%m-%d %H:%M:%S KST"),
            }
            for l in logs
        ]

        return {
            "gcp_project_id": s.gcp_project_id,
            "llm_model": s.llm_model,
            "available_models": avail_models,
            "recipient_email": s.recipient_email,
            "email_alerts_enabled": s.email_alerts_enabled,
            "rapid_swing_threshold_pct": s.rapid_swing_threshold_pct,
            "market_shock_threshold_pct": s.market_shock_threshold_pct,
            "watchlist_buy_alert_score": s.watchlist_buy_alert_score,
            "default_stop_loss_pct": s.default_stop_loss_pct,
            "default_trailing_stop_pct": s.default_trailing_stop_pct,
            "alert_cooldown_minutes": s.alert_cooldown_minutes,
            "auto_refresh_minutes": s.auto_refresh_minutes if s.auto_refresh_minutes is not None else 0,
            "is_market_open": is_krx_market_open(),
            "pin_configured": True,
            "smtp_host": s.smtp_host,
            "smtp_port": s.smtp_port,
            "smtp_user": s.smtp_user,
            "smtp_configured": smtp_is_configured(s),
            "rdb_engine": "Google Cloud Firestore (min-demo-project-512802 / asia-northeast3)",
            "catalog_sync": get_catalog_sync_status(),
            "alert_logs": alert_logs,
        }


@app.put("/api/settings", dependencies=[Depends(require_pin)])
async def api_update_settings(payload: SettingsUpdate):
    with SessionLocal() as db:
        s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        if payload.gcp_project_id is not None:
            s.gcp_project_id = payload.gcp_project_id.strip()
        if payload.llm_model is not None:
            s.llm_model = payload.llm_model.strip()
        if payload.recipient_email is not None:
            s.recipient_email = payload.recipient_email.strip()
        if payload.email_alerts_enabled is not None:
            s.email_alerts_enabled = payload.email_alerts_enabled
        if payload.rapid_swing_threshold_pct is not None:
            s.rapid_swing_threshold_pct = payload.rapid_swing_threshold_pct
        if payload.market_shock_threshold_pct is not None:
            s.market_shock_threshold_pct = payload.market_shock_threshold_pct
        if payload.watchlist_buy_alert_score is not None:
            s.watchlist_buy_alert_score = payload.watchlist_buy_alert_score
        if payload.default_stop_loss_pct is not None:
            s.default_stop_loss_pct = payload.default_stop_loss_pct
        if payload.default_trailing_stop_pct is not None:
            s.default_trailing_stop_pct = payload.default_trailing_stop_pct
        if payload.alert_cooldown_minutes is not None:
            s.alert_cooldown_minutes = payload.alert_cooldown_minutes
        if payload.auto_refresh_minutes is not None and payload.auto_refresh_minutes in (0, 1, 3, 5, 10):
            s.auto_refresh_minutes = payload.auto_refresh_minutes
        if payload.new_pin is not None and len(payload.new_pin.strip()) >= 4:
            s.access_pin = payload.new_pin.strip()
        if payload.smtp_host is not None:
            s.smtp_host = payload.smtp_host.strip()
        if payload.smtp_port is not None:
            s.smtp_port = payload.smtp_port
        if payload.smtp_user is not None:
            s.smtp_user = payload.smtp_user.strip()
        if payload.smtp_password is not None and payload.smtp_password != "":
            s.smtp_password = payload.smtp_password

        try:
            avail_models = json.loads(s.available_models_json or "[]")
        except Exception:
            avail_models = DEFAULT_MODELS

        if s.llm_model and not any(m["id"] == s.llm_model for m in avail_models):
            avail_models.insert(
                0,
                {
                    "id": s.llm_model,
                    "label": f"{s.llm_model} (사용자 등록 모델)",
                    "description": "관리 화면에서 직접 지정한 최신 LLM 버전",
                },
            )
            s.available_models_json = json.dumps(avail_models, ensure_ascii=False)

        db.commit()
        active_pin_val = s.access_pin
        saved_llm_model = s.llm_model
        saved_recipient_email = s.recipient_email
        saved_auto_refresh = s.auto_refresh_minutes if s.auto_refresh_minutes is not None else 0
        _sync_models_config_file(s.gcp_project_id, s.llm_model, avail_models)
    sync_state_to_persistent_file()
    return {
        "status": "updated",
        "llm_model": saved_llm_model,
        "recipient_email": saved_recipient_email,
        "auto_refresh_minutes": saved_auto_refresh,
        "active_pin": active_pin_val,
    }


@app.post("/api/settings/models", dependencies=[Depends(require_pin)])
async def api_add_custom_llm_model(payload: CustomModelAdd):
    with SessionLocal() as db:
        s = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        try:
            avail_models = json.loads(s.available_models_json or "[]")
        except Exception:
            avail_models = list(DEFAULT_MODELS)

        model_id = payload.id.strip()
        existing = next((m for m in avail_models if m["id"] == model_id), None)
        if existing:
            existing["label"] = payload.label.strip()
            existing["description"] = payload.description.strip()
        else:
            avail_models.insert(
                0,
                {
                    "id": model_id,
                    "label": payload.label.strip(),
                    "description": payload.description.strip(),
                },
            )
        if payload.set_active:
            s.llm_model = model_id
        s.available_models_json = json.dumps(avail_models, ensure_ascii=False)
        db.commit()
        _sync_models_config_file(s.gcp_project_id, s.llm_model, avail_models)
    sync_state_to_persistent_file()
    return {
            "status": "added",
            "active_model": s.llm_model,
            "available_models": avail_models,
        }


@app.post("/api/settings/test-email", dependencies=[Depends(require_pin)])
async def api_send_test_email(recipient_email: Optional[str] = Query(default=None)):
    result = send_test_email_alert(recipient_override=recipient_email)
    status = result.get("delivery_status", "")
    return {
        "status": "ok",
        "sent": status == "SENT_SMTP",
        "message": describe_delivery_status(status),
        "alert": result,
    }



# ---------------------------------------------------------------------------
# 관심종목 LLM 매수 타이밍 애널리스트 리포트 & 메일 발송
# ---------------------------------------------------------------------------

DELIVERY_STATUS_MESSAGES = {
    "SENT_SMTP": "메일이 SMTP 서버에 정상 접수되어 발송되었습니다.",
    "NOT_SENT_NO_RECIPIENT": "수신 이메일 주소가 없어 발송하지 않았습니다.",
    "NOT_SENT_SMTP_NOT_CONFIGURED": "SMTP 발신 서버가 설정되지 않아 메일을 보내지 못했습니다. 관리 화면 > 이메일 발신 서버(SMTP)를 설정해 주세요.",
}


def describe_delivery_status(status: str) -> str:
    if status in DELIVERY_STATUS_MESSAGES:
        return DELIVERY_STATUS_MESSAGES[status]
    if status.startswith("FAILED_SMTP"):
        return f"SMTP 발송 실패: {status.split(':', 1)[-1].strip()} (서버 주소·포트·계정·앱 비밀번호를 확인해 주세요)"
    return status


def _load_watchlist_item(watchlist_id: int) -> Tuple[Dict[str, Any], int, str]:
    with SessionLocal() as db:
        w = db.query(WatchlistItem).filter(WatchlistItem.id == watchlist_id).first()
        if not w:
            raise HTTPException(status_code=404, detail="관심 종목을 찾을 수 없습니다.")
        holdings_count = db.query(Holding).filter(Holding.quantity > 0).count()
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        llm_model = setting.llm_model if setting else "gemini-3.8-flash"
        item = {
            "id": w.id,
            "ticker": w.ticker,
            "name": w.name,
            "market": w.market,
            "target_buy_price": w.target_buy_price or 0.0,
            "watch_reason": w.watch_reason or "",
        }
    return item, holdings_count, llm_model


@app.post("/api/watchlist/{watchlist_id}/analyst-report", dependencies=[Depends(require_pin)])
async def api_watchlist_analyst_report(watchlist_id: int, force_refresh: bool = Query(default=False)):
    item, holdings_count, llm_model = _load_watchlist_item(watchlist_id)
    return await generate_watchlist_report(item, holdings_count, llm_model, force=force_refresh)


@app.post("/api/watchlist/{watchlist_id}/analyst-report/email", dependencies=[Depends(require_pin)])
async def api_watchlist_analyst_report_email(watchlist_id: int, payload: ReportEmailRequest):
    item, holdings_count, llm_model = _load_watchlist_item(watchlist_id)
    report = await generate_watchlist_report(item, holdings_count, llm_model, force=payload.force_refresh)
    subject = f"[매수 타이밍 리포트] {report['name']}({report['ticker']}) — {report['rating']} · 종합 {report['overall_score']}점"
    with SessionLocal() as db:
        setting = db.query(SystemSetting).filter(SystemSetting.id == 1).first()
        recipient = (payload.recipient_email or setting.recipient_email or "").strip()
        status = await asyncio.to_thread(
            send_smtp_email, setting, recipient, subject, report_plain_text(report), report["html"]
        )
        log_entry = AlertLog(
            alert_key=f"WATCHLIST_REPORT:{watchlist_id}:{kst_now().strftime('%Y%m%d%H%M%S')}",
            alert_type="WATCHLIST_REPORT",
            ticker=report["ticker"],
            stock_name=report["name"],
            title=subject,
            recipient_email=recipient,
            delivery_status=status[:250],
            summary_text=report["one_line"],
            html_body=report["html"],
        )
        db.add(log_entry)
        db.commit()
        smtp_ready = smtp_is_configured(setting)
    return {
        "sent": status == "SENT_SMTP",
        "delivery_status": status,
        "message": describe_delivery_status(status),
        "recipient_email": recipient,
        "smtp_configured": smtp_ready,
        "subject": subject,
    }



# ---------------------------------------------------------------------------
# 데이터 백업 (JSON) — Android 앱 [설정 > 📥 데이터 가져오기]로 복원 가능한 형식
# ---------------------------------------------------------------------------

@app.get("/api/data/export", dependencies=[Depends(require_pin)])
async def api_export_backup():
    payload = build_export_payload(source="웹 버전 백업")
    stamp = kst_now().strftime("%Y%m%d_%H%M")
    filename = f"krx_dashboard_backup_{stamp}.json"
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
