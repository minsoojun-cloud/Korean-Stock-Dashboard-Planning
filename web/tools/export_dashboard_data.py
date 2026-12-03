"""Export the dashboard's persisted Firestore state to a portable JSON file.

The output file can be imported into the Android app (설정 > 데이터 가져오기).
Secrets (access PIN, SMTP password/account) are intentionally EXCLUDED.

Usage:
  GOOGLE_CLOUD_PROJECT=min-demo-project-512802 .venv/bin/python tools/export_dashboard_data.py OUTPUT.json
"""

from __future__ import annotations

import datetime
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.database import FIRESTORE_COLLECTION, get_firestore_client  # noqa: E402

EXPORT_FORMAT = "krx-stock-dashboard-export"
EXPORT_VERSION = 1

SETTINGS_KEYS = [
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


def build_export() -> dict:
    fs = get_firestore_client()
    if fs is None:
        raise SystemExit("Firestore client unavailable (check credentials / GOOGLE_CLOUD_PROJECT).")
    settings = fs.collection(FIRESTORE_COLLECTION).document("settings").get().to_dict() or {}
    portfolio = fs.collection(FIRESTORE_COLLECTION).document("portfolio").get().to_dict() or {}

    kst = datetime.timezone(datetime.timedelta(hours=9))
    return {
        "format": EXPORT_FORMAT,
        "version": EXPORT_VERSION,
        "exported_at": datetime.datetime.now(kst).strftime("%Y-%m-%d %H:%M:%S KST"),
        "source": f"Cloud Firestore ({os.environ.get('GOOGLE_CLOUD_PROJECT', '')}/{FIRESTORE_COLLECTION})",
        "notes": "PIN 번호와 SMTP 계정·비밀번호 등 보안 정보는 포함되지 않습니다. 앱에서 새로 설정하세요.",
        "settings": {k: settings.get(k) for k in SETTINGS_KEYS if k in settings},
        "holdings": portfolio.get("holdings", []),
        "watchlist": portfolio.get("watchlist", []),
        "trade_journal": portfolio.get("trade_journal", []),
    }


def main() -> None:
    out_path = sys.argv[1] if len(sys.argv) > 1 else "krx_dashboard_export.json"
    data = build_export()
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, default=str)
    print(
        f"Exported to {out_path}: holdings={len(data['holdings'])}, "
        f"watchlist={len(data['watchlist'])}, trade_journal={len(data['trade_journal'])}"
    )


if __name__ == "__main__":
    main()
