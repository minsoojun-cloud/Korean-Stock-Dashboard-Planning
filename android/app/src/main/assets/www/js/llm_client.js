/*
 * LlmClient — Gemini API (API key) client for the standalone Android WebView app (S3).
 *
 * Replaces the server-side google-genai Vertex AI client of the Python web app.
 *
 * Contract (ARCHITECTURE.md section 3):
 *   LlmClient.getApiKey() -> string|null              (sync; AndroidBridge.secureGet, fallback localStorage)
 *   LlmClient.setApiKey(k)                            (sync; empty/null removes the key)
 *   LlmClient.generateText(model, prompt, {timeoutMs=60000}) -> Promise<string|null>
 *   LlmClient.generateJson(model, prompt, opts?) -> Promise<object|null>
 *   LlmClient.listModels(apiKey?) -> Promise<[{id, label, description}]>
 *   LlmClient.verifyKey(key) -> Promise<{ok, models, error}>
 *   LlmClient.lastError / LlmClient.lastErrorCode     (reason of the last failure, '' on success)
 *
 * Transport: NativeHttp.request (bridge on Android, fetch in Node/desktop).
 * Endpoint:  POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 *            header x-goog-api-key, body {contents:[{role:'user', parts:[{text}]}]}
 * A 404 for the requested model triggers ONE retry with the first generateContent-capable
 * 'flash' model returned by listModels().
 */
(function (root) {
  'use strict';

  var API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
  var DEFAULT_MODEL = 'gemini-flash-latest';
  var STORAGE_KEY = 'krx_gemini_api_key';

  function _http() {
    if (root.NativeHttp) return root.NativeHttp;
    if (typeof require === 'function') {
      try { return require('./native_http.js'); } catch (e) { /* ignore */ }
    }
    return null;
  }

  function _bridge() {
    var b = root.AndroidBridge;
    return (b && typeof b.secureGet === 'function') ? b : null;
  }

  function _localStorage() {
    try {
      if (root.localStorage) return root.localStorage;
    } catch (e) { /* ignore (privacy mode) */ }
    return null;
  }

  function _normModelId(model) {
    var m = String(model || '').trim();
    if (m.indexOf('models/') === 0) m = m.slice(7);
    return m;
  }

  var LlmClient = {
    API_BASE: API_BASE,
    DEFAULT_MODEL: DEFAULT_MODEL,
    STORAGE_KEY: STORAGE_KEY,
    lastError: '',
    lastErrorCode: '',
    lastModelUsed: '',
    _modelsCache: null, // {key, models}
  };

  function _setError(code, msg) {
    LlmClient.lastErrorCode = code || '';
    LlmClient.lastError = msg || '';
  }

  // ------------------------------------------------------------------ key storage

  LlmClient.getApiKey = function () {
    var b = _bridge();
    if (b) {
      try {
        var v = b.secureGet(STORAGE_KEY);
        if (v !== null && v !== undefined && String(v).trim() !== '' && String(v) !== 'null') return String(v).trim();
      } catch (e) { /* fall through to localStorage */ }
    }
    var ls = _localStorage();
    if (ls) {
      try {
        var lv = ls.getItem(STORAGE_KEY);
        if (lv && String(lv).trim()) return String(lv).trim();
      } catch (e2) { /* ignore */ }
    }
    return null;
  };

  LlmClient.setApiKey = function (k) {
    var key = (k === null || k === undefined) ? '' : String(k).trim();
    var b = _bridge();
    var ls = _localStorage();
    LlmClient._modelsCache = null;
    if (!key) {
      if (b) {
        try {
          if (typeof b.secureRemove === 'function') b.secureRemove(STORAGE_KEY);
          else b.secureSet(STORAGE_KEY, '');
        } catch (e) { /* ignore */ }
      }
      if (ls) { try { ls.removeItem(STORAGE_KEY); } catch (e2) { /* ignore */ } }
      return false;
    }
    if (b && typeof b.secureSet === 'function') {
      try {
        b.secureSet(STORAGE_KEY, key);
        // never keep a plaintext copy in localStorage when secure storage exists
        if (ls) { try { ls.removeItem(STORAGE_KEY); } catch (e3) { /* ignore */ } }
        return true;
      } catch (e4) { /* fall through */ }
    }
    if (ls) {
      try { ls.setItem(STORAGE_KEY, key); return true; } catch (e5) { /* ignore */ }
    }
    return false;
  };

  LlmClient.clearApiKey = function () { return LlmClient.setApiKey(''); };

  LlmClient.hasApiKey = function () { return !!LlmClient.getApiKey(); };

  // ------------------------------------------------------------------ helpers

  function _parseJson(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  function _apiErrorMessage(res) {
    var j = _parseJson(res.text || '');
    var msg = j && j.error && j.error.message ? j.error.message : '';
    if (!msg) msg = res.error || ('HTTP ' + res.status);
    return msg;
  }

  async function _request(opts) {
    var http = _http();
    if (!http || typeof http.request !== 'function') {
      return { ok: false, status: 0, text: '', error: 'NativeHttp unavailable' };
    }
    try {
      var r = await http.request(opts);
      return r || { ok: false, status: 0, text: '', error: 'empty response' };
    } catch (e) {
      return { ok: false, status: 0, text: '', error: String((e && e.message) || e) };
    }
  }

  // Raw model listing. Returns {ok, status, models, error}.
  async function _listModelsRaw(apiKey) {
    var key = apiKey || LlmClient.getApiKey();
    if (!key) return { ok: false, status: 0, models: [], error: 'Gemini API Key가 설정되지 않았습니다.', code: 'NO_API_KEY' };
    var models = [];
    var pageToken = '';
    for (var page = 0; page < 5; page++) {
      var url = API_BASE + '/models?pageSize=200' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      var res = await _request({ method: 'GET', url: url, headers: { 'x-goog-api-key': key }, timeoutMs: 15000 });
      if (!res.ok) {
        return { ok: false, status: res.status, models: [], error: _apiErrorMessage(res), code: 'HTTP_' + res.status };
      }
      var j = _parseJson(res.text || '');
      if (!j || typeof j !== 'object') {
        return { ok: false, status: res.status, models: [], error: '모델 목록 응답을 해석할 수 없습니다.', code: 'BAD_RESPONSE' };
      }
      (j.models || []).forEach(function (m) {
        var methods = m.supportedGenerationMethods || [];
        if (methods.indexOf('generateContent') < 0) return;
        var id = _normModelId(m.name || m.baseModelId || '');
        if (!id) return;
        models.push({
          id: id,
          label: m.displayName || id,
          description: m.description || '',
        });
      });
      pageToken = j.nextPageToken || '';
      if (!pageToken) break;
    }
    return { ok: true, status: 200, models: models, error: '' };
  }

  LlmClient.listModels = async function (apiKey) {
    var r = await _listModelsRaw(apiKey);
    if (!r.ok) {
      _setError(r.code || 'LIST_FAILED', r.error);
      return [];
    }
    LlmClient._modelsCache = { key: apiKey || LlmClient.getApiKey(), models: r.models };
    return r.models;
  };

  LlmClient.verifyKey = async function (key) {
    var k = (key === null || key === undefined) ? '' : String(key).trim();
    if (!k) return { ok: false, models: [], error: 'API Key를 입력해 주세요.' };
    var r = await _listModelsRaw(k);
    if (!r.ok) {
      var msg = r.error;
      if (r.status === 400 || r.status === 401 || r.status === 403) {
        msg = '유효하지 않은 API Key입니다 (' + r.status + '): ' + r.error;
      }
      return { ok: false, models: [], error: msg };
    }
    return { ok: true, models: r.models, error: '' };
  };

  // Pick the model to use: requested id if present in `models`, otherwise first flash model,
  // otherwise the first model, otherwise DEFAULT_MODEL.
  LlmClient.resolveModel = function (model, models) {
    var id = _normModelId(model);
    var list = models || [];
    if (!list.length) return id || DEFAULT_MODEL;
    if (id && list.some(function (m) { return m.id === id; })) return id;
    var flash = list.filter(function (m) { return m.id.indexOf('flash') >= 0; });
    if (flash.length) {
      var pref = flash.filter(function (m) { return m.id === DEFAULT_MODEL; });
      return (pref[0] || flash[0]).id;
    }
    return list[0].id;
  };

  function _extractText(j) {
    var cands = (j && j.candidates) || [];
    if (!cands.length) return null;
    var parts = (cands[0].content && cands[0].content.parts) || [];
    var txt = parts.filter(function (p) { return p && typeof p.text === 'string' && !p.thought; })
      .map(function (p) { return p.text; }).join('');
    return txt;
  }

  async function _generateOnce(model, prompt, key, timeoutMs) {
    var url = API_BASE + '/models/' + encodeURIComponent(model).replace(/%2F/g, '/') + ':generateContent';
    var body = { contents: [{ role: 'user', parts: [{ text: String(prompt) }] }] };
    return _request({
      method: 'POST',
      url: url,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      timeoutMs: timeoutMs,
    });
  }

  LlmClient.generateText = async function (model, prompt, opts) {
    opts = opts || {};
    var timeoutMs = opts.timeoutMs || 60000;
    var key = opts.apiKey || LlmClient.getApiKey();
    _setError('', '');
    if (!key) {
      _setError('NO_API_KEY', 'Gemini API Key가 설정되지 않았습니다. 설정 메뉴에서 API Key를 입력해 주세요.');
      return null;
    }
    var modelId = _normModelId(model) || DEFAULT_MODEL;
    var res = await _generateOnce(modelId, prompt, key, timeoutMs);

    if (!res.ok && res.status === 404) {
      var lr = await _listModelsRaw(key);
      var fallback = null;
      if (lr.ok) {
        var flash = lr.models.filter(function (m) { return m.id.indexOf('flash') >= 0 && m.id !== modelId; });
        if (flash.length) fallback = flash[0].id;
      }
      if (fallback) {
        modelId = fallback;
        res = await _generateOnce(modelId, prompt, key, timeoutMs);
      }
    }

    if (!res.ok) {
      var code = res.status ? 'HTTP_' + res.status : 'NETWORK_ERROR';
      _setError(code, (res.status ? 'HTTP ' + res.status + ': ' : '') + _apiErrorMessage(res));
      return null;
    }
    var j = _parseJson(res.text || '');
    if (!j) {
      _setError('BAD_RESPONSE', 'Gemini 응답(JSON)을 해석할 수 없습니다.');
      return null;
    }
    var txt = _extractText(j);
    if (!txt) {
      var reason = (j.promptFeedback && j.promptFeedback.blockReason) ||
        (j.candidates && j.candidates[0] && j.candidates[0].finishReason) || 'EMPTY';
      _setError('EMPTY_RESPONSE', 'Gemini 응답에 텍스트가 없습니다 (' + reason + ').');
      return null;
    }
    LlmClient.lastModelUsed = modelId;
    return txt;
  };

  LlmClient.generateJson = async function (model, prompt, opts) {
    var txt = await LlmClient.generateText(model, prompt, opts);
    if (txt === null) return null;
    var m = String(txt).match(/\{[\s\S]*\}/);
    if (!m) {
      _setError('NO_JSON', '응답에서 JSON 객체를 찾을 수 없습니다.');
      return null;
    }
    try {
      return JSON.parse(m[0]);
    } catch (e) {
      _setError('JSON_PARSE_ERROR', 'JSON 파싱 실패: ' + String((e && e.message) || e));
      return null;
    }
  };

  root.LlmClient = LlmClient;
  if (typeof module !== 'undefined' && module.exports) module.exports = LlmClient;
})(typeof window !== 'undefined' ? window : globalThis);
