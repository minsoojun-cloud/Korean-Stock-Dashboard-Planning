/*
 * LocalStore — on-device persistence for the standalone Android WebView app (S4).
 *
 * Contract (ARCHITECTURE.md section 4):
 *   localStorage key `krx_dashboard_state_v1` holds ONE JSON document:
 *     { settings:{...}, holdings:[], watchlist:[], trade_journal:[], alert_logs:[],
 *       next_ids:{holding,watchlist,journal,alert}, updated_at }
 *   PIN: never stored in plain text. SHA-256(salt + pin) is stored through
 *        AndroidBridge.secureSet('pin_hash') (fallback: localStorage) as
 *        "sha256$<saltHex>$<hashHex>". PIN length 4~16.
 *   Import / export format: { format:"krx-stock-dashboard-export", version:1,
 *        settings, holdings, watchlist, trade_journal } — replace or merge (by ticker).
 *
 * Also exposes small helpers shared by LocalBackend / UI:
 *   LocalStore.util.{kstNow, kstDateStr, kstDateTimeStr, pyRound, ...}
 *   LocalStore.files.{saveText, pickText}  (AndroidBridge SAF with browser fallbacks)
 *   LocalStore.secure.{get, set, remove}
 */
(function (root) {
  'use strict';

  var STATE_KEY = 'krx_dashboard_state_v1';
  var PIN_KEY = 'pin_hash';
  var PIN_FALLBACK_LS_KEY = 'krx_pin_hash';
  var EXPORT_FORMAT = 'krx-stock-dashboard-export';
  var EXPORT_VERSION = 1;
  var DEFAULT_LLM_MODEL = 'gemini-flash-latest';

  // 설정 화면에서 선택 가능한 Gemini 버전 (Google AI Studio · Gemini API 모델 ID)
  var DEFAULT_MODELS = [
    { id: 'gemini-flash-latest', group: '⭐ 추천 (자동 최신 버전)', label: 'Gemini Flash · 최신 버전 자동 (권장)', description: '항상 최신 Flash 모델로 자동 연결되는 별칭입니다. 속도와 품질의 균형이 가장 좋아 시황·적정가·리포트 분석에 권장합니다.' },
    { id: 'gemini-pro-latest', group: '⭐ 추천 (자동 최신 버전)', label: 'Gemini Pro · 최신 버전 자동 (심층 분석)', description: '항상 최신 Pro 모델로 연결됩니다. 애널리스트 리포트 등 정밀한 추론에 적합하지만 응답이 느리고 사용량 한도가 낮습니다.' },
    { id: 'gemini-flash-lite-latest', group: '⭐ 추천 (자동 최신 버전)', label: 'Gemini Flash-Lite · 최신 버전 자동 (경량)', description: '가장 빠르고 저렴한 경량 모델입니다. 무료 사용량 한도가 가장 넉넉합니다.' },
    { id: 'gemini-3.8-flash', group: 'Gemini 3 · Flash', label: 'Gemini 3.8 Flash', description: '최신 세대 Flash 정식 버전 (사고 과정 조절 지원).' },
    { id: 'gemini-3.5-flash', group: 'Gemini 3 · Flash', label: 'Gemini 3.5 Flash', description: 'Gemini 3 세대 Flash 이전 정식 버전.' },
    { id: 'gemini-3-flash-preview', group: 'Gemini 3 · Flash', label: 'Gemini 3 Flash (Preview)', description: 'Gemini 3 Flash 초기 프리뷰 버전.' },
    { id: 'gemini-3.5-flash-lite', group: 'Gemini 3 · Flash-Lite', label: 'Gemini 3.5 Flash-Lite', description: '대량·저지연 처리를 위한 경량 정식 버전.' },
    { id: 'gemini-3.1-pro-preview', group: 'Gemini 3 · Pro', label: 'Gemini 3.1 Pro (Preview)', description: '복합 재무지표·투자 원칙 심층 자문용 고성능 프리뷰 모델.' },
    { id: 'gemini-2.5-flash', group: '이전 세대 (호환)', label: 'Gemini 2.5 Flash', description: '이전 세대 Flash. 일부 계정에서는 지원이 종료되었을 수 있습니다.' },
    { id: 'gemini-2.5-pro', group: '이전 세대 (호환)', label: 'Gemini 2.5 Pro', description: '이전 세대 Pro. 일부 계정에서는 지원이 종료되었을 수 있습니다.' },
  ];

  var SETTINGS_KEYS = [
    'llm_model', 'auto_refresh_minutes', 'recipient_email', 'email_alerts_enabled',
    'rapid_swing_threshold_pct', 'market_shock_threshold_pct', 'watchlist_buy_alert_score',
    'default_stop_loss_pct', 'default_trailing_stop_pct', 'alert_cooldown_minutes', 'available_models',
  ];

  // Python model columns (database.py) — used to normalize imported rows.
  var HOLDING_DEFAULTS = {
    id: 0, trade_date: '', ticker: '', name: '', market: 'KOSPI', buy_price: 0.0, quantity: 0,
    stop_loss_pct: -10.0, stop_loss_price: 0.0, trailing_stop_pct: -5.0, peak_price: 0.0,
    buy_reason: '', memo: '', sort_order: 0, status: 'HOLDING', realized_pnl: 0.0,
    total_buy_amount: 0.0, total_sell_amount: 0.0, total_sold_quantity: 0, avg_sell_price: 0.0,
    closed_date: '', created_at: '',
  };
  var WATCHLIST_DEFAULTS = {
    id: 0, ticker: '', name: '', market: 'KOSPI', target_buy_price: 0.0, watch_reason: '',
    last_buy_score: 50.0, created_at: '',
  };
  var JOURNAL_DEFAULTS = {
    id: 0, holding_id: null, trade_date: '', ticker: '', name: '', trade_type: 'BUY', quantity: 0,
    unit_price: 0.0, total_amount: 0.0, planned_stop_loss: 0.0, avg_buy_price_at_trade: 0.0,
    realized_pnl: 0.0, realized_return_pct: 0.0, remaining_quantity: 0, reason: '', review_memo: '',
    created_at: '',
  };
  var NUMERIC_INT = { id: 1, quantity: 1, sort_order: 1, total_sold_quantity: 1, remaining_quantity: 1 };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** KST "naive" Date (UTC fields hold KST wall-clock values). */
  function kstNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
  function kstDateStr(d) {
    d = d || kstNow();
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  function kstDateTimeStr(d) {
    d = d || kstNow();
    return kstDateStr(d) + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  }
  function kstStamp(d) {
    d = d || kstNow();
    return kstDateTimeStr(d).replace(/[-: ]/g, '');
  }

  /** Python 3 round(): banker's rounding for ndigits=0, decimal rounding otherwise. */
  function pyRound(x, nd) {
    var v = Number(x);
    if (!isFinite(v)) return v;
    nd = nd || 0;
    if (nd === 0) {
      var f = Math.floor(v);
      var diff = v - f;
      var r;
      if (diff > 0.5) r = f + 1;
      else if (diff < 0.5) r = f;
      else r = (f % 2 === 0) ? f : f + 1;
      return r === 0 ? 0 : r; // normalise -0
    }
    var out = Number(v.toFixed(nd));
    return out === 0 ? 0 : out;
  }

  function deepClone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }

  function toNum(v, dflt) {
    if (v === null || v === undefined || v === '') return dflt;
    var n = Number(v);
    return isFinite(n) ? n : dflt;
  }

  function getLocalStorage() {
    try {
      if (root.localStorage) return root.localStorage;
    } catch (e) { /* SecurityError in some contexts */ }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Secure storage (AndroidBridge EncryptedSharedPreferences, fallback localStorage)
  // ---------------------------------------------------------------------------
  function hasBridgeFn(name) {
    return !!(root.AndroidBridge && typeof root.AndroidBridge[name] === 'function');
  }

  var secure = {
    get: function (key) {
      if (hasBridgeFn('secureGet')) {
        try {
          var v = root.AndroidBridge.secureGet(String(key));
          return (v === null || v === undefined || v === 'null') ? '' : String(v);
        } catch (e) { /* fall through */ }
      }
      var ls = getLocalStorage();
      return ls ? (ls.getItem('krx_secure_' + key) || '') : '';
    },
    set: function (key, value) {
      if (hasBridgeFn('secureSet')) {
        try { root.AndroidBridge.secureSet(String(key), String(value)); return true; } catch (e) { /* fall through */ }
      }
      var ls = getLocalStorage();
      if (ls) { ls.setItem('krx_secure_' + key, String(value)); return true; }
      return false;
    },
    remove: function (key) {
      if (hasBridgeFn('secureRemove')) {
        try { root.AndroidBridge.secureRemove(String(key)); } catch (e) { /* ignore */ }
      }
      var ls = getLocalStorage();
      if (ls) ls.removeItem('krx_secure_' + key);
    },
  };

  // ---------------------------------------------------------------------------
  // SHA-256 (crypto.subtle when available, pure-JS fallback otherwise)
  // ---------------------------------------------------------------------------
  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    var s = unescape(encodeURIComponent(str));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function toHex(bytes) {
    var h = '';
    for (var i = 0; i < bytes.length; i++) h += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return h;
  }
  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  function sha256Sync(bytes) {
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var l = bytes.length;
    var withPad = new Uint8Array(((l + 9 + 63) >> 6) << 6);
    withPad.set(bytes);
    withPad[l] = 0x80;
    var bitLen = l * 8;
    var dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 4, bitLen >>> 0);
    dv.setUint32(withPad.length - 8, Math.floor(bitLen / 0x100000000));
    var W = new Array(64);
    for (var off = 0; off < withPad.length; off += 64) {
      for (var t = 0; t < 16; t++) W[t] = dv.getUint32(off + t * 4);
      for (t = 16; t < 64; t++) {
        var x = W[t - 15], y = W[t - 2];
        var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (t = 0; t < 64; t++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K256[t] + W[t]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    for (var i = 0; i < 8; i++) odv.setUint32(i * 4, H[i] >>> 0);
    return out;
  }
  function sha256Hex(str) {
    var bytes = utf8Bytes(str);
    var subtle = root.crypto && root.crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      return subtle.digest('SHA-256', bytes).then(function (buf) {
        return toHex(new Uint8Array(buf));
      }, function () { return toHex(sha256Sync(bytes)); });
    }
    return Promise.resolve(toHex(sha256Sync(bytes)));
  }
  function randomSaltHex(n) {
    var bytes = new Uint8Array(n || 16);
    if (root.crypto && typeof root.crypto.getRandomValues === 'function') {
      root.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return toHex(bytes);
  }
  function constantTimeEq(a, b) {
    a = String(a); b = String(b);
    if (a.length !== b.length) return false;
    var r = 0;
    for (var i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return r === 0;
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  var _state = null;

  function defaultSettings() {
    return {
      llm_model: DEFAULT_LLM_MODEL,
      auto_refresh_minutes: 0,
      recipient_email: '',
      email_alerts_enabled: true,
      rapid_swing_threshold_pct: 4.0,
      market_shock_threshold_pct: 2.0,
      watchlist_buy_alert_score: 80.0,
      default_stop_loss_pct: -10.0,
      default_trailing_stop_pct: -5.0,
      alert_cooldown_minutes: 120,
      available_models: deepClone(DEFAULT_MODELS),
      api_models: [],        // ids verified from the Gemini API list (set when a key is verified)
      custom_model_ids: [],  // ids the user added explicitly in the settings screen
    };
  }

  function emptyState() {
    return {
      settings: defaultSettings(),
      holdings: [],
      watchlist: [],
      trade_journal: [],
      alert_logs: [],
      next_ids: { holding: 1, watchlist: 1, journal: 1, alert: 1 },
      updated_at: '',
    };
  }

  function normalizeRow(src, defaults) {
    var out = {};
    for (var k in defaults) {
      if (!Object.prototype.hasOwnProperty.call(defaults, k)) continue;
      var v = (src && Object.prototype.hasOwnProperty.call(src, k)) ? src[k] : undefined;
      if (v === undefined || v === null) {
        out[k] = (k === 'holding_id') ? (v === undefined ? null : v) : deepClone(defaults[k]);
        continue;
      }
      var d = defaults[k];
      if (typeof d === 'number') {
        var n = toNum(v, d);
        out[k] = NUMERIC_INT[k] ? Math.trunc(n) : n;
      } else if (typeof d === 'string') {
        out[k] = String(v);
      } else if (k === 'holding_id') {
        var hid = toNum(v, null);
        out[k] = hid === null ? null : Math.trunc(hid);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function normalizeSettings(src, base) {
    var s = base ? deepClone(base) : defaultSettings();
    if (!src || typeof src !== 'object') return s;
    var numKeys = ['rapid_swing_threshold_pct', 'market_shock_threshold_pct', 'watchlist_buy_alert_score',
      'default_stop_loss_pct', 'default_trailing_stop_pct'];
    numKeys.forEach(function (k) { if (src[k] !== undefined && src[k] !== null) s[k] = toNum(src[k], s[k]); });
    if (src.alert_cooldown_minutes !== undefined && src.alert_cooldown_minutes !== null) {
      s.alert_cooldown_minutes = Math.trunc(toNum(src.alert_cooldown_minutes, s.alert_cooldown_minutes));
    }
    if (src.auto_refresh_minutes !== undefined && src.auto_refresh_minutes !== null) {
      var ar = Math.trunc(toNum(src.auto_refresh_minutes, 0));
      s.auto_refresh_minutes = [0, 1, 3, 5, 10].indexOf(ar) >= 0 ? ar : 0;
    }
    if (typeof src.llm_model === 'string' && src.llm_model.trim()) s.llm_model = src.llm_model.trim();
    if (typeof src.recipient_email === 'string') s.recipient_email = src.recipient_email.trim();
    if (src.email_alerts_enabled !== undefined && src.email_alerts_enabled !== null) s.email_alerts_enabled = !!src.email_alerts_enabled;
    if (Array.isArray(src.available_models) && src.available_models.length) {
      s.available_models = src.available_models
        .filter(function (m) { return m && typeof m.id === 'string' && m.id; })
        .map(function (m) { return { id: String(m.id), label: String(m.label || m.id), description: String(m.description || '') }; });
      if (!s.available_models.length) s.available_models = deepClone(DEFAULT_MODELS);
    }
    ['api_models', 'custom_model_ids'].forEach(function (k) {
      if (Array.isArray(src[k])) s[k] = src[k].filter(function (x) { return typeof x === 'string' && x; });
    });
    return s;
  }

  function recomputeNextIds(st) {
    function maxId(arr) { return arr.reduce(function (m, r) { return Math.max(m, Number(r.id) || 0); }, 0); }
    var cur = st.next_ids || {};
    st.next_ids = {
      holding: Math.max(Number(cur.holding) || 1, maxId(st.holdings) + 1),
      watchlist: Math.max(Number(cur.watchlist) || 1, maxId(st.watchlist) + 1),
      journal: Math.max(Number(cur.journal) || 1, maxId(st.trade_journal) + 1),
      alert: Math.max(Number(cur.alert) || 1, maxId(st.alert_logs) + 1),
    };
  }

  function sanitizeState(raw) {
    var st = emptyState();
    if (!raw || typeof raw !== 'object') return st;
    st.settings = normalizeSettings(raw.settings);
    st.holdings = (Array.isArray(raw.holdings) ? raw.holdings : []).map(function (h) { return normalizeRow(h, HOLDING_DEFAULTS); });
    st.watchlist = (Array.isArray(raw.watchlist) ? raw.watchlist : []).map(function (w) { return normalizeRow(w, WATCHLIST_DEFAULTS); });
    st.trade_journal = (Array.isArray(raw.trade_journal) ? raw.trade_journal : []).map(function (j) { return normalizeRow(j, JOURNAL_DEFAULTS); });
    st.alert_logs = Array.isArray(raw.alert_logs) ? raw.alert_logs.slice(-300) : [];
    st.next_ids = raw.next_ids || {};
    st.updated_at = raw.updated_at || '';
    recomputeNextIds(st);
    return st;
  }

  function load() {
    var ls = getLocalStorage();
    var raw = null;
    if (ls) {
      try { raw = JSON.parse(ls.getItem(STATE_KEY) || 'null'); } catch (e) { raw = null; }
    }
    _state = sanitizeState(raw);
    return _state;
  }

  function state() {
    if (!_state) load();
    return _state;
  }

  function commit() {
    var st = state();
    st.updated_at = kstDateTimeStr();
    if (st.alert_logs.length > 300) st.alert_logs = st.alert_logs.slice(-300);
    var ls = getLocalStorage();
    if (ls) ls.setItem(STATE_KEY, JSON.stringify(st));
    return st;
  }

  function nextId(kind) {
    var st = state();
    var id = Number(st.next_ids[kind]) || 1;
    st.next_ids[kind] = id + 1;
    return id;
  }

  function reset() {
    var ls = getLocalStorage();
    if (ls) ls.removeItem(STATE_KEY);
    _state = null;
    return state();
  }

  // ---------------------------------------------------------------------------
  // PIN
  // ---------------------------------------------------------------------------
  function readPinRecord() {
    var v = secure.get(PIN_KEY);
    if (!v) {
      var ls = getLocalStorage();
      v = ls ? (ls.getItem(PIN_FALLBACK_LS_KEY) || '') : '';
    }
    return v || '';
  }
  function writePinRecord(rec) {
    var ok = secure.set(PIN_KEY, rec);
    var ls = getLocalStorage();
    if (ls) ls.removeItem(PIN_FALLBACK_LS_KEY);
    if (!ok && ls) ls.setItem(PIN_FALLBACK_LS_KEY, rec);
  }
  function isPinConfigured() {
    return /^sha256\$[0-9a-f]+\$[0-9a-f]{64}$/.test(readPinRecord());
  }
  function validatePinFormat(pin) {
    var p = String(pin == null ? '' : pin).trim();
    if (p.length < 4 || p.length > 16) return 'PIN 번호는 4~16자리로 입력해 주세요.';
    if (/\s/.test(p)) return 'PIN 번호에는 공백을 넣을 수 없습니다.';
    return '';
  }
  function hashPin(pin, saltHex) {
    return sha256Hex(saltHex + String(pin).trim());
  }
  function setPin(pin) {
    var err = validatePinFormat(pin);
    if (err) return Promise.reject(new Error(err));
    var salt = randomSaltHex(16);
    return hashPin(pin, salt).then(function (h) {
      writePinRecord('sha256$' + salt + '$' + h);
      return true;
    });
  }
  function verifyPin(pin) {
    var rec = readPinRecord();
    var m = /^sha256\$([0-9a-f]+)\$([0-9a-f]{64})$/.exec(rec);
    if (!m || pin == null || String(pin).trim() === '') return Promise.resolve(false);
    return hashPin(pin, m[1]).then(function (h) { return constantTimeEq(h, m[2]); });
  }
  function clearPin() {
    secure.remove(PIN_KEY);
    var ls = getLocalStorage();
    if (ls) ls.removeItem(PIN_FALLBACK_LS_KEY);
  }

  // ---------------------------------------------------------------------------
  // Import / export
  // ---------------------------------------------------------------------------
  function stripForExport(rows) {
    return rows.map(function (r) { return deepClone(r); });
  }

  function exportData() {
    var st = state();
    var s = deepClone(st.settings);
    return {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: kstDateTimeStr() + ' KST',
      source: 'Android 앱 기기 내부 저장소',
      notes: 'PIN 번호와 Gemini API Key 등 보안 정보는 포함되지 않습니다. 앱에서 새로 설정하세요.',
      settings: s,
      holdings: stripForExport(st.holdings),
      watchlist: stripForExport(st.watchlist),
      trade_journal: stripForExport(st.trade_journal),
    };
  }

  function parseImport(input) {
    var obj = input;
    if (typeof input === 'string') {
      var txt = input.replace(/^\uFEFF/, '');
      try { obj = JSON.parse(txt); } catch (e) { throw new Error('JSON 형식이 올바르지 않습니다: ' + e.message); }
    }
    if (!obj || typeof obj !== 'object') throw new Error('가져올 데이터가 비어 있습니다.');
    if (obj.format !== EXPORT_FORMAT) throw new Error('지원하지 않는 파일 형식입니다. (format: ' + EXPORT_FORMAT + ' 필요)');
    if (Number(obj.version) !== EXPORT_VERSION) throw new Error('지원하지 않는 버전입니다. (version ' + obj.version + ')');
    if (!Array.isArray(obj.holdings) || !Array.isArray(obj.watchlist) || !Array.isArray(obj.trade_journal)) {
      throw new Error('holdings / watchlist / trade_journal 배열이 필요합니다.');
    }
    return obj;
  }

  /**
   * mode 'replace': settings + all lists are replaced by the file content.
   * mode 'merge'  : local settings are kept; rows are merged by ticker:
   *   - active holdings (HOLDING) match by ticker; completed holdings match by
   *     ticker + trade_date + closed_date. Matched rows are overwritten (local id kept) and
   *     their journal entries are replaced by the imported ones; others are appended with new ids.
   *   - watchlist matches by ticker.
   *   - journal rows whose holding_id is not part of the file are appended when not duplicated.
   */
  function importData(input, mode) {
    var obj = parseImport(input);
    mode = (mode === 'merge') ? 'merge' : 'replace';
    var imp = sanitizeState({
      settings: obj.settings,
      holdings: obj.holdings,
      watchlist: obj.watchlist,
      trade_journal: obj.trade_journal,
    });
    var st = state();
    var counts = { holdings: 0, watchlist: 0, trade_journal: 0 };

    if (mode === 'replace') {
      var keepModels = st.settings.available_models;
      st.settings = normalizeSettings(obj.settings, defaultSettings());
      if (!(obj.settings && Array.isArray(obj.settings.available_models) && obj.settings.available_models.length)) {
        st.settings.available_models = keepModels && keepModels.length ? keepModels : deepClone(DEFAULT_MODELS);
      }
      var nowStr = kstDateTimeStr();
      st.holdings = imp.holdings.map(function (h) { if (!h.created_at) h.created_at = nowStr; return h; });
      st.watchlist = imp.watchlist.map(function (w) { if (!w.created_at) w.created_at = nowStr; return w; });
      st.trade_journal = imp.trade_journal.map(function (j) { if (!j.created_at) j.created_at = nowStr; return j; });
      st.next_ids = { holding: 1, watchlist: 1, journal: 1, alert: st.next_ids.alert || 1 };
      // Ensure unique ids (files from other tools may have 0/duplicate ids).
      [['holdings', 'holding'], ['watchlist', 'watchlist']].forEach(function (pair) {
        var seen = {};
        var arr = st[pair[0]];
        var maxId = arr.reduce(function (m, r) { return Math.max(m, r.id || 0); }, 0);
        arr.forEach(function (r) {
          if (!r.id || seen[r.id]) {
            var old = r.id;
            r.id = ++maxId;
            if (pair[0] === 'holdings' && old) {
              // Ambiguous duplicate ids: nothing safe to remap; leave journal as-is.
            }
          }
          seen[r.id] = true;
        });
      });
      var seenJ = {};
      var maxJ = st.trade_journal.reduce(function (m, r) { return Math.max(m, r.id || 0); }, 0);
      st.trade_journal.forEach(function (j) { if (!j.id || seenJ[j.id]) j.id = ++maxJ; seenJ[j.id] = true; });
      recomputeNextIds(st);
      counts.holdings = st.holdings.length;
      counts.watchlist = st.watchlist.length;
      counts.trade_journal = st.trade_journal.length;
      commit();
      return { mode: mode, counts: counts, added: counts, updated: { holdings: 0, watchlist: 0, trade_journal: 0 } };
    }

    // ---- merge ----
    var added = { holdings: 0, watchlist: 0, trade_journal: 0 };
    var updated = { holdings: 0, watchlist: 0, trade_journal: 0 };
    var idMap = {}; // imported holding id -> local holding id
    var replacedHoldingIds = {};
    var nowS = kstDateTimeStr();

    imp.holdings.forEach(function (h) {
      var isActive = String(h.status || 'HOLDING').toUpperCase() !== 'COMPLETED' && h.quantity > 0;
      var match = st.holdings.find(function (x) {
        if (x.ticker !== h.ticker) return false;
        var xActive = String(x.status || 'HOLDING').toUpperCase() !== 'COMPLETED' && x.quantity > 0;
        if (isActive) return xActive;
        return !xActive && x.trade_date === h.trade_date && x.closed_date === h.closed_date;
      });
      if (match) {
        var keepId = match.id;
        var keepOrder = match.sort_order;
        var keepCreated = match.created_at;
        Object.keys(HOLDING_DEFAULTS).forEach(function (k) { match[k] = deepClone(h[k]); });
        match.id = keepId;
        match.sort_order = keepOrder;
        match.created_at = keepCreated || h.created_at || nowS;
        idMap[h.id] = keepId;
        replacedHoldingIds[keepId] = true;
        updated.holdings += 1;
      } else {
        var nh = deepClone(h);
        nh.id = nextId('holding');
        nh.sort_order = st.holdings.length;
        if (!nh.created_at) nh.created_at = nowS;
        st.holdings.push(nh);
        idMap[h.id] = nh.id;
        added.holdings += 1;
      }
    });

    // Journal: drop local journal rows of replaced holdings, then add imported rows remapped.
    st.trade_journal = st.trade_journal.filter(function (j) {
      return !(j.holding_id && replacedHoldingIds[j.holding_id]);
    });
    imp.trade_journal.forEach(function (j) {
      var nj = deepClone(j);
      if (nj.holding_id && Object.prototype.hasOwnProperty.call(idMap, nj.holding_id)) {
        nj.holding_id = idMap[nj.holding_id];
      } else if (nj.holding_id) {
        nj.holding_id = null; // orphan in file — keep as standalone journal entry
      }
      if (!nj.holding_id) {
        var dup = st.trade_journal.some(function (x) {
          return !x.holding_id && x.ticker === nj.ticker && x.trade_date === nj.trade_date &&
            x.trade_type === nj.trade_type && x.quantity === nj.quantity && x.unit_price === nj.unit_price;
        });
        if (dup) return;
      }
      nj.id = nextId('journal');
      if (!nj.created_at) nj.created_at = nowS;
      st.trade_journal.push(nj);
      added.trade_journal += 1;
    });
    st.trade_journal.sort(function (a, b) { return a.id - b.id; });

    imp.watchlist.forEach(function (w) {
      var match = st.watchlist.find(function (x) { return x.ticker === w.ticker; });
      if (match) {
        var keepId = match.id;
        var keepCreated = match.created_at;
        Object.keys(WATCHLIST_DEFAULTS).forEach(function (k) { match[k] = deepClone(w[k]); });
        match.id = keepId;
        match.created_at = keepCreated || nowS;
        updated.watchlist += 1;
      } else {
        var nw = deepClone(w);
        nw.id = nextId('watchlist');
        if (!nw.created_at) nw.created_at = nowS;
        st.watchlist.push(nw);
        added.watchlist += 1;
      }
    });

    recomputeNextIds(st);
    counts.holdings = st.holdings.length;
    counts.watchlist = st.watchlist.length;
    counts.trade_journal = st.trade_journal.length;
    commit();
    return { mode: mode, counts: counts, added: added, updated: updated };
  }

  // ---------------------------------------------------------------------------
  // File helpers (AndroidBridge SAF with browser fallbacks)
  // ---------------------------------------------------------------------------
  var _filePending = {};
  var _fileSeq = 0;
  function _fileReq(kind, resolve) {
    _fileSeq += 1;
    var id = kind + '_' + Date.now().toString(36) + '_' + _fileSeq;
    _filePending[id] = resolve;
    return id;
  }
  function _fileDone(requestId, resultJson) {
    var cb = _filePending[String(requestId)];
    if (!cb) return false;
    delete _filePending[String(requestId)];
    var r = resultJson;
    if (typeof r === 'string') { try { r = JSON.parse(r); } catch (e) { r = { ok: false, error: String(e) }; } }
    cb(r || { ok: false, error: 'empty result' });
    return true;
  }
  root.__nativeFileSaved = _fileDone;
  root.__nativeFilePicked = _fileDone;

  var files = {
    /** -> Promise<{ok, uri, error}> */
    saveText: function (filename, mimeType, content) {
      return new Promise(function (resolve) {
        if (hasBridgeFn('saveTextFile')) {
          var id = _fileReq('save', resolve);
          try { root.AndroidBridge.saveTextFile(id, filename, mimeType, content); } catch (e) {
            delete _filePending[id];
            resolve({ ok: false, error: String(e && e.message || e) });
          }
          return;
        }
        try {
          var doc = root.document;
          var blob = new root.Blob([content], { type: mimeType + ';charset=utf-8' });
          var url = root.URL.createObjectURL(blob);
          var a = doc.createElement('a');
          a.href = url;
          a.download = filename;
          a.style.display = 'none';
          doc.body.appendChild(a);
          a.click();
          setTimeout(function () { root.URL.revokeObjectURL(url); a.remove(); }, 1500);
          resolve({ ok: true, uri: 'download:' + filename, error: '' });
        } catch (e2) {
          resolve({ ok: false, uri: '', error: String(e2 && e2.message || e2) });
        }
      });
    },
    /** -> Promise<{ok, name, text, error}> */
    pickText: function (mimeType) {
      return new Promise(function (resolve) {
        if (hasBridgeFn('pickTextFile')) {
          var id = _fileReq('pick', resolve);
          try { root.AndroidBridge.pickTextFile(id, mimeType || 'application/json'); } catch (e) {
            delete _filePending[id];
            resolve({ ok: false, error: String(e && e.message || e) });
          }
          return;
        }
        try {
          var doc = root.document;
          var input = doc.createElement('input');
          input.type = 'file';
          input.accept = '.json,application/json,text/plain';
          input.style.display = 'none';
          input.addEventListener('change', function () {
            var f = input.files && input.files[0];
            if (!f) { resolve({ ok: false, error: 'cancelled' }); return; }
            var reader = new root.FileReader();
            reader.onload = function () { resolve({ ok: true, name: f.name, text: String(reader.result || ''), error: '' }); };
            reader.onerror = function () { resolve({ ok: false, error: 'read failed' }); };
            reader.readAsText(f, 'utf-8');
            input.remove();
          });
          doc.body.appendChild(input);
          input.click();
        } catch (e2) {
          resolve({ ok: false, error: String(e2 && e2.message || e2) });
        }
      });
    },
  };

  var LocalStore = {
    STATE_KEY: STATE_KEY,
    EXPORT_FORMAT: EXPORT_FORMAT,
    EXPORT_VERSION: EXPORT_VERSION,
    DEFAULT_LLM_MODEL: DEFAULT_LLM_MODEL,
    DEFAULT_MODELS: DEFAULT_MODELS,
    SETTINGS_KEYS: SETTINGS_KEYS,
    load: load,
    state: state,
    commit: commit,
    nextId: nextId,
    reset: reset,
    defaultSettings: defaultSettings,
    normalizeSettings: normalizeSettings,
    exportData: exportData,
    importData: importData,
    parseImport: parseImport,
    isPinConfigured: isPinConfigured,
    validatePinFormat: validatePinFormat,
    setPin: setPin,
    verifyPin: verifyPin,
    clearPin: clearPin,
    secure: secure,
    files: files,
    util: {
      kstNow: kstNow,
      kstDateStr: kstDateStr,
      kstDateTimeStr: kstDateTimeStr,
      kstStamp: kstStamp,
      pyRound: pyRound,
      deepClone: deepClone,
      sha256Hex: sha256Hex,
      _sha256Sync: function (s) { return toHex(sha256Sync(utf8Bytes(s))); },
    },
  };

  root.LocalStore = LocalStore;
  if (typeof module !== 'undefined' && module.exports) module.exports = LocalStore;
})(typeof window !== 'undefined' ? window : globalThis);
