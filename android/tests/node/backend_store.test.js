'use strict';
// LocalStore + auth + import/export tests (offline).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createContext, readExport, call, seededContext, MemoryStorage } = require('./backend_harness');

const plain = (o) => JSON.parse(JSON.stringify(o));

test('state defaults: storage key, auto_refresh 0, id counters', () => {
  const { ctx, storage } = createContext({ noNetwork: true });
  const st = ctx.LocalStore.state();
  assert.equal(ctx.LocalStore.STATE_KEY, 'krx_dashboard_state_v1');
  assert.equal(st.settings.auto_refresh_minutes, 0);
  assert.deepEqual(plain(st.next_ids), { holding: 1, watchlist: 1, journal: 1, alert: 1 });
  for (const k of ['llm_model', 'recipient_email', 'email_alerts_enabled', 'rapid_swing_threshold_pct', 'market_shock_threshold_pct',
    'watchlist_buy_alert_score', 'default_stop_loss_pct', 'default_trailing_stop_pct', 'alert_cooldown_minutes', 'available_models']) {
    assert.ok(k in st.settings, 'settings.' + k);
  }
  ctx.LocalStore.commit();
  const raw = JSON.parse(storage.getItem('krx_dashboard_state_v1'));
  assert.deepEqual(Object.keys(raw).sort(), ['alert_logs', 'holdings', 'next_ids', 'settings', 'trade_journal', 'updated_at', 'watchlist']);
});

test('sha256 pure-JS fallback matches crypto.subtle', async () => {
  const { ctx } = createContext({ noNetwork: true });
  for (const s of ['', 'abc', 'salt1234', '한국어 PIN 테스트', 'x'.repeat(200)]) {
    const a = await ctx.LocalStore.util.sha256Hex(s);
    const b = ctx.LocalStore.util._sha256Sync(s);
    assert.equal(a, b, s);
  }
  assert.equal(ctx.LocalStore.util._sha256Sync('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('pyRound mirrors Python round()', () => {
  const { ctx } = createContext({ noNetwork: true });
  const r = ctx.LocalStore.util.pyRound;
  assert.equal(r(500000.5, 0), 500000);
  assert.equal(r(500001.5, 0), 500002);
  assert.equal(r(-2.5, 0), -2);
  assert.equal(r(1.005, 2), 1);   // binary 1.00499999...
  assert.equal(r(12.345678, 2), 12.35);
});

test('PIN: first launch setup, hashed storage, verify, wrong PIN, lockout, change', async () => {
  const storage = new MemoryStorage();
  const { ctx } = createContext({ storage, noNetwork: true });
  let r = await call(ctx, 'GET', '/api/auth/status');
  assert.equal(r.data.pin_configured, false);
  r = await call(ctx, 'GET', '/api/dashboard');
  assert.equal(r.status, 401, 'protected before auth');
  r = await call(ctx, 'POST', '/api/auth/verify', { pin: '1234' });
  assert.equal(r.status, 409, 'no default PIN exists');
  r = await call(ctx, 'POST', '/api/auth/setup', { pin: '12' });
  assert.equal(r.status, 400);
  r = await call(ctx, 'POST', '/api/auth/setup', { pin: '9081' });
  assert.equal(r.status, 200);
  assert.deepEqual(plain(r.data), { status: 'pin_configured' });
  r = await call(ctx, 'POST', '/api/auth/setup', { pin: '1111' });
  assert.equal(r.status, 409, 'setup only once');

  // Stored as salted SHA-256, never plain.
  const dump = JSON.stringify(Object.fromEntries(Array.from({ length: storage.length }, (_, i) => [storage.key(i), storage.getItem(storage.key(i))])));
  assert.ok(!dump.includes('9081'), 'plain PIN must not be stored');
  assert.match(storage.getItem('krx_secure_pin_hash'), /^sha256\$[0-9a-f]{32}\$[0-9a-f]{64}$/);

  // Simulate app restart: new JS context, same storage -> locked.
  const { ctx: ctx2 } = createContext({ storage, noNetwork: true });
  assert.equal((await call(ctx2, 'GET', '/api/settings')).status, 401);
  r = await call(ctx2, 'POST', '/api/auth/verify', { pin: '0000' });
  assert.equal(r.status, 401);
  assert.equal(r.data.detail, 'PIN 번호가 일치하지 않습니다.');
  r = await call(ctx2, 'POST', '/api/auth/verify', { pin: ' 9081 ' });
  assert.equal(r.status, 200);
  assert.deepEqual(plain(r.data), { status: 'authenticated' });
  r = await call(ctx2, 'GET', '/api/settings');
  assert.equal(r.status, 200);
  assert.equal(r.data.pin_configured, true);
  assert.ok(!JSON.stringify(r.data).includes('9081'));

  // Change PIN requires the current PIN; response never contains the PIN.
  r = await call(ctx2, 'PUT', '/api/settings/pin', { current_pin: '1111', new_pin: '5555' });
  assert.equal(r.status, 400);
  r = await call(ctx2, 'PUT', '/api/settings/pin', { current_pin: '9081', new_pin: '55' });
  assert.equal(r.status, 422);
  r = await call(ctx2, 'PUT', '/api/settings/pin', { current_pin: '9081', new_pin: '246813' });
  assert.equal(r.status, 200);
  assert.deepEqual(plain(r.data), { status: 'pin_updated' });
  ctx2.LocalBackend.lock();
  assert.equal((await call(ctx2, 'POST', '/api/auth/verify', { pin: '9081' })).status, 401);
  assert.equal((await call(ctx2, 'POST', '/api/auth/verify', { pin: '246813' })).status, 200);

  // Brute-force lockout after 5 failures.
  const { ctx: ctx3 } = createContext({ storage, noNetwork: true });
  for (let i = 0; i < 5; i++) await call(ctx3, 'POST', '/api/auth/verify', { pin: '0000' });
  r = await call(ctx3, 'POST', '/api/auth/verify', { pin: '246813' });
  assert.equal(r.status, 429);
});

test('PIN hash uses AndroidBridge.secureSet when available', async () => {
  const secure = {};
  const bridge = {
    secureGet: (k) => (k in secure ? secure[k] : ''),
    secureSet: (k, v) => { secure[k] = v; return 'ok'; },
    secureRemove: (k) => { delete secure[k]; },
  };
  const storage = new MemoryStorage();
  const { ctx } = createContext({ storage, androidBridge: bridge, noNetwork: true });
  assert.equal((await call(ctx, 'POST', '/api/auth/setup', { pin: '7777' })).status, 200);
  assert.match(secure.pin_hash, /^sha256\$/);
  assert.equal(storage.getItem('krx_secure_pin_hash'), null);
  assert.equal(storage.getItem('krx_pin_hash'), null);
});

test('import real export file (replace) and export round trip', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  const st = ctx.LocalStore.state();
  const src = JSON.parse(readExport());
  assert.equal(st.holdings.length, src.holdings.length);
  assert.equal(st.watchlist.length, src.watchlist.length);
  assert.equal(st.trade_journal.length, src.trade_journal.length);
  assert.equal(st.settings.llm_model, src.settings.llm_model);
  assert.equal(st.settings.recipient_email, src.settings.recipient_email);
  assert.deepEqual(plain(st.next_ids), { holding: 16, watchlist: 3, journal: 11, alert: 1 });
  // Every original column value is preserved.
  for (const h of src.holdings) {
    const mine = st.holdings.find((x) => x.id === h.id);
    for (const k of Object.keys(h)) assert.deepEqual(mine[k], h[k], `holding ${h.id}.${k}`);
  }
  for (const j of src.trade_journal) {
    const mine = st.trade_journal.find((x) => x.id === j.id);
    for (const k of Object.keys(j)) assert.deepEqual(mine[k], j[k], `journal ${j.id}.${k}`);
  }

  const ex = await call(ctx, 'GET', '/api/data/export');
  assert.equal(ex.status, 200);
  assert.equal(ex.data.format, 'krx-stock-dashboard-export');
  assert.equal(ex.data.version, 1);
  const exportedText = JSON.stringify(ex.data);
  assert.ok(!/pin_hash|api_key|2468/.test(exportedText), 'no secrets in export');

  // Round trip into a fresh device.
  const fresh = createContext({ noNetwork: true });
  await call(fresh.ctx, 'POST', '/api/auth/setup', { pin: '1357' });
  const imp = await call(fresh.ctx, 'POST', '/api/data/import', { json: exportedText, mode: 'replace' });
  assert.equal(imp.status, 200);
  const ex2 = await call(fresh.ctx, 'GET', '/api/data/export');
  for (const k of ['settings', 'holdings', 'watchlist', 'trade_journal']) {
    assert.deepEqual(plain(ex2.data[k]), plain(ex.data[k]), k);
  }
});

test('import merge by ticker keeps local ids and adds new rows', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  // Local-only holding + watchlist that must survive the merge.
  let r = await call(ctx, 'POST', '/api/holdings', { ticker: '000270', name: '기아', buy_price: 100000, quantity: 1 });
  assert.equal(r.status, 200);
  const localId = r.data.id;
  const src = JSON.parse(readExport());
  src.holdings[0].memo = '병합으로 갱신된 메모';
  src.holdings.push({ ...src.holdings[1], id: 99, ticker: '017670', name: 'SK텔레콤', sort_order: 99 });
  src.trade_journal.push({ ...src.trade_journal[0], id: 50, holding_id: 99, ticker: '017670', name: 'SK텔레콤' });
  src.watchlist.push({ id: 7, ticker: '010950', name: 'S-Oil', market: 'KOSPI', target_buy_price: 80000, watch_reason: '', last_buy_score: 50 });
  r = await call(ctx, 'POST', '/api/data/import', { json: src, mode: 'merge' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.mode, 'merge');
  const st = ctx.LocalStore.state();
  assert.ok(st.holdings.find((h) => h.id === localId), 'local holding kept');
  const samsung = st.holdings.find((h) => h.ticker === '005930');
  assert.equal(samsung.id, 2);
  assert.equal(samsung.memo, '병합으로 갱신된 메모');
  const kakao = st.holdings.find((h) => h.ticker === '017670');
  assert.ok(kakao && kakao.id !== 99 && kakao.id > localId, 'new holding gets a new local id');
  assert.ok(st.trade_journal.some((j) => j.holding_id === kakao.id), 'journal remapped');
  assert.equal(st.holdings.length, 17);
  assert.equal(st.watchlist.length, 3);
  // Re-merging the same file is idempotent for counts.
  r = await call(ctx, 'POST', '/api/data/import', { json: src, mode: 'merge' });
  assert.equal(ctx.LocalStore.state().holdings.length, 17);
  assert.equal(ctx.LocalStore.state().watchlist.length, 3);
});

test('import rejects wrong format', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  let r = await call(ctx, 'POST', '/api/data/import', { json: '{"format":"other","version":1}', mode: 'replace' });
  assert.equal(r.status, 400);
  r = await call(ctx, 'POST', '/api/data/import', { json: 'not json', mode: 'replace' });
  assert.equal(r.status, 400);
  r = await call(ctx, 'POST', '/api/data/import', { json: readExport(), mode: 'append' });
  assert.equal(r.status, 422);
  assert.equal(ctx.LocalStore.state().holdings.length, 15, 'state untouched');
});
