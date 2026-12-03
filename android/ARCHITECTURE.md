# 한국 주식관리 대시보드 — Android 단독 실행 앱 (Standalone APK) 아키텍처 계약서

원본 웹앱(Python FastAPI + Firestore + Vertex AI): `/usr/local/google/home/minsoojun/work/stock_management_dashboard_kr`
Android 프로젝트 루트: `/usr/local/google/home/minsoojun/work/stock_dashboard_android`

## 목표
서버 없이 **폰 안에서 완전히 단독 실행**되는 Android 앱으로 만든다.
- UI: 기존 `static/index.html`을 WebView 로컬 asset(`file:///android_asset/www/index.html`)으로 그대로 재사용한다.
- 백엔드: Python 라우트와 로직을 **JavaScript로 1:1 포팅**한다(`assets/www/js/*.js`). 프론트엔드의 `apiFetch('/api/...')` 호출은 HTTP 대신 `LocalBackend.handle()`로 연결한다.
- 네트워크: Naver 시세·뉴스 API 호출은 CORS를 피하기 위해 **Java 네이티브 브리지**(`AndroidBridge.httpRequest`)로 수행한다.
- 저장소: Firestore 대신 **WebView localStorage**(JSON 한 덩어리)를 쓰고, JSON 가져오기/내보내기를 지원한다.
- LLM: Vertex AI 대신 **Gemini API(API Key)**를 쓴다. Key는 앱의 설정 메뉴에서 입력하고 Android EncryptedSharedPreferences에 저장한다.
- 메일: SMTP 대신 **Android 공유 인텐트(Gmail 작성 화면)**를 쓰고, 리포트 HTML 파일을 첨부한다.

## 디렉터리 구조
```
stock_dashboard_android/
  settings.gradle.kts, build.gradle.kts, gradle.properties, local.properties
  app/build.gradle.kts            # namespace/applicationId = com.minsoojun.krxstockdashboard, minSdk 24, target/compile 34
  app/src/main/AndroidManifest.xml
  app/src/main/java/com/minsoojun/krxstockdashboard/MainActivity.java   # WebView 호스트
  app/src/main/java/com/minsoojun/krxstockdashboard/AndroidBridge.java  # @JavascriptInterface
  app/src/main/res/...            # 아이콘(스티커 이미지 기반), strings, styles, xml/file_paths.xml
  app/src/main/assets/www/index.html        # 포팅한 UI
  app/src/main/assets/www/stickers/{happy,sad,serious}.png
  app/src/main/assets/www/js/native_http.js       # 브리지 래퍼 (S2 담당)
  app/src/main/assets/www/js/market_service.js    # (S2)
  app/src/main/assets/www/js/stock_catalog.js     # (S2)
  app/src/main/assets/www/js/principles_engine.js # (S3)
  app/src/main/assets/www/js/llm_client.js        # (S3)
  app/src/main/assets/www/js/analyst_report.js    # (S3)
  app/src/main/assets/www/js/local_store.js       # (S4)
  app/src/main/assets/www/js/local_backend.js     # (S4)
  tests/node/*.test.mjs  (또는 .js)  # Node 22 기반 검증 (각 담당자)
  build_apk.sh                       # (S1)
  keystore/release-key.jks           # (S1)
  dist/                              # 산출물 APK + 내보낸 JSON
```
모든 JS 파일은 **번들러 없는 일반 브라우저 스크립트**로 작성한다(ES 모듈 아님). 각 파일은 IIFE로 감싸고 하나의 전역 네임스페이스를 노출한다(`window.X = {...}`, Node에서는 `globalThis.X`). 테스트를 위해 끝에 `if (typeof module !== 'undefined') module.exports = X;`를 둔다.
index.html 로드 순서: native_http → stock_catalog → market_service → principles_engine → llm_client → analyst_report → local_store → local_backend → (기존 인라인 UI 스크립트).

## 1. 네이티브 브리지 계약 (Java ↔ JS)
Java는 `webView.addJavascriptInterface(new AndroidBridge(...), "AndroidBridge")`로 다음 메서드를 노출한다(모든 인자는 String).
| 메서드 | 동작 | 완료 콜백 (Java가 UI 스레드에서 `evaluateJavascript` 호출) |
|---|---|---|
| `httpRequest(requestId, optsJson)` | opts = `{method, url, headers:{}, body, charset, timeoutMs}`. 백그라운드 스레드에서 HttpURLConnection으로 요청하고, redirect를 따라간다. 문자셋은 opts.charset → Content-Type charset → 기본 UTF-8 순으로 정한다(EUC-KR 지원). 기본 User-Agent는 모바일 Chrome. | `window.__nativeHttpCallback(requestId, resultJson)`, result = `{ok:bool, status:int, text:string, error:string}` |
| `saveTextFile(requestId, filename, mimeType, content)` | SAF `ACTION_CREATE_DOCUMENT`로 저장 위치를 고르게 하고 UTF-8로 쓴다 | `window.__nativeFileSaved(requestId, resultJson)` `{ok, uri, error}` |
| `pickTextFile(requestId, mimeType)` | SAF `ACTION_OPEN_DOCUMENT`로 파일을 열어 UTF-8 텍스트로 읽는다 | `window.__nativeFilePicked(requestId, resultJson)` `{ok, name, text, error}` |
| `shareEmail(to, subject, plainText, html, attachmentFilename)` | HTML을 cacheDir/reports/에 쓰고 FileProvider로 첨부한 뒤, `ACTION_SEND`(EXTRA_EMAIL, EXTRA_SUBJECT, EXTRA_TEXT=plain, EXTRA_HTML_TEXT=html, EXTRA_STREAM)로 chooser를 띄운다 | 없음 (반환 "ok"/오류 문자열) |
| `secureGet(key)` / `secureSet(key, value)` / `secureRemove(key)` | EncryptedSharedPreferences(실패 시 private SharedPreferences로 대체). Gemini API Key와 PIN 해시를 저장하는 데 쓴다 | 동기 반환 |
| `openExternal(url)` | 외부 브라우저로 연다 | 동기 |
| `appVersion()` | versionName | 동기 |
| `toast(msg)` | Android Toast | 동기 |
WebView 설정: JS 사용, DOM storage 사용, `file://`에서 asset 접근 허용. `target=_blank`나 http(s) 링크 클릭은 `openExternal`로 외부 브라우저에서 연다. `window.open`도 가로챈다. 뒤로 가기 버튼: 열린 모달이 있으면 JS `window.__onAndroidBack()`이 true를 반환해 모달을 닫고, 아니면 앱을 종료한다.

## 2. `NativeHttp` (js/native_http.js)
```js
NativeHttp.request({method='GET', url, headers={}, body=null, charset=null, timeoutMs=10000}) -> Promise<{ok, status, text, error}>
NativeHttp.getText(url, opts?) -> Promise<string>          // !ok이면 throw
NativeHttp.getJson(url, opts?) -> Promise<any>
NativeHttp.postJson(url, bodyObj, opts?) -> Promise<{ok,status,json,text}>
```
- `window.AndroidBridge`가 있으면 브리지(requestId → Promise 맵)를 쓴다.
- 없으면 `fetch`로 대체한다(Node 22 / 데스크톱 Chrome 테스트용). charset 지정 시 `TextDecoder`로 디코딩한다.

## 3. 모듈 API (Python → JS 1:1, **반환 객체의 키 이름·구조는 Python 반환값과 동일한 snake_case**)
UI(index.html)가 기존 JSON 구조를 그대로 쓰므로 반드시 동일해야 한다. Python의 `httpx.AsyncClient`와 `force` 인자는 JS에서 `force` 옵션만 유지한다. 캐시 TTL도 Python과 같게 메모리 캐시로 둔다.

**MarketService** (← app/market_service.py)
- `fetchRealtimeQuotes(tickers)`, `fetchStockValuation(ticker, force)`, `fetchStockNews(ticker, force)`, `fetchMarketTopBriefing(force)`, `fetchStockVolumeProfile(ticker, currentPrice, force)`, `fetchStockFinancials(ticker, force)`, `getCachedChartBars(ticker)`, `cleanNumber(v)`
- KST 시간 처리는 `Date` + 9시간 오프셋 유틸로 한다. `isKrxMarketOpen(now?)`도 이 모듈에 둔다(← database.is_krx_market_open).

**StockCatalog** (← app/stock_catalog.py; DB 대신 localStorage 키 `krx_stock_catalog_v1`)
- `getChosung(text)`, `syncKrxCatalog(triggerType)`, `ensureMonthlyCatalogSync()`, `getCatalogSyncStatus()`, `searchStocks(query, limit=25, marketFilter='ALL')`
- 카탈로그가 없을 때 대비해 Python DB의 `krx_stocks` 테이블을 덤프한 시드 파일 `js/stock_catalog_seed.js`(`window.KRX_STOCK_SEED=[{ticker,name,market,close_price,market_cap_str}]`)를 둔다.

**PrinciplesEngine** (← app/principles_engine.py, 전부 동기 함수. 단 LLM을 쓰는 함수는 async)
- `computeOutlookGradient`, `computeBuyTimingBgGradient`, `analyzeStockNewsOutlook(ticker, stockName, changePct, newsList, llmModel, useLlm)` (async: useLlm이면 LlmClient 사용), `getGlobalPeerPbrReference({ticker, stockName, market, krPbr, isEtf})`, `evaluateHoldingPrinciples({...python kwargs camelCase})`, `evaluateWatchlistBuyTiming(targetBuyPrice, quote, valuation, outlook)`, `computePortfolioCompliance(holdingsEvaluated)`, `roundKrxTick(p)`, `buildPriceStrategy({holding, quote, valuation, news, volumeProfile, marketIndices, llmModel})` (async), `BULLISH_KEYWORDS`, `BEARISH_KEYWORDS`, `GLOBAL_PEER_PBR_CATALOG`

**LlmClient** (신규 — Gemini API Key 방식)
- `LlmClient.getApiKey()` / `setApiKey(k)`: AndroidBridge.secure* 사용, 없으면 localStorage `krx_gemini_api_key` 사용(데스크톱 테스트용)
- `LlmClient.generateText(model, prompt, {timeoutMs=60000}) -> Promise<string|null>`: `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`, 헤더 `x-goog-api-key`, body `{contents:[{role:'user',parts:[{text}]}]}`, 응답 `candidates[0].content.parts[*].text`를 합친다. Key가 없거나 오류면 null을 반환하고 `LlmClient.lastError`에 사유를 담는다. 모델 404 시 `listModels()` 결과 중 generateContent를 지원하는 첫 'flash' 모델로 1회 재시도한다.
- `LlmClient.generateJson(model, prompt)` → 응답에서 `{...}`를 추출해 JSON.parse한다(실패 시 null).
- `LlmClient.listModels() -> Promise<[{id,label,description}]>`: `GET /v1beta/models?pageSize=200`에서 generateContent를 지원하는 모델만 반환한다.
- `LlmClient.verifyKey(key) -> Promise<{ok, models, error}>`
- 기본 모델: `gemini-2.5-flash` (가져온 설정의 모델이 목록에 없으면 목록의 flash 모델로 대체)

**AnalystReport** (← app/analyst_report.py)
- `computeTechnicals`, `summarizeFinancials`, `summarizeMarket`, `summarizeNews`, `evaluateExpertPrinciples`, `buildRuleBasedPlan`, `generateWatchlistReport(item, holdingsCount, llmModel, force)` (async), `renderReportHtml(report)`, `reportPlainText(report)`, `EXPERT_PRINCIPLES`
- HTML은 Python과 같은 인라인 스타일·테이블 레이아웃으로 만든다(이메일 첨부 호환). 금지어(인물 이름)는 출력하지 않는다.

## 4. LocalStore / LocalBackend (S4)
**LocalStore** — localStorage 키 `krx_dashboard_state_v1`:
```json
{ "settings": { "llm_model", "auto_refresh_minutes"(기본 0), "recipient_email", "email_alerts_enabled", "rapid_swing_threshold_pct",
                "market_shock_threshold_pct", "watchlist_buy_alert_score", "default_stop_loss_pct", "default_trailing_stop_pct",
                "alert_cooldown_minutes", "available_models": [] },
  "holdings": [ /* Python Holding 컬럼과 동일 + created_at */ ],
  "watchlist": [ /* WatchlistItem 컬럼 */ ],
  "trade_journal": [ /* TradeJournal 컬럼 (trade_type MEMO 포함) */ ],
  "alert_logs": [], "next_ids": {"holding":N,"watchlist":N,"journal":N,"alert":N}, "updated_at": "" }
```
- PIN: 평문 저장 금지. `SHA-256(salt+pin)`을 `secureSet('pin_hash')`에 저장한다. 최초 실행 시 PIN 생성 화면을 보여준다(힌트·자릿수 표시 금지). PIN은 4~16자리.
- **가져오기 JSON 형식** = `dist/krx_dashboard_export_*.json` (`format: "krx-stock-dashboard-export", version: 1, settings, holdings, watchlist, trade_journal`). 가져올 때 전체 교체 또는 병합(티커 기준)을 선택할 수 있다. 내보내기도 같은 형식으로 저장한다(SAF).

**LocalBackend.handle(method, pathWithQuery, bodyObj) -> Promise<{status:int, data:any}>**: app/main.py의 모든 `/api/*` 라우트를 같은 요청·응답 형식으로 구현한다(대시보드, 보유종목 CRUD·거래·정렬·메모·적정가 분석, 관심종목 CRUD·전환·리포트·리포트 메일, 매매일지, 설정, 종목 검색·동기화).
- 리포트 메일 → `AndroidBridge.shareEmail`로 처리하고, 응답은 `{sent:true, delivery_status:'SHARED_TO_MAIL_APP', message:'메일 앱(Gmail 등)이 열렸습니다. 보내기를 눌러 발송하세요.'}`이다.
- 설정 GET 응답에 `gemini_api_key_configured`(bool, 키 자체는 절대 반환하지 않음), `available_models`, `llm_model` 등을 포함한다.
- 신규 라우트: `POST /api/settings/api-key {api_key}` (검증 후 저장), `DELETE /api/settings/api-key`, `GET /api/settings/llm-models`, `POST /api/data/import {json, mode:'replace'|'merge'}`, `GET /api/data/export` (내보낼 JSON 객체 반환), `POST /api/auth/setup {pin}`.

**index.html 포팅 (S4)**:
`apiFetch`를 LocalBackend 기반의 Response 유사 객체(`{ok,status,json:async()=>data}`)로 교체한다. `fetch('/api/auth/verify')` 2곳도 교체한다. `/static/stickers/`는 `stickers/`로 바꾼다. Firestore·GCP·SMTP·Cloud Run 문구를 제거하고 "기기 내부 저장소" 문구로 바꾼다. 설정 모달에 다음을 추가한다:
- **🔑 Gemini API Key** 입력란(password)과 [키 확인·저장] [삭제] 버튼. 키는 마스킹 상태만 표시한다
- 모델 선택(목록 불러오기)
- **📥 데이터 가져오기(JSON)** / **📤 데이터 내보내기(JSON)**
- PIN 변경

SMTP 섹션은 삭제하고, 메일 버튼 문구는 "📧 메일 앱으로 보내기"로 바꾼다. 모바일 레이아웃을 우선하고, 안드로이드 뒤로 가기 처리(`window.__onAndroidBack`)를 넣는다.

## 5. 공통 규칙
- 금지어(이광수, 김재동, 김광수, 이재동, 박시동, 권다영, 12시에 만나요, 겸손은힘들다)는 코드·HTML·JSON 출력 어디에도 넣지 않는다. 테스트로 확인한다.
- PIN 힌트(••••, ****)를 표시하지 않는다.
- 각 담당자는 Node 22(`/usr/local/google/home/minsoojun/.local/bin/node`) 테스트를 `tests/node/`에 작성하고 실행한다. 데이터 계층은 실제 Naver 데이터를 써서 Python 결과와 키 구조를 비교한다(Python venv: `/usr/local/google/home/minsoojun/work/stock_management_dashboard_kr/.venv/bin/python`).
- 원본 웹앱 디렉터리의 파일은 **수정하지 않는다**(읽기만 한다).
