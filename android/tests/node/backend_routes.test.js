'use strict';
// Remaining routes, Android-only routes, graceful degradation and security rules (offline / stubs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { seededContext, call, createContext, FORBIDDEN, WWW, JS_DIR } = require('./backend_harness');

const plain = (o) => JSON.parse(JSON.stringify(o));
const FAKE_KEY = 'AIzaSyTEST_ONLY_not_a_real_key_000000';

function fakeBridge() {
  const secure = {};
  const shared = [];
  return {
    secure, shared,
    secureGet: (k) => (k in secure ? secure[k] : ''),
    secureSet: (k, v) => { secure[k] = String(v); },
    secureRemove: (k) => { delete secure[k]; },
    shareEmail: (to, subject, plainText, html, filename) => { shared.push({ to, subject, plainText, html, filename }); return 'ok'; },
    appVersion: () => '1.0.0-test',
  };
}

test('route table covers every /api route of app/main.py', () => {
  const { ctx } = createContext({ noNetwork: true });
  const routes = ctx.LocalBackend.routeList();
  const mainPy = fs.readFileSync('/usr/local/google/home/minsoojun/work/stock_management_dashboard_kr/app/main.py', 'utf8');
  const pyRoutes = [...mainPy.matchAll(/@app\.(get|post|put|delete)\("(\/api\/[^"]+)"/g)]
    .map((m) => m[1].toUpperCase() + ' ' + m[2].replace(/\{[a-z_]+\}/g, '{id}'));
  assert.equal(pyRoutes.length, 27, 'parsed python routes: ' + pyRoutes.length);
  for (const r of pyRoutes) assert.ok(routes.includes(r), 'missing route ' + r);
  for (const r of ['POST /api/settings/api-key', 'DELETE /api/settings/api-key', 'GET /api/settings/llm-models',
    'POST /api/data/import', 'GET /api/data/export', 'POST /api/auth/setup', 'GET /api/auth/status']) {
    assert.ok(routes.includes(r), 'missing new route ' + r);
  }
});

test('router: 404 / 405 / bad JSON body', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  assert.equal((await call(ctx, 'GET', '/api/nope')).status, 404);
  assert.equal((await call(ctx, 'PATCH', '/api/dashboard')).status, 405);
  assert.equal((await call(ctx, 'POST', '/api/holdings', '{bad json')).status, 422);
  assert.equal((await call(ctx, 'GET', '/api/stocks/search?limit=500')).status, 422);
});

test('dashboard degrades gracefully offline (no network)', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  const r = await call(ctx, 'GET', '/api/dashboard?force_refresh=true&use_llm=true');
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  assert.equal(r.data.holdings.length, 15);
  assert.equal(r.data.holdings[0].quote.market_status, 'CLOSE');
  assert.match(r.data.llm_notice, /Gemini API Key/);
  assert.equal(r.data.portfolio_summary.total_invested, 96500000);
  assert.equal(r.data.active_llm_model, 'gemini-3.8-flash', 'user-selected Gemini version is used as-is until the API key proves it unavailable');
});

test('settings GET/PUT never expose secrets; legacy fields ignored', async () => {
  const bridge = fakeBridge();
  const { ctx } = await seededContext({ noNetwork: true, androidBridge: bridge });
  let r = await call(ctx, 'PUT', '/api/settings', { llm_model: 'gemini-2.5-pro', new_pin: '0000', smtp_password: 'pw', gcp_project_id: 'x', auto_refresh_minutes: 7 });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.data).sort(), ['auto_refresh_minutes', 'llm_model', 'recipient_email', 'status']);
  assert.equal(r.data.auto_refresh_minutes, 0, 'invalid interval ignored like python');
  ctx.LocalBackend.lock();
  assert.equal((await call(ctx, 'POST', '/api/auth/verify', { pin: '0000' })).status, 401, 'new_pin via settings is ignored');
  assert.equal((await call(ctx, 'POST', '/api/auth/verify', { pin: '2468' })).status, 200);
  r = await call(ctx, 'GET', '/api/settings');
  assert.equal(r.data.llm_model, 'gemini-2.5-pro');
  assert.equal(r.data.gemini_api_key_configured, false);
  for (const k of ['smtp_password', 'smtp_user', 'smtp_host', 'access_pin', 'active_pin', 'api_key', 'gemini_api_key']) assert.ok(!(k in r.data), k);
  assert.equal(r.data.app_version, '1.0.0-test');
  r = await call(ctx, 'POST', '/api/settings/models', { id: 'gemini-x-test', label: 'X Test', set_active: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.active_model, 'gemini-x-test');
  assert.equal(r.data.available_models[0].id, 'gemini-x-test');
});

test('Gemini API key: missing key message, verify+save via stub, never returned, delete', async () => {
  const bridge = fakeBridge();
  const { ctx } = await seededContext({ noNetwork: true, androidBridge: bridge });
  let r = await call(ctx, 'GET', '/api/settings/llm-models');
  assert.equal(r.status, 200);
  assert.equal(r.data.gemini_api_key_configured, false);
  assert.match(r.data.message, /API Key/);

  // Failing verification -> 400 and nothing stored.
  ctx.LlmClient.verifyKey = async () => ({ ok: false, models: [], error: 'API key not valid' });
  r = await call(ctx, 'POST', '/api/settings/api-key', { api_key: FAKE_KEY });
  assert.equal(r.status, 400);
  assert.equal(ctx.LlmClient.getApiKey() || '', '');

  const models = [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', description: '' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', description: '' }];
  ctx.LlmClient.verifyKey = async (k) => ({ ok: k === FAKE_KEY, models, error: '' });
  ctx.LlmClient.listModels = async () => models;
  r = await call(ctx, 'POST', '/api/settings/api-key', { api_key: FAKE_KEY });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.gemini_api_key_configured, true);
  assert.equal(r.data.llm_model, 'gemini-2.5-flash', 'imported unknown model replaced by flash from list');
  assert.ok(!JSON.stringify(r.data).includes(FAKE_KEY));
  assert.equal(bridge.secure.krx_gemini_api_key, FAKE_KEY, 'stored through AndroidBridge.secureSet');

  for (const [m, u] of [['GET', '/api/settings'], ['GET', '/api/data/export'], ['GET', '/api/settings/llm-models'], ['GET', '/api/dashboard']]) {
    const x = await call(ctx, m, u);
    assert.ok(!JSON.stringify(x.data).includes(FAKE_KEY), 'key leaked by ' + u);
  }
  r = await call(ctx, 'GET', '/api/settings');
  assert.equal(r.data.gemini_api_key_configured, true);
  r = await call(ctx, 'GET', '/api/settings/llm-models');
  assert.equal(r.data.source, 'gemini_api');
  assert.equal(r.data.api_model_count, 2);
  assert.deepEqual(r.data.models.filter((m) => m.verified === true).map((m) => m.id).sort(), ['gemini-2.5-flash', 'gemini-2.5-pro']);
  assert.ok(!r.data.models.some((m) => m.id === 'gemini-flash-latest'), 'only models usable with this API key are listed (presets not in the key list are hidden)');
  assert.equal(r.data.effective_model, 'gemini-2.5-flash');

  // Gemini version selection: choose a preset, effective model follows; unavailable choice is auto-substituted
  r = await call(ctx, 'PUT', '/api/settings', { llm_model: 'gemini-2.5-pro' });
  assert.equal(r.status, 200);
  r = await call(ctx, 'GET', '/api/settings');
  assert.equal(r.data.llm_model, 'gemini-2.5-pro');
  assert.equal(r.data.effective_model, 'gemini-2.5-pro');
  r = await call(ctx, 'PUT', '/api/settings', { llm_model: 'gemini-3.1-pro-preview' });
  r = await call(ctx, 'GET', '/api/settings');
  assert.equal(r.data.llm_model, 'gemini-3.1-pro-preview', 'choice persisted');
  assert.notEqual(r.data.effective_model, 'gemini-3.1-pro-preview', 'not in API list -> substituted');

  // Model test route (stubbed generateText)
  ctx.LlmClient.generateText = async (model) => { ctx.LlmClient.lastModelUsed = model; return '정상'; };
  ctx.LlmClient.probeModel = async (model) => ({ ok: true, model, served: model, latency_ms: 10, status: 200, reply: '정상' });
  r = await call(ctx, 'POST', '/api/settings/llm-test', { model: 'gemini-2.5-pro' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.reply, '정상');
  assert.ok(!JSON.stringify(r.data).includes(FAKE_KEY));

  r = await call(ctx, 'DELETE', '/api/settings/api-key');
  assert.equal(r.status, 200);
  assert.equal(r.data.gemini_api_key_configured, false);
  assert.ok(!bridge.secure.krx_gemini_api_key);
});

test('report email opens the mail app via AndroidBridge.shareEmail', async () => {
  const bridge = fakeBridge();
  const { ctx } = await seededContext({ noNetwork: true, androidBridge: bridge });
  ctx.AnalystReport.generateWatchlistReport = async (item) => ({
    watchlist_id: item.id, ticker: item.ticker, name: item.name, rating: '분할 매수', overall_score: 71.5,
    one_line: '요약', html: '<html><body>report</body></html>', source: 'rule', generated_at: '2026-11-24 10:00 KST',
  });
  let r = await call(ctx, 'POST', '/api/watchlist/1/analyst-report/email', { recipient_email: 'me@example.com' });
  assert.equal(r.status, 200);
  assert.deepEqual(plain(r.data), {
    sent: true, delivery_status: 'SHARED_TO_MAIL_APP', message: '메일 앱(Gmail 등)이 열렸습니다. 보내기를 눌러 발송하세요.',
    recipient_email: 'me@example.com', subject: '[매수 타이밍 리포트] 삼성바이오로직스(207940) — 분할 매수 · 종합 71.5점',
  });
  assert.equal(bridge.shared.length, 1);
  assert.equal(bridge.shared[0].to, 'me@example.com');
  assert.match(bridge.shared[0].filename, /^buy_timing_report_207940_\d{14}\.html$/);
  assert.equal(bridge.shared[0].html, '<html><body>report</body></html>');
  r = await call(ctx, 'POST', '/api/watchlist/1/analyst-report');
  assert.equal(r.status, 200);
  assert.match(r.data.llm_notice, /Gemini API Key/);
  r = await call(ctx, 'POST', '/api/watchlist/99/analyst-report');
  assert.equal(r.status, 404);
  r = await call(ctx, 'GET', '/api/settings');
  assert.equal(r.data.alert_logs[0].alert_type, 'WATCHLIST_REPORT');
  assert.equal(r.data.alert_logs[0].delivery_status, 'SHARED_TO_MAIL_APP');
});

test('test alert is recorded in-app (no SMTP)', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  const r = await call(ctx, 'POST', '/api/settings/test-email');
  assert.equal(r.status, 200);
  assert.equal(r.data.sent, true);
  assert.equal(r.data.alert.delivery_status, 'IN_APP_TEST');
  assert.deepEqual(Object.keys(r.data).sort(), ['alert', 'message', 'sent', 'status']);
});

test('stock catalog routes', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  let r = await call(ctx, 'GET', '/api/stocks/search?q=' + encodeURIComponent('삼성전자') + '&limit=5');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.data).sort(), ['count', 'items', 'query', 'sync_status']);
  assert.ok(r.data.items.some((x) => x.ticker === '005930'));
  r = await call(ctx, 'GET', '/api/stocks/sync-status');
  assert.equal(r.status, 200);
  assert.ok('total_count' in r.data);
});

test('no forbidden words / PIN hints in shipped S4 files', () => {
  const files = [path.join(WWW, 'index.html'), path.join(JS_DIR, 'local_store.js'), path.join(JS_DIR, 'local_backend.js')];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const w of FORBIDDEN) assert.ok(!text.includes(w), `${path.basename(f)} contains forbidden word ${w}`);
    assert.ok(!text.includes('••'), `${path.basename(f)} has PIN hint dots`);
    assert.ok(!text.includes('****'), `${path.basename(f)} has PIN hint stars`);
  }
  const html = fs.readFileSync(path.join(WWW, 'index.html'), 'utf8');
  for (const w of ['Firestore', 'Cloud Run', 'SMTP', 'min-demo-project', 'Vertex', 'fetch("/api', '/static/stickers', 'sessionStorage']) {
    assert.ok(!html.includes(w), 'index.html still references ' + w);
  }
  const order = ['native_http', 'stock_catalog', 'market_service', 'principles_engine', 'llm_client', 'analyst_report', 'local_store', 'local_backend']
    .map((n) => html.indexOf(`src="js/${n}.js"`));
  assert.ok(order.every((x) => x > 0), 'all scripts included');
  assert.deepEqual(order.slice().sort((a, b) => a - b), order, 'script order');
  assert.ok(html.includes('📧 메일 앱으로 보내기'));
  assert.ok(html.includes('window.__onAndroidBack'));
});
