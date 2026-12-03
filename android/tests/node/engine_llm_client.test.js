'use strict';
// LlmClient (llm_client.js) with a mocked NativeHttp transport (no real Gemini key available).
const test = require('node:test');
const assert = require('node:assert/strict');
const { load, MemoryStorage } = require('./engine_helpers.js');

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

const MODELS_JSON = {
  models: [
    { name: 'models/embedding-001', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', description: 'pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', description: 'fast', supportedGenerationMethods: ['generateContent'] },
  ],
};

function okText(text) {
  return { ok: true, status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text }, { text: '!' }] } }] }), error: '' };
}

function installHttp(handler) {
  const calls = [];
  globalThis.NativeHttp = {
    async request(opts) {
      calls.push(opts);
      return handler(opts, calls.length);
    },
  };
  return calls;
}

function fresh() {
  delete globalThis.AndroidBridge;
  globalThis.localStorage = new MemoryStorage();
  return load('llm_client.js');
}

test('missing key -> generateText null + lastError, no network call', async () => {
  const L = fresh();
  const calls = installHttp(() => okText('x'));
  assert.equal(L.getApiKey(), null);
  assert.equal(await L.generateText('gemini-2.5-flash', 'hi'), null);
  assert.equal(L.lastErrorCode, 'NO_API_KEY');
  assert.ok(L.lastError.includes('API Key'));
  assert.equal(await L.generateJson('gemini-2.5-flash', 'hi'), null);
  assert.equal(calls.length, 0);
});

test('success: POST generateContent with x-goog-api-key, joins non-thought parts', async () => {
  const L = fresh();
  L.setApiKey('  AIzaTEST  ');
  assert.equal(L.getApiKey(), 'AIzaTEST');
  const calls = installHttp(() => okText('안녕하세요'));
  const out = await L.generateText('gemini-2.5-flash', '프롬프트', { timeoutMs: 1234 });
  assert.equal(out, '안녕하세요!');
  assert.equal(L.lastError, '');
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.method, 'POST');
  assert.equal(c.url, BASE + '/models/gemini-2.5-flash:generateContent');
  assert.equal(c.headers['x-goog-api-key'], 'AIzaTEST');
  assert.equal(c.headers['Content-Type'], 'application/json');
  assert.equal(c.timeoutMs, 1234);
  assert.deepStrictEqual(JSON.parse(c.body), { contents: [{ role: 'user', parts: [{ text: '프롬프트' }] }] });
  // models/ prefix accepted
  await L.generateText('models/gemini-2.5-flash', 'p');
  assert.equal(calls[1].url, BASE + '/models/gemini-2.5-flash:generateContent');
  assert.equal(calls[1].timeoutMs, 60000);
});

test('404 model -> listModels -> one retry with first flash model', async () => {
  const L = fresh();
  L.setApiKey('K');
  const calls = installHttp((o) => {
    if (o.url.includes('gemini-3.8-flash:generateContent')) {
      return { ok: false, status: 404, text: JSON.stringify({ error: { code: 404, message: 'models/gemini-3.8-flash is not found' } }), error: '' };
    }
    if (o.url.startsWith(BASE + '/models?pageSize=200')) return { ok: true, status: 200, text: JSON.stringify(MODELS_JSON), error: '' };
    if (o.url.includes('gemini-2.5-flash:generateContent')) return okText('fallback ok');
    return { ok: false, status: 500, text: '', error: 'unexpected' };
  });
  const out = await L.generateText('gemini-3.8-flash', 'p');
  assert.equal(out, 'fallback ok!');
  assert.equal(L.lastModelUsed, 'gemini-2.5-flash');
  assert.deepStrictEqual(calls.map((c) => c.method + ' ' + c.url.replace(BASE, '')), [
    'POST /models/gemini-3.8-flash:generateContent',
    'GET /models?pageSize=200',
    'POST /models/gemini-2.5-flash:generateContent',
  ]);
  assert.equal(calls[1].headers['x-goog-api-key'], 'K');
});

test('404 with no flash fallback -> null with HTTP_404 error; other HTTP errors surface message', async () => {
  const L = fresh();
  L.setApiKey('K');
  installHttp((o) => {
    if (o.method === 'GET') return { ok: true, status: 200, text: JSON.stringify({ models: [MODELS_JSON.models[1]] }), error: '' };
    return { ok: false, status: 404, text: JSON.stringify({ error: { message: 'not found' } }), error: '' };
  });
  assert.equal(await L.generateText('nope', 'p'), null);
  assert.equal(L.lastErrorCode, 'HTTP_404');
  assert.ok(L.lastError.includes('not found'));

  installHttp(() => ({ ok: false, status: 429, text: JSON.stringify({ error: { message: 'Resource exhausted' } }), error: '' }));
  assert.equal(await L.generateText('gemini-2.5-flash', 'p'), null);
  assert.equal(L.lastErrorCode, 'HTTP_429');
  assert.ok(L.lastError.includes('Resource exhausted'));

  installHttp(() => ({ ok: false, status: 0, text: '', error: 'timeout' }));
  assert.equal(await L.generateText('gemini-2.5-flash', 'p'), null);
  assert.equal(L.lastErrorCode, 'NETWORK_ERROR');

  installHttp(() => ({ ok: true, status: 200, text: JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), error: '' }));
  assert.equal(await L.generateText('gemini-2.5-flash', 'p'), null);
  assert.equal(L.lastErrorCode, 'EMPTY_RESPONSE');
});

test('generateJson extracts the {...} block', async () => {
  const L = fresh();
  L.setApiKey('K');
  installHttp(() => ({ ok: true, status: 200, text: JSON.stringify({ candidates: [{ content: { parts: [{ text: '결과: ```json\n{"a": 1, "b": {"c": [2]}}\n``` 끝' }] } }] }), error: '' }));
  assert.deepStrictEqual(await L.generateJson('gemini-2.5-flash', 'p'), { a: 1, b: { c: [2] } });
  installHttp(() => okText('no json here'));
  assert.equal(await L.generateJson('gemini-2.5-flash', 'p'), null);
  assert.equal(L.lastErrorCode, 'NO_JSON');
});

test('listModels filters generateContent, verifyKey ok / invalid key', async () => {
  const L = fresh();
  installHttp((o) => {
    if (o.headers['x-goog-api-key'] === 'GOOD') return { ok: true, status: 200, text: JSON.stringify(MODELS_JSON), error: '' };
    return { ok: false, status: 400, text: JSON.stringify({ error: { message: 'API key not valid.' } }), error: '' };
  });
  const v = await L.verifyKey('GOOD');
  assert.equal(v.ok, true);
  assert.deepStrictEqual(v.models, [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', description: 'pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', description: 'fast' },
  ]);
  const bad = await L.verifyKey('BAD');
  assert.equal(bad.ok, false);
  assert.ok(bad.error.includes('API key not valid'));
  assert.equal((await L.verifyKey('')).ok, false);
  L.setApiKey('GOOD');
  assert.equal((await L.listModels()).length, 2);
  L.setApiKey('BAD');
  assert.deepStrictEqual(await L.listModels(), []);
  assert.equal(L.lastErrorCode, 'HTTP_400');
  // resolveModel: keep existing, otherwise fall back to a flash model
  assert.equal(L.resolveModel('gemini-2.5-pro', v.models), 'gemini-2.5-pro');
  assert.equal(L.resolveModel('gemini-3.8-flash', v.models), 'gemini-2.5-flash');
  assert.equal(L.resolveModel('x', []), 'x');
});

test('key storage: AndroidBridge.secure* preferred, localStorage fallback, removal', () => {
  const L = fresh();
  const store = {};
  globalThis.AndroidBridge = {
    secureGet: (k) => (k in store ? store[k] : null),
    secureSet: (k, v) => { store[k] = v; },
    secureRemove: (k) => { delete store[k]; },
  };
  globalThis.localStorage.setItem('krx_gemini_api_key', 'OLD_PLAIN');
  assert.equal(L.setApiKey('SECRET'), true);
  assert.equal(store.krx_gemini_api_key, 'SECRET');
  assert.equal(globalThis.localStorage.getItem('krx_gemini_api_key'), null, 'no plaintext copy kept');
  assert.equal(L.getApiKey(), 'SECRET');
  assert.equal(L.hasApiKey(), true);
  L.clearApiKey();
  assert.equal(L.getApiKey(), null);
  delete globalThis.AndroidBridge;
  L.setApiKey('LOCAL');
  assert.equal(globalThis.localStorage.getItem('krx_gemini_api_key'), 'LOCAL');
  assert.equal(L.getApiKey(), 'LOCAL');
  L.setApiKey(null);
  assert.equal(L.getApiKey(), null);
});

test('works with the real NativeHttp module (fetch fallback) when present', async (t) => {
  let NH;
  try {
    delete globalThis.NativeHttp;
    NH = load('native_http.js');
  } catch (e) {
    t.skip('native_http.js not available');
    return;
  }
  const L = fresh();
  L.setApiKey('K');
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    const body = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'via fetch' }] } }] });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  };
  try {
    globalThis.NativeHttp = NH;
    assert.equal(await L.generateText('gemini-2.5-flash', 'p'), 'via fetch');
    assert.equal(seen.length, 1);
    assert.ok(String(seen[0].url).endsWith('/models/gemini-2.5-flash:generateContent'));
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.NativeHttp;
  }
});
