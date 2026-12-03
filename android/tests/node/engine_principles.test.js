'use strict';
// PrinciplesEngine (principles_engine.js) vs. original Python principles_engine.py — exact output parity.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixtures, norm, load, mockLlm } = require('./engine_helpers.js');

const PE = load('principles_engine.js');
const C = fixtures().cases;

function eqAll(name, cases, fn) {
  let n = 0;
  for (const c of cases) {
    const got = fn(c);
    assert.deepStrictEqual(norm(got), norm(c.out), `${name} case #${n} mismatch: ${JSON.stringify(c.args || c.kwargs).slice(0, 300)}`);
    n++;
  }
  return n;
}

test('python-format helpers (round-half-even, repr, grouping)', () => {
  const P = PE._py;
  assert.equal(P.fmtFixed(0.125, 2), '0.12');
  assert.equal(P.fmtFixed(0.375, 2), '0.38');
  assert.equal(P.fmtFixed(2.675, 2), '2.67'); // binary value below the tie
  assert.equal(P.fmtFixed(-0.04, 1), '-0.0');
  assert.equal(P.fmt(1234567.5, 0, true), '1,234,568');
  assert.equal(P.fmt(1234566.5, 0, true), '1,234,566');
  assert.equal(P.fmt(3.14159, 2, false, true), '+3.14');
  assert.equal(P.pyRound(2.5), 2);
  assert.equal(P.pyRound(3.5), 4);
  assert.equal(P.pyRound(-2.5), -2);
  assert.equal(P.pyRoundN(1.005, 2), 1.0);
  assert.equal(P.pyReprFloat(62), '62.0');
  assert.equal(P.pyReprFloat(1e16), '1e+16');
  assert.equal(P.pyReprFloat(0.00001), '1e-05');
  assert.equal(P.pyReprFloat(0.0001), '0.0001');
  assert.equal(P.pyStr(null), 'None');
  assert.equal(P.fmtPlusF(1), '+1.0');
  assert.equal(P.fmtPlusF(-0.5), '-0.5');
});

test('constants identical to Python', () => {
  const k = C.constants;
  assert.deepStrictEqual(norm(PE.BULLISH_KEYWORDS), norm(k.BULLISH_KEYWORDS));
  assert.deepStrictEqual(norm(PE.BEARISH_KEYWORDS), norm(k.BEARISH_KEYWORDS));
  assert.deepStrictEqual(norm(PE.GLOBAL_PEER_PBR_CATALOG), norm(k.GLOBAL_PEER_PBR_CATALOG));
});

test('computeOutlookGradient / computeBuyTimingBgGradient', () => {
  const n1 = eqAll('outlook_gradient', C.outlook_gradient, (c) => PE.computeOutlookGradient(...c.args));
  const n2 = eqAll('buy_gradient', C.buy_gradient, (c) => PE.computeBuyTimingBgGradient(...c.args));
  assert.ok(n1 >= 48 && n2 >= 160);
});

test('analyzeStockNewsOutlook rule-based (real Naver news + synthetic keyword news)', async () => {
  let n = 0;
  for (const c of C.outlook_rule) {
    const [t, name, chg, news, model] = c.args;
    const gotSync = PE.analyzeStockNewsOutlookSync(t, name, chg, news, model);
    const gotAsync = await PE.analyzeStockNewsOutlook(t, name, chg, news, model, false);
    assert.deepStrictEqual(norm(gotSync), norm(c.out), `outlook_rule #${n}`);
    assert.deepStrictEqual(norm(gotAsync), norm(c.out), `outlook_rule async #${n}`);
    n++;
  }
  assert.ok(n >= 60);
});

test('analyzeStockNewsOutlook with LLM summary (mocked LlmClient replaying Python fake responses)', async () => {
  for (const c of C.outlook_llm) {
    PE.clearLlmCache();
    globalThis.LlmClient = mockLlm('text', c.llm_text);
    const got = await PE.analyzeStockNewsOutlook(...c.args, true);
    assert.deepStrictEqual(norm(got), norm(c.out));
    // second call served from cache, must be identical and not call the LLM again
    const calls = globalThis.LlmClient.calls.length;
    const again = await PE.analyzeStockNewsOutlook(...c.args, true);
    assert.deepStrictEqual(norm(again), norm(c.out));
    if (c.llm_text.trim()) assert.equal(globalThis.LlmClient.calls.length, calls);
  }
  delete globalThis.LlmClient;
  PE.clearLlmCache();
});

test('getGlobalPeerPbrReference (catalog + every keyword branch)', () => {
  const n = eqAll('peer_pbr', C.peer_pbr, (c) => PE.getGlobalPeerPbrReference(c.args));
  assert.ok(n >= 180);
});

test('evaluateHoldingPrinciples grid: stop-loss, straddling stages, trailing stop, value trap, ETF, winner', () => {
  const codes = new Set();
  const stages = new Set();
  const n = eqAll('holdings', C.holdings, (c) => {
    const k = c.kwargs;
    const out = PE.evaluateHoldingPrinciples({
      buyPrice: k.buy_price, quantity: k.quantity, stopLossPrice: k.stop_loss_price, stopLossPct: k.stop_loss_pct,
      trailingStopPct: k.trailing_stop_pct, peakPrice: k.peak_price, currentPrice: k.current_price,
      valuation: k.valuation, outlook: k.outlook, stockName: k.stock_name, buyReason: k.buy_reason,
      memo: k.memo, ticker: k.ticker, market: k.market,
    });
    codes.add(out.signal.code);
    stages.add(JSON.stringify(out.timing_spectrum.active_stages));
    return out;
  });
  assert.equal(n, C.holdings.length);
  for (const code of ['STOP_LOSS_TRIGGER', 'STOP_LOSS_WARNING', 'TRAILING_STOP_PROFIT', 'VALUE_TRAP_CAUTION', 'TREND_HOLD_WINNER', 'NORMAL_HOLD']) {
    assert.ok(codes.has(code), `signal ${code} covered`);
  }
  for (const st of ['[0,1]', '[0]', '[1,2]', '[1]', '[3,4]', '[4]', '[2,3]', '[3]', '[2]']) {
    assert.ok(stages.has(st), `stage ${st} covered`);
  }
  // snake_case kwargs are accepted too
  const k = C.holdings[0].kwargs;
  assert.deepStrictEqual(norm(PE.evaluateHoldingPrinciples(k)), norm(C.holdings[0].out));
});

test('evaluateWatchlistBuyTiming grid', () => {
  const n = eqAll('watchlist', C.watchlist, (c) => PE.evaluateWatchlistBuyTiming(...c.args));
  assert.ok(n >= 2000);
});

test('computePortfolioCompliance', () => {
  eqAll('compliance', C.compliance, (c) => PE.computePortfolioCompliance(c.args));
});

test('roundKrxTick (incl. exact .5 ties, strings, <1)', () => {
  eqAll('ticks', C.ticks, (c) => PE.roundKrxTick(...c.args));
});

test('ruleBasedPriceStrategy + buildPriceStrategy (rule, LLM JSON merge, no-JSON, invalid zones, broken JSON, LLM failure)', async () => {
  let n = 0;
  const sources = new Set();
  for (const c of C.price_strategy) {
    const a = c.args;
    const cur = Number(a.quote.current_price || a.holding.buy_price || 0);
    assert.deepStrictEqual(norm(PE.ruleBasedPriceStrategy(a.holding, cur, a.valuation, a.volumeProfile, a.marketIndices)), norm(c.rule), `rule #${n}`);
    globalThis.LlmClient = mockLlm(c.llm_mode, c.llm_text, 'RuntimeError');
    const got = await PE.buildPriceStrategy(a);
    assert.deepStrictEqual(norm(got), norm(c.out), `price_strategy #${n} mode=${c.llm_mode}`);
    sources.add(got.source + (got.llm_error ? ':err' : ''));
    n++;
  }
  assert.ok(sources.has('llm') && sources.has('rule') && sources.has('rule:err'));
  // useLlm=false skips the LLM entirely
  globalThis.LlmClient = mockLlm('text', '{}');
  const plain = await PE.buildPriceStrategy(Object.assign({}, C.price_strategy[0].args, { useLlm: false }));
  assert.equal(plain.source, 'rule');
  assert.equal(globalThis.LlmClient.calls.length, 0);
  delete globalThis.LlmClient;
});
