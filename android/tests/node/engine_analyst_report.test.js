'use strict';
// AnalystReport (analyst_report.js) vs. original Python analyst_report.py — exact output parity,
// including the email-safe HTML string produced by render_report_html.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixtures, norm, load, mockLlm } = require('./engine_helpers.js');

load('principles_engine.js');
const AR = load('analyst_report.js');
const FX = fixtures();
const C = FX.cases;

function eqAll(name, cases, fn) {
  cases.forEach((c, i) => {
    assert.deepStrictEqual(norm(fn(c)), norm(c.out), `${name} #${i}`);
  });
}

test('EXPERT_PRINCIPLES identical', () => {
  assert.deepStrictEqual(norm(AR.EXPERT_PRINCIPLES), norm(C.constants.EXPERT_PRINCIPLES));
});

test('computeTechnicals (real chart bars, truncated bars, cur=0, flat series)', () => {
  eqAll('technicals', C.technicals, (c) => AR.computeTechnicals(...c.args));
});

test('summarizeFinancials / summarizeMarket / summarizeNews', () => {
  eqAll('financials', C.financials, (c) => AR.summarizeFinancials(...c.args));
  eqAll('market', C.market, (c) => AR.summarizeMarket(...c.args));
  eqAll('news_summary', C.news_summary, (c) => AR.summarizeNews(...c.args));
});

test('evaluateExpertPrinciples / buildRuleBasedPlan', () => {
  eqAll('expert', C.expert, (c) => AR.evaluateExpertPrinciples(...c.args));
  eqAll('plan', C.plan, (c) => AR.buildRuleBasedPlan(...c.args));
});

test('renderReportHtml(pythonReport) === python html; reportPlainText identical', () => {
  for (const c of C.reports) {
    const html = AR.renderReportHtml(c.report);
    assert.equal(html, c.report.html, `html mismatch for ${c.item.ticker} mode=${c.llm_mode}`);
    assert.equal(AR.reportPlainText(c.report), c.plain_text);
  }
});

test('generateWatchlistReport end-to-end with stubbed MarketService + mocked LLM (rule / LLM merge / bad LLM data)', async () => {
  const stocks = FX.inputs.stocks;
  const briefing = FX.inputs.briefing;
  const sources = new Set();
  for (const c of C.reports) {
    const info = stocks[c.item.ticker];
    globalThis.MarketService = {
      async fetchRealtimeQuotes(ts) { return info.quote && Object.keys(info.quote).length ? { [c.item.ticker]: info.quote } : {}; },
      async fetchMarketTopBriefing() { return briefing; },
      async fetchStockValuation() { return info.valuation; },
      async fetchStockNews() { return info.news; },
      async fetchStockVolumeProfile(t, cur) { return info.volume_profile; },
      async fetchStockFinancials() { return info.financials; },
      getCachedChartBars() { return info.bars; },
    };
    globalThis.LlmClient = mockLlm(c.llm_mode, c.llm_text);
    AR._deps.now = () => new Date(c.now_utc_ms);
    const rep = await AR.generateWatchlistReport(c.item, c.holdings_count, 'gemini-2.5-flash', true);
    assert.deepStrictEqual(norm(rep), norm(c.report), `report ${c.item.ticker} mode=${c.llm_mode}`);
    sources.add(rep.source);
    // the report must contain every section of the Python layout
    for (const s of ['EQUITY RESEARCH', 'Investment Points', 'Scorecard', 'Market · 시장 상황 분석', 'Technical · 차트 기술적 분석',
      'Fundamental · 결산 실적 & 밸류에이션', 'News & Research', 'Expert Advice',
      'Trading Plan', 'Risks & Catalysts', '투자 권유가 아닙니다']) {
      assert.ok(rep.html.includes(s), `section "${s}" present`);
    }
    if (c.llm_mode === 'text') {
      // prompt sent to Gemini is the analyst prompt with the JSON context
      assert.ok(globalThis.LlmClient.calls[0].prompt.includes('관심 종목 매수 타이밍 분석 리포트'));
    }
  }
  assert.ok(sources.has('llm') && sources.has('rule'));
});

test('30-minute in-memory cache honoured unless force', async () => {
  const c = C.reports[0];
  const info = FX.inputs.stocks[c.item.ticker];
  let quoteCalls = 0;
  globalThis.MarketService = {
    async fetchRealtimeQuotes() { quoteCalls++; return { [c.item.ticker]: info.quote }; },
    async fetchMarketTopBriefing() { return FX.inputs.briefing; },
    async fetchStockValuation() { return info.valuation; },
    async fetchStockNews() { return info.news; },
    async fetchStockVolumeProfile() { return info.volume_profile; },
    async fetchStockFinancials() { return info.financials; },
    getCachedChartBars() { return info.bars; },
  };
  globalThis.LlmClient = mockLlm('raise', null);
  AR.clearCache();
  let now = c.now_utc_ms;
  AR._deps.now = () => new Date(now);
  const r1 = await AR.generateWatchlistReport(c.item, 1, 'gemini-2.5-flash', false);
  now += 29 * 60 * 1000;
  const r2 = await AR.generateWatchlistReport(c.item, 1, 'gemini-2.5-flash', false);
  assert.equal(r1, r2);
  assert.equal(quoteCalls, 1);
  now += 2 * 60 * 1000;
  await AR.generateWatchlistReport(c.item, 1, 'gemini-2.5-flash', false);
  assert.equal(quoteCalls, 2);
  await AR.generateWatchlistReport(c.item, 1, 'gemini-2.5-flash', true);
  assert.equal(quoteCalls, 3);
  delete globalThis.MarketService;
  delete globalThis.LlmClient;
  AR._deps.now = null;
});
