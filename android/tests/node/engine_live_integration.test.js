'use strict';
// Live integration: S2's real MarketService (Naver via NativeHttp fetch fallback) feeds our JS engine,
// and the ORIGINAL Python engine is run on exactly the same captured inputs; outputs must be identical.
// Skips automatically when market_service.js / network / the Python venv are unavailable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { JS_DIR, norm, load, mockLlm, MemoryStorage } = require('./engine_helpers.js');

const WEBAPP_DIR = '/usr/local/google/home/minsoojun/work/stock_management_dashboard_kr';
const PY = path.join(WEBAPP_DIR, '.venv', 'bin', 'python');

test('live Naver data: JS engine == Python engine on identical inputs (report HTML, holding eval, watch timing, price strategy)', { timeout: 180000 }, async (t) => {
  if (!fs.existsSync(path.join(JS_DIR, 'market_service.js')) || !fs.existsSync(PY)) {
    t.skip('market_service.js or python venv missing');
    return;
  }
  globalThis.localStorage = globalThis.localStorage || new MemoryStorage();
  load('native_http.js');
  const MS = load('market_service.js');
  const PE = load('principles_engine.js');
  const AR = load('analyst_report.js');

  const cases = [
    { ticker: '005930', name: '삼성전자', market: 'KOSPI' },
    { ticker: '069500', name: 'KODEX 200', market: 'ETF' },
  ];
  for (const s of cases) {
    let quotes;
    try {
      quotes = await MS.fetchRealtimeQuotes([s.ticker]);
    } catch (e) {
      t.skip('network unavailable: ' + e.message);
      return;
    }
    if (!quotes || !quotes[s.ticker]) {
      t.skip('no live quote');
      return;
    }
    const quote = quotes[s.ticker];
    const cur = Number(quote.current_price || 0);
    const briefing = await MS.fetchMarketTopBriefing(false);
    const [valuation, news, vp, fin] = await Promise.all([
      MS.fetchStockValuation(s.ticker, false), MS.fetchStockNews(s.ticker, false),
      MS.fetchStockVolumeProfile(s.ticker, cur, false), MS.fetchStockFinancials(s.ticker, false),
    ]);
    const bars = await MS.getCachedChartBars(s.ticker);
    const item = { id: 900 + cases.indexOf(s), ticker: s.ticker, name: s.name, market: s.market, target_buy_price: Math.round(cur * 0.95), watch_reason: '실적 회복' };
    const holding = { ticker: s.ticker, name: s.name, buy_price: Math.round(cur * 1.04), quantity: 7, stop_loss_price: 0.0, stop_loss_pct: -10.0, trailing_stop_pct: -5.0, peak_price: Math.round(cur * 1.1), buy_reason: '배당' };
    const nowMs = Date.UTC(2026, 10, 24, 8, 41, 0);

    // JS side (stubbed MarketService replays the captured inputs; LLM unavailable)
    globalThis.MarketService = {
      async fetchRealtimeQuotes() { return quotes; }, async fetchMarketTopBriefing() { return briefing; },
      async fetchStockValuation() { return valuation; }, async fetchStockNews() { return news; },
      async fetchStockVolumeProfile() { return vp; }, async fetchStockFinancials() { return fin; },
      getCachedChartBars() { return bars; },
    };
    globalThis.LlmClient = mockLlm('raise', null, 'RuntimeError');
    AR._deps.now = () => new Date(nowMs);
    const report = await AR.generateWatchlistReport(item, 3, 'gemini-2.5-flash', true);
    const outlook = PE.analyzeStockNewsOutlookSync(s.ticker, s.name, quote.change_pct ?? 0.0, news, 'gemini-2.5-flash');
    const holdingEval = PE.evaluateHoldingPrinciples({
      buyPrice: holding.buy_price, quantity: holding.quantity, stopLossPrice: holding.stop_loss_price, stopLossPct: holding.stop_loss_pct,
      trailingStopPct: holding.trailing_stop_pct, peakPrice: holding.peak_price, currentPrice: quote.current_price || holding.buy_price,
      valuation, outlook, stockName: s.name, buyReason: holding.buy_reason, memo: '', ticker: s.ticker, market: s.market,
    });
    const watch = PE.evaluateWatchlistBuyTiming(item.target_buy_price, quote, valuation, outlook);
    const strategy = await PE.buildPriceStrategy({ holding, quote, valuation, news, volumeProfile: vp, marketIndices: (briefing || {}).indices || {}, llmModel: 'gemini-2.5-flash' });

    // Python side on the same inputs
    const pyOut = JSON.parse(execFileSync(PY, [path.join(__dirname, 'engine_py_bridge.py')], {
      cwd: WEBAPP_DIR, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
      input: JSON.stringify({ item, holdings_count: 3, quotes, briefing, valuation, news, volume_profile: vp, financials: fin, bars, holding, now_utc_ms: nowMs }),
    }));
    assert.deepStrictEqual(norm(outlook), norm(pyOut.outlook), `${s.ticker} outlook`);
    assert.deepStrictEqual(norm(holdingEval), norm(pyOut.holding_eval), `${s.ticker} holding eval`);
    assert.deepStrictEqual(norm(watch), norm(pyOut.watch), `${s.ticker} watch timing`);
    assert.deepStrictEqual(norm(strategy), norm(pyOut.strategy), `${s.ticker} price strategy`);
    assert.equal(report.html, pyOut.report.html, `${s.ticker} report html`);
    assert.deepStrictEqual(norm(report), norm(pyOut.report), `${s.ticker} report`);
  }
  delete globalThis.MarketService;
  delete globalThis.LlmClient;
  AR._deps.now = null;
});
