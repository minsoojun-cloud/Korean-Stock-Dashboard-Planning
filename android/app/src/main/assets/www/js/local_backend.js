/*
 * LocalBackend — on-device port of the FastAPI routes in app/main.py (S4).
 *
 *   LocalBackend.handle(method, pathWithQuery, bodyObj) -> Promise<{status:int, data:any}>
 *
 * Every /api/* route of the original app is implemented with the same request / response JSON,
 * plus the Android-only routes of ARCHITECTURE.md section 4:
 *   GET  /api/auth/status                 {pin_configured}
 *   POST /api/auth/setup   {pin}          first-launch PIN creation (only when no PIN exists)
 *   POST /api/settings/api-key {api_key}  verify with Gemini API then store (never returned)
 *   DELETE /api/settings/api-key
 *   GET  /api/settings/llm-models
 *   POST /api/settings/llm-test
 *   POST /api/stocks/ask
 *   POST /api/stocks/analyze
 *   GET  /api/movers/reasons
 *   POST /api/data/import  {json, mode:'replace'|'merge'}
 *   GET  /api/data/export
 *
 * Differences from the server (by design for a single-user phone app):
 *   - Auth is an in-memory session unlocked by /api/auth/verify or /api/auth/setup (no PIN header).
 *   - The PIN and the Gemini API key are never returned from any route (no `active_pin`).
 *   - Email alerts are recorded as in-app notifications (delivery_status IN_APP_NOTIFIED);
 *     the analyst report email opens the Android mail app via AndroidBridge.shareEmail.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------------------
  // Module accessors (resolved lazily so script order / test stubs are flexible)
  // ---------------------------------------------------------------------------
  function LS() {
    var m = root.LocalStore;
    if (!m) throw new Error('LocalStore is not loaded');
    return m;
  }
  function MS() { return root.MarketService || null; }
  function PE() { return root.PrinciplesEngine || null; }
  function LLM() { return root.LlmClient || null; }
  function AR() { return root.AnalystReport || null; }
  function SC() { return root.StockCatalog || null; }

  var NO_KEY_MESSAGE = 'Gemini API Key가 설정되지 않아 규칙 기반 분석 결과를 표시합니다. ⚙️ 관리 화면(설정)에서 Gemini API Key를 입력하면 LLM 분석을 사용할 수 있습니다.';

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function HttpError(status, detail, extra) {
    this.status = status;
    this.detail = detail;
    this.extra = extra || null;
  }

  function util() { return LS().util; }
  function pyRound(x, nd) { return util().pyRound(x, nd); }
  function today() { return util().kstDateStr(); }
  function nowStr() { return util().kstDateTimeStr(); }
  function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }

  function truthy(v) {
    if (v === null || v === undefined) return false;
    if (typeof v === 'number') return v !== 0 && !isNaN(v);
    if (typeof v === 'string') return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return !!v;
  }
  function or_(a, b) { return truthy(a) ? a : b; }

  function qbool(v, dflt) {
    if (v === null || v === undefined || v === '') return !!dflt;
    var s = String(v).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on', 't', 'y'].indexOf(s) >= 0) return true;
    if (['0', 'false', 'no', 'off', 'f', 'n'].indexOf(s) >= 0) return false;
    throw new HttpError(422, '불리언 값이 올바르지 않습니다: ' + v);
  }

  function fmtComma(n) {
    var v = Math.trunc(Number(n) || 0);
    var s = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (v < 0 ? '-' : '') + s;
  }
  function fmtSignedComma(n) {
    var v = Math.trunc(Number(n) || 0);
    return (v >= 0 ? '+' : '-') + fmtComma(Math.abs(v));
  }
  function fmtFixed(n, d, signed) {
    var v = Number(n) || 0;
    var s = v.toFixed(d);
    if (signed && v >= 0 && s.charAt(0) !== '-') s = '+' + s;
    return s;
  }
  function fmtComma0(n) { // python "{x:,.0f}"
    var v = pyRound(Number(n) || 0, 0);
    return fmtComma(v);
  }
  function fmtPySigned(n) { // python "{x:+,}" for int or float
    var v = Number(n) || 0;
    if (Number.isInteger(v)) return fmtSignedComma(v);
    var parts = Math.abs(v).toString().split('.');
    return (v >= 0 ? '+' : '-') + fmtComma(Number(parts[0])) + '.' + parts[1];
  }

  // --- body validation (pydantic-like, messages in Korean) ---
  function bodyObj(body) {
    if (body === null || body === undefined || body === '') return {};
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { throw new HttpError(422, '요청 본문 JSON 형식이 올바르지 않습니다.'); }
    }
    if (typeof body !== 'object' || Array.isArray(body)) throw new HttpError(422, '요청 본문은 JSON 객체여야 합니다.');
    return body;
  }
  function has(b, k) { return Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined; }
  function vStr(b, k, opts) {
    opts = opts || {};
    if (!has(b, k) || b[k] === null) {
      if (opts.required) throw new HttpError(422, "필수 항목 '" + k + "'이(가) 없습니다.");
      return opts.nullable ? null : (opts.dflt !== undefined ? opts.dflt : '');
    }
    var v = b[k];
    if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
    if (typeof v !== 'string') throw new HttpError(422, "'" + k + "'은(는) 문자열이어야 합니다.");
    if (opts.min !== undefined && v.length < opts.min) throw new HttpError(422, "'" + k + "'은(는) " + opts.min + '자 이상이어야 합니다.');
    if (opts.max !== undefined && v.length > opts.max) throw new HttpError(422, "'" + k + "'은(는) " + opts.max + '자 이하여야 합니다.');
    return v;
  }
  function vNum(b, k, opts) {
    opts = opts || {};
    if (!has(b, k) || b[k] === null) {
      if (opts.required) throw new HttpError(422, "필수 항목 '" + k + "'이(가) 없습니다.");
      return opts.nullable ? null : opts.dflt;
    }
    var raw = b[k];
    if (typeof raw === 'boolean') raw = raw ? 1 : 0;
    if (typeof raw === 'string' && raw.trim() === '') throw new HttpError(422, "'" + k + "'은(는) 숫자여야 합니다.");
    var n = Number(raw);
    if (!isFinite(n)) throw new HttpError(422, "'" + k + "'은(는) 숫자여야 합니다.");
    if (opts.int) {
      if (!Number.isInteger(n)) throw new HttpError(422, "'" + k + "'은(는) 정수여야 합니다.");
    }
    if (opts.gt !== undefined && !(n > opts.gt)) throw new HttpError(422, "'" + k + "'은(는) " + opts.gt + '보다 커야 합니다.');
    if (opts.ge !== undefined && !(n >= opts.ge)) throw new HttpError(422, "'" + k + "'은(는) " + opts.ge + ' 이상이어야 합니다.');
    if (opts.le !== undefined && !(n <= opts.le)) throw new HttpError(422, "'" + k + "'은(는) " + opts.le + ' 이하여야 합니다.');
    return n;
  }
  function vBool(b, k, opts) {
    opts = opts || {};
    if (!has(b, k) || b[k] === null) return opts.nullable ? null : !!opts.dflt;
    var v = b[k];
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    return qbool(v, opts.dflt);
  }
  function qInt(q, k, dflt, ge, le) {
    var raw = q.get(k);
    if (raw === null || raw === '') return dflt;
    var n = Number(raw);
    if (!Number.isInteger(n)) throw new HttpError(422, "'" + k + "'은(는) 정수여야 합니다.");
    if (ge !== undefined && n < ge) throw new HttpError(422, "'" + k + "'은(는) " + ge + ' 이상이어야 합니다.');
    if (le !== undefined && n > le) throw new HttpError(422, "'" + k + "'은(는) " + le + ' 이하여야 합니다.');
    return n;
  }

  async function mapPool(items, limit, fn) {
    var out = new Array(items.length);
    var next = 0;
    async function worker() {
      while (next < items.length) {
        var idx = next++;
        out[idx] = await fn(items[idx], idx);
      }
    }
    var workers = [];
    for (var i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
    await Promise.all(workers);
    return out;
  }

  async function safe(promiseFn, dflt) {
    try {
      var v = await promiseFn();
      return (v === undefined || v === null) ? dflt : v;
    } catch (e) {
      return dflt;
    }
  }

  function hasApiKey() {
    var llm = LLM();
    if (!llm) return false;
    try {
      if (typeof llm.hasApiKey === 'function') return !!llm.hasApiKey();
      if (typeof llm.getApiKey === 'function') return !!String(llm.getApiKey() || '').trim();
    } catch (e) { /* ignore */ }
    return false;
  }

  function settings() { return LS().state().settings; }

  /** Model actually sent to the Gemini API (imported ids such as 'gemini-3.8-flash' may not exist). */
  function effectiveModel() {
    // 사용자가 설정 화면에서 고른 Gemini 버전을 그대로 사용한다.
    // 단, API Key로 확인된 모델 목록이 있고 그 목록에 선택 모델이 없을 때만 사용 가능한 모델로 대체한다.
    var s = settings();
    var chosen = (s.llm_model || '').trim() || LS().DEFAULT_LLM_MODEL;
    var apiIds = (s.api_models && s.api_models.length) ? s.api_models.slice() : null;
    if (!apiIds) return chosen;
    var checks = s.model_checks || {};
    var chosenOk = !(checks[chosen] && checks[chosen].ok === false);
    if (chosenOk && (apiIds.indexOf(chosen) >= 0 || (s.custom_model_ids || []).indexOf(chosen) >= 0)) return chosen;
    // 선택 모델이 실제 호출 테스트에서 실패했으면, 응답이 확인된 모델 중 선호 순서대로 대체
    var okIds = apiIds.filter(function (id) { return checks[id] && checks[id].ok; });
    if (okIds.length) {
      var prefOk = [LS().DEFAULT_LLM_MODEL, 'gemini-flash-latest', 'gemini-3.8-flash'].find(function (id) { return okIds.indexOf(id) >= 0; });
      return prefOk || okIds.find(function (id) { return /flash/.test(id) && !/lite/.test(id); }) || okIds[0];
    }
    var llm = LLM();
    if (llm && typeof llm.resolveModel === 'function') {
      try { return llm.resolveModel(chosen, apiIds.map(function (id) { return { id: id }; })) || chosen; } catch (e) { /* fall through */ }
    }
    return chosen;
  }

  function catalogStatus() {
    var sc = SC();
    var dflt = { synced_month: '', total_count: 0, kospi_count: 0, kosdaq_count: 0, etf_count: 0, trigger_type: 'NONE', synced_at: '', next_auto_sync: '' };
    if (!sc || typeof sc.getCatalogSyncStatus !== 'function') return dflt;
    try { return sc.getCatalogSyncStatus() || dflt; } catch (e) { return dflt; }
  }

  function isMarketOpenNow() {
    var ms = MS();
    if (ms && typeof ms.isKrxMarketOpen === 'function') {
      try { return !!ms.isKrxMarketOpen(); } catch (e) { /* fall through */ }
    }
    var d = util().kstNow();
    var day = d.getUTCDay();
    if (day === 0 || day === 6) return false;
    var hhmm = d.getUTCHours() * 100 + d.getUTCMinutes();
    return hhmm >= 830 && hhmm <= 1540;
  }

  // Pass both camelCase (contract) and snake_case keys to engine kwargs objects.
  function kw(obj) {
    var out = {};
    Object.keys(obj).forEach(function (k) {
      out[k] = obj[k];
      var snake = k.replace(/[A-Z]/g, function (c) { return '_' + c.toLowerCase(); });
      if (snake !== k) out[snake] = obj[k];
    });
    return out;
  }

  function sortedHoldings(st) {
    return st.holdings.slice().sort(function (a, b) {
      var sa = a.sort_order == null ? 0 : a.sort_order;
      var sb = b.sort_order == null ? 0 : b.sort_order;
      return (sa - sb) || (a.id - b.id);
    });
  }
  function findHolding(id) {
    var st = LS().state();
    return st.holdings.find(function (h) { return h.id === id; }) || null;
  }
  function createdAt16(v) { return v ? String(v).slice(0, 16) : ''; }
  function createdDate(v) { return v ? String(v).slice(0, 10) : ''; }

  function newJournal(fields) {
    var base = {
      id: LS().nextId('journal'), holding_id: null, trade_date: today(), ticker: '', name: '', trade_type: 'BUY',
      quantity: 0, unit_price: 0.0, total_amount: 0.0, planned_stop_loss: 0.0, avg_buy_price_at_trade: 0.0,
      realized_pnl: 0.0, realized_return_pct: 0.0, remaining_quantity: 0, reason: '', review_memo: '',
      created_at: nowStr(),
    };
    Object.keys(fields).forEach(function (k) { if (fields[k] !== undefined) base[k] = fields[k]; });
    if (base.planned_stop_loss === null) base.planned_stop_loss = 0.0;
    LS().state().trade_journal.push(base);
    return base;
  }

  function serializeJournal(r) {
    return {
      id: r.id,
      holding_id: r.holding_id,
      trade_date: r.trade_date,
      ticker: r.ticker,
      name: r.name,
      trade_type: r.trade_type,
      quantity: r.quantity,
      unit_price: r.unit_price,
      total_amount: r.total_amount,
      planned_stop_loss: r.planned_stop_loss,
      avg_buy_price_at_trade: or_(r.avg_buy_price_at_trade, r.unit_price),
      realized_pnl: or_(r.realized_pnl, 0.0),
      realized_return_pct: or_(r.realized_return_pct, 0.0),
      remaining_quantity: r.remaining_quantity != null ? r.remaining_quantity : 0,
      reason: r.reason,
      review_memo: r.review_memo,
      created_at: createdAt16(r.created_at),
    };
  }

  // ---------------------------------------------------------------------------
  // Session / auth
  // ---------------------------------------------------------------------------
  var _session = { authenticated: false, failures: 0, blockedUntil: 0 };

  function requireAuth() {
    if (!_session.authenticated) throw new HttpError(401, '권한이 없습니다. 올바른 PIN 번호를 입력해 주세요.');
  }

  async function apiAuthStatus() {
    return { pin_configured: LS().isPinConfigured(), authenticated: _session.authenticated };
  }

  async function apiAuthSetup(_p, _q, b) {
    if (LS().isPinConfigured()) throw new HttpError(409, '이미 PIN 번호가 설정되어 있습니다. 잠금 해제 후 관리 화면에서 변경해 주세요.');
    var pin = vStr(b, 'pin', { required: true }).trim();
    var err = LS().validatePinFormat(pin);
    if (err) throw new HttpError(400, err);
    await LS().setPin(pin);
    _session.authenticated = true;
    _session.failures = 0;
    return { status: 'pin_configured' };
  }

  async function apiVerifyPin(_p, _q, b) {
    var pin = vStr(b, 'pin', { required: true, min: 1 });
    if (!LS().isPinConfigured()) throw new HttpError(409, 'PIN 번호가 아직 설정되지 않았습니다. 새 PIN 번호를 먼저 만들어 주세요.', { pin_configured: false });
    var now = Date.now();
    if (_session.blockedUntil > now) {
      var sec = Math.ceil((_session.blockedUntil - now) / 1000);
      throw new HttpError(429, 'PIN 입력 오류가 반복되어 ' + sec + '초 후에 다시 시도할 수 있습니다.');
    }
    var ok = await LS().verifyPin(pin.trim());
    if (!ok) {
      _session.authenticated = false;
      _session.failures += 1;
      if (_session.failures >= 5) {
        _session.blockedUntil = Date.now() + 30000 * Math.min(8, _session.failures - 4);
      }
      throw new HttpError(401, 'PIN 번호가 일치하지 않습니다.');
    }
    _session.authenticated = true;
    _session.failures = 0;
    _session.blockedUntil = 0;
    return { status: 'authenticated' };
  }

  async function apiChangePin(_p, _q, b) {
    var cur = vStr(b, 'current_pin', { nullable: true });
    var newPin = vStr(b, 'new_pin', { required: true, min: 4, max: 16 }).trim();
    if (!cur || !String(cur).trim()) throw new HttpError(400, '현재 PIN 번호를 입력해 주세요.');
    var ok = await LS().verifyPin(String(cur).trim());
    if (!ok) throw new HttpError(400, '현재 PIN 번호가 일치하지 않습니다.');
    var err = LS().validatePinFormat(newPin);
    if (err) throw new HttpError(400, err.indexOf('4~16') >= 0 ? '새 PIN 번호는 4자리 이상이어야 합니다. (최대 16자리)' : err);
    await LS().setPin(newPin);
    return { status: 'pin_updated' };
  }

  // ---------------------------------------------------------------------------
  // Stocks catalog
  // ---------------------------------------------------------------------------
  async function apiSearchStocks(_p, q) {
    var query = q.get('q') || '';
    var market = q.get('market') || 'ALL';
    var limit = qInt(q, 'limit', 25, 1, 100);
    var sc = SC();
    var items = [];
    if (sc && typeof sc.searchStocks === 'function') {
      items = (await sc.searchStocks(query, limit, market)) || [];
    }
    return { query: query, count: items.length, sync_status: catalogStatus(), items: items };
  }

  async function apiCatalogSyncStatus() { return catalogStatus(); }

  async function apiTriggerCatalogSync() {
    var sc = SC();
    if (!sc || typeof sc.syncKrxCatalog !== 'function') throw new HttpError(503, '종목 카탈로그 모듈이 로드되지 않았습니다.');
    var meta = await sc.syncKrxCatalog('MANUAL_ADMIN');
    return { status: 'ok', sync_meta: meta };
  }

  // ---------------------------------------------------------------------------
  // In-app alerts (port of alert_service.evaluate_and_dispatch_alerts without SMTP)
  // ---------------------------------------------------------------------------
  function parseKstTs(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''));
    if (!m) return 0;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - 9 * 3600 * 1000;
  }

  function serializeAlert(l) {
    return {
      id: l.id,
      alert_type: l.alert_type,
      title: l.title,
      recipient_email: l.recipient_email,
      delivery_status: l.delivery_status,
      summary_text: l.summary_text,
      created_at: (l.created_at || '') + ' KST',
    };
  }

  function addAlertLog(fields) {
    var st = LS().state();
    var log = {
      id: LS().nextId('alert'), alert_key: '', alert_type: '', ticker: '', stock_name: '', title: '',
      recipient_email: st.settings.recipient_email || '', delivery_status: 'IN_APP_NOTIFIED',
      summary_text: '', html_body: '', created_at: nowStr(),
    };
    Object.keys(fields).forEach(function (k) { if (fields[k] !== undefined) log[k] = fields[k]; });
    st.alert_logs.push(log);
    return log;
  }

  function evaluateInAppAlerts(holdingsEvaluated, watchlistEvaluated, topBriefing) {
    var st = LS().state();
    var s = st.settings;
    if (!s.email_alerts_enabled) return [];
    var todayStr = today();
    var cooldown = or_(s.alert_cooldown_minutes, 120);
    var swingThr = or_(s.rapid_swing_threshold_pct, 4.0);
    var mktThr = or_(s.market_shock_threshold_pct, 2.0);
    var watchThr = or_(s.watchlist_buy_alert_score, 80.0);
    var cands = [];

    var indices = (topBriefing && topBriefing.indices) || {};
    ['KOSPI', 'KOSDAQ'].forEach(function (idxName) {
      var info = indices[idxName] || {};
      var pct = Number(info.change_pct) || 0;
      if (Math.abs(pct) >= mktThr) {
        var dir = pct > 0 ? '급등' : '급락';
        cands.push({
          alert_key: 'MARKET_SHOCK:' + idxName + ':' + todayStr, alert_type: 'MARKET_SHOCK', ticker: idxName,
          stock_name: idxName + ' 지수',
          title: '[시장 중요 변화 알림] ' + idxName + ' 지수 ' + fmtFixed(pct, 2, true) + '% ' + dir + ' 발생',
          detail_text: '당일 ' + idxName + ' 지수가 설정하신 시장 변동 임계치(±' + fmtFixed(mktThr, 1) + '%)를 넘어 ' +
            fmtFixed(pct, 2, true) + '% 변동했습니다. 보유 종목의 손절선과 현금 비중을 점검하세요.',
        });
      }
    });

    holdingsEvaluated.forEach(function (h) {
      var ev = h.evaluation || {};
      var sig = ev.signal || {};
      var chg = Number((h.quote || {}).change_pct) || 0;
      var cur = Number(ev.current_price) || 0;
      if (sig.code === 'STOP_LOSS_TRIGGER') {
        cands.push({
          alert_key: 'STOP_LOSS:' + h.ticker + ':' + todayStr, alert_type: 'STOP_LOSS', ticker: h.ticker, stock_name: h.name,
          title: '[기계적 손절 경보] ' + h.name + '(' + h.ticker + ') 손절 예정가 도달 (' + fmtFixed(ev.profit_pct, 2, true) + '%)',
          detail_text: sig.detail || '',
        });
      } else if (sig.code === 'TRAILING_STOP_PROFIT') {
        cands.push({
          alert_key: 'TRAILING_STOP:' + h.ticker + ':' + todayStr, alert_type: 'TRAILING_STOP', ticker: h.ticker, stock_name: h.name,
          title: '[추적 익절 신호] ' + h.name + '(' + h.ticker + ') 고점 대비 ' + fmtFixed(ev.drop_from_peak_pct, 1) + '% 하락 (어깨 매도)',
          detail_text: sig.detail || '',
        });
      }
      if (Math.abs(chg) >= swingThr) {
        var dirWord = chg > 0 ? '급등' : '급락';
        cands.push({
          alert_key: 'RAPID_SWING:' + h.ticker + ':' + todayStr, alert_type: 'RAPID_SWING', ticker: h.ticker, stock_name: h.name,
          title: '[보유종목 ' + dirWord + ' 알림] ' + h.name + '(' + h.ticker + ') 전일대비 ' + fmtFixed(chg, 2, true) + '% 변동',
          detail_text: '보유 종목 ' + h.name + '의 당일 등락률(' + fmtFixed(chg, 2, true) + '%)이 급변동 알림 기준(±' + fmtFixed(swingThr, 1) +
            '%)을 돌파했습니다. 현재가 ' + fmtComma0(cur) + '원 · 평가손익 ' + fmtPySigned(ev.diff_amount) + '원 (' + fmtFixed(ev.profit_pct, 2, true) +
            '%). 최신 시황 요약: ' + ((h.outlook || {}).reason_summary || ''),
        });
      }
    });

    watchlistEvaluated.forEach(function (w) {
      var score = Number((w.buy_timing || {}).buy_timing_score) || 0;
      if (score >= watchThr) {
        cands.push({
          alert_key: 'WATCHLIST_BUY:' + w.ticker + ':' + todayStr, alert_type: 'WATCHLIST_BUY', ticker: w.ticker, stock_name: w.name,
          title: '[관심종목 매수 적기 진입] ' + w.name + '(' + w.ticker + ') 매수 타이밍 점수 ' + fmtFixed(score, 1) + '점 도달',
          detail_text: '관심 종목 ' + w.name + '의 다중 정보 종합 매수 타이밍 점수가 ' + fmtFixed(score, 1) + '점(기준 ' + fmtFixed(watchThr, 0) +
            '점)에 도달했습니다. 분석 요약: ' + ((w.buy_timing || {}).synthesis_summary || ''),
        });
      }
    });

    var cutoff = Date.now() - Math.max(1, cooldown) * 60000;
    var out = [];
    cands.forEach(function (c) {
      var recent = st.alert_logs.some(function (l) { return l.alert_key === c.alert_key && parseKstTs(l.created_at) >= cutoff; });
      if (recent) return;
      var log = addAlertLog({
        alert_key: c.alert_key, alert_type: c.alert_type, ticker: c.ticker, stock_name: c.stock_name,
        title: c.title, summary_text: c.detail_text, delivery_status: 'IN_APP_NOTIFIED',
      });
      out.push(serializeAlert(log));
    });
    return out;
  }

  // ---------------------------------------------------------------------------
  // Dashboard
  // ---------------------------------------------------------------------------
  function defaultQuote(t, name, price) {
    return { ticker: t, name: name, current_price: price, prev_close: price, change_val: 0.0, change_pct: 0.0, market_status: 'CLOSE' };
  }

  async function analyzeOutlook(t, name, q, news, llmModel, useLlm) {
    var pe = PE();
    var changePct = Object.prototype.hasOwnProperty.call(q, 'change_pct') ? q.change_pct : 0.0;
    if (!pe || typeof pe.analyzeStockNewsOutlook !== 'function') return {};
    try {
      return (await pe.analyzeStockNewsOutlook(t, name, changePct, news, llmModel, useLlm)) || {};
    } catch (e) {
      if (useLlm) {
        try { return (await pe.analyzeStockNewsOutlook(t, name, changePct, news, llmModel, false)) || {}; } catch (e2) { /* ignore */ }
      }
      return {};
    }
  }

  var lastDashboard = null;

  async function apiGetDashboard(_p, q) {
    var forceRefresh = qbool(q.get('force_refresh'), false);
    var useLlmReq = qbool(q.get('use_llm'), false);
    var keyOk = hasApiKey();
    var useLlm = useLlmReq && keyOk;

    var st = LS().state();
    var s = st.settings;
    var llmModel = effectiveModel();
    var autoRefreshMin = (s.auto_refresh_minutes !== null && s.auto_refresh_minutes !== undefined) ? s.auto_refresh_minutes : 0;

    var holdingsRows = sortedHoldings(st);
    var watchlistRows = st.watchlist.slice().sort(function (a, b) { return a.id - b.id; });
    var journalRows = st.trade_journal.slice().sort(function (a, b) { return a.id - b.id; });

    var journalByHolding = {};
    var journalByTicker = {};
    var allJournal = [];
    var memoByHolding = {};
    journalRows.forEach(function (r) {
      if (String(r.trade_type || '').toUpperCase() === 'MEMO') {
        if (r.holding_id) {
          (memoByHolding[r.holding_id] = memoByHolding[r.holding_id] || []).push({
            id: r.id,
            memo_date: r.trade_date,
            text: r.review_memo || r.reason || '',
            created_at: createdAt16(r.created_at),
          });
        }
        return;
      }
      var j = serializeJournal(r);
      allJournal.push(j);
      if (r.holding_id) (journalByHolding[r.holding_id] = journalByHolding[r.holding_id] || []).push(j);
      (journalByTicker[r.ticker] = journalByTicker[r.ticker] || []).push(j);
    });
    var journalData = allJournal.slice().reverse().slice(0, 100);

    var holdingsData = [];
    var completedData = [];
    holdingsRows.forEach(function (h, idx) {
      var tDate = h.trade_date || createdDate(h.created_at);
      var status = h.status || (h.quantity <= 0 ? 'COMPLETED' : 'HOLDING');
      if (h.quantity <= 0) status = 'COMPLETED';

      var history = (journalByHolding[h.id] || []).slice();
      if (!history.length && journalByTicker[h.ticker]) {
        history = journalByTicker[h.ticker].filter(function (j) { return j.holding_id === null || j.holding_id === undefined || j.holding_id === h.id; });
      }
      if (!history.length) {
        var initQty = h.quantity > 0 ? h.quantity : (h.total_sold_quantity || 0);
        history = [{
          id: 0, holding_id: h.id, trade_date: tDate, ticker: h.ticker, name: h.name, trade_type: 'BUY',
          quantity: initQty, unit_price: h.buy_price, total_amount: pyRound(h.buy_price * initQty, 0),
          planned_stop_loss: h.stop_loss_price, avg_buy_price_at_trade: h.buy_price, realized_pnl: 0.0,
          realized_return_pct: 0.0, remaining_quantity: initQty, reason: h.buy_reason || '초기 보유 등록',
          review_memo: h.memo || '', created_at: tDate,
        }];
      }

      var totBuy = (h.total_buy_amount && h.total_buy_amount > 0) ? h.total_buy_amount
        : pyRound(h.buy_price * (h.quantity + (h.total_sold_quantity || 0)), 0);
      var totSell = h.total_sell_amount || 0.0;
      var totSold = h.total_sold_quantity || 0;
      var avgSell = or_(h.avg_sell_price, totSold > 0 ? pyRound(totSell / totSold, 0) : 0.0);
      var realized = pyRound(h.realized_pnl || 0.0, 0);
      var soldCost = totSold > 0 ? pyRound(h.buy_price * totSold, 0) : totBuy;
      var realizedPct = soldCost > 0 ? pyRound((realized / soldCost) * 100.0, 2) : 0.0;

      var item = {
        id: h.id,
        sort_order: h.sort_order !== null && h.sort_order !== undefined ? h.sort_order : idx,
        trade_date: tDate,
        closed_date: h.closed_date || '',
        status: status,
        ticker: h.ticker,
        name: h.name,
        market: h.market,
        buy_price: h.buy_price,
        quantity: h.quantity,
        stop_loss_pct: h.stop_loss_pct,
        stop_loss_price: h.stop_loss_price,
        trailing_stop_pct: h.trailing_stop_pct,
        peak_price: h.peak_price,
        buy_reason: h.buy_reason,
        memo: h.memo,
        realized_pnl: realized,
        realized_return_pct: realizedPct,
        total_buy_amount: totBuy,
        total_sell_amount: totSell,
        total_sold_quantity: totSold,
        avg_sell_price: avgSell,
        trade_history: history,
        memos: (memoByHolding[h.id] || []).slice().reverse(),
      };
      if (status === 'COMPLETED') completedData.push(item); else holdingsData.push(item);
    });

    completedData.sort(function (a, b) {
      var ca = a.closed_date || '', cb = b.closed_date || '';
      if (ca !== cb) return ca < cb ? 1 : -1;
      return (b.id || 0) - (a.id || 0);
    });

    var watchlistData = watchlistRows.map(function (w) {
      return { id: w.id, ticker: w.ticker, name: w.name, market: w.market, target_buy_price: w.target_buy_price, watch_reason: w.watch_reason };
    });

    var tickerSet = {};
    holdingsData.forEach(function (h) { tickerSet[h.ticker] = true; });
    watchlistData.forEach(function (w) { tickerSet[w.ticker] = true; });
    var allTickers = Object.keys(tickerSet);

    var ms = MS();
    var res = await Promise.all([
      safe(function () { return ms ? ms.fetchRealtimeQuotes(allTickers) : {}; }, {}),
      safe(function () { return ms ? ms.fetchMarketTopBriefing(forceRefresh) : {}; }, {}),
    ]);
    var quotesMap = res[0] || {};
    var topBriefing = res[1] || {};

    var perTicker = await mapPool(allTickers, 6, async function (t) {
      var cur = (quotesMap[t] || {}).current_price || 0.0;
      var r = await Promise.all([
        safe(function () { return ms ? ms.fetchStockValuation(t, forceRefresh) : {}; }, {}),
        safe(function () { return ms ? ms.fetchStockNews(t, forceRefresh) : []; }, []),
        safe(function () { return ms ? ms.fetchStockVolumeProfile(t, cur, forceRefresh) : {}; }, {}),
      ]);
      return { v: r[0], n: r[1], vp: r[2] };
    });
    var valuations = {}, newsMap = {}, vpMap = {};
    allTickers.forEach(function (t, i) { valuations[t] = perTicker[i].v; newsMap[t] = perTicker[i].n; vpMap[t] = perTicker[i].vp; });

    var pe = PE();
    var holdingsOutlooks = await mapPool(holdingsData, useLlm ? 3 : 8, function (h) {
      var qi = quotesMap[h.ticker] || defaultQuote(h.ticker, h.name, h.buy_price);
      return analyzeOutlook(h.ticker, h.name, qi, newsMap[h.ticker] || [], llmModel, useLlm);
    });

    var holdingsEvaluated = [];
    var peakUpdates = {};
    holdingsData.forEach(function (h, i) {
      var t = h.ticker;
      var qi = quotesMap[t] || defaultQuote(t, h.name, h.buy_price);
      var vi = valuations[t] || {};
      var outlook = holdingsOutlooks[i] || {};
      var evalRes = {};
      if (pe && typeof pe.evaluateHoldingPrinciples === 'function') {
        evalRes = pe.evaluateHoldingPrinciples(kw({
          buyPrice: h.buy_price,
          quantity: h.quantity,
          stopLossPrice: h.stop_loss_price,
          stopLossPct: h.stop_loss_pct,
          trailingStopPct: h.trailing_stop_pct,
          peakPrice: h.peak_price,
          currentPrice: or_(qi.current_price, h.buy_price),
          valuation: vi,
          outlook: outlook,
          stockName: h.name,
          buyReason: h.buy_reason || '',
          memo: h.memo || '',
          ticker: t,
          market: h.market || 'KOSPI',
        })) || {};
      }
      if (Number(evalRes.updated_peak_price) > Number(h.peak_price)) {
        peakUpdates[h.id] = evalRes.updated_peak_price;
        h.peak_price = evalRes.updated_peak_price;
      }
      var out = {};
      Object.keys(h).forEach(function (k) { out[k] = h[k]; });
      out.quote = qi;
      out.valuation = vi;
      out.outlook = outlook;
      out.evaluation = evalRes;
      out.volume_profile = vpMap[t] || {};
      holdingsEvaluated.push(out);
    });

    var watchOutlooks = await mapPool(watchlistData, useLlm ? 3 : 8, function (w) {
      var qi = quotesMap[w.ticker] || defaultQuote(w.ticker, w.name, w.target_buy_price || 0.0);
      return analyzeOutlook(w.ticker, w.name, qi, newsMap[w.ticker] || [], llmModel, useLlm);
    });
    var watchlistEvaluated = [];
    var scoreUpdates = {};
    watchlistData.forEach(function (w, i) {
      var t = w.ticker;
      var qi = quotesMap[t] || defaultQuote(t, w.name, w.target_buy_price || 0.0);
      var vi = valuations[t] || {};
      var outlook = watchOutlooks[i] || {};
      var bt = { buy_timing_score: 0 };
      if (pe && typeof pe.evaluateWatchlistBuyTiming === 'function') {
        bt = pe.evaluateWatchlistBuyTiming(w.target_buy_price, qi, vi, outlook) || bt;
      }
      scoreUpdates[w.id] = bt.buy_timing_score;
      var out = {};
      Object.keys(w).forEach(function (k) { out[k] = w[k]; });
      out.quote = qi;
      out.valuation = vi;
      out.outlook = outlook;
      out.buy_timing = bt;
      watchlistEvaluated.push(out);
    });
    watchlistEvaluated.sort(function (a, b) { return (Number(b.buy_timing.buy_timing_score) || 0) - (Number(a.buy_timing.buy_timing_score) || 0); });

    var changed = false;
    Object.keys(peakUpdates).forEach(function (hid) {
      var obj = findHolding(Number(hid));
      if (obj) { obj.peak_price = peakUpdates[hid]; changed = true; }
    });
    Object.keys(scoreUpdates).forEach(function (wid) {
      var w = LS().state().watchlist.find(function (x) { return x.id === Number(wid); });
      if (w && scoreUpdates[wid] !== undefined) { w.last_buy_score = scoreUpdates[wid]; changed = true; }
    });

    function sumEval(key) {
      return holdingsEvaluated.reduce(function (acc, h) { return acc + (Number((h.evaluation || {})[key]) || 0); }, 0);
    }
    var totalInvested = sumEval('invested_amount');
    var totalValuation = sumEval('valuation_amount');
    var totalRecStop = sumEval('recommended_stop_loss_total');
    var totalDiff = totalValuation - totalInvested;
    var totalReturnPct = totalInvested > 0 ? pyRound((totalDiff / totalInvested) * 100.0, 2) : 0.0;

    var partialRealized = pyRound(holdingsEvaluated.reduce(function (a, h) { return a + (Number(h.realized_pnl) || 0); }, 0), 0);
    var completedRealized = pyRound(completedData.reduce(function (a, c) { return a + (Number(c.realized_pnl) || 0); }, 0), 0);
    var totalRealized = pyRound(partialRealized + completedRealized, 0);
    var totalSellProceeds = pyRound(
      holdingsEvaluated.reduce(function (a, h) { return a + (Number(h.total_sell_amount) || 0); }, 0) +
      completedData.reduce(function (a, c) { return a + (Number(c.total_sell_amount) || 0); }, 0), 0);
    var totalRealizedCost = pyRound(totalSellProceeds - totalRealized, 0);
    var totalRealizedReturnPct = totalRealizedCost > 0 ? pyRound((totalRealized / totalRealizedCost) * 100.0, 2) : 0.0;

    var sellJournals = allJournal.filter(function (j) {
      return ['PARTIAL_SELL', 'FULL_SELL', 'SELL'].indexOf(String(j.trade_type || '').toUpperCase()) >= 0;
    });
    var winCount = sellJournals.filter(function (j) { return Number(j.realized_pnl || 0) > 0; }).length;
    var lossCount = sellJournals.filter(function (j) { return Number(j.realized_pnl || 0) < 0; }).length;
    if (winCount === 0 && lossCount === 0 && completedData.length) {
      winCount = completedData.filter(function (c) { return Number(c.realized_pnl || 0) > 0; }).length;
      lossCount = completedData.filter(function (c) { return Number(c.realized_pnl || 0) < 0; }).length;
    }
    var winRate = (winCount + lossCount) > 0 ? pyRound((winCount / (winCount + lossCount)) * 100.0, 1) : 0.0;

    var compliance = {};
    if (pe && typeof pe.computePortfolioCompliance === 'function') {
      try { compliance = pe.computePortfolioCompliance(holdingsEvaluated) || {}; } catch (e) { compliance = {}; }
    }
    var triggered = [];
    try { triggered = evaluateInAppAlerts(holdingsEvaluated, watchlistEvaluated, topBriefing); } catch (e) { triggered = []; }
    if (changed || triggered.length) LS().commit();

    var marketOpen = isMarketOpenNow() || Object.keys(quotesMap).some(function (t) {
      var stt = String((quotesMap[t] || {}).market_status || '').toUpperCase();
      return stt === 'OPEN' || stt === 'TRADING';
    });

    var resp = {
      refreshed_at: nowStr() + ' KST',
      auto_refresh_minutes: autoRefreshMin,
      refresh_interval_seconds: autoRefreshMin * 60,
      is_market_open: marketOpen,
      gcp_project_id: '',
      active_llm_model: llmModel,
      catalog_sync: catalogStatus(),
      top_briefing: topBriefing,
      portfolio_summary: {
        holdings_count: holdingsEvaluated.length,
        completed_count: completedData.length,
        watchlist_count: watchlistEvaluated.length,
        total_invested: totalInvested,
        total_valuation: totalValuation,
        total_recommended_stop_loss: totalRecStop,
        total_diff: totalDiff,
        total_return_pct: totalReturnPct,
        total_realized_pnl: totalRealized,
        partial_realized_pnl: partialRealized,
        completed_realized_pnl: completedRealized,
        total_sell_proceeds: totalSellProceeds,
        total_realized_cost: totalRealizedCost,
        total_realized_return_pct: totalRealizedReturnPct,
        win_count: winCount,
        loss_count: lossCount,
        win_rate_pct: winRate,
        compliance: compliance,
      },
      holdings: holdingsEvaluated,
      completed_holdings: completedData,
      watchlist: watchlistEvaluated,
      journal_entries: journalData,
      newly_triggered_alerts: triggered,
    };
    if (useLlmReq && !keyOk) resp.llm_notice = NO_KEY_MESSAGE;
    lastDashboard = { ts: Date.now(), data: resp };
    return resp;
  }

  // ---------------------------------------------------------------------------
  // Holdings
  // ---------------------------------------------------------------------------
  async function apiCreateHolding(_p, _q, b) {
    var p = {
      trade_date: vStr(b, 'trade_date', { nullable: true }),
      ticker: vStr(b, 'ticker', { required: true, min: 1 }),
      name: vStr(b, 'name', { required: true, min: 1 }),
      market: vStr(b, 'market', { dflt: 'KOSPI' }),
      buy_price: vNum(b, 'buy_price', { required: true, gt: 0 }),
      quantity: vNum(b, 'quantity', { required: true, gt: 0, int: true }),
      stop_loss_pct: vNum(b, 'stop_loss_pct', { dflt: -10.0 }),
      stop_loss_price: vNum(b, 'stop_loss_price', { nullable: true }),
      trailing_stop_pct: vNum(b, 'trailing_stop_pct', { dflt: -5.0 }),
      buy_reason: vStr(b, 'buy_reason', { dflt: '' }),
      memo: vStr(b, 'memo', { dflt: '' }),
      merge_if_exists: vBool(b, 'merge_if_exists', { dflt: false }),
    };
    var stopPrice = p.stop_loss_price;
    if (!stopPrice || stopPrice <= 0) stopPrice = pyRound(p.buy_price * (1.0 + p.stop_loss_pct / 100.0), 0);
    var tDate = (p.trade_date || '').trim() || today();
    var st = LS().state();

    if (p.merge_if_exists) {
      var tk = p.ticker.trim();
      var existing = st.holdings.slice().sort(function (a, c) { return a.id - c.id; }).find(function (h) {
        return h.ticker === tk && h.status === 'HOLDING' && h.quantity > 0;
      });
      if (existing) {
        var oldQty = existing.quantity;
        var oldPrice = existing.buy_price;
        var addQty = p.quantity;
        var addPrice = p.buy_price;
        var newQty = oldQty + addQty;
        var newAvg = pyRound(((oldPrice * oldQty) + (addPrice * addQty)) / newQty, 0);
        existing.buy_price = newAvg;
        existing.quantity = newQty;
        existing.total_buy_amount = or_(existing.total_buy_amount, oldPrice * oldQty) + (addPrice * addQty);
        existing.stop_loss_pct = p.stop_loss_pct;
        existing.stop_loss_price = (p.stop_loss_price && p.stop_loss_price > 0)
          ? p.stop_loss_price : pyRound(newAvg * (1.0 + p.stop_loss_pct / 100.0), 0);
        if (p.buy_reason.trim()) existing.buy_reason = p.buy_reason.trim();
        if (p.memo.trim()) existing.memo = p.memo.trim();
        var j = newJournal({
          holding_id: existing.id, trade_date: tDate, ticker: existing.ticker, name: existing.name,
          trade_type: 'ADD_BUY', quantity: addQty, unit_price: addPrice, total_amount: addPrice * addQty,
          planned_stop_loss: existing.stop_loss_price, avg_buy_price_at_trade: newAvg, realized_pnl: 0.0,
          realized_return_pct: 0.0, remaining_quantity: newQty,
          reason: p.buy_reason.trim() || ('추매 (' + addQty + '주 @ ' + fmtComma(addPrice) + '원 → 평단가 ' + fmtComma(newAvg) + '원)'),
          review_memo: p.memo.trim(),
        });
        LS().commit();
        return { status: 'merged_add_buy', id: existing.id, journal_id: j.id, ticker: existing.ticker, name: existing.name };
      }
    }

    var h = {
      id: LS().nextId('holding'),
      sort_order: st.holdings.length,
      trade_date: tDate,
      ticker: p.ticker.trim(),
      name: p.name.trim(),
      market: p.market.trim(),
      buy_price: p.buy_price,
      quantity: p.quantity,
      stop_loss_pct: p.stop_loss_pct,
      stop_loss_price: stopPrice,
      trailing_stop_pct: p.trailing_stop_pct,
      peak_price: p.buy_price,
      buy_reason: p.buy_reason.trim(),
      memo: p.memo.trim(),
      status: 'HOLDING',
      realized_pnl: 0.0,
      total_buy_amount: p.buy_price * p.quantity,
      total_sell_amount: 0.0,
      total_sold_quantity: 0,
      avg_sell_price: 0.0,
      closed_date: '',
      created_at: nowStr(),
    };
    st.holdings.push(h);
    var jn = newJournal({
      holding_id: h.id, trade_date: tDate, ticker: h.ticker, name: h.name, trade_type: 'BUY',
      quantity: h.quantity, unit_price: h.buy_price, total_amount: h.buy_price * h.quantity,
      planned_stop_loss: stopPrice, avg_buy_price_at_trade: h.buy_price, realized_pnl: 0.0,
      realized_return_pct: 0.0, remaining_quantity: h.quantity,
      reason: h.buy_reason || '보유 종목 및 매매일지 통합 등록', review_memo: h.memo,
    });
    LS().commit();
    return { status: 'created', id: h.id, journal_id: jn.id, ticker: h.ticker, name: h.name };
  }

  async function apiRecordHoldingTrade(params, _q, b) {
    var holdingId = params.id;
    var p = {
      trade_type: vStr(b, 'trade_type', { required: true }),
      trade_date: vStr(b, 'trade_date', { nullable: true }),
      quantity: vNum(b, 'quantity', { dflt: 0, ge: 0, int: true }),
      unit_price: vNum(b, 'unit_price', { required: true, gt: 0 }),
      stop_loss_pct: vNum(b, 'stop_loss_pct', { nullable: true }),
      stop_loss_price: vNum(b, 'stop_loss_price', { nullable: true }),
      reason: vStr(b, 'reason', { dflt: '' }),
      review_memo: vStr(b, 'review_memo', { dflt: '' }),
      memo: vStr(b, 'memo', { dflt: '' }),
    };
    var tType = p.trade_type.trim().toUpperCase();
    if (['ADD_BUY', 'PARTIAL_SELL', 'FULL_SELL', 'BUY', 'SELL'].indexOf(tType) < 0) {
      throw new HttpError(400, '유효하지 않은 거래 유형입니다. (ADD_BUY, PARTIAL_SELL, FULL_SELL)');
    }
    var tDate = (p.trade_date || '').trim() || today();
    var st = LS().state();
    var h = findHolding(holdingId);
    if (!h) throw new HttpError(404, '보유 종목을 찾을 수 없습니다.');

    // Validate before mutating anything (the server rolls back on HTTPException).
    if (tType === 'ADD_BUY' || tType === 'BUY') {
      if (Math.trunc(p.quantity) <= 0) throw new HttpError(400, '추매 수량은 1주 이상이어야 합니다.');
    } else {
      var cq = Math.trunc(h.quantity || 0);
      if (cq <= 0) throw new HttpError(400, '현재 매도 가능한 보유 수량이 없습니다.');
      var sq = (tType === 'FULL_SELL' || Math.trunc(p.quantity || 0) <= 0) ? cq : Math.trunc(p.quantity);
      if (sq > cq) throw new HttpError(400, '매도 수량(' + sq + '주)이 현재 보유 수량(' + cq + '주)을 초과할 수 없습니다.');
    }

    var existingJournals = st.trade_journal.filter(function (j) { return j.holding_id === h.id && j.trade_type !== 'MEMO'; }).length;
    if (existingJournals === 0 && h.quantity > 0) {
      newJournal({
        holding_id: h.id, trade_date: h.trade_date || tDate, ticker: h.ticker, name: h.name, trade_type: 'BUY',
        quantity: h.quantity, unit_price: h.buy_price, total_amount: pyRound(h.buy_price * h.quantity, 0),
        planned_stop_loss: h.stop_loss_price, avg_buy_price_at_trade: h.buy_price, realized_pnl: 0.0,
        realized_return_pct: 0.0, remaining_quantity: h.quantity, reason: h.buy_reason || '초기 매수 보유분',
        review_memo: h.memo || '',
      });
    }

    var result;
    var memoText;
    if (tType === 'ADD_BUY' || tType === 'BUY') {
      var addQty = Math.trunc(p.quantity);
      var oldQty = Math.max(Math.trunc(h.quantity || 0), 0);
      var oldPrice = Number(h.buy_price || 0.0);
      var addPrice = Number(p.unit_price);
      var newQty = oldQty + addQty;
      var newAvg = oldQty > 0 ? pyRound(((oldPrice * oldQty) + (addPrice * addQty)) / newQty, 0) : pyRound(addPrice, 0);
      var prevTotalBuy = (h.total_buy_amount && h.total_buy_amount > 0) ? h.total_buy_amount : (oldPrice * oldQty);
      h.total_buy_amount = pyRound(prevTotalBuy + (addPrice * addQty), 0);
      h.buy_price = newAvg;
      h.quantity = newQty;
      h.status = 'HOLDING';
      h.closed_date = '';
      if (p.stop_loss_pct !== null) h.stop_loss_pct = p.stop_loss_pct;
      if (p.stop_loss_price !== null && p.stop_loss_price > 0) {
        h.stop_loss_price = p.stop_loss_price;
      } else {
        h.stop_loss_price = pyRound(newAvg * (1.0 + or_(h.stop_loss_pct, -10.0) / 100.0), 0);
      }
      if (addPrice > (h.peak_price || 0)) h.peak_price = addPrice;
      memoText = (p.review_memo || p.memo || '').trim();
      if (p.reason.trim()) h.buy_reason = p.reason.trim();
      if (memoText) h.memo = memoText;
      var j = newJournal({
        holding_id: h.id, trade_date: tDate, ticker: h.ticker, name: h.name, trade_type: 'ADD_BUY',
        quantity: addQty, unit_price: addPrice, total_amount: pyRound(addPrice * addQty, 0),
        planned_stop_loss: h.stop_loss_price, avg_buy_price_at_trade: newAvg, realized_pnl: 0.0,
        realized_return_pct: 0.0, remaining_quantity: newQty,
        reason: p.reason.trim() || ('추가 매수(추매) ' + addQty + '주 @ ' + fmtComma(addPrice) + '원 (갱신 평단가 ' + fmtComma(newAvg) + '원)'),
        review_memo: memoText,
      });
      result = {
        status: h.status, holding_status: h.status, holding_id: h.id, journal_id: j.id, trade_type: 'ADD_BUY',
        avg_buy_price: h.buy_price, new_buy_price: h.buy_price, remaining_quantity: h.quantity, realized_pnl: 0.0,
        total_realized_pnl: h.realized_pnl || 0.0, total_holding_realized_pnl: h.realized_pnl || 0.0,
      };
    } else {
      var curQty = Math.trunc(h.quantity || 0);
      var sellQty = (tType === 'FULL_SELL' || Math.trunc(p.quantity || 0) <= 0) ? curQty : Math.trunc(p.quantity);
      var sellPrice = Number(p.unit_price);
      var avgBuy = Number(h.buy_price);
      var proceeds = pyRound(sellPrice * sellQty, 0);
      var costBasis = pyRound(avgBuy * sellQty, 0);
      var tradePnl = pyRound(proceeds - costBasis, 0);
      var tradePct = avgBuy > 0 ? pyRound(((sellPrice - avgBuy) / avgBuy) * 100.0, 2) : 0.0;
      var remaining = curQty - sellQty;
      var actualType = remaining <= 0 ? 'FULL_SELL' : 'PARTIAL_SELL';
      var prevBuy = (h.total_buy_amount && h.total_buy_amount > 0) ? h.total_buy_amount
        : pyRound(avgBuy * (curQty + (h.total_sold_quantity || 0)), 0);
      h.total_buy_amount = prevBuy;
      h.realized_pnl = pyRound((h.realized_pnl || 0.0) + tradePnl, 0);
      h.total_sell_amount = pyRound((h.total_sell_amount || 0.0) + proceeds, 0);
      h.total_sold_quantity = Math.trunc(h.total_sold_quantity || 0) + sellQty;
      h.avg_sell_price = h.total_sold_quantity > 0 ? pyRound(h.total_sell_amount / h.total_sold_quantity, 0) : pyRound(sellPrice, 0);
      h.quantity = remaining;
      if (remaining <= 0) {
        h.status = 'COMPLETED';
        h.closed_date = tDate;
      } else {
        h.status = 'HOLDING';
      }
      memoText = (p.review_memo || p.memo || '').trim();
      if (memoText) h.memo = memoText;
      var defaultReason = actualType === 'FULL_SELL'
        ? '전량 매도 (' + sellQty + '주 @ ' + fmtComma(sellPrice) + '원 · 확정손익 ' + fmtSignedComma(tradePnl) + '원)'
        : '분할 매도 (' + sellQty + '주 @ ' + fmtComma(sellPrice) + '원 · 확정손익 ' + fmtSignedComma(tradePnl) + '원 · 잔여 ' + remaining + '주)';
      var js = newJournal({
        holding_id: h.id, trade_date: tDate, ticker: h.ticker, name: h.name, trade_type: actualType,
        quantity: sellQty, unit_price: sellPrice, total_amount: proceeds, planned_stop_loss: h.stop_loss_price,
        avg_buy_price_at_trade: avgBuy, realized_pnl: tradePnl, realized_return_pct: tradePct,
        remaining_quantity: remaining, reason: p.reason.trim() || defaultReason, review_memo: memoText,
      });
      result = {
        status: h.status, holding_status: h.status, holding_id: h.id, journal_id: js.id, trade_type: actualType,
        sold_quantity: sellQty, remaining_quantity: h.quantity, avg_buy_price: h.buy_price, realized_pnl: tradePnl,
        realized_return_pct: tradePct, total_realized_pnl: h.realized_pnl, total_holding_realized_pnl: h.realized_pnl,
      };
    }
    LS().commit();
    return result;
  }

  async function apiReorderHoldings(_p, _q, b) {
    var ids = b.holding_ids;
    if (!Array.isArray(ids) || ids.length < 1) throw new HttpError(422, "'holding_ids'는 1개 이상의 정수 배열이어야 합니다.");
    ids = ids.map(function (x) {
      var n = Number(x);
      if (!Number.isInteger(n)) throw new HttpError(422, "'holding_ids'는 정수 배열이어야 합니다.");
      return n;
    });
    var st = LS().state();
    var map = {};
    st.holdings.forEach(function (h) { map[h.id] = h; });
    ids.forEach(function (hid, idx) { if (map[hid]) map[hid].sort_order = idx; });
    LS().commit();
    return { status: 'reordered', holding_ids: ids };
  }

  async function apiUpdateHolding(params, _q, b) {
    var p = {
      trade_date: vStr(b, 'trade_date', { nullable: true }),
      buy_price: vNum(b, 'buy_price', { nullable: true }),
      quantity: vNum(b, 'quantity', { nullable: true, int: true }),
      stop_loss_pct: vNum(b, 'stop_loss_pct', { nullable: true }),
      stop_loss_price: vNum(b, 'stop_loss_price', { nullable: true }),
      trailing_stop_pct: vNum(b, 'trailing_stop_pct', { nullable: true }),
      peak_price: vNum(b, 'peak_price', { nullable: true }),
      buy_reason: vStr(b, 'buy_reason', { nullable: true }),
      memo: vStr(b, 'memo', { nullable: true }),
    };
    var h = findHolding(params.id);
    if (!h) throw new HttpError(404, '보유 종목을 찾을 수 없습니다.');
    if (p.trade_date !== null && p.trade_date.trim()) h.trade_date = p.trade_date.trim();
    if (p.buy_price !== null && p.buy_price > 0) {
      h.buy_price = p.buy_price;
      if (p.stop_loss_price === null) h.stop_loss_price = pyRound(h.buy_price * (1.0 + h.stop_loss_pct / 100.0), 0);
    }
    if (p.quantity !== null && p.quantity > 0) h.quantity = p.quantity;
    if (p.stop_loss_pct !== null) h.stop_loss_pct = p.stop_loss_pct;
    if (p.stop_loss_price !== null && p.stop_loss_price > 0) h.stop_loss_price = p.stop_loss_price;
    if (p.trailing_stop_pct !== null) h.trailing_stop_pct = p.trailing_stop_pct;
    if (p.peak_price !== null && p.peak_price > 0) h.peak_price = p.peak_price;
    if (p.buy_reason !== null) h.buy_reason = p.buy_reason;
    if (p.memo !== null) h.memo = p.memo;

    var st = LS().state();
    var j = st.trade_journal
      .filter(function (r) { return r.holding_id === h.id && r.trade_type !== 'MEMO'; })
      .sort(function (a, c) { return c.id - a.id; })[0];
    if (j) {
      if (h.trade_date) j.trade_date = h.trade_date;
      j.quantity = h.quantity;
      j.unit_price = h.buy_price;
      j.total_amount = h.buy_price * h.quantity;
      j.planned_stop_loss = h.stop_loss_price;
      j.reason = h.buy_reason;
      j.review_memo = h.memo;
    } else {
      newJournal({
        holding_id: h.id, trade_date: h.trade_date || today(), ticker: h.ticker, name: h.name, trade_type: 'BUY',
        quantity: h.quantity, unit_price: h.buy_price, total_amount: h.buy_price * h.quantity,
        planned_stop_loss: h.stop_loss_price, reason: h.buy_reason, review_memo: h.memo,
      });
    }
    LS().commit();
    return { status: 'updated', id: h.id };
  }

  async function apiDeleteHolding(params) {
    var st = LS().state();
    var h = findHolding(params.id);
    if (!h) throw new HttpError(404, '보유 종목을 찾을 수 없습니다.');
    st.trade_journal = st.trade_journal.filter(function (j) { return j.holding_id !== params.id; });
    st.holdings = st.holdings.filter(function (x) { return x.id !== params.id; });
    LS().commit();
    return { status: 'deleted', id: params.id };
  }

  // ---------------------------------------------------------------------------
  // Watchlist
  // ---------------------------------------------------------------------------
  async function apiCreateWatchlist(_p, _q, b) {
    var p = {
      ticker: vStr(b, 'ticker', { required: true, min: 1 }),
      name: vStr(b, 'name', { required: true, min: 1 }),
      market: vStr(b, 'market', { dflt: 'KOSPI' }),
      target_buy_price: vNum(b, 'target_buy_price', { dflt: 0.0 }),
      watch_reason: vStr(b, 'watch_reason', { dflt: '' }),
    };
    var w = {
      id: LS().nextId('watchlist'), ticker: p.ticker.trim(), name: p.name.trim(), market: p.market.trim(),
      target_buy_price: p.target_buy_price, watch_reason: p.watch_reason.trim(), last_buy_score: 50.0, created_at: nowStr(),
    };
    LS().state().watchlist.push(w);
    LS().commit();
    return { status: 'created', id: w.id, ticker: w.ticker, name: w.name };
  }

  function findWatch(id) {
    return LS().state().watchlist.find(function (w) { return w.id === id; }) || null;
  }

  async function apiDeleteWatchlist(params) {
    var st = LS().state();
    if (!findWatch(params.id)) throw new HttpError(404, '관심 종목을 찾을 수 없습니다.');
    st.watchlist = st.watchlist.filter(function (w) { return w.id !== params.id; });
    LS().commit();
    return { status: 'deleted', id: params.id };
  }

  async function apiConvertWatchlist(params, _q, b) {
    var p = {
      trade_date: vStr(b, 'trade_date', { nullable: true }),
      buy_price: vNum(b, 'buy_price', { required: true, gt: 0 }),
      quantity: vNum(b, 'quantity', { required: true, gt: 0, int: true }),
      stop_loss_pct: vNum(b, 'stop_loss_pct', { dflt: -10.0 }),
      buy_reason: vStr(b, 'buy_reason', { dflt: '' }),
      memo: vStr(b, 'memo', { dflt: '' }),
    };
    var st = LS().state();
    var w = findWatch(params.id);
    if (!w) throw new HttpError(404, '관심 종목을 찾을 수 없습니다.');
    var stopPrice = pyRound(p.buy_price * (1.0 + p.stop_loss_pct / 100.0), 0);
    var reason = p.buy_reason.trim() || w.watch_reason || '관심 종목 매수 타이밍 포착 전환';
    var lastScore = (w.last_buy_score === null || w.last_buy_score === undefined) ? 50.0 : Number(w.last_buy_score);
    var memo = p.memo.trim() || ('관심종목(매수타이밍 점수 ' + lastScore.toFixed(1) + '점)에서 전환');
    var tDate = (p.trade_date || '').trim() || today();
    // Same column defaults as the SQLAlchemy Holding model (sort_order 0, totals 0).
    var h = {
      id: LS().nextId('holding'), trade_date: tDate, ticker: w.ticker, name: w.name, market: w.market,
      buy_price: p.buy_price, quantity: p.quantity, stop_loss_pct: p.stop_loss_pct, stop_loss_price: stopPrice,
      trailing_stop_pct: -5.0, peak_price: p.buy_price, buy_reason: reason, memo: memo, sort_order: 0,
      status: 'HOLDING', realized_pnl: 0.0, total_buy_amount: 0.0, total_sell_amount: 0.0, total_sold_quantity: 0,
      avg_sell_price: 0.0, closed_date: '', created_at: nowStr(),
    };
    st.holdings.push(h);
    newJournal({
      holding_id: h.id, trade_date: tDate, ticker: w.ticker, name: w.name, trade_type: 'BUY',
      quantity: p.quantity, unit_price: p.buy_price, total_amount: p.buy_price * p.quantity,
      planned_stop_loss: stopPrice, reason: reason, review_memo: memo,
    });
    st.watchlist = st.watchlist.filter(function (x) { return x.id !== w.id; });
    LS().commit();
    return { status: 'converted', holding_id: h.id, ticker: h.ticker, name: h.name };
  }

  // ---------------------------------------------------------------------------
  // Memos
  // ---------------------------------------------------------------------------
  async function apiAddHoldingMemo(params, _q, b) {
    var text = vStr(b, 'text', { required: true, min: 1, max: 2000 });
    var memoDate = vStr(b, 'memo_date', { nullable: true });
    var textVal = text.trim();
    if (!textVal) throw new HttpError(400, '메모 내용을 입력해 주세요.');
    var h = findHolding(params.id);
    if (!h) throw new HttpError(404, '보유 종목을 찾을 수 없습니다.');
    var e = newJournal({
      holding_id: h.id, trade_date: memoDate || today(), ticker: h.ticker, name: h.name, trade_type: 'MEMO',
      quantity: 0, unit_price: 0.0, total_amount: 0.0, remaining_quantity: h.quantity, reason: '', review_memo: textVal,
    });
    LS().commit();
    return { status: 'created', id: e.id, memo_date: e.trade_date, text: textVal };
  }

  async function apiDeleteHoldingMemo(params) {
    var st = LS().state();
    var row = st.trade_journal.find(function (j) { return j.id === params.memoId && j.holding_id === params.id && j.trade_type === 'MEMO'; });
    if (!row) throw new HttpError(404, '메모를 찾을 수 없습니다.');
    st.trade_journal = st.trade_journal.filter(function (j) { return j !== row; });
    LS().commit();
    return { status: 'deleted', id: params.memoId };
  }

  // ---------------------------------------------------------------------------
  // Price strategy (LLM with rule fallback)
  // ---------------------------------------------------------------------------
  async function apiHoldingPriceStrategy(params) {
    var h = findHolding(params.id);
    if (!h) throw new HttpError(404, '보유 종목을 찾을 수 없습니다.');
    var llmModel = effectiveModel();
    var info = {
      ticker: h.ticker,
      name: h.name,
      buy_price: Number(h.buy_price || 0.0),
      quantity: Math.trunc(h.quantity || 0),
      stop_loss_price: Number(h.stop_loss_price || 0.0),
      stop_loss_pct: Number(or_(h.stop_loss_pct, -10.0)),
      trailing_stop_pct: Number(or_(h.trailing_stop_pct, -5.0)),
      peak_price: Number(h.peak_price || 0.0),
      buy_reason: h.buy_reason || '',
    };
    var t = info.ticker;
    var ms = MS();
    var r1 = await Promise.all([
      safe(function () { return ms ? ms.fetchRealtimeQuotes([t]) : {}; }, {}),
      safe(function () { return ms ? ms.fetchMarketTopBriefing(false) : {}; }, {}),
    ]);
    var qi = (r1[0] || {})[t] || {};
    var cur = Number(qi.current_price || info.buy_price);
    var r2 = await Promise.all([
      safe(function () { return ms ? ms.fetchStockValuation(t) : {}; }, {}),
      safe(function () { return ms ? ms.fetchStockNews(t) : []; }, []),
      safe(function () { return ms ? ms.fetchStockVolumeProfile(t, cur) : {}; }, {}),
    ]);
    var pe = PE();
    if (!pe || typeof pe.buildPriceStrategy !== 'function') throw new HttpError(503, '원칙 엔진 모듈이 로드되지 않았습니다.');
    var strategy = await pe.buildPriceStrategy(kw({
      holding: info, quote: qi, valuation: r2[0], news: r2[1], volumeProfile: r2[2],
      marketIndices: (r1[1] || {}).indices || {}, llmModel: llmModel,
    }));
    strategy = strategy || {};
    if (!hasApiKey()) strategy.llm_notice = NO_KEY_MESSAGE;
    return strategy;
  }

  // ---------------------------------------------------------------------------
  // Journal
  // ---------------------------------------------------------------------------
  async function apiGetJournal() {
    return LS().state().trade_journal
      .filter(function (r) { return r.trade_type !== 'MEMO'; })
      .sort(function (a, b) { return b.id - a.id; })
      .slice(0, 200)
      .map(serializeJournal);
  }

  async function apiCreateJournal(_p, _q, b) {
    var p = {
      trade_date: vStr(b, 'trade_date', { nullable: true }),
      ticker: vStr(b, 'ticker', { required: true }),
      name: vStr(b, 'name', { required: true }),
      trade_type: vStr(b, 'trade_type', { dflt: 'BUY' }),
      quantity: vNum(b, 'quantity', { required: true, gt: 0, int: true }),
      unit_price: vNum(b, 'unit_price', { required: true, gt: 0 }),
      planned_stop_loss: vNum(b, 'planned_stop_loss', { dflt: 0.0 }),
      reason: vStr(b, 'reason', { dflt: '' }),
      review_memo: vStr(b, 'review_memo', { dflt: '' }),
    };
    var e = newJournal({
      trade_date: p.trade_date || today(), ticker: p.ticker.trim(), name: p.name.trim(),
      trade_type: p.trade_type.toUpperCase(), quantity: p.quantity, unit_price: p.unit_price,
      total_amount: p.unit_price * p.quantity, planned_stop_loss: p.planned_stop_loss,
      reason: p.reason.trim(), review_memo: p.review_memo.trim(),
    });
    LS().commit();
    return { status: 'created', id: e.id };
  }

  async function apiDeleteJournal(params) {
    var st = LS().state();
    var row = st.trade_journal.find(function (j) { return j.id === params.id; });
    if (!row) throw new HttpError(404, '매매일지 항목을 찾을 수 없습니다.');
    st.trade_journal = st.trade_journal.filter(function (j) { return j !== row; });
    LS().commit();
    return { status: 'deleted', id: params.id };
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  // 모델 ID → 화면 그룹 · 정렬 순서
  function modelGroup(id) {
    var m = String(id || '');
    if (/-latest$/.test(m)) return { g: '⭐ 추천 · 항상 최신 버전 자동 연결', o: 0 };
    if (/^gemini-4/.test(m)) return { g: '🆕 Gemini 4', o: 1 };
    var v = m.match(/^gemini-(\d+(?:\.\d+)?)/);
    var major = v ? parseFloat(v[1]) : 0;
    if (/^gemma/.test(m)) return { g: '🧩 Gemma (오픈 모델)', o: 7 };
    if (major >= 3) {
      if (/pro/.test(m)) return { g: 'Gemini 3 · Pro (심층 분석)', o: 3 };
      if (/lite/.test(m)) return { g: 'Gemini 3 · Flash-Lite (경량·빠름)', o: 4 };
      return { g: 'Gemini 3 · Flash (권장 균형)', o: 2 };
    }
    if (major > 0) return { g: '이전 세대 (Gemini 2.x)', o: 6 };
    return { g: '기타', o: 8 };
  }
  function modelVersionNum(id) {
    var v = String(id || '').match(/-(\d+(?:\.\d+)?)/);
    return v ? parseFloat(v[1]) : 0;
  }

  function ensureActiveModelListed(s) {
    var presets = clone(LS().DEFAULT_MODELS);
    var apiIds = (s.api_models && s.api_models.length) ? s.api_models : [];
    var checks = s.model_checks || {};
    var llmc = LLM();
    var isText = function (id) { return !llmc || typeof llmc.isTextModel !== 'function' || llmc.isTextModel(id); };
    if (apiIds.length) {
      // API Key로 확인된 목록이 있으면: 그 목록의 '텍스트 분석 가능' 모델만 보여준다 (+ 직접 추가 모델)
      var presetById = {};
      presets.forEach(function (p) { presetById[p.id] = p; });
      var apiMeta = {};
      (Array.isArray(s.available_models) ? s.available_models : []).forEach(function (m) { if (m && m.id) apiMeta[m.id] = m; });
      var list = [];
      var seen = {};
      apiIds.filter(isText).forEach(function (id) {
        var p = presetById[id] || apiMeta[id] || {};
        var grp = modelGroup(id);
        list.push({ id: id, label: p.label || id, description: p.description || '', group: grp.g, _o: grp.o, verified: true });
        seen[id] = true;
      });
      (s.custom_model_ids || []).forEach(function (id) {
        if (seen[id]) return;
        var p = apiMeta[id] || {};
        list.push({ id: id, label: p.label || id, description: p.description || '사용자가 직접 추가한 모델', group: '✏️ 직접 추가한 모델', _o: 9, verified: null });
        seen[id] = true;
      });
      if (s.llm_model && !seen[s.llm_model]) {
        list.push({ id: s.llm_model, label: s.llm_model, description: '내 API Key 목록에 없는 모델입니다. 다른 모델을 선택해 주세요.', group: '⛔ 내 API Key로 사용할 수 없는 모델', _o: 10, verified: false });
      }
      list.forEach(function (m) {
        var c = checks[m.id];
        if (c) {
          m.check = { ok: !!c.ok, latency_ms: c.latency_ms || 0, served: c.served || '', error: c.error || '', at: c.at || '' };
          if (c.ok === false) { m.group = '⛔ 호출 테스트 실패 (선택 불가)'; m._o = 11; }
        }
      });
      list.sort(function (a, b) { return a._o - b._o || modelVersionNum(b.id) - modelVersionNum(a.id) || a.id.localeCompare(b.id); });
      list.forEach(function (m) { delete m._o; });
      return list;
    }
    var byId = {};
    var models = [];
    presets.forEach(function (m) { byId[m.id] = m; models.push(m); });
    (Array.isArray(s.available_models) ? s.available_models : []).forEach(function (m) {
      if (m && m.id && !byId[m.id]) {
        var isCustom = (s.custom_model_ids || []).indexOf(m.id) >= 0;
        var item = { id: m.id, label: m.label || m.id, description: m.description || '',
          group: isCustom ? '✏️ 직접 추가한 모델' : '🔑 내 API Key로 사용 가능한 기타 모델' };
        byId[m.id] = item; models.push(item);
      }
    });
    if (s.llm_model && !byId[s.llm_model]) {
      var extra = { id: s.llm_model, label: s.llm_model + ' (사용자 지정)', description: '관리 화면에서 직접 지정한 Gemini 버전', group: '✏️ 직접 추가한 모델' };
      byId[s.llm_model] = extra; models.unshift(extra);
    }
    models.forEach(function (m) { m.verified = apiIds.length ? apiIds.indexOf(m.id) >= 0 : null; });
    s.available_models = models.map(function (m) { return { id: m.id, label: m.label, description: m.description, group: m.group }; });
    return models;
  }

  function appVersion() {
    if (root.AndroidBridge && typeof root.AndroidBridge.appVersion === 'function') {
      try { return String(root.AndroidBridge.appVersion() || ''); } catch (e) { /* ignore */ }
    }
    return '';
  }

  async function apiGetSettings() {
    var st = LS().state();
    var s = st.settings;
    var logs = st.alert_logs.slice().sort(function (a, b) { return b.id - a.id; }).slice(0, 30).map(function (l) {
      return {
        id: l.id, alert_type: l.alert_type, ticker: l.ticker, stock_name: l.stock_name, title: l.title,
        recipient_email: l.recipient_email, delivery_status: l.delivery_status, summary_text: l.summary_text,
        html_body: l.html_body || '', created_at: (l.created_at || '') + ' KST',
      };
    });
    return {
      llm_model: s.llm_model,
      effective_model: effectiveModel(),
      available_models: ensureActiveModelListed(clone(s)),
      gemini_api_key_configured: hasApiKey(),
      recipient_email: s.recipient_email,
      email_alerts_enabled: s.email_alerts_enabled,
      rapid_swing_threshold_pct: s.rapid_swing_threshold_pct,
      market_shock_threshold_pct: s.market_shock_threshold_pct,
      watchlist_buy_alert_score: s.watchlist_buy_alert_score,
      default_stop_loss_pct: s.default_stop_loss_pct,
      default_trailing_stop_pct: s.default_trailing_stop_pct,
      alert_cooldown_minutes: s.alert_cooldown_minutes,
      auto_refresh_minutes: s.auto_refresh_minutes !== null && s.auto_refresh_minutes !== undefined ? s.auto_refresh_minutes : 0,
      is_market_open: isMarketOpenNow(),
      pin_configured: LS().isPinConfigured(),
      rdb_engine: '기기 내부 저장소 (Android WebView localStorage)',
      storage_engine: '기기 내부 저장소 (Android WebView localStorage)',
      data_counts: { holdings: st.holdings.length, watchlist: st.watchlist.length, trade_journal: st.trade_journal.length },
      data_updated_at: st.updated_at || '',
      app_version: appVersion(),
      catalog_sync: catalogStatus(),
      alert_logs: logs,
    };
  }

  async function apiUpdateSettings(_p, _q, b) {
    var s = settings();
    var p = {
      llm_model: vStr(b, 'llm_model', { nullable: true }),
      recipient_email: vStr(b, 'recipient_email', { nullable: true }),
      email_alerts_enabled: vBool(b, 'email_alerts_enabled', { nullable: true }),
      rapid_swing_threshold_pct: vNum(b, 'rapid_swing_threshold_pct', { nullable: true }),
      market_shock_threshold_pct: vNum(b, 'market_shock_threshold_pct', { nullable: true }),
      watchlist_buy_alert_score: vNum(b, 'watchlist_buy_alert_score', { nullable: true }),
      default_stop_loss_pct: vNum(b, 'default_stop_loss_pct', { nullable: true }),
      default_trailing_stop_pct: vNum(b, 'default_trailing_stop_pct', { nullable: true }),
      alert_cooldown_minutes: vNum(b, 'alert_cooldown_minutes', { nullable: true, int: true }),
      auto_refresh_minutes: vNum(b, 'auto_refresh_minutes', { nullable: true, int: true }),
    };
    // Legacy server fields (gcp_project_id, smtp_*) are accepted and ignored. `new_pin` is ignored on
    // purpose: PIN changes go through PUT /api/settings/pin which verifies the current PIN.
    if (p.llm_model !== null) s.llm_model = p.llm_model.trim() || s.llm_model;
    if (p.recipient_email !== null) s.recipient_email = p.recipient_email.trim();
    if (p.email_alerts_enabled !== null) s.email_alerts_enabled = p.email_alerts_enabled;
    ['rapid_swing_threshold_pct', 'market_shock_threshold_pct', 'watchlist_buy_alert_score',
      'default_stop_loss_pct', 'default_trailing_stop_pct', 'alert_cooldown_minutes'].forEach(function (k) {
      if (p[k] !== null && p[k] !== undefined) s[k] = p[k];
    });
    if (p.auto_refresh_minutes !== null && [0, 1, 3, 5, 10].indexOf(p.auto_refresh_minutes) >= 0) s.auto_refresh_minutes = p.auto_refresh_minutes;
    ensureActiveModelListed(s);
    LS().commit();
    return {
      status: 'updated',
      llm_model: s.llm_model,
      recipient_email: s.recipient_email,
      auto_refresh_minutes: s.auto_refresh_minutes !== null && s.auto_refresh_minutes !== undefined ? s.auto_refresh_minutes : 0,
    };
  }

  async function apiAddCustomModel(_p, _q, b) {
    var p = {
      id: vStr(b, 'id', { required: true, min: 2 }),
      label: vStr(b, 'label', { required: true, min: 2 }),
      description: vStr(b, 'description', { dflt: '사용자 지정 LLM 모델' }),
      set_active: vBool(b, 'set_active', { dflt: true }),
    };
    var s = settings();
    var models = Array.isArray(s.available_models) ? s.available_models : clone(LS().DEFAULT_MODELS);
    var modelId = p.id.trim();
    var existing = models.find(function (m) { return m.id === modelId; });
    if (existing) {
      existing.label = p.label.trim();
      existing.description = p.description.trim();
    } else {
      models.unshift({ id: modelId, label: p.label.trim(), description: p.description.trim() });
    }
    if (p.set_active) s.llm_model = modelId;
    s.custom_model_ids = (s.custom_model_ids || []).filter(function (x) { return x !== modelId; }).concat([modelId]);
    s.available_models = models;
    LS().commit();
    return { status: 'added', active_model: s.llm_model, available_models: clone(models) };
  }

  async function apiTestAlert(_p, q) {
    var s = settings();
    var override = q.get('recipient_email');
    if (override) s.recipient_email = override.trim();
    var title = '[테스트 알림] 한국 주식관리 대시보드 급변동·원칙 알림 연동 확인';
    var detail = '급격한 주가 변동(±' + fmtFixed(s.rapid_swing_threshold_pct, 1) + '%), 시장 지수 급변(±' +
      fmtFixed(s.market_shock_threshold_pct, 1) + '%), 기계적 손절선(-10%) 및 관심종목 매수 타이밍(' +
      fmtFixed(s.watchlist_buy_alert_score, 0) + '점 이상) 도달 시 앱 화면에 이 형식의 알림이 표시됩니다.';
    var log = addAlertLog({
      alert_key: 'TEST_ALERT:' + util().kstStamp(), alert_type: 'TEST_ALERT', ticker: 'KOSPI', stock_name: '시스템 테스트',
      title: title, summary_text: detail, delivery_status: 'IN_APP_TEST',
    });
    LS().commit();
    var alert = serializeAlert(log);
    alert.html_body = '';
    return {
      status: 'ok',
      sent: true,
      message: '앱 내 알림이 정상 동작합니다. (이 앱은 메일 서버를 사용하지 않으며, 알림은 화면에 표시되고 이력에 기록됩니다.)',
      alert: alert,
    };
  }

  // ---------------------------------------------------------------------------
  // Gemini API key & models
  // ---------------------------------------------------------------------------
  function pickFlash(models) {
    var flash = models.find(function (m) { return /flash/i.test(m.id) && !/lite|image|tts|live|audio/i.test(m.id); }) ||
      models.find(function (m) { return /flash/i.test(m.id); });
    return (flash || models[0] || {}).id || LS().DEFAULT_LLM_MODEL;
  }

  function applyModelList(models) {
    var s = settings();
    var clean = (models || []).filter(function (m) { return m && m.id; }).map(function (m) {
      return { id: String(m.id), label: String(m.label || m.id), description: String(m.description || '') };
    });
    if (!clean.length) return ensureActiveModelListed(s);
    s.api_models = clean.map(function (m) { return m.id; });
    // 목록이 바뀌면 그 목록에 없는 모델의 예전 호출 결과는 버린다
    var prevChecks = s.model_checks || {};
    s.model_checks = {};
    s.api_models.forEach(function (id) { if (prevChecks[id]) s.model_checks[id] = prevChecks[id]; });
    var llmc = LLM();
    var textClean = clean.filter(function (m) { return !llmc || typeof llmc.isTextModel !== 'function' || llmc.isTextModel(m.id); });
    if (textClean.length) clean = textClean;
    var known = {};
    (s.available_models || []).forEach(function (m) { if (m && m.id) known[m.id] = true; });
    var merged = (s.available_models || []).slice();
    clean.forEach(function (m) { if (!known[m.id]) merged.push(m); });
    s.available_models = merged;
    if (s.api_models.indexOf(s.llm_model) < 0 && (s.custom_model_ids || []).indexOf(s.llm_model) < 0) {
      var pref = [LS().DEFAULT_LLM_MODEL, 'gemini-3.8-flash', 'gemini-flash-latest'].find(function (id) { return s.api_models.indexOf(id) >= 0; });
      s.llm_model = pref || pickFlash(clean);
    }
    return ensureActiveModelListed(s);
  }

  // 🧪 내 API Key의 텍스트 모델 전체를 실제로 한 번씩 호출해서 '정말 쓸 수 있는지' 확인
  async function apiCheckAllLlmModels() {
    var s = settings();
    var llm = LLM();
    if (!llm || typeof llm.probeModel !== 'function') throw new HttpError(503, 'LLM 모듈이 로드되지 않았습니다.');
    if (!hasApiKey()) throw new HttpError(400, 'Gemini API Key를 먼저 저장해 주세요.');
    if (!s.api_models || !s.api_models.length) {
      var listed = [];
      try { listed = (await llm.listModels()) || []; } catch (e) { listed = []; }
      if (!listed.length) throw new HttpError(502, '모델 목록을 불러오지 못했습니다: ' + (llm.lastError || '네트워크 또는 API Key를 확인해 주세요.'));
      applyModelList(listed);
    }
    var ids = s.api_models.filter(function (id) { return typeof llm.isTextModel !== 'function' || llm.isTextModel(id); });
    var results = {};
    var queue = ids.slice();
    async function worker() {
      while (queue.length) {
        var id = queue.shift();
        var r;
        try { r = await llm.probeModel(id, { timeoutMs: 30000 }); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
        results[id] = { ok: !!r.ok, latency_ms: r.latency_ms || 0, served: r.served || '', error: r.ok ? '' : String(r.error || '').slice(0, 160), at: nowStr() };
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    s.model_checks = Object.assign({}, s.model_checks || {}, results);
    var okCount = ids.filter(function (id) { return results[id] && results[id].ok; }).length;
    var chosenFailed = results[s.llm_model] && results[s.llm_model].ok === false;
    LS().commit();
    return {
      status: 'checked', tested: ids.length, ok_count: okCount, fail_count: ids.length - okCount,
      llm_model: s.llm_model, effective_model: effectiveModel(), chosen_failed: !!chosenFailed,
      models: clone(ensureActiveModelListed(s)),
    };
  }

  async function apiTestLlmModel(_p, _q, b) {
    var s = settings();
    var model = (b && b.model ? String(b.model) : '').trim() || effectiveModel();
    var llm = LLM();
    if (!llm || typeof llm.generateText !== 'function') throw new HttpError(503, 'LLM 모듈이 로드되지 않았습니다.');
    if (!hasApiKey()) {
      return { ok: false, model: model, error_code: 'NO_API_KEY', message: 'Gemini API Key가 설정되지 않았습니다. 위에서 키를 먼저 저장해 주세요.' };
    }
    if (typeof llm.probeModel === 'function') {
      var pr = await llm.probeModel(model, { timeoutMs: 45000 });
      s.model_checks = s.model_checks || {};
      s.model_checks[model] = { ok: !!pr.ok, latency_ms: pr.latency_ms || 0, served: pr.served || '', error: pr.ok ? '' : String(pr.error || '').slice(0, 160), at: nowStr() };
      LS().commit();
      if (!pr.ok) return { ok: false, model: model, model_used: model, latency_ms: pr.latency_ms, error_code: 'HTTP_' + (pr.status || 0), message: pr.error || '응답을 받지 못했습니다.' };
      var servedNote = pr.served && pr.served !== model ? (' (실제 응답 모델: ' + pr.served + ')') : '';
      return { ok: true, model: model, model_used: model, served: pr.served, latency_ms: pr.latency_ms, reply: pr.reply, message: model + ' 모델이 정상 응답했습니다' + servedNote + '.' };
    }
    var t0 = Date.now();
    var reply = null;
    try { reply = await llm.generateText(model, "주식 분석 앱 연결 테스트입니다. '정상'이라는 한 단어로만 답하세요.", { timeoutMs: 45000 }); } catch (e) { reply = null; }
    var ms = Date.now() - t0;
    var used = llm.lastModelUsed || model;
    if (!reply) {
      return { ok: false, model: model, model_used: used, latency_ms: ms, error_code: llm.lastErrorCode || 'ERROR', message: llm.lastError || '응답을 받지 못했습니다.' };
    }
    return {
      ok: true, model: model, model_used: used, latency_ms: ms, reply: String(reply).trim().slice(0, 60),
      message: used !== model ? ('선택한 ' + model + ' 모델이 없어 ' + used + ' 모델로 응답했습니다.') : (model + ' 모델이 정상 응답했습니다.'),
    };
  }

  async function apiSetApiKey(_p, _q, b) {
    var key = vStr(b, 'api_key', { required: true }).trim();
    if (!key) throw new HttpError(400, 'Gemini API Key를 입력해 주세요.');
    if (key.length < 20 || /\s/.test(key)) throw new HttpError(400, 'API Key 형식이 올바르지 않습니다.');
    var llm = LLM();
    if (!llm || typeof llm.setApiKey !== 'function') throw new HttpError(503, 'LLM 모듈이 로드되지 않았습니다.');
    var res = { ok: false, models: [], error: '' };
    if (typeof llm.verifyKey === 'function') {
      try { res = (await llm.verifyKey(key)) || res; } catch (e) { res = { ok: false, models: [], error: String(e && e.message || e) }; }
    } else {
      res = { ok: true, models: [] };
    }
    if (!res.ok) throw new HttpError(400, 'Gemini API Key 확인에 실패했습니다: ' + (res.error || '알 수 없는 오류') + ' (키를 저장하지 않았습니다)');
    llm.setApiKey(key);
    var models = applyModelList(res.models || []);
    LS().commit();
    return {
      status: 'saved',
      gemini_api_key_configured: true,
      llm_model: settings().llm_model,
      effective_model: effectiveModel(),
      available_models: clone(models),
      model_count: (res.models || []).length,
    };
  }

  async function apiDeleteApiKey() {
    var llm = LLM();
    if (llm) {
      if (typeof llm.clearApiKey === 'function') llm.clearApiKey();
      else if (typeof llm.setApiKey === 'function') llm.setApiKey('');
    }
    return { status: 'deleted', gemini_api_key_configured: hasApiKey() };
  }

  async function apiListLlmModels() {
    var s = settings();
    if (!hasApiKey()) {
      var listNoKey = ensureActiveModelListed(s);
      LS().commit();
      return {
        models: clone(listNoKey),
        llm_model: s.llm_model,
        effective_model: effectiveModel(),
        gemini_api_key_configured: false,
        source: 'preset',
        message: 'Gemini API Key가 설정되지 않았습니다. 설정에서 키를 입력하면 실제 사용 가능한 모델을 확인할 수 있습니다.',
      };
    }
    var llm = LLM();
    var models = [];
    try { models = (await llm.listModels()) || []; } catch (e) { models = []; }
    if (!models.length) {
      throw new HttpError(502, '모델 목록을 불러오지 못했습니다: ' + ((llm && llm.lastError) || '네트워크 또는 API Key를 확인해 주세요.'));
    }
    var list = applyModelList(models);
    LS().commit();
    return { models: clone(list), llm_model: s.llm_model, effective_model: effectiveModel(), gemini_api_key_configured: true, source: 'gemini_api', api_model_count: models.length };
  }


  // ---------------------------------------------------------------------------
  // 💬 종목 AI 질문 (Gemini) — 종목 데이터를 근거로 자유 질의응답
  // ---------------------------------------------------------------------------
  function fmtWonPlain(v) { var n = Math.round(Number(v) || 0); return n.toLocaleString('ko-KR') + '원'; }

  async function buildStockContext(ticker, name, holdingId, watchlistId) {
    var ms = MS();
    var st = LS().state();
    var ctx = { 종목: name + '(' + ticker + ')' };
    var cur = 0;
    try {
      var quotes = ms ? await ms.fetchRealtimeQuotes([ticker]) : {};
      var q = (quotes && quotes[ticker]) || {};
      cur = Number(q.current_price || 0);
      ctx.현재가 = cur; ctx.당일등락률 = q.change_pct; ctx.시장상태 = q.market_status;
    } catch (e) { /* ignore */ }
    var news = [];
    try {
      var r = await Promise.all([
        ms ? ms.fetchStockValuation(ticker, false) : {},
        ms ? ms.fetchStockNews(ticker, false) : [],
        ms ? ms.fetchStockVolumeProfile(ticker, cur, false) : {},
        ms && ms.fetchStockFinancials ? ms.fetchStockFinancials(ticker, false) : {},
        ms ? ms.fetchMarketTopBriefing(false) : {},
      ]);
      var v = r[0] || {}; news = r[1] || []; var vp = r[2] || {}; var fin = r[3] || {}; var br = r[4] || {};
      ctx.밸류에이션 = { PBR: v.pbr, PER: v.per, ROE: v.roe, EPS: v.eps, 배당수익률: v.dividend_yield, '52주최고': v.high_52w, '52주최저': v.low_52w, 시가총액: v.market_cap, 외국인비중: v.foreign_rate };
      ctx.차트매물대 = { '20일평균': vp.ma20, '60일평균': vp.ma60, 지지매물대: vp.support_zone && [vp.support_zone.price_min, vp.support_zone.price_max], 다음저항매물대: vp.resistance_zone && [vp.resistance_zone.price_min, vp.resistance_zone.price_max], 돌파가능성: vp.breakout_probability_pct, 매물분석: vp.analysis_summary };
      var annual = (fin && fin.annual) || {};
      if (annual.rows && annual.rows.length) {
        ctx.연간실적_억원 = annual.rows.slice(0, 4).map(function (row) {
          var o = { 항목: row.title };
          (annual.periods || []).forEach(function (p2) { o[p2.title + (p2.is_consensus ? '(E)' : '')] = row.values ? row.values[p2.key] : null; });
          return o;
        });
      }
      var idx = br.indices || {};
      ctx.시장지수 = { KOSPI: idx.KOSPI && idx.KOSPI.change_pct, KOSDAQ: idx.KOSDAQ && idx.KOSDAQ.change_pct };
      ctx.최근뉴스 = news.slice(0, 6).map(function (n) { return '[' + (n.press || '') + ' ' + (n.published_at || '') + '] ' + n.title + (n.summary ? ' — ' + String(n.summary).slice(0, 120) : ''); });
    } catch (e) { /* ignore partial context */ }
    var h = holdingId ? st.holdings.find(function (x) { return x.id === holdingId; }) : st.holdings.find(function (x) { return x.ticker === ticker && x.quantity > 0; });
    if (h) {
      ctx.내보유정보 = { 매수평단가: h.buy_price, 보유수량: h.quantity, 손절가: h.stop_loss_price, 고점: h.peak_price, 추적익절률: h.trailing_stop_pct, 매수이유: h.buy_reason, 메모: h.memo,
        평가손익률: cur && h.buy_price ? Math.round((cur / h.buy_price - 1) * 10000) / 100 : null };
    }
    var w = watchlistId ? st.watchlist.find(function (x) { return x.id === watchlistId; }) : null;
    if (w) ctx.관심종목정보 = { 희망매수가: w.target_buy_price, 관심이유: w.watch_reason };
    return { ctx: ctx, news: news.slice(0, 6) };
  }

  async function apiAskStock(_p, _q, b) {
    var ticker = vStr(b, 'ticker', { required: true }).trim();
    var name = vStr(b, 'name', { dflt: ticker }).trim() || ticker;
    var question = vStr(b, 'question', { required: true }).trim();
    if (!question) throw new HttpError(400, '질문을 입력해 주세요.');
    if (question.length > 1000) throw new HttpError(400, '질문은 1,000자 이내로 입력해 주세요.');
    var history = Array.isArray(b && b.history) ? b.history.slice(-6) : [];
    var holdingId = b && b.holding_id ? Number(b.holding_id) : null;
    var watchlistId = b && b.watchlist_id ? Number(b.watchlist_id) : null;
    var model = effectiveModel();
    if (!hasApiKey()) {
      return { ok: false, error_code: 'NO_API_KEY', model: model, message: 'Gemini API Key가 설정되지 않았습니다. ⚙️ 관리 화면에서 키를 입력하면 이 종목에 대해 자유롭게 질문할 수 있습니다.' };
    }
    var built = await buildStockContext(ticker, name, holdingId, watchlistId);
    var hist = history.map(function (t) { return '사용자: ' + String(t.q || '').slice(0, 500) + '\n분석가: ' + String(t.a || '').slice(0, 1500); }).join('\n\n');
    var prompt =
      '당신은 한국 주식 리서치 애널리스트이자 리스크 관리 코치입니다. 아래 [종목 데이터]만을 근거로, 사용자의 질문에 한국어 존댓말로 답하세요.\n' +
      '원칙: 손실 -10% 기계적 손절, 물타기 금지, 추세 홀딩 후 고점 대비 하락 시 분할 익절, 매수 이유 기록. 데이터에 없는 사실은 추측하지 말고 "확인되지 않음"이라고 말하세요. 특정 인물 이름은 언급하지 마세요.\n' +
      '답변 형식: 핵심 결론 1~2문장 → 근거 bullet 3~5개(숫자 인용) → 주의할 점 1줄. 600자 이내. 마지막 줄에 "※ 참고용 분석이며 투자 판단의 책임은 본인에게 있습니다." 를 붙이세요.\n\n' +
      '[종목 데이터]\n' + JSON.stringify(built.ctx) + '\n\n' + (hist ? '[이전 대화]\n' + hist + '\n\n' : '') + '[질문]\n' + question;
    var llm = LLM();
    var t0 = Date.now();
    var answer = null;
    try { answer = await llm.generateText(model, prompt, { timeoutMs: 60000 }); } catch (e) { answer = null; }
    if (!answer) {
      return { ok: false, error_code: llm.lastErrorCode || 'ERROR', model: model, message: 'AI 답변을 받지 못했습니다: ' + (llm.lastError || '잠시 후 다시 시도해 주세요.') };
    }
    return {
      ok: true, ticker: ticker, name: name, question: question, answer: String(answer).trim(),
      model_used: llm.lastModelUsed || model, latency_ms: Date.now() - t0,
      sources: built.news.map(function (n) { return { title: n.title, press: n.press, url: n.url }; }).slice(0, 4),
    };
  }


  // ---------------------------------------------------------------------------
  // 🤖 종목 AI 분석 프리셋 (일봉·주봉 기술적 분석 / 뉴스 매매 의미 / 매매 시나리오 5가지)
  // ---------------------------------------------------------------------------
  var ANALYSIS_PROMPTS = {
    technical: function (n, t) { return n + '(' + t + ')를 일봉과 주봉으로 분석해 줘. 지지선과 저항선, 추세선, 이동평균선, 모멘텀 지표를 짚어 줘. 각 지표의 해석을 바탕으로 매수·보유·매도 중 어떤 신호인지 단계별로 설명해 줘.'; },
    news: function (n, t) { return n + '(' + t + ')와 관련 업종의 최신 뉴스를 요약하고 매매에 어떤 의미가 있는지 설명해 줘. 예상되는 단기·장기 영향, 가격이 움직일 수 있는 범위, 추천 포지션을 알려 줘.'; },
    scenarios: function (n, t) { return '오늘 시장을 살펴보고 ' + n + '(' + t + ')에서 성공 가능성이 높은 매매 시나리오 5가지를 제시해 줘. 각각의 진입가, 청산 목표가, 손절가, 손익비를 알려 줘. 기술적 지표와 펀더멘털을 바탕으로 각 시나리오의 근거도 설명해 줘.'; },
  };

  function toWeeklyBars(bars) {
    var out = [];
    var cur = null;
    bars.forEach(function (b) {
      var d = String(b.date || '');
      if (!/^\d{8}$/.test(d)) return;
      var dt = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)));
      var monday = new Date(dt.getTime() - ((dt.getUTCDay() + 6) % 7) * 86400000);
      var key = monday.toISOString().slice(0, 10);
      if (!cur || cur.key !== key) {
        cur = { key: key, date: d, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
        out.push(cur);
      } else {
        cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low);
        cur.close = b.close; cur.volume += b.volume; cur.date = d;
      }
    });
    return out;
  }

  function stochastic(bars, n) {
    if (bars.length < n) return null;
    var w = bars.slice(-n);
    var hi = Math.max.apply(null, w.map(function (b) { return b.high; }));
    var lo = Math.min.apply(null, w.map(function (b) { return b.low; }));
    return hi > lo ? Math.round((w[w.length - 1].close - lo) / (hi - lo) * 1000) / 10 : 50;
  }

  function swingLevels(bars, lookback) {
    var w = bars.slice(-lookback);
    var highs = [], lows = [];
    for (var i = 2; i < w.length - 2; i++) {
      var b = w[i];
      if (b.high >= w[i - 1].high && b.high >= w[i - 2].high && b.high >= w[i + 1].high && b.high >= w[i + 2].high) highs.push(Math.round(b.high));
      if (b.low <= w[i - 1].low && b.low <= w[i - 2].low && b.low <= w[i + 1].low && b.low <= w[i + 2].low) lows.push(Math.round(b.low));
    }
    return { recent_swing_highs: highs.slice(-4), recent_swing_lows: lows.slice(-4) };
  }

  function trendSlope(closes, n) {
    var w = closes.slice(-n);
    if (w.length < 5) return null;
    var m = w.length, sx = 0, sy = 0, sxy = 0, sxx = 0;
    w.forEach(function (y, x) { sx += x; sy += y; sxy += x * y; sxx += x * x; });
    var slope = (m * sxy - sx * sy) / (m * sxx - sx * sx);
    var mean = sy / m;
    return Math.round(slope / mean * 10000) / 100; // %/봉
  }

  function technicalPack(bars, cur, valuation) {
    var AR = root.AnalystReport;
    var daily = AR && AR.computeTechnicals ? AR.computeTechnicals(bars, cur, valuation || {}) : {};
    var wbars = toWeeklyBars(bars);
    var weekly = AR && AR.computeTechnicals && wbars.length > 5 ? AR.computeTechnicals(wbars, cur, valuation || {}) : {};
    if (weekly && weekly.alignment === '판단 불가' && weekly.ma5 && weekly.ma20) {
      weekly.alignment = weekly.ma5 > weekly.ma20 ? '단기 정배열 (5주 > 20주)' : '단기 역배열 (5주 < 20주)';
    }
    var closes = bars.map(function (b) { return b.close; });
    var wcloses = wbars.map(function (b) { return b.close; });
    return {
      daily: Object.assign({}, daily, { stochastic_k14: stochastic(bars, 14), trend_slope_20d_pct_per_day: trendSlope(closes, 20), trend_slope_60d_pct_per_day: trendSlope(closes, 60) }, swingLevels(bars, 60)),
      weekly: Object.assign({}, weekly, { note: '주봉 기준 ma5/ma20/ma60 = 5·20·60주 이동평균', stochastic_k14: stochastic(wbars, 14), trend_slope_13w_pct_per_week: trendSlope(wcloses, 13), weeks: wbars.length }, swingLevels(wbars, 40)),
    };
  }

  function tick(v) { var pe = PE(); return pe && pe.roundKrxTick ? pe.roundKrxTick(v) : Math.round(v); }

  function ruleScenarios(cur, tech, vp) {
    var d = tech.daily || {};
    var atr = Number(d.atr) || cur * 0.03;
    var sup = (vp && vp.support_zone) || {}, res = (vp && vp.resistance_zone) || {};
    var supTop = Number(sup.price_max) || cur * 0.95, supLow = Number(sup.price_min) || cur * 0.92;
    var resMid = Number(res.price_mid) > cur ? Number(res.price_mid) : cur + 2.5 * atr;
    var resTop = Number(res.price_max) > cur ? Number(res.price_max) : cur + 2 * atr;
    var ma20 = Number(d.ma20) || cur;
    var hi52 = Number(d.high_52w) || cur * 1.2;
    var mk = function (title, type, entry, target, stop, why) {
      // 롱 시나리오 정합성: 손절가 < 진입가 < 목표가
      if (!(stop < entry)) stop = entry - 1.5 * atr;
      if (!(target > entry)) target = entry + 2 * atr;
      entry = tick(entry); target = tick(target); stop = tick(stop);
      return { title: title, type: type, entry: entry, target: target, stop: stop, risk_reward: entry > stop ? Math.round((target - entry) / (entry - stop) * 100) / 100 : null, rationale: why };
    };
    return [
      mk('지지 매물대 눌림 매수', '눌림목', Math.min(cur, supTop), resMid, supLow * 0.98, '하단 핵심 지지 매물대(' + Math.round(supLow).toLocaleString() + '~' + Math.round(supTop).toLocaleString() + '원) 부근 분할 매수, 이탈 시 손절'),
      mk('20일선 지지 확인 매수', '추세 눌림', Math.min(cur, ma20 * 1.005), cur + 2 * atr, ma20 - 1.2 * atr, '20일 이동평균(' + Math.round(ma20).toLocaleString() + '원) 지지 확인 후 진입, ATR 기반 손절'),
      mk('저항 매물대 돌파 매수', '돌파', resTop * 1.01, resTop * 1.01 + 2.5 * atr, resTop * 1.01 - 1.5 * atr, '상단 저항 매물대 거래량 동반 돌파 시에만 진입'),
      mk('박스권 단기 매매', '단기 스윙', cur - 0.5 * atr, cur + 1.2 * atr, cur - 1.5 * atr, '일평균 변동폭(ATR ' + Math.round(atr).toLocaleString() + '원) 안에서 짧게 대응'),
      mk('추세 추종 분할 매수', '추세 추종', cur, Math.max(hi52, cur + 3 * atr), Math.max(cur * 0.9, cur - 2.5 * atr), '-10% 원칙 손절을 지키며 52주 고점(' + Math.round(hi52).toLocaleString() + '원)까지 추세 홀딩'),
    ];
  }

  function ruleTechnicalText(name, cur, tech, vp) {
    var d = tech.daily || {}, w = tech.weekly || {};
    var score = 0, lines = [];
    var sig = function (cond, up, down) { if (cond === true) { score++; return up; } if (cond === false) { score--; return down; } return '판단 보류'; };
    lines.push('## 1. 이동평균선');
    lines.push('• 일봉: ' + (d.alignment || '-') + ' (5일 ' + (d.ma5 || '-') + ' / 20일 ' + (d.ma20 || '-') + ' / 60일 ' + (d.ma60 || '-') + ') → ' + sig(d.ma20 ? cur >= d.ma20 : null, '20일선 위 (긍정)', '20일선 아래 (부정)'));
    lines.push('• 주봉: ' + (w.alignment || '-') + ' (5주 ' + (w.ma5 || '-') + ' / 20주 ' + (w.ma20 || '-') + ') → ' + sig(w.ma20 ? cur >= w.ma20 : null, '20주선 위 (중기 상승)', '20주선 아래 (중기 약세)'));
    lines.push('## 2. 지지선 · 저항선');
    lines.push('• 지지: 매물대 ' + ((vp.support_zone || {}).price_min || '-') + '~' + ((vp.support_zone || {}).price_max || '-') + '원, 최근 저점 ' + (d.recent_swing_lows || []).join(', '));
    lines.push('• 저항: ' + (vp.is_blue_sky ? '상단 매물 공백(신고가권)' : ((vp.resistance_zone || {}).price_min || '-') + '~' + ((vp.resistance_zone || {}).price_max || '-') + '원') + ', 최근 고점 ' + (d.recent_swing_highs || []).join(', '));
    lines.push('## 3. 추세선');
    lines.push('• 20일 추세 기울기 ' + d.trend_slope_20d_pct_per_day + '%/일, 60일 ' + d.trend_slope_60d_pct_per_day + '%/일, 주봉 13주 ' + w.trend_slope_13w_pct_per_week + '%/주 → ' + sig(d.trend_slope_20d_pct_per_day == null ? null : d.trend_slope_20d_pct_per_day > 0, '단기 상승 추세', '단기 하락 추세'));
    lines.push('## 4. 모멘텀');
    lines.push('• RSI(14) 일 ' + d.rsi14 + ' / 주 ' + w.rsi14 + ' → ' + sig(d.rsi14 == null ? null : (d.rsi14 > 70 ? false : d.rsi14 >= 45), '모멘텀 양호', d.rsi14 > 70 ? '과열 주의' : '모멘텀 약함'));
    lines.push('• MACD 히스토그램 ' + d.macd_hist + ' → ' + sig(d.macd_hist == null ? null : d.macd_hist > 0, '매수 우위', '매도 우위'));
    lines.push('• 스토캐스틱 %K(14) ' + d.stochastic_k14 + ' · 볼린저 위치 ' + d.bb_position_pct + '%');
    var verdict = score >= 2 ? '매수(분할) 우위' : (score <= -2 ? '매도·비중 축소 우위' : '보유(관망) 우위');
    lines.push('## 5. 종합 신호: ' + verdict + ' (점수 ' + score + ')');
    lines.push('※ Gemini API Key가 없어 지표 계산 결과만 표시했습니다. 키를 설정하면 AI가 단계별로 해석해 드립니다.');
    return lines.join('\n');
  }

  function ruleNewsText(name, cur, news, tech) {
    var d = tech.daily || {};
    var atr = Number(d.atr) || cur * 0.03;
    var AR = root.AnalystReport;
    var ns = AR && AR.summarizeNews ? AR.summarizeNews(news, {}) : { items: [] };
    var lines = ['## 최신 뉴스 요약'];
    (ns.items || []).slice(0, 6).forEach(function (n) { lines.push('• [' + n.sentiment + '] ' + n.title + ' (' + (n.press || '') + ')'); });
    if (!(ns.items || []).length) lines.push('• 최근 관련 뉴스가 없습니다.');
    lines.push('## 예상 가격 범위 (변동성 ATR 기준)');
    lines.push('• 단기(1주): ' + tick(cur - atr * 2.2).toLocaleString() + ' ~ ' + tick(cur + atr * 2.2).toLocaleString() + '원');
    lines.push('• 중기(1개월): ' + tick(cur - atr * 4.5).toLocaleString() + ' ~ ' + tick(cur + atr * 4.5).toLocaleString() + '원');
    var tone = (ns.positive || 0) - (ns.negative || 0);
    lines.push('## 추천 포지션: ' + (tone > 0 ? '보유 · 눌림 시 분할 매수' : tone < 0 ? '비중 축소 · 손절선 엄수' : '관망 · 추가 뉴스 확인'));
    lines.push('※ Gemini API Key가 없어 뉴스 키워드 기반으로 표시했습니다. 키를 설정하면 AI가 단기·장기 영향을 분석해 드립니다.');
    return lines.join('\n');
  }

  async function apiAnalyzeStock(_p, _q, b) {
    var ticker = vStr(b, 'ticker', { required: true }).trim();
    var name = vStr(b, 'name', { dflt: ticker }).trim() || ticker;
    var kind = vStr(b, 'kind', { required: true }).trim();
    if (!ANALYSIS_PROMPTS[kind]) throw new HttpError(400, '지원하지 않는 분석 종류입니다.');
    var holdingId = b && b.holding_id ? Number(b.holding_id) : null;
    var watchlistId = b && b.watchlist_id ? Number(b.watchlist_id) : null;
    var question = ANALYSIS_PROMPTS[kind](name, ticker);
    var built = await buildStockContext(ticker, name, holdingId, watchlistId);
    var ms = MS();
    var cur = Number(built.ctx.현재가 || 0);
    var bars = ms && ms.getCachedChartBars ? (ms.getCachedChartBars(ticker) || []) : [];
    if (!(cur > 0) && bars.length) cur = Number(bars[bars.length - 1].close) || 0;
    if (!(cur > 0)) {
      var hh = LS().state().holdings.find(function (x) { return x.ticker === ticker; });
      cur = hh ? Number(hh.buy_price) : 0;
    }
    if (cur > 0) built.ctx.현재가 = cur;
    var vp = {};
    try { vp = ms ? await ms.fetchStockVolumeProfile(ticker, cur, false) : {}; } catch (e) { vp = {}; }
    var tech = technicalPack(bars, cur, (built.ctx.밸류에이션 && { high_52w: built.ctx.밸류에이션['52주최고'], low_52w: built.ctx.밸류에이션['52주최저'] }) || {});
    var base = { ok: true, kind: kind, ticker: ticker, name: name, question: question };
    var model = effectiveModel();
    var llm = LLM();
    var dataJson = JSON.stringify(Object.assign({}, built.ctx, { 기술적지표: tech }));
    var guide = '당신은 한국 주식 전문 애널리스트입니다. 아래 [데이터]만 근거로 한국어 존댓말로 답하세요. 데이터에 없는 사실은 추측하지 마세요. 특정 인물 이름은 언급하지 마세요. 원칙: -10% 기계적 손절, 물타기 금지, 추세 홀딩 후 분할 익절. 가격은 원 단위 숫자로 쓰세요. 마크다운 제목(##)과 bullet(•)을 사용하고, 마지막 줄에 "※ 참고용 분석이며 투자 판단의 책임은 본인에게 있습니다."를 붙이세요.\n';
    if (!hasApiKey()) {
      if (kind === 'technical') return Object.assign(base, { source: 'rule', answer: ruleTechnicalText(name, cur, tech, vp), notice: NO_KEY_MESSAGE });
      if (kind === 'news') return Object.assign(base, { source: 'rule', answer: ruleNewsText(name, cur, built.news, tech), notice: NO_KEY_MESSAGE });
      return Object.assign(base, { source: 'rule', scenarios: ruleScenarios(cur, tech, vp), answer: '지지·저항 매물대, 이동평균, ATR(변동폭)으로 계산한 기본 시나리오입니다. Gemini API Key를 설정하면 시장 상황과 펀더멘털까지 반영한 AI 시나리오를 제시합니다.', notice: NO_KEY_MESSAGE });
    }
    var t0 = Date.now();
    if (kind === 'scenarios') {
      var prompt = guide + '[요청] ' + question + '\n공매도는 제외하고 매수(롱) 시나리오만 제시하세요. 현재가 ' + cur + '원 기준으로 현실적인 가격을 쓰세요.\n[데이터]\n' + dataJson +
        '\n반드시 JSON으로만 답하세요: {"market_view":"오늘 시장·종목 상황 2문장","scenarios":[{"title":"시나리오 이름","type":"돌파|눌림목|추세추종|박스권|반등","probability":"높음|중간","entry":0,"target":0,"stop":0,"rationale":"기술적+펀더멘털 근거 2문장"}],"summary":"종합 조언 1~2문장"}';
      var obj = null;
      try { obj = await llm.generateJson(model, prompt, { timeoutMs: 90000 }); } catch (e) { obj = null; }
      if (obj && Array.isArray(obj.scenarios) && obj.scenarios.length) {
        var sc = obj.scenarios.slice(0, 5).map(function (x) {
          var e = tick(Number(x.entry) || cur), tg = tick(Number(x.target) || cur), st2 = tick(Number(x.stop) || cur * 0.9);
          return { title: String(x.title || ''), type: String(x.type || ''), probability: String(x.probability || ''), entry: e, target: tg, stop: st2,
            risk_reward: e > st2 ? Math.round((tg - e) / (e - st2) * 100) / 100 : null, rationale: String(x.rationale || '') };
        });
        return Object.assign(base, { source: 'llm', scenarios: sc, answer: String(obj.market_view || '') + (obj.summary ? '\n\n💡 ' + obj.summary : '') + '\n\n※ 참고용 분석이며 투자 판단의 책임은 본인에게 있습니다.', model_used: llm.lastModelUsed || model, latency_ms: Date.now() - t0 });
      }
      return Object.assign(base, { source: 'rule', scenarios: ruleScenarios(cur, tech, vp), answer: 'AI 응답을 받지 못해 기본 시나리오를 표시합니다' + (llm.lastError ? ' (' + llm.lastError + ')' : '') + '.', notice: llm.lastError || '' });
    }
    var extra = kind === 'technical'
      ? '일봉과 주봉을 구분해서 ①이동평균선 ②지지선·저항선 ③추세선 ④모멘텀(RSI·MACD·스토캐스틱) 순서로 해석하고, 마지막에 "종합 신호: 매수/보유/매도" 를 단계별 근거와 함께 제시하세요. 1,500자 이내.'
      : '①뉴스 요약(핵심 3~5개) ②매매 의미 ③단기(1~2주)·장기(6개월+) 영향 ④가격이 움직일 수 있는 범위(근거: ATR·52주 범위·매물대) ⑤추천 포지션(신규/보유자 구분) 순서로 답하세요. 1,500자 이내.';
    var p2 = guide + '[요청] ' + question + '\n' + extra + '\n[데이터]\n' + dataJson;
    var ans = null;
    try { ans = await llm.generateText(model, p2, { timeoutMs: 90000 }); } catch (e) { ans = null; }
    if (ans) return Object.assign(base, { source: 'llm', answer: String(ans).trim(), model_used: llm.lastModelUsed || model, latency_ms: Date.now() - t0 });
    var fb = kind === 'technical' ? ruleTechnicalText(name, cur, tech, vp) : ruleNewsText(name, cur, built.news, tech);
    return Object.assign(base, { source: 'rule', answer: fb, notice: 'AI 응답을 받지 못했습니다' + (llm.lastError ? ': ' + llm.lastError : '') });
  }

  // ---------------------------------------------------------------------------
  // ⚡ 급등·급락 종목 원인 분석 (앱 실행 시)
  // ---------------------------------------------------------------------------
  var moverReasonCache = {};

  function ruleBasedMoverReason(m, indices) {
    var pe = PE();
    var bull = (pe && pe.BULLISH_KEYWORDS) || [];
    var bear = (pe && pe.BEARISH_KEYWORDS) || [];
    var up = m.change_pct > 0;
    var hits = [];
    var related = null;
    var news = (m.news || []).slice(0, 8);
    var nameKey = String(m.name || '').replace(/\s+/g, '');
    var mentions = function (n) { return nameKey && String((n.title || '') + (n.summary || '')).replace(/\s+/g, '').indexOf(nameKey) >= 0; };
    var kwOf = function (n) {
      var text = (n.title || '') + ' ' + (n.summary || '');
      return (up ? bull : bear).filter(function (kw) { return text.indexOf(kw[0]) >= 0; }).map(function (kw) { return kw[0]; });
    };
    // 우선순위: ① 종목명이 언급되고 방향 키워드가 있는 기사 → ② 종목명이 언급된 기사 → ③ 방향 키워드가 있는 기사
    related = news.find(function (n) { return mentions(n) && kwOf(n).length; }) || news.find(mentions) || news.find(function (n) { return kwOf(n).length; }) || null;
    if (related) kwOf(related).forEach(function (k) { if (hits.indexOf(k) < 0) hits.push(k); });
    var mkt = Number(((indices || {})[m.market === 'KOSDAQ' ? 'KOSDAQ' : 'KOSPI'] || {}).change_pct || 0);
    var parts = [];
    if (related) parts.push('관련 뉴스: "' + related.title + '"' + (related.press ? ' (' + related.press + ')' : ''));
    else if ((m.news || []).length) parts.push('최근 뉴스: "' + m.news[0].title + '"');
    if (hits.length) parts.push((up ? '호재' : '악재') + ' 키워드: ' + hits.slice(0, 4).join(', '));
    if (Math.abs(mkt) >= 1.0 && (mkt > 0) === up) parts.push('시장 전체 ' + (mkt > 0 ? '강세' : '약세') + '(' + (m.market === 'KOSDAQ' ? 'KOSDAQ' : 'KOSPI') + ' ' + (mkt > 0 ? '+' : '') + mkt.toFixed(2) + '%) 영향');
    if (!parts.length) parts.push('뚜렷한 관련 뉴스가 확인되지 않았습니다. 수급(외국인·기관 매매) 또는 업종 전체 흐름 영향일 수 있습니다.');
    return { reason: parts.join(' · '), category: related ? '뉴스' : (Math.abs(mkt) >= 1 ? '시장 흐름' : '확인 필요'), source: 'rule' };
  }

  async function apiMoverReasons(_p, q) {
    var force = q.get('force') === 'true';
    if (!lastDashboard || force || Date.now() - lastDashboard.ts > 10 * 60 * 1000) {
      await apiGetDashboard({}, new URLSearchParams(''));
    }
    var d = lastDashboard.data;
    var s = settings();
    var thr = Math.max(1, Number(s.rapid_swing_threshold_pct || 4));
    var indices = (d.top_briefing && d.top_briefing.indices) || {};
    var items = [];
    (d.holdings || []).forEach(function (h) { items.push({ kind: '보유', ticker: h.ticker, name: h.name, market: h.market, quote: h.quote, news: (h.outlook && h.outlook.news) || [], holding_id: h.id }); });
    (d.watchlist || []).forEach(function (w) { if (!items.some(function (x) { return x.ticker === w.ticker; })) items.push({ kind: '관심', ticker: w.ticker, name: w.name, market: w.market, quote: w.quote, news: (w.outlook && w.outlook.news) || [], watchlist_id: w.id }); });
    var movers = items.map(function (it) {
      return Object.assign(it, { change_pct: Number((it.quote || {}).change_pct || 0), current_price: Number((it.quote || {}).current_price || 0) });
    }).filter(function (it) { return Math.abs(it.change_pct) >= thr; })
      .sort(function (a, b2) { return Math.abs(b2.change_pct) - Math.abs(a.change_pct); }).slice(0, 8);
    var day = util().kstStamp ? util().kstStamp().slice(0, 8) : new Date().toISOString().slice(0, 10);
    var need = movers.filter(function (m) { return !moverReasonCache[day + ':' + m.ticker + ':' + (m.change_pct > 0 ? 'U' : 'D')]; });
    var llmNotice = null;
    if (need.length && hasApiKey()) {
      var llm = LLM();
      var payload = need.map(function (m) {
        return { ticker: m.ticker, name: m.name, 등락률: m.change_pct, 현재가: m.current_price, 시장: m.market,
          뉴스: m.news.slice(0, 6).map(function (n) { return (n.published_at || '') + ' ' + n.title + (n.summary ? ' — ' + String(n.summary).slice(0, 100) : ''); }) };
      });
      var prompt = '다음은 오늘 크게 오르거나 내린 한국 주식 종목과 최근 뉴스입니다. 시장 지수: ' + JSON.stringify({ KOSPI: (indices.KOSPI || {}).change_pct, KOSDAQ: (indices.KOSDAQ || {}).change_pct }) + '\n' +
        '각 종목의 급등/급락 원인을 뉴스 근거로 한국어 1~2문장(80자 이내)으로 요약하세요. 근거가 없으면 "뚜렷한 뉴스 없음 — 수급/업종 흐름 추정"이라고 쓰세요. 특정 인물 이름은 쓰지 마세요.\n' +
        '데이터: ' + JSON.stringify(payload) + '\n' +
        '반드시 JSON 배열로만 답하세요: [{"ticker":"000000","reason":"...","category":"실적|수주/계약|정책/규제|업황|수급|시장 흐름|기타"}]';
      var arr = null;
      try {
        var txt = await llm.generateText(effectiveModel(), prompt, { timeoutMs: 60000 });
        var mm = txt && String(txt).match(/\[[\s\S]*\]/);
        if (mm) arr = JSON.parse(mm[0]);
      } catch (e) { arr = null; }
      if (Array.isArray(arr)) {
        arr.forEach(function (r) {
          var m = need.find(function (x) { return x.ticker === String(r.ticker); });
          if (m && r.reason) moverReasonCache[day + ':' + m.ticker + ':' + (m.change_pct > 0 ? 'U' : 'D')] = { reason: String(r.reason), category: String(r.category || '기타'), source: 'llm' };
        });
      } else {
        llmNotice = 'AI 원인 분석에 실패해 뉴스 키워드 기반으로 표시합니다' + (llm.lastError ? ' (' + llm.lastError + ')' : '') + '.';
      }
    } else if (need.length) {
      llmNotice = 'Gemini API Key를 설정하면 AI가 뉴스를 읽고 원인을 요약합니다. (현재: 뉴스 키워드 기반)';
    }
    var out = movers.map(function (m) {
      var key = day + ':' + m.ticker + ':' + (m.change_pct > 0 ? 'U' : 'D');
      var r = moverReasonCache[key] || ruleBasedMoverReason(m, indices);
      return {
        kind: m.kind, ticker: m.ticker, name: m.name, market: m.market, change_pct: m.change_pct, current_price: m.current_price,
        direction: m.change_pct > 0 ? '급등' : '급락', reason: r.reason, category: r.category, source: r.source,
        holding_id: m.holding_id || null, watchlist_id: m.watchlist_id || null,
        news: m.news.slice(0, 3).map(function (n) { return { title: n.title, press: n.press, url: n.url, published_at: n.published_at }; }),
      };
    });
    return { threshold_pct: thr, count: out.length, movers: out, llm_notice: llmNotice, model: effectiveModel(), generated_at: util().kstStamp ? util().kstStamp() : '' };
  }

  // ---------------------------------------------------------------------------
  // Data import / export
  // ---------------------------------------------------------------------------
  async function apiExportData() { return LS().exportData(); }

  async function apiImportData(_p, _q, b) {
    var mode = vStr(b, 'mode', { dflt: 'replace' });
    if (mode !== 'replace' && mode !== 'merge') throw new HttpError(422, "mode는 'replace' 또는 'merge'여야 합니다.");
    var payload = has(b, 'json') ? b.json : (has(b, 'data') ? b.data : null);
    if (payload === null) throw new HttpError(422, "가져올 'json' 데이터가 필요합니다.");
    var res;
    try { res = LS().importData(payload, mode); } catch (e) { throw new HttpError(400, String(e && e.message || e)); }
    var sc = settings();
    if (sc.llm_model) ensureActiveModelListed(sc);
    LS().commit();
    return {
      status: 'imported', mode: res.mode, counts: res.counts, added: res.added, updated: res.updated,
      message: (mode === 'replace' ? '전체 교체' : '병합') + ' 완료 · 보유 ' + res.counts.holdings + '종목 / 관심 ' +
        res.counts.watchlist + '종목 / 매매일지 ' + res.counts.trade_journal + '건',
    };
  }

  // ---------------------------------------------------------------------------
  // Watchlist analyst report & mail-app sharing
  // ---------------------------------------------------------------------------
  function loadWatchlistItem(id) {
    var st = LS().state();
    var w = findWatch(id);
    if (!w) throw new HttpError(404, '관심 종목을 찾을 수 없습니다.');
    var holdingsCount = st.holdings.filter(function (h) { return h.quantity > 0; }).length;
    var item = {
      id: w.id, ticker: w.ticker, name: w.name, market: w.market,
      target_buy_price: w.target_buy_price || 0.0, watch_reason: w.watch_reason || '',
    };
    return { item: item, holdingsCount: holdingsCount, llmModel: effectiveModel() };
  }

  async function generateReport(id, force) {
    var ar = AR();
    if (!ar || typeof ar.generateWatchlistReport !== 'function') throw new HttpError(503, '애널리스트 리포트 모듈이 로드되지 않았습니다.');
    var ctx = loadWatchlistItem(id);
    var report = await ar.generateWatchlistReport(ctx.item, ctx.holdingsCount, ctx.llmModel, !!force);
    return report || {};
  }

  async function apiWatchlistReport(params, q) {
    var force = qbool(q.get('force_refresh'), false);
    var report = await generateReport(params.id, force);
    if (!hasApiKey()) {
      report = Object.assign({}, report, { llm_notice: NO_KEY_MESSAGE });
    }
    return report;
  }

  async function apiWatchlistReportEmail(params, _q, b) {
    var recipientOverride = vStr(b, 'recipient_email', { nullable: true });
    var force = vBool(b, 'force_refresh', { dflt: false });
    var report = await generateReport(params.id, force);
    var subject = '[매수 타이밍 리포트] ' + report.name + '(' + report.ticker + ') — ' + report.rating + ' · 종합 ' + report.overall_score + '점';
    var s = settings();
    var recipient = (recipientOverride || s.recipient_email || '').trim();
    var ar = AR();
    var plain = '';
    try { plain = ar && typeof ar.reportPlainText === 'function' ? ar.reportPlainText(report) : (report.one_line || ''); } catch (e) { plain = report.one_line || ''; }
    var html = report.html || '';
    var filename = 'buy_timing_report_' + (report.ticker || 'stock') + '_' + util().kstStamp() + '.html';

    var status;
    var message;
    var extra = {};
    if (root.AndroidBridge && typeof root.AndroidBridge.shareEmail === 'function') {
      var r;
      try { r = root.AndroidBridge.shareEmail(recipient, subject, plain, html, filename); } catch (e) { r = String(e && e.message || e); }
      if (r === undefined || r === null || String(r) === 'ok' || String(r) === '') {
        status = 'SHARED_TO_MAIL_APP';
        message = '메일 앱(Gmail 등)이 열렸습니다. 보내기를 눌러 발송하세요.';
      } else {
        status = 'FAILED_SHARE: ' + String(r).slice(0, 200);
        message = '메일 앱을 열지 못했습니다: ' + String(r).slice(0, 200);
      }
    } else {
      // Desktop / test fallback: the UI downloads the HTML and opens a mailto: link.
      status = 'BROWSER_FALLBACK';
      message = '이 환경에는 Android 공유 기능이 없어 리포트 HTML을 내려받고 메일 작성 창(mailto)을 엽니다.';
      extra = { html: html, plain_text: plain, attachment_filename: filename };
    }
    addAlertLog({
      alert_key: 'WATCHLIST_REPORT:' + params.id + ':' + util().kstStamp(), alert_type: 'WATCHLIST_REPORT',
      ticker: report.ticker || '', stock_name: report.name || '', title: subject, recipient_email: recipient,
      delivery_status: String(status).slice(0, 250), summary_text: report.one_line || '', html_body: '',
    });
    LS().commit();
    var out = {
      sent: status === 'SHARED_TO_MAIL_APP',
      delivery_status: status,
      message: message,
      recipient_email: recipient,
      subject: subject,
    };
    Object.keys(extra).forEach(function (k) { out[k] = extra[k]; });
    return out;
  }

  // ---------------------------------------------------------------------------
  // Router
  // ---------------------------------------------------------------------------
  var INT = '(\\d+)';
  var ROUTES = [
    // public
    ['GET', '^/healthz$', function () { return { status: 'ok' }; }, true],
    ['GET', '^/api/auth/status$', apiAuthStatus, true],
    ['POST', '^/api/auth/setup$', apiAuthSetup, true],
    ['POST', '^/api/auth/verify$', apiVerifyPin, true],
    // protected
    ['PUT', '^/api/settings/pin$', apiChangePin],
    ['GET', '^/api/stocks/search$', apiSearchStocks],
    ['GET', '^/api/stocks/sync-status$', apiCatalogSyncStatus],
    ['POST', '^/api/stocks/sync$', apiTriggerCatalogSync],
    ['GET', '^/api/dashboard$', apiGetDashboard],
    ['POST', '^/api/holdings$', apiCreateHolding],
    ['PUT', '^/api/holdings/reorder$', apiReorderHoldings],
    ['POST', '^/api/holdings/' + INT + '/trade$', apiRecordHoldingTrade, false, ['id']],
    ['POST', '^/api/holdings/' + INT + '/memos$', apiAddHoldingMemo, false, ['id']],
    ['DELETE', '^/api/holdings/' + INT + '/memos/' + INT + '$', apiDeleteHoldingMemo, false, ['id', 'memoId']],
    ['POST', '^/api/holdings/' + INT + '/price-strategy$', apiHoldingPriceStrategy, false, ['id']],
    ['PUT', '^/api/holdings/' + INT + '$', apiUpdateHolding, false, ['id']],
    ['DELETE', '^/api/holdings/' + INT + '$', apiDeleteHolding, false, ['id']],
    ['POST', '^/api/watchlist$', apiCreateWatchlist],
    ['DELETE', '^/api/watchlist/' + INT + '$', apiDeleteWatchlist, false, ['id']],
    ['POST', '^/api/watchlist/' + INT + '/convert$', apiConvertWatchlist, false, ['id']],
    ['POST', '^/api/watchlist/' + INT + '/analyst-report$', apiWatchlistReport, false, ['id']],
    ['POST', '^/api/watchlist/' + INT + '/analyst-report/email$', apiWatchlistReportEmail, false, ['id']],
    ['GET', '^/api/journal$', apiGetJournal],
    ['POST', '^/api/journal$', apiCreateJournal],
    ['DELETE', '^/api/journal/' + INT + '$', apiDeleteJournal, false, ['id']],
    ['GET', '^/api/settings$', apiGetSettings],
    ['PUT', '^/api/settings$', apiUpdateSettings],
    ['POST', '^/api/settings/models$', apiAddCustomModel],
    ['POST', '^/api/settings/test-email$', apiTestAlert],
    ['POST', '^/api/settings/api-key$', apiSetApiKey],
    ['DELETE', '^/api/settings/api-key$', apiDeleteApiKey],
    ['GET', '^/api/settings/llm-models$', apiListLlmModels],
    ['POST', '^/api/settings/llm-test$', apiTestLlmModel],
    ['POST', '^/api/settings/llm-check-all$', apiCheckAllLlmModels],
    ['POST', '^/api/stocks/ask$', apiAskStock],
    ['POST', '^/api/stocks/analyze$', apiAnalyzeStock],
    ['GET', '^/api/movers/reasons$', apiMoverReasons],
    ['GET', '^/api/data/export$', apiExportData],
    ['POST', '^/api/data/import$', apiImportData],
  ].map(function (r) {
    return { method: r[0], re: new RegExp(r[1]), fn: r[2], isPublic: !!r[3], names: r[4] || [] };
  });

  function splitPath(pathWithQuery) {
    var s = String(pathWithQuery || '');
    var m = /^[a-z]+:\/\/[^/]+(\/.*)$/i.exec(s);
    if (m) s = m[1];
    var hashIdx = s.indexOf('#');
    if (hashIdx >= 0) s = s.slice(0, hashIdx);
    var qIdx = s.indexOf('?');
    var path = qIdx >= 0 ? s.slice(0, qIdx) : s;
    var query = new URLSearchParams(qIdx >= 0 ? s.slice(qIdx + 1) : '');
    if (path.length > 1 && path.charAt(path.length - 1) === '/') path = path.slice(0, -1);
    return { path: path, query: query };
  }

  async function handle(method, pathWithQuery, body) {
    var m = String(method || 'GET').toUpperCase();
    var parts = splitPath(pathWithQuery);
    try {
      var pathMatched = false;
      for (var i = 0; i < ROUTES.length; i++) {
        var r = ROUTES[i];
        var mm = r.re.exec(parts.path);
        if (!mm) continue;
        pathMatched = true;
        if (r.method !== m) continue;
        if (!r.isPublic) requireAuth();
        var params = {};
        r.names.forEach(function (n, idx) { params[n] = parseInt(mm[idx + 1], 10); });
        var b = (m === 'GET' || m === 'DELETE') ? (body ? bodyObj(body) : {}) : bodyObj(body);
        var data = await r.fn(params, parts.query, b);
        return { status: 200, data: data === undefined ? null : JSON.parse(JSON.stringify(data)) };
      }
      if (pathMatched) return { status: 405, data: { detail: 'Method Not Allowed' } };
      return { status: 404, data: { detail: 'Not Found' } };
    } catch (e) {
      if (e instanceof HttpError) {
        var d = { detail: e.detail };
        if (e.extra) Object.keys(e.extra).forEach(function (k) { d[k] = e.extra[k]; });
        return { status: e.status, data: d };
      }
      if (root.console && root.console.error) root.console.error('[LocalBackend]', m, parts.path, e);
      return { status: 500, data: { detail: '내부 처리 중 오류가 발생했습니다: ' + String(e && e.message || e) } };
    }
  }

  function lock() { _session.authenticated = false; }
  function isAuthenticated() { return _session.authenticated; }
  function routeList() { return ROUTES.map(function (r) { return r.method + ' ' + r.re.source.replace(/\\\//g, '/').replace(/^\^|\$$/g, '').replace(/\(\\d\+\)/g, '{id}'); }); }

  var LocalBackend = {
    handle: handle,
    lock: lock,
    isAuthenticated: isAuthenticated,
    hasApiKey: hasApiKey,
    routeList: routeList,
    NO_KEY_MESSAGE: NO_KEY_MESSAGE,
    _resetSessionForTests: function () { _session = { authenticated: false, failures: 0, blockedUntil: 0 }; },
  };

  root.LocalBackend = LocalBackend;
  if (typeof module !== 'undefined' && module.exports) module.exports = LocalBackend;
})(typeof window !== 'undefined' ? window : globalThis);
