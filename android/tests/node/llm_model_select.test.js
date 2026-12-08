'use strict';
// 설정 > 분석 모델 선택: 텍스트 모델 필터 · 전체 응답 테스트 · 실패 모델 자동 대체 (네트워크 없이 가짜 LLM으로 검증)
const test = require('node:test');
const assert = require('node:assert/strict');
const { seededContext, call } = require('./backend_harness');

const API_MODELS = [
  { id: 'gemini-flash-latest', label: 'Gemini Flash Latest' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { id: 'gemini-3.8-flash-tts', label: 'TTS' },
  { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2' },
  { id: 'lyria-3.5', label: 'Lyria' },
  { id: 'gemma-4-31b-it', label: 'Gemma 4 31B' },
];

function body(r) { return r.body !== undefined ? r.body : (r.data !== undefined ? r.data : r); }

async function ctxWithFakeLlm() {
  const { ctx } = await seededContext({ noNetwork: true });
  const L = ctx.LlmClient;
  let key = '';
  L.getApiKey = () => key;
  L.setApiKey = (k) => { key = k; return true; };
  L.hasApiKey = () => !!key;
  L.verifyKey = async () => ({ ok: true, models: API_MODELS, error: '' });
  L.listModels = async () => API_MODELS;
  L.probeModel = async (id) => (id === 'gemini-4-argon'
    ? { ok: false, model: id, latency_ms: 50, status: 404, error: 'HTTP 404: This model models/gemini-4-argon is no longer available' }
    : { ok: true, model: id, served: id === 'gemini-flash-latest' ? 'gemini-3.8-flash' : id, latency_ms: 1200, status: 200, reply: '정상' });
  return ctx;
}

test('텍스트 분석용 모델만 목록에 표시 (TTS·이미지·음악 제외)', async () => {
  const ctx = await ctxWithFakeLlm();
  const r = body(await call(ctx, 'POST', '/api/settings/api-key', { api_key: 'AIzaFAKEKEYFORTESTS000000000000' }));
  const ids = r.available_models.map((m) => m.id);
  assert.ok(ids.includes('gemini-4-neon') && ids.includes('gemma-4-31b-it'));
  for (const bad of ['gemini-3.8-flash-tts', 'gemini-3.1-flash-image', 'lyria-3.5']) assert.ok(!ids.includes(bad), bad);
  assert.equal(r.available_models[0].group.startsWith('⭐'), true);
});

test('전체 응답 테스트: 성공/실패 표시, 실제 응답 모델 기록', async () => {
  const ctx = await ctxWithFakeLlm();
  await call(ctx, 'POST', '/api/settings/api-key', { api_key: 'AIzaFAKEKEYFORTESTS000000000000' });
  const c = body(await call(ctx, 'POST', '/api/settings/llm-check-all', {}));
  assert.equal(c.tested, 5);
  assert.equal(c.ok_count, 4);
  assert.equal(c.fail_count, 1);
  const argon = c.models.find((m) => m.id === 'gemini-4-argon');
  assert.equal(argon.check.ok, false);
  assert.ok(argon.group.startsWith('⛔'));
  assert.equal(c.models.find((m) => m.id === 'gemini-flash-latest').check.served, 'gemini-3.8-flash');
});

test('실패한 모델을 고르면 응답 확인된 모델로 자동 대체, 정상 모델은 그대로 사용', async () => {
  const ctx = await ctxWithFakeLlm();
  await call(ctx, 'POST', '/api/settings/api-key', { api_key: 'AIzaFAKEKEYFORTESTS000000000000' });
  await call(ctx, 'POST', '/api/settings/llm-check-all', {});
  await call(ctx, 'PUT', '/api/settings', { llm_model: 'gemini-4-argon' });
  let g = body(await call(ctx, 'GET', '/api/settings/llm-models'));
  assert.equal(g.llm_model, 'gemini-4-argon');
  assert.notEqual(g.effective_model, 'gemini-4-argon');
  await call(ctx, 'PUT', '/api/settings', { llm_model: 'gemini-4-neon' });
  g = body(await call(ctx, 'GET', '/api/settings'));
  assert.equal(g.effective_model, 'gemini-4-neon');
  assert.ok(!JSON.stringify(g).includes('AIzaFAKEKEY'), 'API Key는 응답에 포함되지 않음');
});
