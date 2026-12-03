'use strict';
// NativeHttp: AndroidBridge path (string + object callbacks), fetch fallback, EUC-KR decoding.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { JS_DIR } = require('./data_helpers.js');

const MOD = path.join(JS_DIR, 'native_http.js');

function freshNativeHttp() {
  delete require.cache[require.resolve(MOD)];
  return require(MOD);
}

test('bridge path: resolves via __nativeHttpCallback with JSON string result', async () => {
  const calls = [];
  globalThis.AndroidBridge = {
    httpRequest(id, optsJson) {
      calls.push([id, JSON.parse(optsJson)]);
      setTimeout(() => globalThis.__nativeHttpCallback(id, JSON.stringify({ ok: true, status: 200, text: '{"a":1}', error: '' })), 5);
    },
  };
  try {
    const NH = freshNativeHttp();
    const j = await NH.getJson('https://example.com/x', { headers: { A: 'b' }, charset: 'euc-kr', timeoutMs: 3000 });
    assert.deepEqual(j, { a: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].method, 'GET');
    assert.equal(calls[0][1].url, 'https://example.com/x');
    assert.equal(calls[0][1].charset, 'euc-kr');
    assert.equal(calls[0][1].timeoutMs, 3000);
    assert.deepEqual(calls[0][1].headers, { A: 'b' });
    assert.equal(NH._pendingCount(), 0);
  } finally {
    delete globalThis.AndroidBridge;
  }
});

test('bridge path: object result, error result, postJson body', async () => {
  let lastOpts = null;
  globalThis.AndroidBridge = {
    httpRequest(id, optsJson) {
      lastOpts = JSON.parse(optsJson);
      if (lastOpts.url.endsWith('/fail')) {
        globalThis.__nativeHttpCallback(id, { ok: false, status: 404, text: 'nope', error: 'HTTP 404' });
      } else {
        globalThis.__nativeHttpCallback(id, { ok: true, status: 200, text: JSON.stringify({ echo: JSON.parse(lastOpts.body) }), error: '' });
      }
    },
  };
  try {
    const NH = freshNativeHttp();
    const r = await NH.request({ url: 'https://example.com/fail' });
    assert.deepEqual(r, { ok: false, status: 404, text: 'nope', error: 'HTTP 404' });
    await assert.rejects(NH.getText('https://example.com/fail'), /HTTP 404/);
    const p = await NH.postJson('https://example.com/post', { k: '값' });
    assert.equal(lastOpts.method, 'POST');
    assert.match(lastOpts.headers['Content-Type'], /application\/json/);
    assert.equal(p.ok, true);
    assert.deepEqual(p.json, { echo: { k: '값' } });
  } finally {
    delete globalThis.AndroidBridge;
  }
});

test('bridge path: synchronous throw in httpRequest resolves ok=false', async () => {
  globalThis.AndroidBridge = { httpRequest() { throw new Error('boom'); } };
  try {
    const NH = freshNativeHttp();
    const r = await NH.request({ url: 'https://example.com/' });
    assert.equal(r.ok, false);
    assert.match(r.error, /boom/);
  } finally {
    delete globalThis.AndroidBridge;
  }
});

test('fetch fallback: LIVE Naver EUC-KR polling API decodes Korean names', async () => {
  const NH = freshNativeHttp();
  assert.equal(NH._hasBridge(), false);
  const r = await NH.request({
    url: 'https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:005930',
    charset: 'euc-kr',
    timeoutMs: 8000,
  });
  assert.equal(r.status, 200, r.error);
  const d = JSON.parse(r.text);
  const item = d.result.areas[0].datas[0];
  assert.equal(item.cd, '005930');
  assert.equal(item.nm, '삼성전자');
});

test('fetch fallback: network error resolves ok=false (never rejects)', async () => {
  const NH = freshNativeHttp();
  const r = await NH.request({ url: 'https://no-such-host.invalid/nothing', timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 0);
  assert.ok(r.error);
});
