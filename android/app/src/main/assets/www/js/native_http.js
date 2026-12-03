/*
 * NativeHttp — network wrapper for the standalone Android WebView app (S2).
 *
 * Contract (ARCHITECTURE.md section 2):
 *   NativeHttp.request({method='GET', url, headers={}, body=null, charset=null, timeoutMs=10000})
 *       -> Promise<{ok, status, text, error}>        (never rejects)
 *   NativeHttp.getText(url, opts?)  -> Promise<string>   (throws when !ok)
 *   NativeHttp.getJson(url, opts?)  -> Promise<any>      (throws when !ok or invalid JSON)
 *   NativeHttp.postJson(url, bodyObj, opts?) -> Promise<{ok, status, json, text}>
 *
 * When window.AndroidBridge exists, requests go through
 *   AndroidBridge.httpRequest(requestId, optsJson)
 * and Java calls back window.__nativeHttpCallback(requestId, resultJson).
 * Otherwise falls back to global fetch (Node 22 / desktop Chrome), decoding
 * with TextDecoder(charset) when a charset is given or advertised.
 */
(function (root) {
  'use strict';

  var DEFAULT_TIMEOUT_MS = 10000;
  var _pending = {};
  var _seq = 0;

  function _hasBridge() {
    return !!(root.AndroidBridge && typeof root.AndroidBridge.httpRequest === 'function');
  }

  function _normalizeResult(res) {
    var r = res;
    if (typeof r === 'string') {
      try {
        r = JSON.parse(r);
      } catch (e) {
        r = { ok: false, status: 0, text: '', error: 'Invalid bridge result: ' + String(e && e.message || e) };
      }
    }
    if (!r || typeof r !== 'object') r = {};
    var status = parseInt(r.status, 10);
    if (isNaN(status)) status = 0;
    var ok = (typeof r.ok === 'boolean') ? r.ok : (status >= 200 && status < 300);
    return {
      ok: ok,
      status: status,
      text: r.text == null ? '' : String(r.text),
      error: r.error == null ? '' : String(r.error),
    };
  }

  // Java -> JS completion callback.
  function nativeHttpCallback(requestId, resultJson) {
    var key = String(requestId);
    var entry = _pending[key];
    if (!entry) return false;
    delete _pending[key];
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(_normalizeResult(resultJson));
    return true;
  }

  function _requestViaBridge(opts) {
    return new Promise(function (resolve) {
      _seq += 1;
      var requestId = 'nh_' + Date.now().toString(36) + '_' + _seq;
      var entry = { resolve: resolve, timer: null };
      _pending[requestId] = entry;
      // JS-side safety timeout (native side also enforces timeoutMs).
      entry.timer = setTimeout(function () {
        if (_pending[requestId]) {
          delete _pending[requestId];
          resolve({ ok: false, status: 0, text: '', error: 'timeout' });
        }
      }, opts.timeoutMs + 5000);
      try {
        root.AndroidBridge.httpRequest(requestId, JSON.stringify(opts));
      } catch (e) {
        delete _pending[requestId];
        clearTimeout(entry.timer);
        resolve({ ok: false, status: 0, text: '', error: String(e && e.message || e) });
      }
    });
  }

  function _charsetFromContentType(ct) {
    var m = /charset\s*=\s*["']?([\w.:-]+)/i.exec(ct || '');
    return m ? m[1] : null;
  }

  function _decode(buf, charset) {
    var cs = (charset || 'utf-8').toLowerCase();
    try {
      return new TextDecoder(cs).decode(buf);
    } catch (e) {
      return new TextDecoder('utf-8').decode(buf);
    }
  }

  function _requestViaFetch(opts) {
    if (typeof fetch !== 'function') {
      return Promise.resolve({ ok: false, status: 0, text: '', error: 'No AndroidBridge and no fetch available' });
    }
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    if (controller) {
      timer = setTimeout(function () { controller.abort(); }, opts.timeoutMs);
    }
    var init = { method: opts.method, headers: opts.headers || {}, redirect: 'follow' };
    if (opts.body != null && opts.method !== 'GET' && opts.method !== 'HEAD') init.body = opts.body;
    if (controller) init.signal = controller.signal;
    return fetch(opts.url, init).then(function (resp) {
      return resp.arrayBuffer().then(function (buf) {
        var cs = opts.charset || _charsetFromContentType(resp.headers && resp.headers.get && resp.headers.get('content-type')) || 'utf-8';
        return { ok: resp.ok, status: resp.status, text: _decode(buf, cs), error: resp.ok ? '' : ('HTTP ' + resp.status) };
      });
    }).catch(function (e) {
      var aborted = e && (e.name === 'AbortError');
      return { ok: false, status: 0, text: '', error: aborted ? 'timeout' : String(e && e.message || e) };
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      return r;
    });
  }

  function request(options) {
    var o = options || {};
    var opts = {
      method: String(o.method || 'GET').toUpperCase(),
      url: String(o.url || ''),
      headers: o.headers || {},
      body: o.body == null ? null : (typeof o.body === 'string' ? o.body : JSON.stringify(o.body)),
      charset: o.charset || null,
      timeoutMs: Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_TIMEOUT_MS,
    };
    if (!opts.url) return Promise.resolve({ ok: false, status: 0, text: '', error: 'url is required' });
    return _hasBridge() ? _requestViaBridge(opts) : _requestViaFetch(opts);
  }

  function _merge(url, opts, extra) {
    var o = {};
    var k;
    if (opts) for (k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k];
    if (extra) for (k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) o[k] = extra[k];
    o.url = url;
    return o;
  }

  function getText(url, opts) {
    return request(_merge(url, opts, { method: (opts && opts.method) || 'GET' })).then(function (r) {
      if (!r.ok) {
        var err = new Error(r.error || ('HTTP ' + r.status));
        err.status = r.status;
        err.response = r;
        throw err;
      }
      return r.text;
    });
  }

  function getJson(url, opts) {
    return getText(url, opts).then(function (t) { return JSON.parse(t); });
  }

  function postJson(url, bodyObj, opts) {
    var headers = {};
    var k;
    var src = (opts && opts.headers) || {};
    for (k in src) if (Object.prototype.hasOwnProperty.call(src, k)) headers[k] = src[k];
    var hasCt = Object.keys(headers).some(function (h) { return h.toLowerCase() === 'content-type'; });
    if (!hasCt) headers['Content-Type'] = 'application/json; charset=utf-8';
    var body = (typeof bodyObj === 'string') ? bodyObj : JSON.stringify(bodyObj == null ? {} : bodyObj);
    return request(_merge(url, opts, { method: 'POST', headers: headers, body: body })).then(function (r) {
      var json = null;
      try { json = r.text ? JSON.parse(r.text) : null; } catch (e) { json = null; }
      return { ok: r.ok, status: r.status, json: json, text: r.text, error: r.error };
    });
  }

  var NativeHttp = {
    request: request,
    getText: getText,
    getJson: getJson,
    postJson: postJson,
    _pendingCount: function () { return Object.keys(_pending).length; },
    _hasBridge: _hasBridge,
  };

  root.__nativeHttpCallback = nativeHttpCallback;
  root.NativeHttp = NativeHttp;
  if (typeof module !== 'undefined' && module.exports) module.exports = NativeHttp;
})(typeof window !== 'undefined' ? window : globalThis);
