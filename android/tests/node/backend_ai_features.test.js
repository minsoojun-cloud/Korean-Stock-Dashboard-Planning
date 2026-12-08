'use strict';
// v1.2 features: 💬 종목 AI 질문 (/api/stocks/ask) and ⚡ 급등·급락 원인 (/api/movers/reasons)
const test = require('node:test');
const assert = require('node:assert/strict');
const { seededContext, call } = require('./backend_harness');

const FAKE_KEY = 'AIzaSyTEST_ONLY_not_a_real_key_000000';

function stubMarket(ctx, moves) {
  const MS = ctx.MarketService;
  MS.fetchRealtimeQuotes = async (tickers) => {
    const out = {};
    for (const t of tickers) {
      const pct = moves[t] || 0;
      out[t] = { ticker: t, name: t, current_price: 10000, prev_close: 10000 / (1 + pct / 100), change_val: 0, change_pct: pct, market_status: 'OPEN' };
    }
    return out;
  };
  MS.fetchStockNews = async (t) => (moves[t] ? [
    { title: `${t} 대규모 수주 계약 체결 · 어닝 서프라이즈`, press: '테스트경제', url: 'https://example.com/n1', published_at: '12.03 09:10', summary: '수주 공시' },
    { title: `${t} 관련 업황 기사`, press: '테스트일보', url: 'https://example.com/n2', published_at: '12.03 08:00', summary: '' },
  ] : []);
  MS.fetchStockValuation = async (t) => ({ ticker: t, pbr: 1.2, per: 10, roe: 12, is_etf: false });
  MS.fetchStockVolumeProfile = async () => ({ zones_desc: [], support_zone: { price_min: 9000, price_max: 9500 }, resistance_zone: { price_min: 11000, price_max: 11500 }, ma20: 9800, ma60: 9500, breakout_probability_pct: 55 });
  MS.fetchStockFinancials = async () => ({ annual: { periods: [], rows: [] }, quarter: { periods: [], rows: [] } });
  MS.fetchMarketTopBriefing = async () => ({ indices: { KOSPI: { price: '5,000', change_pct: 0.3 }, KOSDAQ: { price: '700', change_pct: -0.2 } }, schedules: [], headlines: [] });
}

test('stock AI question: needs API key, then answers with stock context and history', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  const h = ctx.LocalStore.state().holdings.find((x) => x.quantity > 0);
  stubMarket(ctx, {});
  let r = await call(ctx, 'POST', '/api/stocks/ask', { ticker: h.ticker, name: h.name, question: '지금 추가 매수해도 될까요?' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, false);
  assert.equal(r.data.error_code, 'NO_API_KEY');

  r = await call(ctx, 'POST', '/api/stocks/ask', { ticker: h.ticker, name: h.name, question: '   ' });
  assert.equal(r.status, 400);

  ctx.LlmClient.setApiKey(FAKE_KEY);
  let seenPrompt = '';
  ctx.LlmClient.generateText = async (model, prompt) => { seenPrompt = prompt; ctx.LlmClient.lastModelUsed = model; return '결론: 분할 접근을 권합니다.'; };
  r = await call(ctx, 'POST', '/api/stocks/ask', {
    ticker: h.ticker, name: h.name, holding_id: h.id, question: '손절가는 어디인가요?',
    history: [{ q: '이전 질문', a: '이전 답변' }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.match(r.data.answer, /분할 접근/);
  assert.ok(seenPrompt.includes('손절가는 어디인가요?'));
  assert.ok(seenPrompt.includes('이전 질문'), 'conversation history is sent');
  assert.ok(seenPrompt.includes('매수평단가') && seenPrompt.includes(String(h.buy_price)), 'holding context included');
  assert.ok(!JSON.stringify(r.data).includes(FAKE_KEY));
});

test('mover reasons: detects |change| >= threshold and explains via news (rule) or LLM', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  const st = ctx.LocalStore.state();
  const held = st.holdings.filter((x) => x.quantity > 0);
  const up = held[0].ticker;
  const down = held[1].ticker;
  const calm = held[2].ticker;
  stubMarket(ctx, { [up]: 8.5, [down]: -6.2, [calm]: 1.1 });

  let r = await call(ctx, 'GET', '/api/movers/reasons?force=true');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const tickers = r.data.movers.map((m) => m.ticker);
  assert.ok(tickers.includes(up) && tickers.includes(down), 'both movers listed');
  assert.ok(!tickers.includes(calm), 'small move excluded');
  const upM = r.data.movers.find((m) => m.ticker === up);
  assert.equal(upM.direction, '급등');
  assert.equal(upM.source, 'rule');
  assert.match(upM.reason, /수주|서프라이즈|뉴스/);
  assert.ok(r.data.llm_notice && /API Key/.test(r.data.llm_notice));

  ctx.LlmClient.setApiKey(FAKE_KEY);
  ctx.LlmClient.generateText = async () => JSON.stringify([
    { ticker: up, reason: '대규모 수주 공시로 급등', category: '수주/계약' },
    { ticker: down, reason: '실적 부진 우려로 급락', category: '실적' },
  ]);
  r = await call(ctx, 'GET', '/api/movers/reasons?force=true');
  const llmUp = r.data.movers.find((m) => m.ticker === up);
  assert.equal(llmUp.source, 'llm');
  assert.equal(llmUp.reason, '대규모 수주 공시로 급등');
  assert.equal(r.data.movers.find((m) => m.ticker === down).category, '실적');
});

function synthBars(n, start) {
  const bars = [];
  let p = start;
  const d0 = Date.UTC(2026, 0, 2);
  for (let i = 0; i < n; i++) {
    p = p * (1 + Math.sin(i / 9) * 0.01 + 0.0015);
    const dt = new Date(d0 + i * 86400000 * 1.4);
    const ds = dt.toISOString().slice(0, 10).replace(/-/g, '');
    bars.push({ date: ds, open: p * 0.995, high: p * 1.02, low: p * 0.98, close: p, volume: 100000 + (i % 7) * 5000 });
  }
  return bars;
}

test('stock AI analyses: technical / news / scenarios (rule fallback and LLM)', async () => {
  const { ctx } = await seededContext({ noNetwork: true });
  const h = ctx.LocalStore.state().holdings.find((x) => x.quantity > 0);
  stubMarket(ctx, { [h.ticker]: 2.0 });
  const bars = synthBars(250, 8000);
  ctx.MarketService.getCachedChartBars = () => bars;
  const body = (kind) => ({ ticker: h.ticker, name: h.name, holding_id: h.id, kind });

  let r = await call(ctx, 'POST', '/api/stocks/analyze', body('bogus'));
  assert.equal(r.status, 400);

  r = await call(ctx, 'POST', '/api/stocks/analyze', body('technical'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.source, 'rule');
  assert.match(r.data.question, /일봉과 주봉으로 분석해 줘/);
  assert.match(r.data.answer, /종합 신호/);
  assert.match(r.data.answer, /주봉/);

  r = await call(ctx, 'POST', '/api/stocks/analyze', body('news'));
  assert.equal(r.data.source, 'rule');
  assert.match(r.data.question, /최신 뉴스를 요약/);
  assert.match(r.data.answer, /예상 가격 범위/);
  assert.match(r.data.answer, /추천 포지션/);

  r = await call(ctx, 'POST', '/api/stocks/analyze', body('scenarios'));
  assert.equal(r.data.source, 'rule');
  assert.match(r.data.question, /매매 시나리오 5가지/);
  assert.equal(r.data.scenarios.length, 5);
  for (const sc of r.data.scenarios) {
    assert.ok(sc.entry > 0 && sc.target > 0 && sc.stop > 0, JSON.stringify(sc));
    assert.ok(sc.stop < sc.entry, 'stop below entry');
    assert.ok(typeof sc.risk_reward === 'number');
  }

  ctx.LlmClient.setApiKey(FAKE_KEY);
  let seen = '';
  ctx.LlmClient.generateJson = async (m, prompt) => {
    seen = prompt; ctx.LlmClient.lastModelUsed = m;
    return { market_view: '시장 강세', summary: '분할 접근', scenarios: [
      { title: '돌파 매수', type: '돌파', probability: '높음', entry: 10000, target: 12000, stop: 9500, rationale: '거래량 동반 돌파' },
      { title: '눌림 매수', type: '눌림목', probability: '중간', entry: 9600, target: 10800, stop: 9200, rationale: '20일선 지지' },
    ] };
  };
  r = await call(ctx, 'POST', '/api/stocks/analyze', body('scenarios'));
  assert.equal(r.data.source, 'llm');
  assert.equal(r.data.scenarios[0].risk_reward, 4);
  assert.match(seen, /기술적지표/);
  assert.match(seen, /weekly/);

  ctx.LlmClient.generateText = async (m) => { ctx.LlmClient.lastModelUsed = m; return '## 종합 신호: 보유'; };
  r = await call(ctx, 'POST', '/api/stocks/analyze', body('technical'));
  assert.equal(r.data.source, 'llm');
  assert.match(r.data.answer, /보유/);
  assert.ok(!JSON.stringify(r.data).includes(FAKE_KEY));
});
