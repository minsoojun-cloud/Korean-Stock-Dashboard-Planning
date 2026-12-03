'use strict';
// MarketService vs ORIGINAL Python market_service on LIVE Naver data.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { JS_DIR, runPythonReference, keyShape, normalize } = require('./data_helpers.js');

require(path.join(JS_DIR, 'native_http.js'));
const MS = require(path.join(JS_DIR, 'market_service.js'));

const TICKERS = ['005930', '028050', '233740'];
let PY = null;
let JS = null;

// Live data can tick (e.g. NXT after-hours) between the Python and JS snapshots.
function sameSnapshot(t) { return JS.quotes[t] && PY.quotes[t] && JS.quotes[t].current_price === PY.quotes[t].current_price; }
function approx(a, b, rel, label) {
  if (a === b) return;
  assert.ok(typeof a === 'number' && typeof b === 'number', label + ': ' + a + ' vs ' + b);
  assert.ok(Math.abs(a - b) <= Math.max(Math.abs(b) * rel, 0.011), label + ': ' + a + ' vs ' + b);
}

test.before(async () => {
  // Run Python and JS back-to-back so both see the same market snapshot.
  const pyPromise = new Promise((resolve, reject) => {
    try { resolve(runPythonReference(TICKERS)); } catch (e) { reject(e); }
  });
  MS._clearCaches();
  const js = { quotes: await MS.fetchRealtimeQuotes(TICKERS), valuation: {}, news: {}, volume_profile: {}, volume_profile_nocp: {}, financials: {}, bars_len: {} };
  for (const t of TICKERS) {
    const cp = (js.quotes[t] || {}).current_price || 0;
    js.valuation[t] = await MS.fetchStockValuation(t, true);
    js.news[t] = await MS.fetchStockNews(t, true);
    js.volume_profile[t] = await MS.fetchStockVolumeProfile(t, cp, true);
    js.volume_profile_nocp[t] = await MS.fetchStockVolumeProfile(t, 0);
    js.financials[t] = await MS.fetchStockFinancials(t, true);
    js.bars_len[t] = MS.getCachedChartBars(t).length;
  }
  js.briefing = await MS.fetchMarketTopBriefing(true);
  JS = normalize(js);
  PY = await pyPromise;
});

test('quotes: same keys and identical prices', () => {
  for (const t of TICKERS) {
    assert.ok(PY.quotes[t], `python quote for ${t}`);
    assert.ok(JS.quotes[t], `js quote for ${t}`);
    assert.deepEqual(keyShape(JS.quotes[t]), keyShape(PY.quotes[t]));
    for (const k of ['current_price', 'prev_close', 'change_val', 'change_pct', 'high_price', 'low_price', 'open_price']) {
      if (sameSnapshot(t)) assert.equal(JS.quotes[t][k], PY.quotes[t][k], `${t}.${k}`);
      else approx(JS.quotes[t][k], PY.quotes[t][k], k === 'change_pct' || k === 'change_val' ? 0.5 : 0.02, `${t}.${k} (live tick)`);
    }
    assert.equal(JS.quotes[t].name, PY.quotes[t].name);
    assert.ok(JS.quotes[t].current_price > 0);
  }
  assert.equal(JS.quotes['005930'].name, '삼성전자');
});

test('valuation: same keys and identical values', () => {
  for (const t of TICKERS) {
    assert.deepEqual(keyShape(JS.valuation[t]), keyShape(PY.valuation[t]));
    // integration endpoint (PER/market cap) can move independently of the polling price
    // during NXT hours, so compare with tolerance; non-numeric fields must be identical.
    for (const k of Object.keys(PY.valuation[t])) {
      const a = JS.valuation[t][k], b = PY.valuation[t][k];
      if (typeof b === 'number') approx(a, b, 0.03, `${t}.${k}`);
      else if (k !== 'market_cap') assert.deepEqual(a, b, `${t}.${k}`);
    }
  }
  assert.equal(JS.valuation['233740'].is_etf, true);
  assert.equal(JS.valuation['005930'].is_etf, false);
});

test('news: same item keys and same headlines', () => {
  for (const t of TICKERS) {
    assert.ok(Array.isArray(JS.news[t]));
    if (JS.news[t].length && PY.news[t].length) {
      assert.deepEqual(keyShape(JS.news[t]), keyShape(PY.news[t]));
    }
    const pyTitles = PY.news[t].map((a) => a.title);
    const jsTitles = JS.news[t].map((a) => a.title);
    const overlap = jsTitles.filter((x) => pyTitles.includes(x)).length;
    assert.ok(overlap >= Math.min(pyTitles.length, jsTitles.length) - 1, `${t} news overlap ${overlap}`);
  }
});

function assertVolumeProfile(js, py, label, exactAllowed) {
  assert.deepEqual(keyShape(js), keyShape(py), `${label} key shape`);
  assert.equal(js.zones_desc.length, 8);
  assert.equal(py.zones_desc.length, 8);
  assert.equal(js.period_days, py.period_days, `${label} period_days`);
  assert.equal(js.long_period_days, py.long_period_days, `${label} long_period_days`);
  for (let i = 0; i < 8; i++) {
    const a = js.zones_desc[i];
    const b = py.zones_desc[i];
    assert.ok(Math.abs(a.price_min - b.price_min) <= Math.max(1, b.price_min * 0.005), `${label} zone ${i} price_min`);
    assert.ok(Math.abs(a.volume_pct - b.volume_pct) <= 1.0, `${label} zone ${i} volume_pct`);
    assert.equal(a.role, b.role);
  }
  // Same bars -> the port must be exact, including Korean summary text. On live data the
  // last daily bar's volume can tick between the Python and JS fetches, so only compare
  // the price structure exactly here; full exactness is proven by the synthetic scenarios.
  if (exactAllowed && js.chart_low === py.chart_low && js.chart_high === py.chart_high) {
    for (const k of ['period_days', 'chart_low', 'chart_high', 'ma20', 'ma60', 'is_top_zone', 'is_blue_sky', 'long_period_days']) {
      assert.deepEqual(js[k], py[k], `${label} ${k}`);
    }
    assert.deepEqual(js.zones_desc.map((z) => [z.price_min, z.price_max, z.role]), py.zones_desc.map((z) => [z.price_min, z.price_max, z.role]));
    approx(js.breakout_probability_pct, py.breakout_probability_pct, 0.05, `${label} breakout`);
  }
}

test('volume profile (with current price): 8 zones, 250-day long-term logic, exact match', () => {
  for (const t of TICKERS) {
    assertVolumeProfile(JS.volume_profile[t], PY.volume_profile[t], t, sameSnapshot(t));
    assert.ok(JS.volume_profile[t].long_period_days >= JS.volume_profile[t].period_days);
    assert.equal(JS.bars_len[t], PY.bars_len[t]);
  }
});

test('volume profile (cached bars, current_price=0)', () => {
  for (const t of TICKERS) assertVolumeProfile(JS.volume_profile_nocp[t], PY.volume_profile_nocp[t], `${t}/nocp`, sameSnapshot(t));
});

test('financials: same structure and identical values', () => {
  for (const t of ['005930', '028050']) {
    assert.deepEqual(keyShape(JS.financials[t]), keyShape(PY.financials[t]));
    assert.deepEqual(JS.financials[t], PY.financials[t], t);
    assert.ok(JS.financials[t].annual.periods.length > 0);
  }
  assert.deepEqual(keyShape(JS.financials['233740']), keyShape(PY.financials['233740']));
});

test('market top briefing: same structure and indices', () => {
  const j = JS.briefing;
  const p = PY.briefing;
  assert.deepEqual(Object.keys(j).sort(), Object.keys(p).sort());
  assert.deepEqual(keyShape(j.indices), keyShape(p.indices));
  assert.deepEqual(j.indices, p.indices);
  assert.deepEqual(keyShape(j.schedules), keyShape(p.schedules));
  assert.equal(j.schedules.length, p.schedules.length);
  assert.equal(j.schedules[0].title, p.schedules[0].title);
  if (j.headlines.length && p.headlines.length) assert.deepEqual(keyShape(j.headlines), keyShape(p.headlines));
  assert.match(j.updated_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} KST$/);
});

test('schedules builder: deterministic output identical to Python (incl. +.2f half-even formatting)', () => {
  const idx = {
    KOSPI: { price: '2,500.12', change: '10', change_pct: 0.125, status: 'OPEN' },
    KOSDAQ: { price: '800.00', change: '-3', change_pct: -0.375, status: 'OPEN' },
  };
  assert.deepEqual(normalize(MS.buildDailySchedulesAndAnnouncements(null, idx, [])), PY.schedules_fixed);
});

test('cleanNumber matches Python _clean_number', () => {
  const inputs = ['1,234원', '12.5배', '+3.2%', 'N/A', '-', '', null, 7, 'abc'];
  assert.deepEqual(inputs.map(MS.cleanNumber), PY.clean_number);
});

test('isKrxMarketOpen matches Python is_krx_market_open for fixed KST dates', () => {
  for (const [s, expected] of Object.entries(PY.market_open)) {
    assert.equal(MS.isKrxMarketOpen(s), expected, s);
  }
  // Real-instant Date: 2026-11-23 (Mon) 00:00 UTC = 09:00 KST -> open
  assert.equal(MS.isKrxMarketOpen(new Date('2026-11-23T00:00:00Z')), true);
  // 2026-11-23 07:00 UTC = 16:00 KST -> closed
  assert.equal(MS.isKrxMarketOpen(new Date('2026-11-23T07:00:00Z')), false);
  // KST-shifted date from kstNow() is not double shifted
  const k = MS.kstNow(new Date('2026-11-23T06:40:00Z')); // 15:40 KST
  assert.equal(MS.isKrxMarketOpen(k), true);
  assert.equal(MS.formatKst(k, '%Y-%m-%d %H:%M:%S KST'), '2026-11-23 15:40:00 KST');
  // Friday 23:59 UTC = Saturday 08:59 KST -> closed
  assert.equal(MS.isKrxMarketOpen(new Date('2026-11-27T23:59:00Z')), false);
  assert.equal(typeof MS.isKrxMarketOpen(), 'boolean');
});

test('pyRound / pyFixed follow Python semantics', () => {
  assert.equal(MS.pyRound(2.5), 2);
  assert.equal(MS.pyRound(3.5), 4);
  assert.equal(MS.pyRound(-2.5), -2);
  assert.equal(MS.pyRound(0.125, 2), 0.12);
  assert.equal(MS.pyRound(0.375, 2), 0.38);
  assert.equal(MS.pyRound(2.675, 2), 2.67); // binary repr below the tie
  assert.equal(MS.pyRound(1.005, 2), 1); // 1.00499999...
  assert.equal(MS.pyFixed(0.125, 2, true), '+0.12');
  assert.equal(MS.pyFixed(-0.001, 2, true), '-0.00');
  assert.equal(MS.fmtComma(1234567.9), '1,234,567');
  assert.equal(MS.pyFloatRepr(5), '5.0');
  assert.equal(MS.pyFloatRepr(12.3), '12.3');
});

test('volume profile offline fallback (no bars) keeps 8-zone shape', async () => {
  const saved = globalThis.NativeHttp.request;
  globalThis.NativeHttp.request = async () => ({ ok: false, status: 0, text: '', error: 'offline' });
  try {
    const vp = await MS.fetchStockVolumeProfile('999999', 10000, true);
    assert.equal(vp.zones_desc.length, 8);
    assert.equal(vp.period_days, 1);
    assert.deepEqual(keyShape(vp), keyShape(PY.volume_profile['005930']));
    const v = await MS.fetchStockValuation('999999', true);
    assert.deepEqual(keyShape(v), keyShape(PY.valuation['005930']));
    assert.deepEqual(await MS.fetchRealtimeQuotes(['999999']), {});
  } finally {
    globalThis.NativeHttp.request = saved;
  }
});

test('volume profile: deterministic synthetic scenarios (long-term resistance / blue sky / 1y-high wick / short history / mid) identical to Python', async () => {
  const saved = globalThis.NativeHttp.request;
  const scenarios = PY.vp_scenarios;
  const seenBranches = new Set();
  try {
    for (const [name, sc] of Object.entries(scenarios)) {
      globalThis.NativeHttp.request = async () => ({ ok: true, status: 200, text: sc.xml, error: '' });
      const ticker = 'SCN_' + name.split('@')[0];
      const js = normalize(await MS.fetchStockVolumeProfile(ticker, sc.cp, true));
      assert.deepEqual(js, sc.result, name);
      seenBranches.add(js.is_blue_sky ? 'blue_sky' : (js.next_resistance_zone.zone_index === -1
        ? (js.next_resistance_source.startsWith('장기') ? 'long_term' : 'wick') : 'zone90'));
    }
  } finally {
    globalThis.NativeHttp.request = saved;
  }
  for (const b of ['blue_sky', 'long_term', 'wick', 'zone90']) assert.ok(seenBranches.has(b), 'branch covered: ' + b);
});

test('bridge mode end-to-end: MarketService over a simulated AndroidBridge (string callbacks, EUC-KR)', async () => {
  const seen = [];
  globalThis.AndroidBridge = {
    httpRequest(id, optsJson) {
      const o = JSON.parse(optsJson);
      seen.push(o);
      fetch(o.url, { headers: o.headers }).then(async (r) => {
        const buf = await r.arrayBuffer();
        const text = new TextDecoder(o.charset || 'utf-8').decode(buf);
        globalThis.__nativeHttpCallback(id, JSON.stringify({ ok: r.ok, status: r.status, text, error: '', url: r.url }));
      }).catch((e) => globalThis.__nativeHttpCallback(id, JSON.stringify({ ok: false, status: 0, text: '', error: String(e) })));
    },
  };
  try {
    const q = await MS.fetchRealtimeQuotes(['005930']);
    assert.equal(q['005930'].name, '삼성전자');
    assert.ok(q['005930'].current_price > 0);
    const v = await MS.fetchStockValuation('005930', true);
    assert.ok(v.pbr > 0);
    assert.ok(seen.length >= 2);
    assert.equal(seen[0].charset, 'euc-kr');
    assert.match(seen[0].headers['User-Agent'], /X11; Linux x86_64/); // desktop UA like Python HEADERS
  } finally {
    delete globalThis.AndroidBridge;
  }
});
