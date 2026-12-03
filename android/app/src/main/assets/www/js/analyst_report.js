/*
 * AnalystReport — 1:1 JavaScript port of app/analyst_report.py (S3).
 *
 * 관심종목 매수 타이밍 애널리스트 리포트 엔진:
 * 시장 상황 · 차트 기술적 분석 · 결산 실적(펀더멘털) · 뉴스/시장 조사 · 실전 투자 원칙 점검을
 * 취합하여 리서치 리포트 형식의 구조화 데이터와 이메일/화면 공용 HTML(인라인 스타일·테이블)을 만든다.
 *
 * Depends on (resolved lazily from the global scope):
 *   PrinciplesEngine (principles_engine.js), MarketService (market_service.js), LlmClient (llm_client.js)
 *
 * Plain browser script (no modules): exposes window.AnalystReport / globalThis.AnalystReport.
 */
(function (root) {
  'use strict';

  function _req(name, file) {
    if (root[name]) return root[name];
    if (typeof require === 'function') {
      try { return require(file); } catch (e) { /* ignore */ }
    }
    return null;
  }

  var PE = _req('PrinciplesEngine', './principles_engine.js');
  var P = PE._py;
  var fmt = P.fmt, fmtFixed = P.fmtFixed, pyRound = P.pyRound, pyRoundN = P.pyRoundN, pyInt = P.pyInt;
  var pyFloat = P.pyFloat, pyStr = P.pyStr, pyStrF = P.pyStrF, fmtPlusF = P.fmtPlusF;
  var truthy = P.truthy, or = P.or, pyMax = P.pyMax, pyMin = P.pyMin, pySum = P.pySum, get = P.get;
  var pySlice = P.pySlice, pyStrip = P.pyStrip, pyJsonDumps = P.pyJsonDumps;

  function _tick(p) { return PE.roundKrxTick(p); }

  var _REPORT_CACHE = {};
  var REPORT_CACHE_TTL_SEC = 1800;

  // 실전 투자 원칙 (매수 관점으로 적용)
  var EXPERT_PRINCIPLES = [
    [1, '치명적 손실 회피 · 집중 투자', '관리 가능한 5종목 이내로 압축하고, 한 번의 실수로 회복 불가능한 손실을 내지 않는다.'],
    [2, 'PBR × ROE 가치 분석', 'PBR이 낮으면서 ROE가 높은(자본 대비 이익을 잘 내는) 기업을 싸게 산다.'],
    [3, '매수 이유 기록 · 물타기 금지', '왜 사는지 한 줄로 설명할 수 있어야 하며, 떨어진다고 무작정 추가 매수하지 않는다.'],
    [4, '-10% 기계적 손절 계획', '매수 전에 손절가를 먼저 정하고, 도달 시 감정 없이 실행한다.'],
    [5, '추세 확인 후 진입', '떨어지는 칼날을 잡지 말고, 이동평균선 정배열·지지 확인 등 추세가 살아있을 때 분할 진입한다.'],
    [6, '강한 종목 선택', '시장보다 강한(상대강도가 높은) 주도주를 고르고, 약한 종목은 피한다.'],
  ];

  function _at(arr, i) { return arr[i < 0 ? arr.length + i : i]; }

  // -------------------------------------------------------------------------
  // 기술적 지표 계산
  // -------------------------------------------------------------------------

  function _sma(vals, n) {
    if (vals.length < n || n <= 0) return null;
    return pySum(vals.slice(vals.length - n)) / n;
  }

  function _emaSeries(vals, n) {
    if (!vals.length) return [];
    var k = 2.0 / (n + 1);
    var out = [vals[0]];
    for (var i = 1; i < vals.length; i++) out.push(vals[i] * k + out[out.length - 1] * (1 - k));
    return out;
  }

  function _rsi(closes, n) {
    n = n || 14;
    if (closes.length <= n) return null;
    var gains = 0.0, losses = 0.0;
    for (var i = -n; i < 0; i++) {
      var diff = _at(closes, i) - _at(closes, i - 1);
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    if (losses === 0) return 100.0;
    var rs = (gains / n) / (losses / n);
    return pyRoundN(100.0 - 100.0 / (1 + rs), 1);
  }

  function computeTechnicals(bars, cur, valuation) {
    bars = bars || [];
    valuation = valuation || {};
    cur = Number(cur || 0);
    var closes = bars.map(function (b) { return pyFloat(b.close); });
    if (!closes.length) closes = [cur];
    if (cur > 0) closes = closes.length ? closes.slice(0, -1).concat([cur]) : [cur];
    var highs = bars.map(function (b) { return pyFloat(b.high); });
    if (!highs.length) highs = [cur];
    var lows = bars.map(function (b) { return pyFloat(b.low); });
    if (!lows.length) lows = [cur];

    var ma5 = _sma(closes, 5), ma20 = _sma(closes, 20), ma60 = _sma(closes, 60), ma120 = _sma(closes, 120);
    var rsi14 = _rsi(closes, 14);

    var ema12 = _emaSeries(closes, 12);
    var ema26 = _emaSeries(closes, 26);
    var macdLine = [];
    for (var i = 0; i < Math.min(ema12.length, ema26.length); i++) macdLine.push(ema12[i] - ema26[i]);
    var signal = macdLine.length ? _emaSeries(macdLine, 9) : [];
    var macd = macdLine.length ? pyRoundN(_at(macdLine, -1), 2) : null;
    var macd_signal = signal.length ? pyRoundN(_at(signal, -1), 2) : null;
    var macd_hist = (macd !== null && macd_signal !== null) ? pyRoundN(macd - macd_signal, 2) : null;

    var bb_pos = null, upper = null, lower = null;
    if (closes.length >= 20) {
      var win = closes.slice(closes.length - 20);
      var mean = pySum(win) / 20;
      var std = Math.sqrt(pySum(win.map(function (x) { var d = x - mean; return d * d; })) / 20);
      upper = mean + 2 * std;
      lower = mean - 2 * std;
      bb_pos = upper > lower ? pyRoundN((cur - lower) / (upper - lower) * 100.0, 1) : 50.0;
    }

    var trs = [];
    for (var j = 1; j < bars.length; j++) {
      var h = highs[j], l = lows[j], pc = closes[j - 1];
      trs.push(pyMax(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
    var atr = trs.length ? pySum(trs.slice(Math.max(0, trs.length - 14))) / Math.min(14, trs.length) : cur * 0.03;
    var atr_pct = truthy(cur) ? pyRoundN(atr / cur * 100.0, 2) : null;

    function _ret(n) {
      if (closes.length > n && _at(closes, -n - 1) > 0) {
        return pyRoundN((cur / _at(closes, -n - 1) - 1) * 100.0, 2);
      }
      return null;
    }

    var hi52 = pyFloat(or(get(valuation, 'high_52w'), pyMax.apply(null, highs)));
    var lo52 = pyFloat(or(get(valuation, 'low_52w'), pyMin.apply(null, lows)));
    var pos52 = hi52 > lo52 ? pyRoundN((cur - lo52) / (hi52 - lo52) * 100.0, 1) : 50.0;

    var alignment = '판단 불가';
    if (truthy(ma5) && truthy(ma20) && truthy(ma60)) {
      if (ma5 > ma20 && ma20 > ma60) alignment = '정배열 (상승 추세)';
      else if (ma5 < ma20 && ma20 < ma60) alignment = '역배열 (하락 추세)';
      else alignment = '혼조 (추세 전환 구간)';
    }

    var disparity20 = truthy(ma20) ? pyRoundN(cur / ma20 * 100.0, 1) : null;

    var score = 50.0;
    if (alignment.indexOf('정배열') === 0) score += 15;
    else if (alignment.indexOf('역배열') === 0) score -= 15;
    if (truthy(ma20) && cur >= ma20) score += 6;
    if (truthy(ma60) && cur >= ma60) score += 6;
    if (rsi14 !== null) {
      if (rsi14 < 30) score += 8;
      else if (rsi14 > 75) score -= 12;
      else if (45 <= rsi14 && rsi14 <= 65) score += 5;
    }
    if (macd_hist !== null) score += macd_hist > 0 ? 6 : -6;
    if (pos52 > 92) score -= 6;
    else if (pos52 < 20) score -= 4;
    score = pyMax(5.0, pyMin(95.0, score));

    return {
      ma5: truthy(ma5) ? pyRound(ma5) : null,
      ma20: truthy(ma20) ? pyRound(ma20) : null,
      ma60: truthy(ma60) ? pyRound(ma60) : null,
      ma120: truthy(ma120) ? pyRound(ma120) : null,
      alignment: alignment,
      rsi14: rsi14,
      macd: macd,
      macd_signal: macd_signal,
      macd_hist: macd_hist,
      bb_upper: truthy(upper) ? pyRound(upper) : null,
      bb_lower: truthy(lower) ? pyRound(lower) : null,
      bb_position_pct: bb_pos,
      atr: pyRound(atr),
      atr_pct: atr_pct,
      ret_5d: _ret(5),
      ret_20d: _ret(20),
      ret_60d: _ret(60),
      high_52w: pyRound(hi52),
      low_52w: pyRound(lo52),
      pos_52w_pct: pos52,
      disparity20: disparity20,
      score: pyRoundN(score, 1),
    };
  }

  // -------------------------------------------------------------------------
  // 펀더멘털 · 결산 분석
  // -------------------------------------------------------------------------

  function _row(block, title) {
    var rows = get(block, 'rows', []) || [];
    for (var i = 0; i < rows.length; i++) {
      if (get(rows[i], 'title') === title) return or(get(rows[i], 'values'), {});
    }
    return {};
  }

  function summarizeFinancials(fin, valuation) {
    fin = fin || {};
    valuation = valuation || {};
    var annual = or(get(fin, 'annual'), {});
    var quarter = or(get(fin, 'quarter'), {});
    var periods = get(annual, 'periods', []) || [];
    var qPeriods = get(quarter, 'periods', []) || [];

    function series(block, ps, title) {
      var vals = _row(block, title);
      return ps.map(function (p) {
        return { period: p.title, value: get(vals, p.key), is_consensus: p.is_consensus };
      });
    }

    var rev = series(annual, periods, '매출액');
    var op = series(annual, periods, '영업이익');
    var ni = series(annual, periods, '당기순이익');
    var opm = series(annual, periods, '영업이익률');
    var qRev = series(quarter, qPeriods, '매출액');
    var qOp = series(quarter, qPeriods, '영업이익');

    function _growth(s) {
      var actual = s.filter(function (x) { return x.value !== null && !truthy(x.is_consensus); });
      if (actual.length >= 2 && truthy(_at(actual, -2).value)) {
        var prev = _at(actual, -2).value, last = _at(actual, -1).value;
        if (truthy(prev) && prev > 0) return pyRoundN((last / prev - 1) * 100.0, 1);
      }
      return null;
    }

    var pbr = get(valuation, 'pbr');
    var roe = get(valuation, 'roe');
    var per = get(valuation, 'per');
    var isEtf = truthy(get(valuation, 'is_etf'));

    var score = 50.0;
    if (!isEtf) {
      if (pbr !== null) score += pbr < 1.0 ? 12 : (pbr < 2.0 ? 5 : (pbr > 5 ? -5 : 0));
      if (roe !== null) score += roe >= 15 ? 14 : (roe >= 8 ? 7 : (roe < 0 ? -10 : 0));
      if (per !== null) score += (0 < per && per < 12) ? 6 : ((per <= 0 || per > 60) ? -8 : 0);
      var g = _growth(op);
      if (g !== null) score += g > 20 ? 8 : (g > 0 ? 3 : -8);
    }
    score = pyMax(5.0, pyMin(95.0, score));

    return {
      is_etf: isEtf,
      pbr: pbr,
      per: per,
      cns_per: get(valuation, 'cns_per'),
      roe: roe,
      eps: get(valuation, 'eps'),
      bps: get(valuation, 'bps'),
      dividend_yield: get(valuation, 'dividend_yield'),
      market_cap: get(valuation, 'market_cap'),
      foreign_rate: get(valuation, 'foreign_rate'),
      annual_revenue: rev,
      annual_op_income: op,
      annual_net_income: ni,
      annual_op_margin: opm,
      quarter_revenue: qRev,
      quarter_op_income: qOp,
      revenue_growth_pct: _growth(rev),
      op_income_growth_pct: _growth(op),
      score: pyRoundN(score, 1),
    };
  }

  // -------------------------------------------------------------------------
  // 시장 · 뉴스 · 전문가 원칙 분석
  // -------------------------------------------------------------------------

  function summarizeMarket(briefing) {
    var b = or(briefing, {});
    var idx = or(get(b, 'indices'), {});
    var kospi = pyFloat(or(get(or(get(idx, 'KOSPI'), {}), 'change_pct'), 0.0));
    var kosdaq = pyFloat(or(get(or(get(idx, 'KOSDAQ'), {}), 'change_pct'), 0.0));
    var avg = (kospi + kosdaq) / 2;
    var tone = avg > 0.7 ? '강세' : (avg < -0.7 ? '약세' : '중립');
    var score = pyMax(10.0, pyMin(90.0, 50.0 + avg * 12.0));
    return {
      kospi: or(get(idx, 'KOSPI'), {}),
      kosdaq: or(get(idx, 'KOSDAQ'), {}),
      tone: tone,
      headlines: (get(b, 'headlines', []) || []).slice(0, 5).map(function (h) {
        return { title: get(h, 'title'), url: get(h, 'url'), press: or(get(h, 'press'), get(h, 'source', '')) };
      }),
      score: pyRoundN(score, 1),
    };
  }

  function summarizeNews(news, outlook) {
    news = news || [];
    outlook = outlook || {};
    var items = news.slice(0, 6).map(function (n) {
      var text = pyStr(get(n, 'title', '')) + ' ' + pyStr(get(n, 'summary', ''));
      var s = pySum(PE.BULLISH_KEYWORDS.filter(function (kw) { return text.indexOf(kw[0]) >= 0; }).map(function (kw) { return kw[1]; })) +
        pySum(PE.BEARISH_KEYWORDS.filter(function (kw) { return text.indexOf(kw[0]) >= 0; }).map(function (kw) { return kw[1]; }));
      var tag = s > 3 ? '호재' : (s < -3 ? '악재' : '중립');
      return {
        title: get(n, 'title'),
        press: get(n, 'press'),
        url: get(n, 'url'),
        published_at: get(n, 'published_at'),
        sentiment: tag,
      };
    });
    var pos = items.filter(function (i) { return i.sentiment === '호재'; }).length;
    var neg = items.filter(function (i) { return i.sentiment === '악재'; }).length;
    var score = pyMax(10.0, pyMin(90.0, 50.0 + (pos - neg) * 8.0));
    return {
      items: items,
      positive: pos,
      negative: neg,
      neutral: items.length - pos - neg,
      outlook_direction: get(outlook, 'direction'),
      outlook_confidence: get(outlook, 'confidence_pct'),
      score: pyRoundN(score, 1),
    };
  }

  function evaluateExpertPrinciples(tech, fund, market, watchReason, holdingsCount, stopLoss, cur) {
    tech = tech || {};
    fund = fund || {};
    market = market || {};
    var kospiPct = pyFloat(or(get(or(get(market, 'kospi'), {}), 'change_pct'), 0.0));
    var relStrength = or(get(tech, 'ret_20d'), 0.0);
    var checks = [];
    checks.push([1, holdingsCount < 5, '현재 보유 ' + pyStr(holdingsCount) + '종목 — ' +
      (holdingsCount < 5 ? '신규 편입 여력 있음' : '5종목 초과, 교체 매매로만 접근 권장')]);
    var pbr = get(fund, 'pbr'), roe = get(fund, 'roe');
    if (truthy(get(fund, 'is_etf'))) {
      checks.push([2, true, 'ETF — 지수 분산 상품으로 개별 밸류에이션 대신 추세 기준 적용']);
    } else {
      var ok = pbr !== null && roe !== null && roe >= 8 && pbr <= pyMax(1.5, roe / 8);
      checks.push([2, ok, 'PBR ' + (pbr !== null ? pyStrF(pbr) : '-') + '배 · ROE ' + (roe !== null ? pyStrF(roe) : '-') + '% — ' +
        (ok ? '자본 효율 대비 저평가' : '가치 매력 제한적')]);
    }
    var wr = pyStrip(watchReason || '');
    checks.push([3, wr.length > 0, '관심 이유 기록됨: ' + (wr ? pySlice(pyStrip(watchReason), 40) : '기록 없음 → 매수 전 한 줄 이유 작성 필요')]);
    checks.push([4, true, '매수 시 손절가 ' + fmt(pyInt(stopLoss), 0, true) + '원(-10%) 사전 설정']);
    var trendOk = pyStr(get(tech, 'alignment', '')).indexOf('정배열') === 0 ||
      (truthy(get(tech, 'ma20')) && cur >= tech.ma20);
    checks.push([5, !!trendOk, '이동평균 ' + pyStr(get(tech, 'alignment')) + ' · 20일선 ' + pyStr(or(get(tech, 'ma20'), '-')) + '원 ' +
      (trendOk ? '위 (추세 살아있음)' : '아래 (떨어지는 칼날 주의)')]);
    var strong = relStrength > 0;
    checks.push([6, strong, '최근 20일 수익률 ' + fmt(relStrength, 1, false, true) + '% (오늘 KOSPI ' + fmt(kospiPct, 2, false, true) + '%) — ' +
      (strong ? '시장 대비 강세' : '상대 약세')]);

    var out = checks.map(function (c) {
      var ep = EXPERT_PRINCIPLES.filter(function (e) { return e[0] === c[0]; })[0];
      return { num: c[0], title: ep[1], advice: ep[2], passed: !!c[1], note: c[2] };
    });
    var passed = out.filter(function (c) { return c.passed; }).length;
    return { checks: out, passed: passed, score: pyRoundN(15 + passed * 13.5, 1) };
  }

  // -------------------------------------------------------------------------
  // 매수 시나리오 (규칙 기반) & LLM 종합
  // -------------------------------------------------------------------------

  var RATING_COLORS = { '적극 매수': '#be123c', '분할 매수': '#e11d48', '관망 · 눌림 대기': '#d97706', '매수 보류': '#1d4ed8' };

  function _ratingFromScore(score) {
    if (score >= 72) return ['적극 매수', '#be123c'];
    if (score >= 60) return ['분할 매수', '#e11d48'];
    if (score >= 47) return ['관망 · 눌림 대기', '#d97706'];
    return ['매수 보류', '#1d4ed8'];
  }

  function buildRuleBasedPlan(cur, tech, vp, targetBuy) {
    tech = tech || {};
    vp = vp || {};
    var sup = or(get(vp, 'support_zone'), {});
    var res = or(or(get(vp, 'next_resistance_zone'), get(vp, 'resistance_zone')), {});
    var ma20 = or(get(tech, 'ma20'), cur);
    var supMid = pyFloat(or(get(sup, 'price_mid'), cur * 0.93));
    var t1 = or(get(tech, 'rsi14'), 50) < 60 ? cur : pyMin(cur, ma20 * 1.01);
    var t2 = pyMin(cur * 0.97, pyMax(ma20, supMid));
    var t3 = pyMin(t2 * 0.97, supMid);
    if (truthy(targetBuy) && targetBuy > 0) t3 = pyMin(t3, targetBuy);
    var entries = [
      { label: '1차 (40%)', price: _tick(t1), weight: 40 },
      { label: '2차 (30%)', price: _tick(t2), weight: 30 },
      { label: '3차 (30%)', price: _tick(t3), weight: 30 },
    ];
    var avg = pySum(entries.map(function (e) { return e.price * e.weight; })) / 100.0;
    var stop = _tick(avg * 0.9);
    var target;
    if (truthy(res) && pyFloat(or(get(res, 'price_min'), 0)) > cur * 1.03) {
      target = _tick(pyFloat(get(res, 'price_mid')));
    } else {
      target = _tick(pyMax(cur * 1.15, or(get(tech, 'high_52w'), cur) * 1.02));
    }
    var rr = pyRoundN((target - avg) / pyMax(1.0, avg - stop), 2);
    return {
      entries: entries,
      avg_entry: _tick(avg),
      stop_loss: stop,
      target_price: target,
      upside_pct: truthy(cur) ? pyRoundN((target / cur - 1) * 100.0, 1) : null,
      risk_reward: rr,
    };
  }

  function _llmPrompt(context) {
    return (
      '당신은 한국 증권사 리서치센터의 시니어 애널리스트입니다. 아래 JSON 데이터(시장 상황, 차트 기술적 지표, ' +
      '결산 실적, 뉴스, 방송 전문가의 실전 투자 원칙 점검 결과, 규칙 기반 매수 시나리오)를 모두 종합하여 ' +
      "'관심 종목 매수 타이밍 분석 리포트'를 작성하세요. 전문가 원칙: 집중 투자, PBR×ROE 가치, 매수 이유 기록, " +
      '-10% 기계적 손절, 추세 확인 후 분할 진입, 강한 종목 선택. 개인 이름은 절대 언급하지 마세요.\n' +
      '데이터: ' + pyJsonDumps(context) + '\n' +
      '반드시 아래 JSON 형식으로만 답하세요 (가격은 원 단위 정수, 문장은 한국어 존댓말):\n' +
      '{"rating": "적극 매수|분할 매수|관망 · 눌림 대기|매수 보류", "headline": "리포트 제목 한 줄(30자 내외)", ' +
      '"one_line": "핵심 결론 한 문장", "investment_points": ["투자 포인트1", "2", "3"], ' +
      '"market_view": "시장 상황 분석 2~3문장", "technical_view": "차트·기술적 분석 2~3문장", ' +
      '"fundamental_view": "결산·밸류에이션 분석 2~3문장", "news_view": "뉴스·시장 조사 분석 2문장", ' +
      '"expert_view": "방송 전문가 원칙 관점 조언 2문장", ' +
      '"entries": [{"label": "1차 (40%)", "price": 0, "weight": 40}, {"label": "2차 (30%)", "price": 0, "weight": 30}, {"label": "3차 (30%)", "price": 0, "weight": 30}], ' +
      '"stop_loss": 0, "target_price": 0, "risks": ["리스크1", "리스크2", "리스크3"], "catalysts": ["상승 촉매1", "2"]}'
    );
  }

  // Python _call_llm: returns parsed dict or null (never throws).
  async function _callLlm(llmModel, context) {
    try {
      var client = _req('LlmClient', './llm_client.js');
      if (!client) return null;
      var txt = await client.generateText(llmModel, _llmPrompt(context));
      txt = pyStrip(txt || '');
      var m = txt.match(/\{[\s\S]*\}/);
      if (!m) return null;
      var data = JSON.parse(m[0]);
      return data;
    } catch (e) {
      return null;
    }
  }

  var _deps = {
    now: null, // () => Date (for tests); default Date.now()
  };

  function _kstNowStr() {
    var d = _deps.now ? _deps.now() : new Date();
    var k = new Date(d.getTime() + 9 * 3600 * 1000);
    function p2(n) { return n < 10 ? '0' + n : String(n); }
    return k.getUTCFullYear() + '-' + p2(k.getUTCMonth() + 1) + '-' + p2(k.getUTCDate()) + ' ' +
      p2(k.getUTCHours()) + ':' + p2(k.getUTCMinutes()) + ' KST';
  }

  function _nowSec() {
    var d = _deps.now ? _deps.now() : new Date();
    return d.getTime() / 1000;
  }

  function _isDict(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

  async function generateWatchlistReport(item, holdingsCount, llmModel, force) {
    var MS = _req('MarketService', './market_service.js');
    var wid = pyInt(item.id);
    var cached = _REPORT_CACHE[wid];
    if (!force && cached && _nowSec() - cached.ts < REPORT_CACHE_TTL_SEC) return cached.report;

    var t = item.ticker;
    var first = await Promise.all([MS.fetchRealtimeQuotes([t]), MS.fetchMarketTopBriefing(false)]);
    var quotesMap = first[0] || {};
    var briefing = first[1];
    var q = or(get(quotesMap, t), {});
    var cur = pyFloat(or(or(get(q, 'current_price'), get(item, 'target_buy_price')), 0.0));
    var second = await Promise.all([
      MS.fetchStockValuation(t, false),
      MS.fetchStockNews(t, false),
      MS.fetchStockVolumeProfile(t, cur, false),
      MS.fetchStockFinancials(t, false),
    ]);
    var valuation = second[0] || {}, news = second[1] || [], vp = second[2] || {}, fin = second[3] || {};
    var bars = (await MS.getCachedChartBars(t)) || [];
    var outlook = PE.analyzeStockNewsOutlookSync(t, item.name, pyFloat(or(get(q, 'change_pct'), 0.0)), news, llmModel);

    return _assembleReport({
      item: item, holdingsCount: holdingsCount, llmModel: llmModel, wid: wid,
      q: q, briefing: briefing, cur: cur, valuation: valuation, news: news, vp: vp, fin: fin, bars: bars, outlook: outlook,
    });
  }

  // Pure assembly step (separated so it can be verified against Python with fixed inputs).
  async function _assembleReport(a) {
    var item = a.item, t = item.ticker, q = a.q, cur = a.cur, vp = a.vp, outlook = a.outlook, llmModel = a.llmModel;
    var tech = computeTechnicals(a.bars, cur, a.valuation);
    var fund = summarizeFinancials(a.fin, a.valuation);
    var market = summarizeMarket(a.briefing);
    var newsS = summarizeNews(a.news, outlook);
    var plan = buildRuleBasedPlan(cur, tech, vp, pyFloat(or(get(item, 'target_buy_price'), 0.0)));
    var expert = evaluateExpertPrinciples(tech, fund, market, or(get(item, 'watch_reason'), ''), a.holdingsCount, plan.stop_loss, cur);

    var weights = [['technical', 0.30], ['fundamental', 0.25], ['market', 0.15], ['news', 0.10], ['expert', 0.20]];
    var scores = {
      technical: tech.score,
      fundamental: fund.score,
      market: market.score,
      news: newsS.score,
      expert: expert.score,
    };
    var overall = pyRoundN(pySum(weights.map(function (kw) { return scores[kw[0]] * kw[1]; })), 1);
    var rr = _ratingFromScore(overall);
    var rating = rr[0], ratingColor = rr[1];

    var vpKeys = ['support_zone', 'resistance_zone', 'next_resistance_source', 'is_blue_sky',
      'overhead_supply_pct', 'support_volume_pct', 'breakout_probability_pct',
      'breakout_label', 'analysis_summary', 'zones_desc', 'vol_energy_pct'];
    var vpOut = {};
    vpKeys.forEach(function (k) { vpOut[k] = get(vp, k); });

    var kospiD = market.kospi, kosdaqD = market.kosdaq;
    var report = {
      watchlist_id: a.wid,
      ticker: t,
      name: item.name,
      exchange: get(item, 'market'),
      generated_at: _kstNowStr(),
      llm_model: llmModel,
      source: 'rule',
      current_price: cur,
      change_pct: get(q, 'change_pct'),
      target_buy_price: get(item, 'target_buy_price'),
      watch_reason: or(get(item, 'watch_reason'), ''),
      scores: scores,
      overall_score: overall,
      rating: rating,
      rating_color: ratingColor,
      technicals: tech,
      fundamentals: fund,
      market: market,
      news: newsS,
      expert: expert,
      volume_profile: vpOut,
      plan: plan,
      headline: pyStr(item.name) + ', ' + rating + ' — 종합 ' + pyStrF(overall) + '점',
      one_line: '종합 점수 ' + pyStrF(overall) + "점으로 '" + rating + "' 의견입니다. 1차 매수 " + fmt(plan.entries[0].price, 0, true) +
        '원, 손절 ' + fmt(plan.stop_loss, 0, true) + '원, 목표 ' + fmt(plan.target_price, 0, true) + '원.',
      investment_points: [
        '차트: ' + tech.alignment + ', RSI ' + pyStrF(tech.rsi14) + ', 52주 위치 ' + pyStrF(tech.pos_52w_pct) + '%',
        '밸류에이션: PBR ' + pyStrF(fund.pbr) + '배 · ROE ' + pyStrF(fund.roe) + '% · PER ' + pyStrF(fund.per) + '배',
        '매물대: ' + (_has(vp, 'breakout_label') ? pyStr(vp.breakout_label) : '-') + ' (돌파 가능성 ' +
          (_has(vp, 'breakout_probability_pct') ? pyStrF(vp.breakout_probability_pct) : '-') + '%)',
      ],
      market_view: 'KOSPI ' + (_has(kospiD, 'change_pct') ? fmtPlusF(kospiD.change_pct) : '+0') + '% / KOSDAQ ' +
        (_has(kosdaqD, 'change_pct') ? fmtPlusF(kosdaqD.change_pct) : '+0') + '%로 시장은 ' + market.tone + ' 흐름입니다.',
      technical_view: or(get(vp, 'analysis_summary'), ''),
      fundamental_view: !fund.is_etf
        ? '최근 결산 기준 영업이익 증가율 ' + pyStrF(fund.op_income_growth_pct) + '%, 매출 증가율 ' + pyStrF(fund.revenue_growth_pct) + '%입니다.'
        : 'ETF 상품으로 기초지수 추세와 괴리율 중심으로 판단합니다.',
      news_view: '최근 뉴스 ' + newsS.items.length + '건 중 호재 ' + newsS.positive + '건 · 악재 ' + newsS.negative +
        "건, 단기 시황 '" + pyStr(get(outlook, 'direction')) + "' 예상입니다.",
      expert_view: '실전 투자 원칙 6개 중 ' + expert.passed + '개를 충족합니다. 손절가를 먼저 정하고 분할로 접근하세요.',
      risks: ['시장 전체 변동성 확대 시 동반 하락 가능성', '상단 매물대 소화 과정에서의 단기 조정', '실적 발표 결과가 기대에 못 미칠 가능성'],
      catalysts: ['실적 개선 확인', '수급(외국인·기관) 유입'],
    };

    var vpCtx = Object.assign({}, vpOut, { zones_desc: null });
    var valCtx = {};
    ['pbr', 'per', 'cns_per', 'roe', 'eps', 'bps', 'dividend_yield', 'market_cap', 'foreign_rate'].forEach(function (k) { valCtx[k] = fund[k]; });
    var llmContext = {
      '종목': pyStr(item.name) + '(' + pyStr(t) + ')',
      '현재가': cur,
      '당일등락률': get(q, 'change_pct'),
      '희망매수가': get(item, 'target_buy_price'),
      '관심이유': get(item, 'watch_reason'),
      '시장': { KOSPI: market.kospi, KOSDAQ: market.kosdaq, '톤': market.tone, '주요뉴스': market.headlines.map(function (h) { return h.title; }) },
      '기술적지표': tech,
      '매물대': vpCtx,
      '결산실적_억원': {
        '연간매출': fund.annual_revenue, '연간영업이익': fund.annual_op_income,
        '연간순이익': fund.annual_net_income, '분기영업이익': fund.quarter_op_income,
      },
      '밸류에이션': valCtx,
      '종목뉴스': newsS.items.map(function (n) { return '[' + n.sentiment + '] ' + pyStr(n.title); }),
      '방송전문가원칙점검': expert.checks.map(function (c) {
        return c.num + '. ' + c.title + ': ' + (c.passed ? '충족' : '미충족') + ' (' + c.note + ')';
      }),
      '카테고리점수': scores,
      '종합점수': overall,
      '규칙기반시나리오': plan,
    };

    var llm = await _callLlm(llmModel, llmContext);
    if (truthy(llm)) {
      report.source = 'llm';
      var gl = function (k) { return _isDict(llm) ? get(llm, k) : null; };
      ['headline', 'one_line', 'market_view', 'technical_view', 'fundamental_view', 'news_view', 'expert_view'].forEach(function (key) {
        if (truthy(gl(key))) report[key] = pyStr(llm[key]);
      });
      ['investment_points', 'risks', 'catalysts'].forEach(function (key) {
        var v = gl(key);
        if (Array.isArray(v) && v.length) report[key] = v.map(pyStr).slice(0, 5);
      });
      var lr = gl('rating');
      if (typeof lr === 'string' && Object.prototype.hasOwnProperty.call(RATING_COLORS, lr)) {
        report.rating = lr;
        report.rating_color = RATING_COLORS[lr];
      }
      try {
        var rawEntries = or(gl('entries'), []);
        if (!Array.isArray(rawEntries)) rawEntries = typeof rawEntries === 'string' ? Array.from(rawEntries) : Object.keys(rawEntries);
        var entries = [];
        rawEntries.forEach(function (e) {
          if (!_isDict(e)) throw new Error('AttributeError');
          if (!truthy(get(e, 'price'))) return;
          if (!Object.prototype.hasOwnProperty.call(e, 'price')) throw new Error('KeyError');
          entries.push({ label: pyStr(get(e, 'label')), price: _tick(pyFloat(e.price)), weight: pyInt(or(get(e, 'weight'), 0)) });
        });
        if (entries.length) {
          plan = Object.assign({}, plan);
          plan.entries = entries;
          var tw = or(pySum(entries.map(function (e) { return e.weight; })), 1);
          plan.avg_entry = _tick(pySum(entries.map(function (e) { return e.price * e.weight; })) / tw);
        }
        if (truthy(gl('stop_loss'))) plan.stop_loss = _tick(pyFloat(llm.stop_loss));
        if (truthy(gl('target_price'))) plan.target_price = _tick(pyFloat(llm.target_price));
        plan.upside_pct = truthy(cur) ? pyRoundN((plan.target_price / cur - 1) * 100.0, 1) : null;
        plan.risk_reward = pyRoundN((plan.target_price - plan.avg_entry) / pyMax(1.0, plan.avg_entry - plan.stop_loss), 2);
        report.plan = plan;
      } catch (e) {
        /* keep rule-based plan (Python: except Exception: pass) */
      }
    } else {
      report.llm_error = 'LLM 응답을 받지 못해 규칙 기반 분석으로 작성되었습니다.';
    }

    report.html = renderReportHtml(report);
    _REPORT_CACHE[a.wid] = { ts: _nowSec(), report: report };
    return report;
  }

  function _has(o, k) {
    return !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;
  }

  // -------------------------------------------------------------------------
  // 이메일 · 화면 공용 HTML 렌더러 (인라인 스타일 · 테이블 레이아웃 — Gmail 호환)
  // -------------------------------------------------------------------------

  function _e(v) {
    var s = (v === null || v === undefined) ? '' : pyStr(v);
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
  }

  function _won(v) {
    try {
      var f = pyFloat(v);
      if (!isFinite(f)) return '-';
      return fmt(pyRound(f), 0, true) + '원';
    } catch (e) {
      return '-';
    }
  }

  function _num(v, suffix, digits) {
    suffix = suffix || '';
    if (digits === undefined) digits = 2;
    if (v === null || v === undefined) return '-';
    var f;
    try {
      f = pyFloat(v);
    } catch (e) {
      return _e(v) + suffix;
    }
    if (digits) return fmt(f, digits, true) + suffix;
    if (!isFinite(f)) return _e(v) + suffix;
    return fmt(pyRound(f), 0, true) + suffix;
  }

  function _bar(pct, color, height, bg) {
    height = height === undefined ? 10 : height;
    bg = bg || '#e2e8f0';
    var p = pyMax(0.0, pyMin(100.0, pyFloat(or(pct, 0))));
    return '<div style="background:' + bg + ';border-radius:999px;height:' + height + 'px;width:100%;overflow:hidden;">' +
      '<div style="background:' + color + ';width:' + fmtFixed(p, 1) + '%;height:' + height + 'px;border-radius:999px;"></div></div>';
  }

  function _scoreColor(s) {
    return s >= 70 ? '#be123c' : (s >= 58 ? '#e11d48' : (s >= 45 ? '#d97706' : '#2563eb'));
  }

  function _section(title, body, accent) {
    accent = accent || '#0f172a';
    return '<tr><td style="padding:18px 26px 4px;">' +
      '<div style="font-size:15px;font-weight:800;color:' + accent + ';border-left:4px solid ' + accent + ';padding-left:9px;margin-bottom:10px;">' + title + '</div>' +
      body + '</td></tr>';
  }

  function _finTable(seriesList, unit) {
    unit = unit || '억원';
    if (!seriesList.length || !seriesList[0][1].length) {
      return '<div style="font-size:12px;color:#64748b;">결산 실적 데이터가 제공되지 않는 종목입니다 (ETF 등).</div>';
    }
    var periods = seriesList[0][1];
    var head = periods.map(function (p) {
      return '<th style="padding:6px 8px;font-size:11px;color:#475569;background:#f1f5f9;text-align:right;">' + _e(p.period) + (truthy(p.is_consensus) ? ' (E)' : '') + '</th>';
    }).join('');
    var body = '';
    seriesList.forEach(function (ts) {
      var title = ts[0], s = ts[1];
      var vals = s.filter(function (x) { return x.value !== null && x.value !== undefined; }).map(function (x) { return x.value; });
      var absVals = vals.map(function (v) { return Math.abs(v); });
      var mx = absVals.length ? pyMax.apply(null, absVals) : 1;
      var cells = '';
      s.forEach(function (x) {
        var v = x.value;
        if (v === null || v === undefined) {
          cells += '<td style="padding:6px 8px;font-size:12px;text-align:right;color:#94a3b8;">-</td>';
          return;
        }
        var color = v >= 0 ? '#e11d48' : '#2563eb';
        var w = truthy(mx) ? Math.abs(v) / mx * 100 : 0;
        var txt = title.indexOf('률') >= 0 ? fmt(v, 2, true) + '%' : fmt(v, 0, true);
        cells += '<td style="padding:6px 8px;font-size:12px;text-align:right;color:#0f172a;' + (truthy(x.is_consensus) ? 'background:#fffbeb;' : '') + '">' +
          txt + '<div style="margin-top:3px;">' + _bar(w, color, 5) + '</div></td>';
      });
      body += '<tr><td style="padding:6px 8px;font-size:12px;font-weight:700;color:#334155;white-space:nowrap;">' + _e(title) + '</td>' + cells + '</tr>';
    });
    return '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid #e2e8f0;">' +
      '<tr><th style="padding:6px 8px;font-size:11px;color:#475569;background:#f1f5f9;text-align:left;">항목 (' + unit + ')</th>' + head + '</tr>' + body + '</table>' +
      '<div style="font-size:10.5px;color:#94a3b8;margin-top:4px;">(E) = 증권사 컨센서스 추정치</div>';
  }

  function renderReportHtml(r) {
    var tech = r.technicals, fund = r.fundamentals, mkt = r.market, news = r.news, expert = r.expert, plan = r.plan, vp = r.volume_profile;
    var cur = r.current_price;
    var chg = pyFloat(or(get(r, 'change_pct'), 0.0));
    var chgColor = chg > 0 ? '#e11d48' : (chg < 0 ? '#2563eb' : '#475569');
    var rc = r.rating_color;
    var srcLabel = r.source === 'llm' ? '🤖 ' + pyStr(r.llm_model) + ' LLM 종합 분석' : '📐 규칙 기반 분석';

    var header = `
    <tr><td style="background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);background-color:#0f172a;padding:22px 26px;color:#ffffff;">
      <table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="vertical-align:top;">
          <div style="font-size:11.5px;color:#94a3b8;letter-spacing:0.04em;">EQUITY RESEARCH · 관심종목 매수 타이밍 리포트 · ${_e(r.generated_at)}</div>
          <div style="font-size:22px;font-weight:900;margin-top:6px;">${_e(r.name)} <span style="font-size:13px;color:#cbd5e1;font-weight:600;">${_e(r.ticker)} · ${_e(or(get(r, 'exchange'), ''))}</span></div>
          <div style="font-size:15px;font-weight:700;color:#fda4af;margin-top:6px;">${_e(r.headline)}</div>
        </td>
        <td style="vertical-align:top;text-align:right;width:170px;">
          <div style="display:inline-block;background:${rc};color:#ffffff;font-weight:900;font-size:16px;padding:9px 16px;border-radius:10px;">${_e(r.rating)}</div>
          <div style="font-size:11px;color:#cbd5e1;margin-top:6px;">${_e(srcLabel)}</div>
        </td>
      </tr></table>
    </td></tr>`;

    function kcell(label, value, sub, color) {
      sub = sub || '';
      color = color || '#0f172a';
      return '<td style="padding:10px 8px;border:1px solid #e2e8f0;text-align:center;width:20%;">' +
        '<div style="font-size:10.5px;color:#64748b;font-weight:700;">' + label + '</div>' +
        '<div style="font-size:16px;font-weight:900;color:' + color + ';margin-top:2px;">' + value + '</div>' +
        '<div style="font-size:10.5px;color:#64748b;">' + sub + '</div></td>';
    }

    var upside = get(plan, 'upside_pct');
    var keys = `
    <tr><td style="padding:16px 26px 0;">
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>
        ${kcell('현재가', _won(cur), '<span style="color:' + chgColor + ';font-weight:800;">' + fmt(chg, 2, false, true) + '%</span>')}
        ${kcell('종합 점수', pyStrF(r.overall_score) + '점', '100점 만점', _scoreColor(r.overall_score))}
        ${kcell('평균 매수 목표가', _won(get(plan, 'avg_entry')), '분할 매수 평균')}
        ${kcell('목표 주가', _won(get(plan, 'target_price')), upside !== null ? '상승여력 ' + fmt(upside, 1, false, true) + '%' : '', '#be123c')}
        ${kcell('손절가', _won(get(plan, 'stop_loss')), '손익비 ' + pyStrF(get(plan, 'risk_reward')) + ' : 1', '#1d4ed8')}
      </tr></table>
      <div style="margin-top:12px;padding:12px 14px;background:#fff1f2;border:1px solid #fecdd3;border-radius:10px;font-size:13.5px;font-weight:700;color:#881337;line-height:1.55;">
        📌 ${_e(r.one_line)}
      </div>
    </td></tr>`;

    var points = r.investment_points.map(function (p, i) {
      return '<tr><td style="vertical-align:top;padding:4px 8px 4px 0;width:22px;"><div style="background:#0f172a;color:#fff;border-radius:50%;width:20px;height:20px;line-height:20px;text-align:center;font-size:11px;font-weight:800;">' + (i + 1) + '</div></td>' +
        '<td style="font-size:13px;color:#1e293b;padding:4px 0;line-height:1.5;">' + _e(p) + '</td></tr>';
    }).join('');
    var secPoints = _section('Investment Points · 핵심 투자 포인트', '<table cellpadding="0" cellspacing="0" width="100%">' + points + '</table>');

    var labels = { technical: '차트 · 기술적 분석', fundamental: '결산 · 밸류에이션', market: '시장 상황', news: '뉴스 · 시장 조사', expert: '방송 전문가 원칙' };
    var scoreRows = Object.keys(r.scores).map(function (k) {
      var v = r.scores[k];
      return '<tr><td style="font-size:12px;font-weight:700;color:#334155;padding:5px 8px 5px 0;width:130px;white-space:nowrap;">' + labels[k] + '</td>' +
        '<td style="padding:5px 0;">' + _bar(v, _scoreColor(v), 12) + '</td>' +
        '<td style="font-size:12px;font-weight:800;color:' + _scoreColor(v) + ';padding:5px 0 5px 8px;width:48px;text-align:right;">' + fmt(v, 0) + '점</td></tr>';
    }).join('');
    var secScores = _section('Scorecard · 항목별 매수 매력도', '<table cellpadding="0" cellspacing="0" width="100%">' + scoreRows + '</table>');

    function idxCell(name, d) {
      var p = pyFloat(or(get(d, 'change_pct'), 0));
      var c = p > 0 ? '#e11d48' : (p < 0 ? '#2563eb' : '#475569');
      return '<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;width:33%;">' +
        '<div style="font-size:11px;color:#64748b;font-weight:700;">' + name + '</div>' +
        '<div style="font-size:15px;font-weight:900;">' + _e(_has(d, 'price') ? d.price : '-') + '</div>' +
        '<div style="font-size:12px;font-weight:800;color:' + c + ';">' + (p > 0 ? '▲' : (p < 0 ? '▼' : '-')) + ' ' + fmt(p, 2, false, true) + '%</div></td>';
    }

    var toneC = ({ '강세': '#e11d48', '약세': '#2563eb' })[mkt.tone] || '#475569';
    var heads = mkt.headlines.slice(0, 4).map(function (h) { return '<li style="margin-bottom:3px;">' + _e(h.title) + '</li>'; }).join('');
    var secMarket = _section(
      'Market · 시장 상황 분석',
      '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr>' + idxCell('KOSPI', mkt.kospi) + idxCell('KOSDAQ', mkt.kosdaq) +
      '<td style="padding:10px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:11px;color:#64748b;font-weight:700;">시장 톤</div>' +
      '<div style="font-size:17px;font-weight:900;color:' + toneC + ';">' + _e(mkt.tone) + '</div></td></tr></table>' +
      '<div style="font-size:13px;color:#334155;line-height:1.6;margin-top:10px;">' + _e(r.market_view) + '</div>' +
      (heads ? '<ul style="font-size:12px;color:#475569;padding-left:18px;margin:8px 0 0;">' + heads + '</ul>' : '')
    );

    // Technical
    var pos52 = or(get(tech, 'pos_52w_pct'), 0);
    var pos52Str = typeof pos52 === 'number' && pos52 !== 0 ? pyStrF(pos52) : pyStr(pos52);
    var rsi = get(tech, 'rsi14');
    var rsiV = or(rsi, 50);
    var rsiC = rsiV < 30 ? '#2563eb' : (rsiV > 70 ? '#be123c' : '#059669');
    var maRows = [['5일선', get(tech, 'ma5')], ['20일선', get(tech, 'ma20')], ['60일선', get(tech, 'ma60')], ['120일선', get(tech, 'ma120')]].map(function (nv) {
      var n = nv[0], v = nv[1];
      return '<tr><td style="font-size:12px;color:#475569;padding:3px 6px;">' + n + '</td><td style="font-size:12px;font-weight:700;text-align:right;padding:3px 6px;">' + _won(v) + '</td>' +
        '<td style="font-size:11.5px;text-align:right;padding:3px 6px;color:' + ((truthy(v) && cur >= v) ? '#e11d48' : '#2563eb') + ';">' +
        (truthy(v) ? (cur >= v ? '현재가 위' : '현재가 아래') : '-') + '</td></tr>';
    }).join('');
    var zones = or(get(vp, 'zones_desc'), []);
    var zVols = zones.map(function (z) { return pyFloat(or(get(z, 'volume_pct'), 0)); });
    var mxZ = zVols.length ? pyMax.apply(null, zVols) : 1;
    var zoneRows = zones.map(function (z) {
      var isCur = truthy(get(z, 'is_current'));
      var barColor = isCur ? '#2563eb' : (truthy(get(z, 'is_poc')) ? '#e11d48' : (get(z, 'role') === 'RESISTANCE' ? '#f59e0b' : '#10b981'));
      return '<tr><td style="font-size:11.5px;color:#334155;padding:3px 6px;white-space:nowrap;' + (isCur ? 'font-weight:800;' : '') + '">' +
        fmt(pyInt(z.price_min), 0, true) + '~' + fmt(pyInt(z.price_max), 0, true) + '</td>' +
        '<td style="padding:3px 0;width:60%;">' + _bar(pyFloat(or(get(z, 'volume_pct'), 0)) / mxZ * 100, barColor, 9) + '</td>' +
        '<td style="font-size:11px;padding:3px 6px;text-align:right;color:#475569;white-space:nowrap;">' + (isCur ? '📍현재 ' : '') + pyStrF(get(z, 'volume_pct')) + '%</td></tr>';
    }).join('');
    var res = or(get(vp, 'resistance_zone'), {});
    var sup = or(get(vp, 'support_zone'), {});
    var macdHist = or(get(tech, 'macd_hist'), 0);
    var bpStr = _has(vp, 'breakout_probability_pct') ? pyStrF(vp.breakout_probability_pct) : '-';
    var secTech = _section(
      'Technical · 차트 기술적 분석',
      `
        <table width="100%" cellpadding="0" cellspacing="0"><tr>
          <td style="vertical-align:top;width:50%;padding-right:10px;">
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:4px;">이동평균선 · <span style="color:#be123c;">${_e(get(tech, 'alignment'))}</span></div>
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;">${maRows}</table>
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin:10px 0 4px;">52주 가격 위치 ${pos52Str}%</div>
            ${_bar(pos52, 'linear-gradient(90deg,#3b82f6,#e11d48)', 12)}
            <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="font-size:10.5px;color:#2563eb;">최저 ${_won(get(tech, 'low_52w'))}</td><td style="font-size:10.5px;color:#e11d48;text-align:right;">최고 ${_won(get(tech, 'high_52w'))}</td></tr></table>
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin:10px 0 4px;">RSI(14) <span style="color:${rsiC};">${_num(rsi, '', 1)}</span> <span style="font-size:10.5px;color:#64748b;">(30↓ 과매도 · 70↑ 과열)</span></div>
            ${_bar(or(rsi, 0), rsiC, 12)}
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px;border-collapse:collapse;">
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">MACD 히스토그램</td><td style="font-size:11.5px;font-weight:800;text-align:right;color:${macdHist > 0 ? '#e11d48' : '#2563eb'};">${_num(get(tech, 'macd_hist'))} (${macdHist > 0 ? '매수 우위' : '매도 우위'})</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">볼린저밴드 위치</td><td style="font-size:11.5px;font-weight:800;text-align:right;">${_num(get(tech, 'bb_position_pct'), '%', 1)}</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">20일 이격도</td><td style="font-size:11.5px;font-weight:800;text-align:right;">${_num(get(tech, 'disparity20'), '%', 1)}</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">일평균 변동폭(ATR)</td><td style="font-size:11.5px;font-weight:800;text-align:right;">${_won(get(tech, 'atr'))} (${_num(get(tech, 'atr_pct'), '%')})</td></tr>
              <tr><td style="font-size:11.5px;color:#475569;padding:3px 0;">수익률 5일 / 20일 / 60일</td><td style="font-size:11.5px;font-weight:800;text-align:right;">${_num(get(tech, 'ret_5d'), '%', 1)} / ${_num(get(tech, 'ret_20d'), '%', 1)} / ${_num(get(tech, 'ret_60d'), '%', 1)}</td></tr>
            </table>
          </td>
          <td style="vertical-align:top;width:50%;padding-left:10px;">
            <div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:4px;">가격대별 매물대 (최근 90거래일)</div>
            <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;">${zoneRows}</table>
            <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;"><tr>
              <td style="background:#fffbeb;border:1px solid #fde68a;padding:7px;font-size:11px;color:#92400e;width:50%;">🧱 다음 저항<br/><strong>${truthy(get(vp, 'is_blue_sky')) ? '매물 공백' : _won(get(res, 'price_min')) + '~' + _won(get(res, 'price_max'))}</strong></td>
              <td style="background:#ecfdf5;border:1px solid #a7f3d0;padding:7px;font-size:11px;color:#065f46;">🛡️ 핵심 지지<br/><strong>${_won(get(sup, 'price_min'))}~${_won(get(sup, 'price_max'))}</strong></td>
            </tr></table>
            <div style="font-size:12px;font-weight:800;margin-top:8px;">돌파 가능성 ${bpStr}% · ${_e(_has(vp, 'breakout_label') ? vp.breakout_label : '')}</div>
            ${_bar(or(get(vp, 'breakout_probability_pct'), 0), '#e11d48', 9)}
          </td>
        </tr></table>
        <div style="font-size:13px;color:#334155;line-height:1.6;margin-top:10px;background:#f8fafc;padding:10px 12px;border-radius:8px;">${_e(r.technical_view)}</div>
        `
    );

    // Fundamental
    var valCells = [
      ['PBR', _num(get(fund, 'pbr'), '배')],
      ['PER', _num(get(fund, 'per'), '배')],
      ['ROE', _num(get(fund, 'roe'), '%')],
      ['EPS', _num(get(fund, 'eps'), '원', 0)],
      ['배당수익률', _num(get(fund, 'dividend_yield'), '%')],
      ['외국인 비중', _num(get(fund, 'foreign_rate'), '%')],
    ].map(function (lv) {
      return '<td style="padding:8px;border:1px solid #e2e8f0;text-align:center;"><div style="font-size:10.5px;color:#64748b;font-weight:700;">' + lv[0] +
        '</div><div style="font-size:14px;font-weight:900;">' + lv[1] + '</div></td>';
    }).join('');
    var finHtml = _finTable([
      ['매출액', or(get(fund, 'annual_revenue'), [])],
      ['영업이익', or(get(fund, 'annual_op_income'), [])],
      ['당기순이익', or(get(fund, 'annual_net_income'), [])],
      ['영업이익률', or(get(fund, 'annual_op_margin'), [])],
    ]);
    var qHtml = _finTable([['분기 매출액', or(get(fund, 'quarter_revenue'), [])], ['분기 영업이익', or(get(fund, 'quarter_op_income'), [])]]);
    var secFund = _section(
      'Fundamental · 결산 실적 & 밸류에이션',
      '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:10px;"><tr>' + valCells + '</tr></table>' +
      '<div style="font-size:12px;font-weight:800;margin:6px 0 4px;">연간 결산 실적 · 시가총액 ' + _e(or(get(fund, 'market_cap'), '-')) + '</div>' + finHtml +
      '<div style="font-size:12px;font-weight:800;margin:10px 0 4px;">분기 실적 추이</div>' + qHtml +
      '<div style="font-size:13px;color:#334155;line-height:1.6;margin-top:10px;background:#f8fafc;padding:10px 12px;border-radius:8px;">' + _e(r.fundamental_view) + '</div>'
    );

    // News
    var tagStyle = { '호재': 'background:#ffe4e6;color:#be123c;', '악재': 'background:#dbeafe;color:#1d4ed8;', '중립': 'background:#f1f5f9;color:#475569;' };
    var newsRows = news.items.map(function (n) {
      return '<tr><td style="padding:5px 6px 5px 0;width:44px;vertical-align:top;"><span style="' + tagStyle[n.sentiment] + 'font-size:10.5px;font-weight:800;padding:2px 6px;border-radius:6px;">' + n.sentiment + '</span></td>' +
        '<td style="font-size:12.5px;padding:5px 0;color:#1e293b;"><a href="' + _e(get(n, 'url')) + '" style="color:#1e293b;text-decoration:none;">' + _e(n.title) + '</a>' +
        ' <span style="font-size:10.5px;color:#94a3b8;">' + _e(get(n, 'press')) + ' · ' + _e(get(n, 'published_at')) + '</span></td></tr>';
    }).join('');
    var totalN = Math.max(1, news.items.length);
    var sentimentBar =
      '<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:8px;"><tr>' +
      '<td style="background:#e11d48;height:10px;width:' + fmtFixed(news.positive / totalN * 100, 0) + '%;"></td>' +
      '<td style="background:#cbd5e1;height:10px;width:' + fmtFixed(news.neutral / totalN * 100, 0) + '%;"></td>' +
      '<td style="background:#2563eb;height:10px;width:' + fmtFixed(news.negative / totalN * 100, 0) + '%;"></td></tr></table>' +
      '<div style="font-size:11.5px;color:#475569;margin-bottom:6px;">호재 ' + news.positive + ' · 중립 ' + news.neutral + ' · 악재 ' + news.negative +
      ' | 단기 시황 예상: <strong>' + _e(get(news, 'outlook_direction')) + '</strong> (확신도 ' + pyStrF(get(news, 'outlook_confidence')) + '%)</div>';
    var secNews = _section(
      'News & Research · 뉴스 · 시장 조사',
      sentimentBar + '<table width="100%" cellpadding="0" cellspacing="0">' + newsRows + '</table>' +
      '<div style="font-size:13px;color:#334155;line-height:1.6;margin-top:8px;">' + _e(r.news_view) + '</div>'
    );

    // Expert principles
    var expRows = expert.checks.map(function (c) {
      return '<tr><td style="padding:6px 8px 6px 0;width:28px;vertical-align:top;"><div style="width:24px;height:24px;line-height:24px;border-radius:50%;text-align:center;font-size:12px;font-weight:900;' +
        (c.passed ? 'background:#059669;color:#fff;' : 'background:#e2e8f0;color:#64748b;') + '">' + c.num + '</div></td>' +
        '<td style="padding:6px 0;"><div style="font-size:12.5px;font-weight:800;color:' + (c.passed ? '#065f46' : '#475569') + ';">' + _e(c.title) + ' ' + (c.passed ? '✅' : '⚠️') + '</div>' +
        '<div style="font-size:11.5px;color:#475569;">' + _e(c.note) + '</div>' +
        '<div style="font-size:11px;color:#94a3b8;">💬 ' + _e(c.advice) + '</div></td></tr>';
    }).join('');
    var secExpert = _section(
      'Expert Advice · 방송 전문가 조언 (실전 투자 원칙 ' + expert.passed + '/6 충족)',
      '<table width="100%" cellpadding="0" cellspacing="0">' + expRows + '</table>' +
      '<div style="font-size:13px;color:#78350f;line-height:1.6;margin-top:8px;background:#fffbeb;border:1px solid #fde68a;padding:10px 12px;border-radius:8px;">🎙️ ' + _e(r.expert_view) + '</div>',
      '#b45309'
    );

    // Trading plan
    var entryRows = plan.entries.map(function (e) {
      var gap = truthy(cur) ? (e.price / cur - 1) * 100 : 0;
      return '<tr><td style="padding:8px;border:1px solid #e2e8f0;font-size:12.5px;font-weight:800;">' + _e(e.label) + '</td>' +
        '<td style="padding:8px;border:1px solid #e2e8f0;font-size:14px;font-weight:900;color:#be123c;text-align:right;">' + _won(e.price) + '</td>' +
        '<td style="padding:8px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#475569;">현재가 대비 ' + fmt(gap, 1, false, true) + '%</td></tr>';
    }).join('');
    var secPlan = _section(
      'Trading Plan · 분할 매수 시나리오',
      '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">' +
      '<tr><th style="padding:7px;background:#f1f5f9;font-size:11px;text-align:left;">구분</th><th style="padding:7px;background:#f1f5f9;font-size:11px;text-align:right;">매수가</th><th style="padding:7px;background:#f1f5f9;font-size:11px;text-align:right;">괴리</th></tr>' +
      entryRows +
      '<tr><td style="padding:8px;border:1px solid #e2e8f0;font-size:12.5px;font-weight:800;color:#1d4ed8;">🚨 손절가 (-10% 원칙)</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:14px;font-weight:900;color:#1d4ed8;text-align:right;">' + _won(plan.stop_loss) + '</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#475569;">평균 매수가 ' + _won(plan.avg_entry) + '</td></tr>' +
      '<tr><td style="padding:8px;border:1px solid #e2e8f0;font-size:12.5px;font-weight:800;color:#be123c;">🎯 목표 주가</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:14px;font-weight:900;color:#be123c;text-align:right;">' + _won(plan.target_price) + '</td><td style="padding:8px;border:1px solid #e2e8f0;font-size:12px;text-align:right;color:#475569;">손익비 ' + pyStrF(get(plan, 'risk_reward')) + ' : 1</td></tr>' +
      '</table>',
      '#be123c'
    );

    // Risks & catalysts
    var riskLi = (get(r, 'risks', []) || []).map(function (x) { return '<li style="margin-bottom:4px;">' + _e(x) + '</li>'; }).join('');
    var catLi = (get(r, 'catalysts', []) || []).map(function (x) { return '<li style="margin-bottom:4px;">' + _e(x) + '</li>'; }).join('');
    var secRisk = _section(
      'Risks & Catalysts · 리스크 요인 및 상승 촉매',
      '<table width="100%" cellpadding="0" cellspacing="0"><tr>' +
      '<td style="vertical-align:top;width:50%;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px;"><div style="font-size:12px;font-weight:800;color:#1d4ed8;">⚠️ 리스크 요인</div><ul style="font-size:12px;color:#1e3a8a;padding-left:18px;margin:6px 0 0;">' + riskLi + '</ul></td>' +
      '<td style="width:10px;"></td>' +
      '<td style="vertical-align:top;width:50%;background:#fff1f2;border:1px solid #fecdd3;border-radius:8px;padding:10px;"><div style="font-size:12px;font-weight:800;color:#be123c;">🚀 상승 촉매</div><ul style="font-size:12px;color:#881337;padding-left:18px;margin:6px 0 0;">' + catLi + '</ul></td>' +
      '</tr></table>'
    );

    var footer = `
    <tr><td style="padding:18px 26px;background:#f1f5f9;font-size:10.5px;color:#64748b;line-height:1.6;">
      ${truthy(get(r, 'llm_error')) ? '⚠️ ' + _e(r.llm_error) + '<br/>' : ''}
      본 리포트는 한국 주식관리 대시보드가 공개 시세·결산·뉴스 데이터와 ${_e(r.llm_model)} 모델을 활용해 자동 생성한 참고 자료이며,
      투자 권유가 아닙니다. 최종 투자 판단과 책임은 투자자 본인에게 있습니다. · 생성 시각 ${_e(r.generated_at)}
    </td></tr>`;

    return (
      '<div style="background:#eef2f7;padding:16px 0;font-family:\'Pretendard\',\'Apple SD Gothic Neo\',\'Noto Sans KR\',\'Malgun Gothic\',sans-serif;">' +
      '<table width="100%" cellpadding="0" cellspacing="0" style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">' +
      header + keys + secPoints + secScores + secMarket + secTech + secFund + secNews + secExpert + secPlan + secRisk + footer +
      '</table></div>'
    );
  }

  function reportPlainText(r) {
    var plan = r.plan;
    var lines = [
      '[' + pyStr(r.rating) + '] ' + pyStr(r.name) + '(' + pyStr(r.ticker) + ') 관심종목 매수 타이밍 리포트 — ' + pyStr(r.generated_at),
      pyStr(r.one_line),
      '현재가 ' + _won(r.current_price) + ' / 종합 ' + pyStrF(r.overall_score) + '점',
      '분할 매수: ' + plan.entries.map(function (e) { return pyStr(e.label) + ' ' + _won(e.price); }).join(', '),
      '손절 ' + _won(plan.stop_loss) + ' / 목표 ' + _won(plan.target_price),
      '',
      '투자 포인트:',
    ].concat(r.investment_points.map(function (p) { return '- ' + pyStr(p); }));
    return lines.join('\n');
  }

  var AnalystReport = {
    EXPERT_PRINCIPLES: EXPERT_PRINCIPLES,
    REPORT_CACHE_TTL_SEC: REPORT_CACHE_TTL_SEC,
    computeTechnicals: computeTechnicals,
    summarizeFinancials: summarizeFinancials,
    summarizeMarket: summarizeMarket,
    summarizeNews: summarizeNews,
    evaluateExpertPrinciples: evaluateExpertPrinciples,
    buildRuleBasedPlan: buildRuleBasedPlan,
    generateWatchlistReport: generateWatchlistReport,
    renderReportHtml: renderReportHtml,
    reportPlainText: reportPlainText,
    clearCache: function (wid) {
      if (wid === undefined || wid === null) Object.keys(_REPORT_CACHE).forEach(function (k) { delete _REPORT_CACHE[k]; });
      else delete _REPORT_CACHE[pyInt(wid)];
    },
    _assembleReport: _assembleReport,
    _deps: _deps,
  };

  root.AnalystReport = AnalystReport;
  if (typeof module !== 'undefined' && module.exports) module.exports = AnalystReport;
})(typeof window !== 'undefined' ? window : globalThis);
