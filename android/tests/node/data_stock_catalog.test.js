'use strict';
// StockCatalog: seed fallback, name/chosung search, monthly sync via LIVE Naver, sync status.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { JS_DIR, MemoryStorage } = require('./data_helpers.js');

globalThis.localStorage = new MemoryStorage();
require(path.join(JS_DIR, 'native_http.js'));
const SEED = require(path.join(JS_DIR, 'stock_catalog_seed.js'));
const SC = require(path.join(JS_DIR, 'stock_catalog.js'));

test('seed file: >= 4000 rows with contract keys', () => {
  assert.ok(Array.isArray(globalThis.KRX_STOCK_SEED));
  assert.equal(globalThis.KRX_STOCK_SEED, SEED);
  assert.ok(SEED.length >= 4000, `seed rows ${SEED.length}`);
  for (const r of SEED.slice(0, 50)) {
    assert.deepEqual(Object.keys(r).sort(), ['close_price', 'market', 'market_cap_str', 'name', 'ticker']);
  }
  const markets = new Set(SEED.map((r) => r.market));
  assert.deepEqual([...markets].sort(), ['ETF', 'KOSDAQ', 'KOSPI']);
  assert.match(globalThis.KRX_STOCK_SEED_MONTH, /^\d{4}-\d{2}$/);
});

test('getChosung matches Python get_chosung', () => {
  assert.equal(SC.getChosung('삼성전자'), 'ㅅㅅㅈㅈ');
  assert.equal(SC.getChosung('KODEX 코스닥150레버리지'), 'KODEX ㅋㅅㄷ150ㄹㅂㄹㅈ');
  assert.equal(SC.getChosung('sk하이닉스'), 'SKㅎㅇㄴㅅ');
});

test('searchStocks (seed fallback, empty localStorage): 삼성 and ㅅㅅㅈㅈ return 삼성전자', () => {
  globalThis.localStorage.clear();
  SC._resetMemory();
  const r1 = SC.searchStocks('삼성');
  assert.ok(r1.length > 0 && r1.length <= 25);
  assert.ok(r1.some((x) => x.ticker === '005930' && x.name === '삼성전자'));
  assert.deepEqual(Object.keys(r1[0]).sort(), ['chosung', 'close_price', 'market', 'market_cap_str', 'name', 'synced_month', 'ticker']);
  const r2 = SC.searchStocks('ㅅㅅㅈㅈ');
  assert.equal(r2[0].name, '삼성전자');
  const r3 = SC.searchStocks('005930');
  assert.equal(r3[0].name, '삼성전자'); // exact match first
  const r4 = SC.searchStocks('kodex', 5, 'ETF');
  assert.equal(r4.length, 5);
  assert.ok(r4.every((x) => x.market === 'ETF'));
  assert.equal(SC.searchStocks('', 3).length, 3);
  assert.ok(SC.searchStocks('삼성', 25, 'KOSDAQ').every((x) => x.market === 'KOSDAQ'));
});

test('getCatalogSyncStatus without any sync reports bundled seed meta', () => {
  globalThis.localStorage.clear();
  SC._resetMemory();
  const s = SC.getCatalogSyncStatus();
  assert.deepEqual(Object.keys(s).sort(), ['etf_count', 'kosdaq_count', 'kospi_count', 'next_auto_sync', 'synced_at', 'synced_month', 'total_count', 'trigger_type']);
  assert.equal(s.trigger_type, 'BUNDLED_SEED');
  assert.equal(s.total_count, SEED.length);
  assert.match(s.next_auto_sync, /^\d{4}-\d{2}-01 07:00 KST \(월초 자동 갱신\)$/);
});

test('syncKrxCatalog (LIVE Naver) persists to localStorage key krx_stock_catalog_v1; ensureMonthly uses it', async () => {
  globalThis.localStorage.clear();
  SC._resetMemory();
  const meta = await SC.syncKrxCatalog('MANUAL_ADMIN');
  assert.equal(meta.error, undefined, 'sync should succeed online');
  assert.deepEqual(Object.keys(meta).sort(), ['etf_count', 'kosdaq_count', 'kospi_count', 'next_auto_sync', 'synced_at', 'synced_month', 'total_count', 'trigger_type']);
  assert.equal(meta.trigger_type, 'MANUAL_ADMIN');
  assert.ok(meta.total_count >= 3500, `total ${meta.total_count}`);
  assert.ok(meta.kospi_count >= 700 && meta.kosdaq_count >= 1200 && meta.etf_count >= 500, JSON.stringify(meta));
  assert.match(meta.synced_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} KST$/);

  const raw = globalThis.localStorage.getItem('krx_stock_catalog_v1');
  assert.ok(raw && raw.length > 100000);
  const stored = JSON.parse(raw);
  assert.equal(stored.last_log.synced_month, meta.synced_month);
  assert.ok(stored.stocks.length >= meta.total_count);

  // ETF from etfItemList gets ETF label; Samsung is KOSPI
  const sam = SC.searchStocks('삼성전자')[0];
  assert.equal(sam.ticker, '005930');
  assert.equal(sam.market, 'KOSPI');
  assert.ok(sam.close_price > 0);
  assert.equal(SC.searchStocks('233740')[0].market, 'ETF');
  assert.equal(SC.searchStocks('ㅅㅅㅈㅈ')[0].name, '삼성전자');

  // ensureMonthlyCatalogSync: same month -> no new network sync, loads from storage
  SC._resetMemory();
  const saved = globalThis.NativeHttp.request;
  let netCalls = 0;
  globalThis.NativeHttp.request = async (o) => { netCalls++; return saved(o); };
  try {
    const m2 = await SC.ensureMonthlyCatalogSync();
    assert.equal(netCalls, 0);
    assert.equal(m2.trigger_type, 'MANUAL_ADMIN');
    assert.equal(m2.total_count, meta.total_count);
    assert.deepEqual(SC.getCatalogSyncStatus(), m2);
  } finally {
    globalThis.NativeHttp.request = saved;
  }
});

test('ensureMonthlyCatalogSync: stale month triggers MONTHLY_AUTO_REFRESH; offline keeps catalog', async () => {
  const stored = JSON.parse(globalThis.localStorage.getItem('krx_stock_catalog_v1'));
  stored.last_log.synced_month = '2000-01';
  globalThis.localStorage.setItem('krx_stock_catalog_v1', JSON.stringify(stored));
  SC._resetMemory();
  const saved = globalThis.NativeHttp.request;
  globalThis.NativeHttp.request = async () => ({ ok: false, status: 0, text: '', error: 'offline' });
  try {
    const m = await SC.ensureMonthlyCatalogSync();
    assert.equal(m.trigger_type, 'MONTHLY_AUTO_REFRESH');
    assert.equal(m.error, 'NETWORK_UNAVAILABLE');
    assert.equal(SC.searchStocks('ㅅㅅㅈㅈ')[0].name, '삼성전자'); // catalog still usable
    // Storage untouched -> still stale, will retry next time
    assert.equal(JSON.parse(globalThis.localStorage.getItem('krx_stock_catalog_v1')).last_log.synced_month, '2000-01');
  } finally {
    globalThis.NativeHttp.request = saved;
  }
});
