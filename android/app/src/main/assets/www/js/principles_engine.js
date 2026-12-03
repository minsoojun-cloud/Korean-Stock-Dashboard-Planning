/*
 * PrinciplesEngine — 1:1 JavaScript port of app/principles_engine.py (S3).
 *
 * Core investment philosophy engine:
 *   1. Confidence-scaled CSS gradients for the "예상 시황 신호등" badge.
 *   2. Multi-factor Buy Timing Score (0~100) + card background gradients for the watchlist.
 *   3. Mechanical stop-loss (-10%), trailing-stop take-profit, PBR = PER × ROE value-trap
 *      detection and "no blind averaging down" rules.
 *   4. Gemini (API key, via LlmClient) one-line outlook summary and 적정 매수/매도 가격 analysis
 *      with rule-based fallback.
 *
 * All returned objects keep the exact snake_case keys / Korean strings of the Python version.
 * Python number formatting semantics (round-half-even, str(float) "1.0", "{:+.1f}", "{:,}")
 * are reproduced by the helpers exposed as PrinciplesEngine._py (shared with analyst_report.js).
 *
 * Plain browser script (no modules): exposes window.PrinciplesEngine / globalThis.PrinciplesEngine.
 */
(function (root) {
  'use strict';

  // -------------------------------------------------------------------------
  // Python-compatible number / string helpers
  // -------------------------------------------------------------------------

  var _dv = new DataView(new ArrayBuffer(8));

  // Exact binary decomposition of a finite, non-negative double: x = mant * 2^exp.
  function _decompose(x) {
    _dv.setFloat64(0, x);
    var hi = _dv.getUint32(0);
    var lo = _dv.getUint32(4);
    var expBits = (hi >>> 20) & 0x7ff;
    var B = BigInt;
    var mant = (B(hi & 0xfffff) << B(32)) | B(lo);
    var e;
    if (expBits === 0) {
      e = -1074;
    } else {
      mant = mant | (B(1) << B(52));
      e = expBits - 1075;
    }
    return { mant: mant, exp: e };
  }

  // Python f"{x:.{n}f}" — correctly rounded (half-even on the exact binary value).
  function fmtFixed(x, n) {
    x = Number(x);
    n = n || 0;
    if (Number.isNaN(x)) return 'nan';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    var neg = x < 0 || Object.is(x, -0);
    if (typeof BigInt !== 'function') {
      // Very old WebView without BigInt: toFixed differs only on exact binary .5 ties.
      var tf = Math.abs(x).toFixed(n);
      return (neg ? '-' : '') + tf;
    }
    var B = BigInt;
    var ONE = B(1), TWO = B(2);
    var d = _decompose(Math.abs(x));
    var p10 = B(1);
    for (var i = 0; i < n; i++) p10 = p10 * B(10);
    var q;
    if (d.exp >= 0) {
      q = (d.mant << B(d.exp)) * p10;
    } else {
      var num = d.mant * p10;
      var den = ONE << B(-d.exp);
      q = num / den;
      var r2 = (num % den) * TWO;
      if (r2 > den || (r2 === den && (q & ONE) === ONE)) q = q + ONE;
    }
    var s = q.toString();
    if (n > 0) {
      while (s.length < n + 1) s = '0' + s;
      s = s.slice(0, s.length - n) + '.' + s.slice(s.length - n);
    }
    return (neg ? '-' : '') + s;
  }

  function _groupThousands(intPart) {
    return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  // Python format spec "[+][,].{d}f" for a number.
  function fmt(x, d, comma, plus) {
    var s = fmtFixed(x, d || 0);
    var sign = '';
    if (s.charAt(0) === '-') {
      sign = '-';
      s = s.slice(1);
    } else if (plus) {
      sign = '+';
    }
    if (comma && /^\d/.test(s)) {
      var dot = s.indexOf('.');
      var ip = dot >= 0 ? s.slice(0, dot) : s;
      var fp = dot >= 0 ? s.slice(dot) : '';
      s = _groupThousands(ip) + fp;
    }
    return sign + s;
  }

  // Python round(x) for floats -> int (banker's rounding).
  function pyRound(x) {
    x = Number(x);
    if (!isFinite(x)) return x;
    var f = Math.floor(x);
    var diff = x - f;
    var r;
    if (diff > 0.5) r = f + 1;
    else if (diff < 0.5) r = f;
    else r = (f % 2 === 0) ? f : f + 1;
    return r + 0; // normalise -0
  }

  // Python round(x, n) -> float.
  function pyRoundN(x, n) {
    x = Number(x);
    if (!isFinite(x)) return x;
    return Number(fmtFixed(x, n));
  }

  // Python int(x) for floats (truncation toward zero).
  function pyInt(x) {
    if (typeof x === 'boolean') return x ? 1 : 0;
    if (typeof x === 'string') {
      var s = x.trim().replace(/_/g, '');
      if (!/^[+-]?\d+$/.test(s)) throw new Error('ValueError: invalid literal for int(): ' + x);
      return parseInt(s, 10);
    }
    if (typeof x !== 'number' || !isFinite(x)) throw new Error('TypeError/ValueError: int(' + String(x) + ')');
    return Math.trunc(x) + 0;
  }

  // Python float(x): accepts numbers, bools and numeric strings; throws otherwise.
  function pyFloat(x) {
    if (typeof x === 'number') return x;
    if (typeof x === 'boolean') return x ? 1 : 0;
    if (typeof x === 'string') {
      var s = x.trim().replace(/_/g, '');
      if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return parseFloat(s);
      if (/^[+-]?(inf|infinity)$/i.test(s)) return s.charAt(0) === '-' ? -Infinity : Infinity;
      if (/^[+-]?nan$/i.test(s)) return NaN;
      throw new Error('ValueError: could not convert string to float: ' + x);
    }
    throw new Error('TypeError: float() argument must be a string or a real number');
  }

  // Python repr(float): shortest round-trip digits, "1.0", "1e+16", "1.5e-05".
  function pyReprFloat(x) {
    x = Number(x);
    if (Number.isNaN(x)) return 'nan';
    if (x === Infinity) return 'inf';
    if (x === -Infinity) return '-inf';
    if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
    var parts = Math.abs(x).toExponential().split('e');
    var digits = parts[0].replace('.', '');
    var exp = parseInt(parts[1], 10);
    var out;
    if (exp >= -4 && exp < 16) {
      if (exp >= 0) {
        if (digits.length <= exp + 1) {
          out = digits + '0'.repeat(exp + 1 - digits.length) + '.0';
        } else {
          out = digits.slice(0, exp + 1) + '.' + digits.slice(exp + 1);
        }
      } else {
        out = '0.' + '0'.repeat(-exp - 1) + digits;
      }
    } else {
      var ae = Math.abs(exp);
      out = digits.charAt(0) + (digits.length > 1 ? '.' + digits.slice(1) : '') +
        'e' + (exp < 0 ? '-' : '+') + (ae < 10 ? '0' + ae : String(ae));
    }
    return (x < 0 ? '-' : '') + out;
  }

  function _pyReprStr(s) {
    var q = (s.indexOf("'") >= 0 && s.indexOf('"') < 0) ? '"' : "'";
    var body = s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    if (q === "'") body = body.replace(/'/g, "\\'");
    return q + body + q;
  }

  function _pyRepr(v) {
    if (typeof v === 'string') return _pyReprStr(v);
    return pyStr(v);
  }

  // Python str(v). Numbers that are integral are rendered like Python ints.
  function pyStr(v) {
    if (v === null || v === undefined) return 'None';
    if (v === true) return 'True';
    if (v === false) return 'False';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') {
      if (Number.isInteger(v) && Math.abs(v) < 1e21) return String(v);
      return pyReprFloat(v);
    }
    if (Array.isArray(v)) return '[' + v.map(_pyRepr).join(', ') + ']';
    if (typeof v === 'object') {
      return '{' + Object.keys(v).map(function (k) { return _pyReprStr(k) + ': ' + _pyRepr(v[k]); }).join(', ') + '}';
    }
    return String(v);
  }

  // Python str(v) where v is known to be a Python float (so 62 -> "62.0").
  function pyStrF(v) {
    if (typeof v === 'number') return pyReprFloat(v);
    return pyStr(v);
  }

  // Python f"{v:+}" for a float.
  function fmtPlusF(v) {
    if (typeof v !== 'number') return pyStr(v);
    var s = pyReprFloat(v);
    return (s.charAt(0) === '-' || Number.isNaN(v)) ? s : '+' + s;
  }

  // Python truthiness.
  function truthy(v) {
    if (v === null || v === undefined || v === false) return false;
    if (typeof v === 'number') return v !== 0 && !Number.isNaN(v) ? true : (Number.isNaN(v));
    if (typeof v === 'string') return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return !!v;
  }

  // Python `a or b`.
  function or(a, b) {
    return truthy(a) ? a : b;
  }

  // Python max()/min() semantics (first element wins ties, NaN never replaces).
  function pyMax() {
    var best = arguments[0];
    for (var i = 1; i < arguments.length; i++) if (arguments[i] > best) best = arguments[i];
    return best;
  }

  function pyMin() {
    var best = arguments[0];
    for (var i = 1; i < arguments.length; i++) if (arguments[i] < best) best = arguments[i];
    return best;
  }

  // Python left-to-right sum() (Python 3.11 semantics, start=0).
  function pySum(arr) {
    var s = 0;
    for (var i = 0; i < arr.length; i++) s = s + arr[i];
    return s;
  }

  // Python dict.get(k, default): default only when the key is absent.
  function get(obj, key, dflt) {
    if (obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) return obj[key];
    return dflt === undefined ? null : dflt;
  }

  // Code-point aware slice (Python str[:n]).
  function pySlice(s, n) {
    return Array.from(String(s)).slice(0, n).join('');
  }

  // Python str.strip().
  function pyStrip(s) {
    return String(s).replace(/^[\s\u0085]+|[\s\u0085]+$/g, '');
  }

  // Python json.dumps(obj, ensure_ascii=False, default=str) (separators ", " / ": ").
  function pyJsonDumps(v) {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'number') {
      if (Number.isNaN(v)) return 'NaN';
      if (v === Infinity) return 'Infinity';
      if (v === -Infinity) return '-Infinity';
      return pyStr(v);
    }
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(pyJsonDumps).join(', ') + ']';
    if (typeof v === 'object') {
      return '{' + Object.keys(v).filter(function (k) { return v[k] !== undefined; }).map(function (k) {
        return JSON.stringify(k) + ': ' + pyJsonDumps(v[k]);
      }).join(', ') + '}';
    }
    return JSON.stringify(String(v));
  }

  var _py = {
    fmtFixed: fmtFixed,
    fmt: fmt,
    pyRound: pyRound,
    pyRoundN: pyRoundN,
    pyInt: pyInt,
    pyFloat: pyFloat,
    pyReprFloat: pyReprFloat,
    pyStr: pyStr,
    pyStrF: pyStrF,
    fmtPlusF: fmtPlusF,
    truthy: truthy,
    or: or,
    pyMax: pyMax,
    pyMin: pyMin,
    pySum: pySum,
    get: get,
    pySlice: pySlice,
    pyStrip: pyStrip,
    pyJsonDumps: pyJsonDumps,
  };

  function _llm() {
    if (root.LlmClient) return root.LlmClient;
    if (typeof require === 'function') {
      try { return require('./llm_client.js'); } catch (e) { /* ignore */ }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Keyword lexicons
  // -------------------------------------------------------------------------

  var BULLISH_KEYWORDS = [
    ['역대급', 18.0],
    ['어닝 서프라이즈', 22.0],
    ['서프라이즈', 16.0],
    ['사상 최대', 20.0],
    ['최대 실적', 20.0],
    ['영업익', 10.0],
    ['흑자전환', 20.0],
    ['자사주 소각', 24.0],
    ['자사주 매입', 18.0],
    ['주주환원', 18.0],
    ['밸류업', 15.0],
    ['배당 확대', 18.0],
    ['목표가 상향', 20.0],
    ['수주', 16.0],
    ['공급계약', 18.0],
    ['급등', 14.0],
    ['반등', 12.0],
    ['상승', 10.0],
    ['불기둥', 16.0],
    ['훈풍', 14.0],
    ['돌파', 12.0],
    ['신고가', 16.0],
    ['호조', 14.0],
    ['철회', 10.0],
  ];

  var BEARISH_KEYWORDS = [
    ['실적 쇼크', -24.0],
    ['어닝 쇼크', -24.0],
    ['적자전환', -22.0],
    ['적자', -15.0],
    ['급락', -18.0],
    ['하락', -10.0],
    ['붕괴', -18.0],
    ['사이드카', -14.0],
    ['유상증자', -22.0],
    ['중복상장', -18.0],
    ['목표가 하향', -20.0],
    ['우려', -10.0],
    ['불안', -10.0],
    ['실망감', -15.0],
    ['약세', -12.0],
    ['매도', -8.0],
    ['삭풍', -14.0],
    ['충격', -14.0],
    ['하회', -12.0],
  ];

  var _LLM_OUTLOOK_CACHE = {};

  // -------------------------------------------------------------------------
  // Gradients
  // -------------------------------------------------------------------------

  function computeOutlookGradient(direction, confidencePct) {
    var conf = pyMax(25.0, pyMin(99.0, pyFloat(confidencePct)));
    var norm = (conf - 25.0) / 74.0;
    var T = Math.trunc;
    var badgeBg, textColor, boxShadow, borderColor, alphaGlow;
    var r1, g1, b1, r2, g2, b2, r3, g3, b3;

    if (direction === '상승') {
      r1 = T(244 - norm * 85); g1 = T(63 - norm * 45); b1 = T(94 - norm * 37);
      r2 = T(251 - norm * 26); g2 = T(113 - norm * 84); b2 = T(133 - norm * 61);
      r3 = T(254 - norm * 3); g3 = T(205 - norm * 92); b3 = T(211 - norm * 78);
      alphaGlow = pyRoundN(0.18 + norm * 0.35, 2);
      badgeBg = 'linear-gradient(135deg, rgb(' + r1 + ',' + g1 + ',' + b1 + ') 0%, ' +
        'rgb(' + r2 + ',' + g2 + ',' + b2 + ') 52%, rgb(' + r3 + ',' + g3 + ',' + b3 + ') 100%)';
      textColor = conf >= 52 ? '#ffffff' : '#881337';
      boxShadow = '0 4px 14px rgba(225, 29, 72, ' + pyReprFloat(alphaGlow) + ')';
      borderColor = 'rgba(244, 63, 94, ' + pyReprFloat(pyRoundN(0.4 + norm * 0.5, 2)) + ')';
    } else if (direction === '하락') {
      r1 = T(96 - norm * 66); g1 = T(165 - norm * 107); b1 = T(250 - norm * 112);
      r2 = T(59 - norm * 22); g2 = T(130 - norm * 31); b2 = T(246 - norm * 11);
      r3 = T(191 - norm * 135); g3 = T(219 - norm * 30); b3 = T(254 - norm * 6);
      alphaGlow = pyRoundN(0.18 + norm * 0.35, 2);
      badgeBg = 'linear-gradient(135deg, rgb(' + r1 + ',' + g1 + ',' + b1 + ') 0%, ' +
        'rgb(' + r2 + ',' + g2 + ',' + b2 + ') 52%, rgb(' + r3 + ',' + g3 + ',' + b3 + ') 100%)';
      textColor = conf >= 52 ? '#ffffff' : '#1e3a8a';
      boxShadow = '0 4px 14px rgba(37, 99, 235, ' + pyReprFloat(alphaGlow) + ')';
      borderColor = 'rgba(59, 130, 246, ' + pyReprFloat(pyRoundN(0.4 + norm * 0.5, 2)) + ')';
    } else {
      r1 = T(100 - norm * 29); g1 = T(116 - norm * 31); b1 = T(139 - norm * 34);
      badgeBg = 'linear-gradient(135deg, rgb(' + r1 + ',' + g1 + ',' + b1 + ') 0%, ' +
        'rgb(100, 116, 139) 55%, rgb(148, 163, 184) 100%)';
      textColor = '#ffffff';
      boxShadow = '0 3px 10px rgba(100, 116, 139, 0.22)';
      borderColor = 'rgba(148, 163, 184, 0.55)';
    }

    return {
      badge_bg_gradient: badgeBg,
      text_color: textColor,
      box_shadow: boxShadow,
      border_color: borderColor,
    };
  }

  function computeBuyTimingBgGradient(buyScore) {
    var score = pyMax(0.0, pyMin(100.0, pyFloat(buyScore)));
    var intensity, a1, a2, a3, cardBg, borderCss, badgeGrad, statusLabel;

    if (score >= 70.0) {
      intensity = (score - 70.0) / 30.0;
      a1 = pyRoundN(0.14 + intensity * 0.22, 3);
      a2 = pyRoundN(0.07 + intensity * 0.14, 3);
      a3 = pyRoundN(0.02 + intensity * 0.06, 3);
      cardBg = 'linear-gradient(110deg, rgba(225, 29, 72, ' + pyReprFloat(a1) + ') 0%, ' +
        'rgba(244, 63, 94, ' + pyReprFloat(a2) + ') 48%, rgba(254, 242, 242, ' + pyReprFloat(a3) + ') 100%)';
      borderCss = 'rgba(225, 29, 72, ' + pyReprFloat(pyRoundN(0.35 + intensity * 0.45, 2)) + ')';
      badgeGrad = computeOutlookGradient('상승', score).badge_bg_gradient;
      statusLabel = score >= 80 ? '적극 분할매수 적기' : '매수 타이밍 진입';
    } else if (score >= 48.0) {
      intensity = (score - 48.0) / 22.0;
      a1 = pyRoundN(0.10 + intensity * 0.12, 3);
      a2 = pyRoundN(0.05 + intensity * 0.07, 3);
      cardBg = 'linear-gradient(110deg, rgba(217, 119, 6, ' + pyReprFloat(a1) + ') 0%, ' +
        'rgba(245, 158, 11, ' + pyReprFloat(a2) + ') 50%, rgba(248, 250, 252, 0.03) 100%)';
      borderCss = 'rgba(217, 119, 6, ' + pyReprFloat(pyRoundN(0.28 + intensity * 0.25, 2)) + ')';
      badgeGrad = 'linear-gradient(135deg, #b45309 0%, #d97706 52%, #fbbf24 100%)';
      statusLabel = '눌림목·분할매수 관찰';
    } else {
      intensity = (48.0 - score) / 48.0;
      a1 = pyRoundN(0.12 + intensity * 0.20, 3);
      a2 = pyRoundN(0.06 + intensity * 0.12, 3);
      cardBg = 'linear-gradient(110deg, rgba(37, 99, 235, ' + pyReprFloat(a1) + ') 0%, ' +
        'rgba(59, 130, 246, ' + pyReprFloat(a2) + ') 50%, rgba(239, 246, 255, 0.04) 100%)';
      borderCss = 'rgba(37, 99, 235, ' + pyReprFloat(pyRoundN(0.30 + intensity * 0.40, 2)) + ')';
      badgeGrad = computeOutlookGradient('하락', 50.0 + intensity * 45.0).badge_bg_gradient;
      statusLabel = '매수 보류 (모멘텀·ROE 확인)';
    }

    return {
      card_bg_gradient: cardBg,
      border_color: borderCss,
      badge_bg_gradient: badgeGrad,
      status_label: statusLabel,
    };
  }

  // -------------------------------------------------------------------------
  // News + price-flow outlook
  // -------------------------------------------------------------------------

  // Rule-only core shared by the async (LLM) and sync variants.
  function _outlookCore(ticker, stockName, changePct, newsList, llmModel, llmSummary, rawOverride) {
    var price_score = pyMax(-30.0, pyMin(30.0, changePct * 6.5));
    var raw_score = price_score;
    var matched = [];
    var bullHits = {};
    var bearHits = {};
    var bullOrder = [];
    var bearOrder = [];

    newsList.slice(0, 6).forEach(function (art) {
      var text = pyStr(get(art, 'title', '')) + ' ' + pyStr(get(art, 'summary', ''));
      BULLISH_KEYWORDS.forEach(function (kv) {
        var kw = kv[0], weight = kv[1];
        if (text.indexOf(kw) >= 0) {
          raw_score += weight * 0.55;
          if (!Object.prototype.hasOwnProperty.call(bullHits, kw)) { bullHits[kw] = 0.0; bullOrder.push(kw); }
          bullHits[kw] = bullHits[kw] + weight * 0.55;
          if (matched.length < 3 && matched.indexOf(kw) < 0) matched.push(kw);
        }
      });
      BEARISH_KEYWORDS.forEach(function (kv) {
        var kw = kv[0], weight = kv[1];
        if (text.indexOf(kw) >= 0) {
          raw_score += weight * 0.55;
          if (!Object.prototype.hasOwnProperty.call(bearHits, kw)) { bearHits[kw] = 0.0; bearOrder.push(kw); }
          bearHits[kw] = bearHits[kw] + weight * 0.55;
          if (matched.length < 3 && matched.indexOf(kw) < 0) matched.push(kw);
        }
      });
    });
    var news_score = raw_score - price_score;
    if (rawOverride !== undefined && rawOverride !== null) raw_score = rawOverride;

    var direction, confidence;
    if (raw_score >= 10.0) {
      direction = '상승';
      confidence = pyMin(96.0, pyRoundN(54.0 + pyMin(42.0, Math.abs(raw_score) * 0.85), 1));
    } else if (raw_score <= -10.0) {
      direction = '하락';
      confidence = pyMin(96.0, pyRoundN(54.0 + pyMin(42.0, Math.abs(raw_score) * 0.85), 1));
    } else {
      direction = '보합';
      confidence = pyRoundN(42.0 + (10.0 - Math.abs(raw_score)) * 1.5, 1);
    }

    var grad = computeOutlookGradient(direction, confidence);
    var chg2 = fmt(changePct, 2, false, true);

    var reason_summary;
    if (llmSummary) {
      reason_summary = llmSummary;
    } else if (newsList.length) {
      var topTitle = newsList[0].title;
      var kwStr = matched.length ? ' (핵심키워드: ' + matched.join(', ') + ')' : '';
      reason_summary = '[' + pyStr(newsList[0].press) + '] ' + pyStr(topTitle) + kwStr;
    } else {
      reason_summary = '당일 주가 흐름(' + chg2 + '%) 및 수급 기반 ' + direction + ' 전망';
    }

    var reason_details = [];
    reason_details.push(
      '① 당일 주가 흐름: 등락률 ' + chg2 + '% → 가격 모멘텀 점수 ' + fmt(price_score, 1, false, true) + '점 ' +
      '(등락률 × 6.5, 최대 ±30점 반영)'
    );
    var nNews = Math.min(newsList.length, 6);
    if (bullOrder.length || bearOrder.length) {
      var sortHits = function (order, hits) {
        return order.map(function (k) { return [k, hits[k]]; })
          .sort(function (a, b) { return (-Math.abs(a[1])) - (-Math.abs(b[1])); })
          .slice(0, 4)
          .map(function (kv) { return "'" + kv[0] + "'(" + fmt(kv[1], 1, false, true) + ')'; })
          .join(', ');
      };
      var bullTxt = sortHits(bullOrder, bullHits);
      var bearTxt = sortHits(bearOrder, bearHits);
      reason_details.push(
        '② 최근 뉴스 ' + nNews + '건 키워드 분석: 뉴스 점수 ' + fmt(news_score, 1, false, true) + '점' +
        (bullTxt ? ' · 호재 키워드 ' + bullTxt : '') +
        (bearTxt ? ' · 악재 키워드 ' + bearTxt : '')
      );
    } else if (newsList.length) {
      reason_details.push(
        '② 최근 뉴스 ' + nNews + '건에서 뚜렷한 호재/악재 키워드가 발견되지 않아 뉴스 점수는 0점으로 중립 처리했습니다.'
      );
    } else {
      reason_details.push('② 최근 관련 뉴스가 없어 가격 흐름 위주로 판단했습니다.');
    }
    reason_details.push(
      '③ 종합 점수 ' + fmt(raw_score, 1, false, true) + '점 → ' +
      (direction === '상승' ? "+10점 이상이므로 '상승' 예상" :
        (direction === '하락' ? "-10점 이하이므로 '하락' 예상" : "-10~+10점 범위이므로 '보합' 예상")) +
      ' · 점수 절대값이 클수록 확신도가 높아집니다 (현재 확신도 ' + pyReprFloat(confidence) + '%).'
    );
    if (llmSummary) reason_details.push('④ ' + llmModel + ' 요약: ' + llmSummary);
    if (newsList.length) {
      reason_details.push('📰 대표 뉴스: [' + pyStr(get(newsList[0], 'press', '')) + '] ' + pyStr(get(newsList[0], 'title', '')));
    }

    return {
      direction: direction,
      confidence_pct: confidence,
      raw_score: pyRoundN(raw_score, 1),
      price_score: pyRoundN(price_score, 1),
      news_score: pyRoundN(news_score, 1),
      reason_details: reason_details,
      reason_summary: reason_summary,
      llm_model_used: llmModel,
      gradient: grad,
      news: newsList.slice(0, 5),
      _raw_score_exact: raw_score,
    };
  }

  function _finishOutlook(o) {
    delete o._raw_score_exact;
    return o;
  }

  // Sync rule-based variant (Python analyze_stock_news_outlook(..., use_llm=False)).
  function analyzeStockNewsOutlookSync(ticker, stockName, changePct, newsList, llmModel) {
    newsList = newsList || [];
    llmModel = llmModel || 'gemini-3.8-flash';
    changePct = Number(changePct || 0);
    return _finishOutlook(_outlookCore(ticker, stockName, changePct, newsList, llmModel, null, null));
  }

  async function analyzeStockNewsOutlook(ticker, stockName, changePct, newsList, llmModel, useLlm) {
    newsList = newsList || [];
    llmModel = llmModel || 'gemini-3.8-flash';
    changePct = Number(changePct || 0);
    if (!useLlm) return analyzeStockNewsOutlookSync(ticker, stockName, changePct, newsList, llmModel);

    var cacheKey = ticker + ':' + llmModel + ':' + (newsList.length ? pyStr(newsList[0].title) : 'none');
    if (Object.prototype.hasOwnProperty.call(_LLM_OUTLOOK_CACHE, cacheKey)) {
      var cached = _LLM_OUTLOOK_CACHE[cacheKey];
      return _finishOutlook(_outlookCore(ticker, stockName, changePct, newsList, llmModel,
        cached.summary || null, cached.raw_score));
    }
    var base = _outlookCore(ticker, stockName, changePct, newsList, llmModel, null, null);
    if (!newsList.length) return _finishOutlook(base);

    var llmSummary = null;
    try {
      var client = _llm();
      if (client) {
        var headlines = newsList.slice(0, 5).map(function (n) { return '- ' + pyStr(n.title); }).join('\n');
        var prompt =
          "한국 주식 종목 '" + stockName + '(' + ticker + ")'의 당일 등락률은 " + fmt(changePct, 2, false, true) +
          '%이며 최근 뉴스는 다음과 같습니다:\n' +
          headlines + '\n' +
          '오늘 예상 시황을 한 문장(50자 이내)으로 요약해 주세요.';
        var txt = await client.generateText(llmModel, prompt);
        if (txt) {
          llmSummary = pySlice(pyStrip(txt), 90);
          if (llmSummary) {
            _LLM_OUTLOOK_CACHE[cacheKey] = { raw_score: base._raw_score_exact, summary: llmSummary };
          }
        }
      }
    } catch (e) {
      llmSummary = null;
    }
    if (!llmSummary) return _finishOutlook(base);
    return _finishOutlook(_outlookCore(ticker, stockName, changePct, newsList, llmModel, llmSummary, base._raw_score_exact));
  }

  // -------------------------------------------------------------------------
  // Global peer PBR reference
  // -------------------------------------------------------------------------

  var GLOBAL_PEER_PBR_CATALOG = {
    "005930": {
      sector: "글로벌 메모리·시스템 반도체",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Micron (MU)", pbr: 3.4 },
        { country: "일본", flag: "🇯🇵", company: "Tokyo Electron (8035)", pbr: 6.8 },
        { country: "대만", flag: "🇹🇼", company: "TSMC (2330)", pbr: 6.9 },
      ],
    },
    "000660": {
      sector: "AI HBM·메모리 반도체",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Micron (MU)", pbr: 3.4 },
        { country: "일본", flag: "🇯🇵", company: "Advantest (6857)", pbr: 11.2 },
        { country: "대만", flag: "🇹🇼", company: "TSMC (2330)", pbr: 6.9 },
      ],
    },
    "005490": {
      sector: "글로벌 철강·이차전지소재",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Nucor (NUE)", pbr: 1.8 },
        { country: "일본", flag: "🇯🇵", company: "일본제철 (5401)", pbr: 0.65 },
        { country: "대만", flag: "🇹🇼", company: "중화강철 (2002)", pbr: 1.05 },
      ],
    },
    "009150": {
      sector: "MLCC·고부가 패키지기판",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "TE Connectivity (TEL)", pbr: 3.7 },
        { country: "일본", flag: "🇯🇵", company: "무라타제작소 (6981)", pbr: 2.35 },
        { country: "대만", flag: "🇹🇼", company: "야교 Yageo (2327)", pbr: 1.95 },
      ],
    },
    "011000": {
      sector: "유전자백신·플라스미드 CDMO",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Moderna (MRNA)", pbr: 1.85 },
        { country: "일본", flag: "🇯🇵", company: "다카라바이오 (4974)", pbr: 1.15 },
        { country: "대만", flag: "🇹🇼", company: "고단백신 Medigen (6547)", pbr: 2.3 },
      ],
    },
    "028050": {
      sector: "글로벌 화공·에너지 플랜트 EPC",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Fluor (FLR)", pbr: 3.4 },
        { country: "일본", flag: "🇯🇵", company: "일휘홀딩스 JGC (1963)", pbr: 0.78 },
        { country: "대만", flag: "🇹🇼", company: "중정공정 CTCI (9933)", pbr: 2.15 },
      ],
    },
    "042660": {
      sector: "조선·LNG선·특수선 해양방산",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Huntington Ingalls (HII)", pbr: 2.35 },
        { country: "일본", flag: "🇯🇵", company: "미쓰비시중공업 (7011)", pbr: 3.45 },
        { country: "대만", flag: "🇹🇼", company: "대만국제조선 CSBC (2208)", pbr: 1.52 },
      ],
    },
    "045390": {
      sector: "철도신호제어·스마트모빌리티",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Wabtec (WAB)", pbr: 3.3 },
        { country: "일본", flag: "🇯🇵", company: "일본신호 (6741)", pbr: 0.75 },
        { country: "대만", flag: "🇹🇼", company: "대만고속철도 THSR (2633)", pbr: 2.35 },
      ],
    },
    "064260": {
      sector: "전자결제(PG)·디지털핀테크",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "PayPal (PYPL)", pbr: 3.95 },
        { country: "일본", flag: "🇯🇵", company: "GMO페이먼트 (3769)", pbr: 6.2 },
        { country: "대만", flag: "🇹🇼", company: "녹계과기 ECPay (6763)", pbr: 3.1 },
      ],
    },
    "088800": {
      sector: "5G 통신안테나·RF 전장부품",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "CommScope (COMM)", pbr: 2.1 },
        { country: "일본", flag: "🇯🇵", company: "NEC (6701)", pbr: 1.85 },
        { country: "대만", flag: "🇹🇼", company: "계기과기 WNC (6285)", pbr: 2.65 },
      ],
    },
    "102710": {
      sector: "반도체 식각액·프로세스케미칼",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Entegris (ENTG)", pbr: 4.45 },
        { country: "일본", flag: "🇯🇵", company: "동경응화공업 TOK (4186)", pbr: 2.3 },
        { country: "대만", flag: "🇹🇼", company: "교력화공 Sunlit (4764)", pbr: 2.85 },
      ],
    },
    "196170": {
      sector: "SC 제형변환 바이오 플랫폼",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Halozyme (HALO)", pbr: 18.5 },
        { country: "일본", flag: "🇯🇵", company: "쥬가이제약 (4519)", pbr: 6.7 },
        { country: "대만", flag: "🇹🇼", company: "약화국신 PharmaEssentia (6446)", pbr: 8.9 },
      ],
    },
    "233740": {
      sector: "기술·성장주 지수 레버리지 ETF",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "ProShares Ultra QQQ (QLD)", pbr: 7.2 },
        { country: "일본", flag: "🇯🇵", company: "TSE Growth 250 ETF (2516)", pbr: 2.85 },
        { country: "대만", flag: "🇹🇼", company: "Yuanta TPEx 50 ETF", pbr: 2.95 },
      ],
    },
    "290650": {
      sector: "인체조직 재생의학·의료기기",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Integra LifeSciences (IART)", pbr: 1.35 },
        { country: "일본", flag: "🇯🇵", company: "Olympus (7733)", pbr: 3.95 },
        { country: "대만", flag: "🇹🇼", company: "화광생기 Bionime (4736)", pbr: 1.8 },
      ],
    },
    "416180": {
      sector: "이차전지·ESS 버스바 전장부품",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "Littelfuse (LFUS)", pbr: 2.55 },
        { country: "일본", flag: "🇯🇵", company: "스미토모전공 (5802)", pbr: 0.95 },
        { country: "대만", flag: "🇹🇼", company: "무련-KY BizLink (3665)", pbr: 3.45 },
      ],
    },
    "449450": {
      sector: "글로벌 방위산업·항공우주 ETF",
      peers: [
        { country: "미국", flag: "🇺🇸", company: "iShares Defense ETF (ITA)", pbr: 4.8 },
        { country: "일본", flag: "🇯🇵", company: "미쓰비시중공업 (7011)", pbr: 3.45 },
        { country: "대만", flag: "🇹🇼", company: "한상항공 AIDC (2634)", pbr: 2.9 },
      ],
    },
  };

  function _p(country, flag, company, pbr) {
    return { country: country, flag: flag, company: company, pbr: pbr };
  }

  function _anyIn(keys, txt) {
    return keys.some(function (k) { return txt.indexOf(k) >= 0; });
  }

  function getGlobalPeerPbrReference(opts) {
    opts = opts || {};
    var ticker = opts.ticker;
    var stockName = opts.stockName !== undefined ? opts.stockName : opts.stock_name;
    var market = opts.market !== undefined && opts.market !== null ? opts.market : 'KOSPI';
    var krPbr = opts.krPbr !== undefined ? opts.krPbr : (opts.kr_pbr !== undefined ? opts.kr_pbr : null);
    var isEtf = opts.isEtf !== undefined ? opts.isEtf : (opts.is_etf !== undefined ? opts.is_etf : false);

    var tCode = pyStrip(ticker || '');
    var nameTxt = pyStrip(stockName || '');
    var sector, peers;

    if (Object.prototype.hasOwnProperty.call(GLOBAL_PEER_PBR_CATALOG, tCode)) {
      var entry = GLOBAL_PEER_PBR_CATALOG[tCode];
      sector = entry.sector;
      peers = entry.peers.map(function (p) { return Object.assign({}, p); });
    } else if (truthy(isEtf) || market === 'ETF' || _anyIn(['KODEX', 'TIGER', 'PLUS', 'ACE', 'RISE', 'SOL'], nameTxt)) {
      sector = '글로벌 대표지수·섹터 ETF';
      peers = [
        _p('미국', '🇺🇸', 'SPDR S&P 500 (SPY)', 4.85),
        _p('일본', '🇯🇵', 'NEXT FUNDS TOPIX (1306)', 1.45),
        _p('대만', '🇹🇼', 'Yuanta Taiwan 50 (0050)', 2.65),
      ];
    } else if (_anyIn(['바이오', '제약', '생명', '젠', '셀', '파마', '메디'], nameTxt)) {
      sector = '글로벌 바이오·헬스케어';
      peers = [
        _p('미국', '🇺🇸', 'Amgen (AMGN)', 8.40),
        _p('일본', '🇯🇵', '다이이찌산쿄 (4568)', 5.40),
        _p('대만', '🇹🇼', '약화국신 PharmaEssentia (6446)', 8.90),
      ];
    } else if (_anyIn(['반도체', '전자', '하이닉스', '테크', '칩', '소재'], nameTxt)) {
      sector = '글로벌 반도체·IT 소부장';
      peers = [
        _p('미국', '🇺🇸', 'Applied Materials (AMAT)', 7.60),
        _p('일본', '🇯🇵', 'Tokyo Electron (8035)', 6.80),
        _p('대만', '🇹🇼', 'TSMC (2330)', 6.90),
      ];
    } else if (_anyIn(['차', '모비스', '오토', '에코', '배터리', '에너지'], nameTxt)) {
      sector = '글로벌 모빌리티·이차전지';
      peers = [
        _p('미국', '🇺🇸', 'GM (GM) / Tesla', 2.85),
        _p('일본', '🇯🇵', 'Toyota (7203)', 1.15),
        _p('대만', '🇹🇼', 'Delta Electronics (2308)', 4.50),
      ];
    } else if (_anyIn(['금융', '지주', '은행', '증권', '화재', '보험'], nameTxt)) {
      sector = '글로벌 금융·지주';
      peers = [
        _p('미국', '🇺🇸', 'JPMorgan (JPM)', 1.95),
        _p('일본', '🇯🇵', '미쓰비시UFJ (8306)', 0.98),
        _p('대만', '🇹🇼', '푸방금융 Fubon (2881)', 1.35),
      ];
    } else {
      sector = '글로벌 동종 산업군 대표기업';
      peers = [
        _p('미국', '🇺🇸', 'Honeywell (HON)', 7.80),
        _p('일본', '🇯🇵', 'Hitachi 히타치 (6501)', 3.10),
        _p('대만', '🇹🇼', 'Foxconn 홍하이 (2317)', 1.85),
      ];
    }

    var peerAvg = pyRoundN(pySum(peers.map(function (p) { return pyFloat(p.pbr); })) / peers.length, 2);
    var note;
    if (krPbr !== null && krPbr !== undefined && krPbr > 0) {
      var gap = pyRoundN(((krPbr - peerAvg) / peerAvg) * 100.0, 1);
      if (gap <= -15.0) {
        note = '글로벌 피어 평균(' + fmt(peerAvg, 2) + '배) 대비 ' + fmt(gap, 1, false, true) + '% 저평가';
      } else if (gap >= 15.0) {
        note = '글로벌 피어 평균(' + fmt(peerAvg, 2) + '배) 대비 ' + fmt(gap, 1, false, true) + '% 프리미엄';
      } else {
        note = '글로벌 피어 평균(' + fmt(peerAvg, 2) + '배) 유사 수준 (' + fmt(gap, 1, false, true) + '%)';
      }
    } else {
      note = '글로벌 피어 평균 PBR ' + fmt(peerAvg, 2) + '배 참고';
    }

    return {
      sector: sector,
      kr_pbr: krPbr === undefined ? null : krPbr,
      peer_avg_pbr: peerAvg,
      comparison_note: note,
      peers: peers,
    };
  }

  // -------------------------------------------------------------------------
  // Holding evaluation
  // -------------------------------------------------------------------------

  function _opt(o, camel, snake, dflt) {
    if (o[camel] !== undefined) return o[camel];
    if (snake && o[snake] !== undefined) return o[snake];
    return dflt;
  }

  function evaluateHoldingPrinciples(o) {
    o = o || {};
    var buy_price = Number(_opt(o, 'buyPrice', 'buy_price', 0));
    var quantity = Number(_opt(o, 'quantity', 'quantity', 0));
    var stop_loss_price = Number(_opt(o, 'stopLossPrice', 'stop_loss_price', 0));
    var stop_loss_pct = Number(_opt(o, 'stopLossPct', 'stop_loss_pct', -10.0));
    var trailing_stop_pct = Number(_opt(o, 'trailingStopPct', 'trailing_stop_pct', -5.0));
    var peak_price = _opt(o, 'peakPrice', 'peak_price', 0);
    var current_price = Number(_opt(o, 'currentPrice', 'current_price', 0));
    var valuation = _opt(o, 'valuation', 'valuation', {}) || {};
    var outlook = _opt(o, 'outlook', 'outlook', {}) || {};
    var stock_name = _opt(o, 'stockName', 'stock_name', '');
    var buy_reason = _opt(o, 'buyReason', 'buy_reason', '');
    var memo = _opt(o, 'memo', 'memo', '');
    var ticker = _opt(o, 'ticker', 'ticker', '');
    var market = _opt(o, 'market', 'market', 'KOSPI');

    var effective_price = current_price > 0 ? current_price : buy_price;
    var updated_peak = pyMax(or(peak_price, buy_price), effective_price, buy_price);

    var invested_amount = pyRound(buy_price * quantity);
    var valuation_amount = pyRound(effective_price * quantity);
    var diff_amount = valuation_amount - invested_amount;
    var profit_pct = buy_price > 0 ? pyRoundN(((effective_price - buy_price) / buy_price) * 100.0, 2) : 0.0;

    var recommended_stop_loss_unit = pyRound(buy_price * 0.90);
    var recommended_stop_loss_total = pyRound(recommended_stop_loss_unit * quantity);
    var recommended_stop_loss_diff = recommended_stop_loss_total - invested_amount;

    var configured_stop_unit = stop_loss_price > 0 ? pyRound(stop_loss_price) : recommended_stop_loss_unit;
    var configured_stop_total = pyRound(configured_stop_unit * quantity);
    var stop_loss_buffer_pct = effective_price > 0
      ? pyRoundN(((effective_price - configured_stop_unit) / effective_price) * 100.0, 2)
      : 0.0;

    var peak_profit_pct = buy_price > 0 ? pyRoundN(((updated_peak - buy_price) / buy_price) * 100.0, 2) : 0.0;
    var drop_from_peak_pct = updated_peak > 0
      ? pyRoundN(((effective_price - updated_peak) / updated_peak) * 100.0, 2)
      : 0.0;
    var trailing_trigger_price = pyRound(updated_peak * (1.0 + trailing_stop_pct / 100.0));
    var trailing_trigger_total = pyRound(trailing_trigger_price * quantity);

    var pbr = get(valuation, 'pbr');
    var roe = get(valuation, 'roe');
    var is_etf = get(valuation, 'is_etf', false);
    var etf = truthy(is_etf);

    var signal;
    if (effective_price <= configured_stop_unit || profit_pct <= stop_loss_pct) {
      signal = {
        code: 'STOP_LOSS_TRIGGER',
        action: '기계적 손절매 권고',
        badge_style: 'critical_sell',
        principle_quote: '핵심 원칙 1: 치명적 손실을 피해야 다음 기회가 옵니다. 손실은 짧게 끊어내세요.',
        detail: '현재가(' + fmt(effective_price, 0, true) + '원)가 손절 기준가(' + fmt(configured_stop_unit, 0, true) +
          '원, ' + fmt(profit_pct, 2, false, true) + '%)에 ' +
          '도달했습니다. 감정을 배제하고 기계적으로 손실을 확정하세요.',
      };
    } else if (stop_loss_pct < profit_pct && profit_pct <= -5.0) {
      signal = {
        code: 'STOP_LOSS_WARNING',
        action: '손절선 접근 · 물타기 금지',
        badge_style: 'warning',
        principle_quote: '핵심 원칙 2: 예측이 빗나갔을 때 근거 없는 물타기는 계좌를 위험에 빠뜨립니다.',
        detail: '손절 기준선(' + fmt(configured_stop_unit, 0, true) + '원)까지 1주당 ' +
          fmt(effective_price - configured_stop_unit, 0, true) + '원 남았습니다. ' +
          '실적 턴어라운드 등 명확한 근거 없이 평단가를 낮추기 위한 추가 매수를 자제하세요.',
      };
    } else if (peak_profit_pct >= 10.0 && drop_from_peak_pct <= trailing_stop_pct && profit_pct > 0) {
      signal = {
        code: 'TRAILING_STOP_PROFIT',
        action: '추적 익절 신호 (어깨 매도)',
        badge_style: 'take_profit',
        principle_quote: '핵심 원칙 3: 오르는 주식은 추세를 타되, 고점을 찍고 꺾이는 어깨에서 분할 익절하라.',
        detail: '매수 후 최고가(' + fmt(updated_peak, 0, true) + '원, +' + fmt(peak_profit_pct, 1) + '%) 대비 ' +
          fmt(drop_from_peak_pct, 1) + '% 하락하여 ' +
          '추적익절선(' + fmt(trailing_trigger_price, 0, true) + '원)에 도달했습니다. 이익 실현(분할 매도) 적기입니다.',
      };
    } else if (!etf && (pbr !== null && pbr < 1.0) && (roe !== null && roe < 5.0)) {
      signal = {
        code: 'VALUE_TRAP_CAUTION',
        action: '저PBR 밸류트랩 점검',
        badge_style: 'caution',
        principle_quote: '밸류에이션 원칙: PBR = PER × ROE. ROE가 낮은 만년 저PBR 함정을 경계하라.',
        detail: 'PBR ' + fmt(pbr, 2) + '배로 자산 대비 저평가처럼 보이나 ROE가 ' + fmt(roe, 1) + '%로 낮습니다. ' +
          '수익성 개선 또는 주주환원(자사주 소각·배당)이 동반되는지 점검하세요.',
      };
    } else if (profit_pct >= 8.0 && get(outlook, 'direction') === '상승') {
      signal = {
        code: 'TREND_HOLD_WINNER',
        action: '주도주 추세 홀딩 (이익 극대화)',
        badge_style: 'winner_hold',
        principle_quote: '수익 극대화 원칙: 수익이 날 때 조급하게 팔지 말고 고점 대비 -5% 꺾일 때까지 길게 가져가라.',
        detail: '수익률 ' + fmt(profit_pct, 2, false, true) + '% 구간에서 시황도 호조입니다. 목표가를 미리 제한하지 말고 ' +
          '추적익절선(' + fmt(trailing_trigger_price, 0, true) + '원) 위에서는 추세를 끝까지 누리세요.',
      };
    } else {
      signal = {
        code: 'NORMAL_HOLD',
        action: '원칙 준수 보유 (분할 대응)',
        badge_style: 'normal_hold',
        principle_quote: '대응 원칙: 예측은 매수할 때 한 번만 하고, 이후에는 사전 설정한 원칙대로 대응한다.',
        detail: '손절선(' + fmt(configured_stop_unit, 0, true) + '원) 위에서 안정적으로 유지 중입니다. ' +
          '추적익절 기준가는 ' + fmt(trailing_trigger_price, 0, true) + '원입니다.',
      };
    }

    var reason_txt = pyStrip(buy_reason || '');
    var memo_txt = pyStrip(memo || '');
    var name_txt = pyStrip(stock_name || '');

    var p1_passed = name_txt.indexOf('레버리지') < 0 && profit_pct > -20.0;
    var p1_reason = p1_passed
      ? '치명적 손실(-20% 초과) 및 과도한 레버리지 회피 준수'
      : '치명적 손실 구간(-20% 이하) 또는 레버리지 종목 주의';

    var is_val_trap = !etf && (pbr !== null && pbr < 1.0) && (roe !== null && roe < 5.0);
    var is_neg_roe = !etf && (roe !== null && roe < 0.0);
    var p2_passed = !is_val_trap && !is_neg_roe;
    var p2_reason = p2_passed
      ? 'PBR·ROE 가치 기준 부합 (저수익 밸류트랩 아님)'
      : 'ROE 부진 또는 만년 저PBR 밸류트랩 점검 필요';

    var has_multagi = reason_txt.indexOf('물타기') >= 0 || memo_txt.indexOf('물타기') >= 0;
    var p3_passed = reason_txt.length > 0 && !has_multagi;
    var p3_reason = p3_passed
      ? '매수 이유 기록 완료 및 무작정 물타기 금지 준수'
      : (has_multagi ? '무작정 물타기 주의' : '매매일지에 구체적 매수 이유를 기록해 주세요');

    var p4_passed = effective_price > configured_stop_unit && profit_pct > stop_loss_pct;
    var p4_reason = p4_passed
      ? '손절단가(' + fmt(configured_stop_unit, 0, true) + '원) 위에서 안정 유지 중'
      : '손절단가(' + fmt(configured_stop_unit, 0, true) + '원) 하회 — 비자발적 장기투자 방치 주의';

    var p5_passed = signal.code !== 'TRAILING_STOP_PROFIT' && profit_pct > stop_loss_pct;
    var p5_reason = p5_passed
      ? '추세 홀딩 및 추적익절 기준(' + fmt(trailing_trigger_price, 0, true) + '원) 준수'
      : '고점 대비 하락 추적익절 신호 또는 추세 이탈 점검';

    var p6_passed = profit_pct >= 0.0 || (reason_txt.length > 0 && memo_txt.length > 0);
    var p6_reason = p6_passed
      ? '수익 우위 주도주 유지 또는 매매일지 복기 기록 완료'
      : '손실 약세 종목(리밸런싱 점검 대상) · 복기 메모 기록 필요';

    var principle_checks = [
      { num: 1, title: '치명적 손실 회피·집중', passed: p1_passed, reason: p1_reason },
      { num: 2, title: 'PBR×ROE 가치 분석', passed: p2_passed, reason: p2_reason },
      { num: 3, title: '매수이유 기록·물타기 금지', passed: p3_passed, reason: p3_reason },
      { num: 4, title: '-10% 기계적 손절 준수', passed: p4_passed, reason: p4_reason },
      { num: 5, title: '추세 홀딩·어깨 익절', passed: p5_passed, reason: p5_reason },
      { num: 6, title: '강한종목 유지·일지 복기', passed: p6_passed, reason: p6_reason },
    ];

    var stage_defs = [
      { idx: 0, title: '🚨 즉시손절', sub: '(-10% 이하)', solid_bg: '#e11d48', soft_bg: '#ffe4e6', border: '#f43f5e', text: '#881337' },
      { idx: 1, title: '⚠️ 손절주의', sub: '(경계 구간)', solid_bg: '#d97706', soft_bg: '#fef3c7', border: '#f59e0b', text: '#92400e' },
      { idx: 2, title: '🟢 원칙보유', sub: '(정상 구간)', solid_bg: '#059669', soft_bg: '#d1fae5', border: '#10b981', text: '#065f46' },
      { idx: 3, title: '🔥 추세홀딩', sub: '(주도주 상승)', solid_bg: '#7c3aed', soft_bg: '#ede9fe', border: '#8b5cf6', text: '#4c1d95' },
      { idx: 4, title: '💰 어깨익절', sub: '(고점 -5%↓)', solid_bg: '#2563eb', soft_bg: '#dbeafe', border: '#3b82f6', text: '#1e40af' },
    ];

    var active_stages;
    if (effective_price <= configured_stop_unit || profit_pct <= stop_loss_pct) {
      active_stages = profit_pct >= stop_loss_pct - 1.5 ? [0, 1] : [0];
    } else if (stop_loss_pct < profit_pct && profit_pct <= -5.0) {
      if (profit_pct <= stop_loss_pct + 2.5 || stop_loss_buffer_pct <= 2.5) active_stages = [0, 1];
      else if (profit_pct >= -6.5) active_stages = [1, 2];
      else active_stages = [1];
    } else if (signal.code === 'TRAILING_STOP_PROFIT') {
      active_stages = profit_pct >= 8.0 ? [3, 4] : [4];
    } else if (signal.code === 'VALUE_TRAP_CAUTION') {
      active_stages = [1, 2];
    } else if (profit_pct >= 8.0) {
      if (drop_from_peak_pct <= -2.0) active_stages = [3, 4];
      else if (profit_pct < 12.0 || get(outlook, 'direction') !== '상승') active_stages = [2, 3];
      else active_stages = [3];
    } else {
      if (-5.0 < profit_pct && profit_pct <= -2.5) active_stages = [1, 2];
      else if (4.0 <= profit_pct && profit_pct < 8.0) active_stages = [2, 3];
      else active_stages = [2];
    }

    var is_straddling = active_stages.length === 2;
    var container_bg, container_border, active_tile_bg, stage_summary_label;
    if (is_straddling) {
      var sA = stage_defs[active_stages[0]];
      var sB = stage_defs[active_stages[1]];
      container_bg = 'linear-gradient(135deg, ' + sA.soft_bg + ' 0%, ' + sB.soft_bg + ' 100%)';
      container_border = sB.border;
      active_tile_bg = 'linear-gradient(135deg, ' + sA.solid_bg + ' 0%, ' + sB.solid_bg + ' 100%)';
      stage_summary_label = sA.title + ' ↔ ' + sB.title + ' (두 구간 걸침 · 그라데이션)';
    } else {
      var sOnly = stage_defs[active_stages[0]];
      container_bg = 'linear-gradient(135deg, ' + sOnly.soft_bg + ' 0%, #ffffff 100%)';
      container_border = sOnly.border;
      active_tile_bg = 'linear-gradient(135deg, ' + sOnly.solid_bg + ' 0%, ' + sOnly.border + ' 100%)';
      stage_summary_label = sOnly.title + ' 구간';
    }

    var timing_spectrum = {
      active_stages: active_stages,
      is_straddling: is_straddling,
      stage_summary_label: stage_summary_label,
      container_bg: container_bg,
      container_border: container_border,
      active_tile_bg: active_tile_bg,
      stages: stage_defs,
    };

    var global_peer_pbr = getGlobalPeerPbrReference({
      ticker: ticker,
      stockName: stock_name,
      market: market,
      krPbr: pbr,
      isEtf: is_etf,
    });

    return {
      current_price: effective_price,
      updated_peak_price: updated_peak,
      invested_amount: invested_amount,
      valuation_amount: valuation_amount,
      diff_amount: diff_amount,
      profit_pct: profit_pct,
      recommended_stop_loss_unit: recommended_stop_loss_unit,
      recommended_stop_loss_total: recommended_stop_loss_total,
      recommended_stop_loss_diff: recommended_stop_loss_diff,
      configured_stop_loss_unit: configured_stop_unit,
      configured_stop_loss_total: configured_stop_total,
      stop_loss_buffer_pct: stop_loss_buffer_pct,
      peak_profit_pct: peak_profit_pct,
      drop_from_peak_pct: drop_from_peak_pct,
      trailing_trigger_price: trailing_trigger_price,
      trailing_trigger_total: trailing_trigger_total,
      signal: signal,
      timing_spectrum: timing_spectrum,
      global_peer_pbr: global_peer_pbr,
      principle_checks: principle_checks,
      passed_principles_count: principle_checks.filter(function (c) { return c.passed; }).length,
    };
  }

  // -------------------------------------------------------------------------
  // Watchlist buy timing
  // -------------------------------------------------------------------------

  function evaluateWatchlistBuyTiming(targetBuyPrice, quote, valuation, outlook) {
    quote = quote || {};
    valuation = valuation || {};
    outlook = outlook || {};
    var current_price = or(get(quote, 'current_price'), 0.0);
    var change_pct = or(get(quote, 'change_pct'), 0.0);
    var pbr = get(valuation, 'pbr');
    var roe = get(valuation, 'roe');
    var per = get(valuation, 'per');
    var is_etf = get(valuation, 'is_etf', false);
    var high_52w = get(valuation, 'high_52w');
    var low_52w = get(valuation, 'low_52w');

    var val_score, val_note;
    if (truthy(is_etf)) {
      val_score = 28.0;
      val_note = '시장 대표 ETF (분할·적립식 매수 적합)';
    } else if (pbr !== null && roe !== null) {
      var vtail = '(ROE ' + fmt(roe, 1) + '% · PBR ' + fmt(pbr, 2) + '배)';
      if (roe >= 12.0 && pbr <= 1.5) {
        val_score = 35.0; val_note = '최적 저평가 우량주 ' + vtail;
      } else if (roe >= 10.0 && pbr <= 2.8) {
        val_score = 30.0; val_note = '고수익 주도주 ' + vtail;
      } else if (roe >= 7.0 && pbr <= 1.2) {
        val_score = 26.0; val_note = '자산가치 저평가 양호 ' + vtail;
      } else if (pbr < 1.0 && roe < 5.0) {
        val_score = 9.0;
        val_note = '만년 저PBR 가치함정 주의 (PBR ' + fmt(pbr, 2) + '배이나 ROE ' + fmt(roe, 1) + '% 부진)';
      } else {
        val_score = 19.0; val_note = '밸류에이션 중립 ' + vtail;
      }
    } else {
      val_score = 20.0;
      val_note = 'PER ' + (truthy(per) ? pyStrF(per) : '-') + '배 / PBR ' + (truthy(pbr) ? pyStrF(pbr) : '-') + '배';
    }

    var price_score = 15.0;
    var price_note = '현재가 흐름 관찰 구간';
    if (truthy(targetBuyPrice) && targetBuyPrice > 0 && current_price > 0) {
      var gap_pct = ((current_price - targetBuyPrice) / targetBuyPrice) * 100.0;
      if (gap_pct <= 0) {
        price_score = 25.0;
        price_note = '희망 매수가(' + fmt(targetBuyPrice, 0, true) + '원) 이하 도달 (' + fmt(gap_pct, 1, false, true) + '%)';
      } else if (gap_pct <= 3.5) {
        price_score = 22.0;
        price_note = '희망 매수가(' + fmt(targetBuyPrice, 0, true) + '원) 근접 (' + fmt(gap_pct, 1, false, true) + '%)';
      } else if (gap_pct <= 8.0) {
        price_score = 16.0;
        price_note = '희망 매수가 대비 ' + fmt(gap_pct, 1, false, true) + '% 상회 (분할 접근)';
      } else {
        price_score = 9.0;
        price_note = '희망 매수가 대비 ' + fmt(gap_pct, 1, false, true) + '% 높음 (추격매수 주의)';
      }
    } else if (truthy(high_52w) && truthy(low_52w) && high_52w > low_52w && current_price > 0) {
      var pos_52w = (current_price - low_52w) / (high_52w - low_52w);
      if (0.12 <= pos_52w && pos_52w <= 0.48) {
        price_score = 23.0;
        price_note = '52주 바닥 확인 후 무릎 구간 (위치 ' + fmt(pos_52w * 100, 0) + '%)';
      } else if (pos_52w < 0.12) {
        price_score = 14.0;
        price_note = '52주 신저가 부근 (' + fmt(pos_52w * 100, 0) + '%) — 바닥 지지 확인 필요';
      } else {
        price_score = 16.0;
        price_note = '52주 가격 위치 ' + fmt(pos_52w * 100, 0) + '%';
      }
    }

    var direction = get(outlook, 'direction', '보합');
    var conf = get(outlook, 'confidence_pct', 50.0);
    var news_score, news_note;
    if (direction === '상승') {
      news_score = pyMin(25.0, pyRoundN(15.0 + (conf - 50.0) * 0.22, 1));
      news_note = '시황·뉴스 호조 (상승 확신 ' + fmt(conf, 0) + '%)';
    } else if (direction === '하락') {
      news_score = pyMax(4.0, pyRoundN(12.0 - (conf - 50.0) * 0.18, 1));
      news_note = '단기 악재·조정 뉴스 우세 (하락 주의 ' + fmt(conf, 0) + '%)';
    } else {
      news_score = 14.0;
      news_note = '시황 뉴스 중립·보합';
    }

    var trend_score, trend_note;
    if (-1.5 <= change_pct && change_pct <= 3.0) {
      trend_score = 13.5;
      trend_note = '과열 없는 안정적 수급 (' + fmt(change_pct, 2, false, true) + '%)';
    } else if (change_pct > 6.0) {
      trend_score = 8.0;
      trend_note = '단기 급등(' + fmt(change_pct, 2, false, true) + '%)으로 추격매수(FOMO) 주의';
    } else if (change_pct < -4.0) {
      trend_score = 7.5;
      trend_note = '당일 낙폭 확대(' + fmt(change_pct, 2, false, true) + '%) — 진정 확인 후 진입';
    } else {
      trend_score = 11.5;
      trend_note = '당일 등락 ' + fmt(change_pct, 2, false, true) + '%';
    }

    var total_score = pyRoundN(pyMin(99.0, pyMax(5.0, val_score + price_score + news_score + trend_score)), 1);
    var bg = computeBuyTimingBgGradient(total_score);

    return {
      buy_timing_score: total_score,
      status_label: bg.status_label,
      card_bg_gradient: bg.card_bg_gradient,
      border_color: bg.border_color,
      badge_bg_gradient: bg.badge_bg_gradient,
      factors: {
        valuation: { score: val_score, max: 35, note: val_note },
        price_position: { score: price_score, max: 25, note: price_note },
        news_sentiment: { score: news_score, max: 25, note: news_note },
        market_trend: { score: trend_score, max: 15, note: trend_note },
      },
      synthesis_summary: val_note + ' · ' + price_note + ' · ' + news_note,
    };
  }

  // -------------------------------------------------------------------------
  // Portfolio compliance
  // -------------------------------------------------------------------------

  function computePortfolioCompliance(holdingsEvaluated) {
    holdingsEvaluated = holdingsEvaluated || [];
    if (!holdingsEvaluated.length) {
      return {
        score: 100,
        grade: 'A+',
        concentration_ok: true,
        weakest_holding: null,
        coaching_messages: ['보유 종목을 등록하고 매수 이유와 손절 예정가를 기록해 보세요.'],
      };
    }

    var score = 100;
    var messages = [];
    var count = holdingsEvaluated.length;

    var concentration_ok = count <= 5;
    if (!concentration_ok) {
      score -= Math.min(20, (count - 5) * 5);
      messages.push('현재 보유 종목이 ' + count + '개입니다. 리스크 집중 관리를 위해 5개 이내로 압축을 권장합니다.');
    } else {
      messages.push('보유 종목 수(' + count + "개)가 '5종목 이내 집중 투자' 원칙에 부합합니다.");
    }

    var stopBreaches = holdingsEvaluated
      .filter(function (h) { return h.evaluation.signal.code === 'STOP_LOSS_TRIGGER'; })
      .map(function (h) { return pyStr(h.name); });
    if (stopBreaches.length) {
      score -= 25 * stopBreaches.length;
      messages.push('⚠️ 손절 기준선 이탈 종목(' + stopBreaches.join(', ') +
        ')이 있습니다! 큰 손실 방지를 위해 기계적 손절 원칙을 실행하세요.');
    }

    var missing = holdingsEvaluated
      .filter(function (h) { return !pyStrip(or(get(h, 'buy_reason'), '')); })
      .map(function (h) { return pyStr(h.name); });
    if (missing.length) {
      score -= Math.min(15, 5 * missing.length);
      messages.push('매매일지 매수 이유가 비어 있는 종목(' + missing.join(', ') + ')이 있습니다. 왜 매수했는지 기록하세요.');
    }

    var sorted = holdingsEvaluated.slice().sort(function (a, b) {
      var x = a.evaluation.profit_pct, y = b.evaluation.profit_pct;
      return x < y ? -1 : (x > y ? 1 : 0);
    });
    var weakest = sorted.length ? sorted[0] : null;
    var weakest_info = null;
    if (weakest && holdingsEvaluated.length >= 2) {
      weakest_info = {
        ticker: weakest.ticker,
        name: weakest.name,
        profit_pct: weakest.evaluation.profit_pct,
        advice: "리밸런싱/현금 확보 1순위: '" + pyStr(weakest.name) + "' (" +
          fmt(weakest.evaluation.profit_pct, 2, false, true) + '%) — ' +
          '포트폴리오 조정 시 수익이 가장 덜 난 종목부터 점검하세요.',
      };
    }

    score = Math.max(10, Math.min(100, score));
    var grade = score >= 95 ? 'S' : (score >= 85 ? 'A' : (score >= 70 ? 'B' : 'C'));

    return {
      score: score,
      grade: grade,
      concentration_ok: concentration_ok,
      weakest_holding: weakest_info,
      coaching_messages: messages,
    };
  }

  // -------------------------------------------------------------------------
  // 적정 매수 / 매도 가격 분석 (LLM + 규칙 기반 Fallback)
  // -------------------------------------------------------------------------

  function roundKrxTick(price) {
    var x = pyFloat(price);
    var p = x > 1.0 ? x : 1.0;
    var tick;
    if (p < 2000) tick = 1;
    else if (p < 5000) tick = 5;
    else if (p < 20000) tick = 10;
    else if (p < 50000) tick = 50;
    else if (p < 200000) tick = 100;
    else if (p < 500000) tick = 500;
    else tick = 1000;
    return pyRound(p / tick) * tick;
  }

  function _isEmpty(o) {
    return !o || (typeof o === 'object' && Object.keys(o).length === 0);
  }

  function ruleBasedPriceStrategy(holding, cur, valuation, volumeProfile, marketIndices) {
    holding = holding || {};
    valuation = valuation || {};
    volumeProfile = volumeProfile || {};
    marketIndices = marketIndices || {};
    var buy_price = pyFloat(or(get(holding, 'buy_price'), cur));
    var stop_pct = pyFloat(or(get(holding, 'stop_loss_pct'), -10.0));
    var stop_price = or(pyFloat(or(get(holding, 'stop_loss_price'), 0.0)), buy_price * (1 + stop_pct / 100.0));
    var peak = pyMax(pyFloat(or(get(holding, 'peak_price'), 0.0)), cur, buy_price);
    var trail_pct = pyFloat(or(get(holding, 'trailing_stop_pct'), -5.0));

    var sup = or(get(volumeProfile, 'support_zone'), {});
    var res = or(or(get(volumeProfile, 'next_resistance_zone'), get(volumeProfile, 'resistance_zone')), {});
    var ma20 = pyFloat(or(get(volumeProfile, 'ma20'), cur));
    var ma60 = pyFloat(or(get(volumeProfile, 'ma60'), cur));
    var blue_sky = truthy(get(volumeProfile, 'is_blue_sky'));

    var sup_min = pyFloat(or(get(sup, 'price_min'), cur * 0.93));
    var sup_max = pyFloat(or(get(sup, 'price_max'), cur * 0.97));
    if (sup_max >= cur) {
      sup_max = pyMin(cur * 0.985, ma20 < cur ? ma20 : cur * 0.97);
      sup_min = pyMin(sup_min, sup_max * 0.96);
    }
    var buy_low = roundKrxTick(pyMax(sup_min, stop_price * 1.02));
    var buy_high = roundKrxTick(pyMax(buy_low, pyMin(sup_max, cur * 0.99)));

    var sell_low, sell_high;
    if (blue_sky || _isEmpty(res) || pyFloat(or(get(res, 'price_min'), 0)) <= cur) {
      sell_low = roundKrxTick(cur * 1.08);
      sell_high = roundKrxTick(cur * 1.15);
    } else {
      sell_low = roundKrxTick(pyMax(cur * 1.01, pyFloat(get(res, 'price_min'))));
      sell_high = roundKrxTick(pyMax(sell_low, pyFloat(or(get(res, 'price_max'), sell_low * 1.04))));
    }

    var trailing_stop = roundKrxTick(peak * (1 + trail_pct / 100.0));
    var kosdaq = pyFloat(or(get(or(get(marketIndices, 'KOSDAQ'), {}), 'change_pct'), 0.0));
    var kospi = pyFloat(or(get(or(get(marketIndices, 'KOSPI'), {}), 'change_pct'), 0.0));
    var avgIdx = (kosdaq + kospi) / 2;
    var mkt_tone = avgIdx > 0.7 ? '강세' : (avgIdx < -0.7 ? '약세' : '중립');
    var pbr = get(valuation, 'pbr');

    var profit_pct = buy_price > 0 ? (cur - buy_price) / buy_price * 100.0 : 0.0;
    var action;
    if (cur <= stop_price) action = '원칙 손절 우선 (추가 매수 금지)';
    else if (profit_pct >= 15 && cur < trailing_stop * 1.01) action = '어깨 익절 구간 · 분할 매도 고려';
    else if (mkt_tone === '약세') action = '관망 우선 · 지지 매물대 확인 후 분할 접근';
    else action = '보유 유지 · 지지 구간 분할 매수 / 저항 구간 분할 매도';

    return {
      action: action,
      buy_zone: { low: buy_low, high: buy_high },
      sell_zone: { low: sell_low, high: sell_high },
      stop_loss: roundKrxTick(stop_price),
      trailing_stop: trailing_stop,
      market_tone: mkt_tone,
      rationale: [
        '시장: KOSPI ' + fmt(kospi, 2, false, true) + '% / KOSDAQ ' + fmt(kosdaq, 2, false, true) + '% → ' + mkt_tone + ' 흐름',
        '하단 지지 매물대 ' + fmt(pyInt(sup_min), 0, true) + '~' + fmt(pyInt(sup_max), 0, true) + '원 · 20일선 ' +
          fmt(pyInt(ma20), 0, true) + '원 · 60일선 ' + fmt(pyInt(ma60), 0, true) + '원 근처를 매수 후보로 설정',
        blue_sky
          ? '현재가가 최근 차트 최고 구간(매물 공백)에 있어 상단 매물대가 없으므로 +8~15% 목표 구간을 분할 매도 후보로 설정'
          : '상단 저항 매물대 ' + fmt(sell_low, 0, true) + '~' + fmt(sell_high, 0, true) + '원 구간을 분할 매도 후보로 설정',
        '원칙 손절선 ' + fmt(pyInt(stop_price), 0, true) + '원 · 고점 대비 ' + fmt(trail_pct, 0) + '% 추적 익절선 ' +
          fmt(trailing_stop, 0, true) + '원',
        truthy(pbr) ? 'PBR ' + pyStrF(pbr) + '배' : 'PBR 정보 없음 (ETF 또는 데이터 미제공)',
      ],
    };
  }

  function _errName(e, fallback) {
    if (e && e.pyName) return e.pyName;
    if (e && e.name && e.name !== 'Error') return e.name;
    return fallback || 'Exception';
  }

  // opts: {holding, quote, valuation, news, volumeProfile, marketIndices, llmModel, useLlm=true}
  async function buildPriceStrategy(opts) {
    opts = opts || {};
    var holding = opts.holding || {};
    var quote = opts.quote || {};
    var valuation = opts.valuation || {};
    var news = opts.news || [];
    var volumeProfile = opts.volumeProfile || opts.volume_profile || {};
    var marketIndices = opts.marketIndices || opts.market_indices || {};
    var llmModel = opts.llmModel || opts.llm_model || 'gemini-3.8-flash';
    var useLlm = opts.useLlm === undefined ? true : !!opts.useLlm;

    var cur = pyFloat(or(or(get(quote, 'current_price'), get(holding, 'buy_price')), 0.0));
    var rule = ruleBasedPriceStrategy(holding, cur, valuation, volumeProfile, marketIndices);

    var mi = {};
    Object.keys(marketIndices || {}).forEach(function (k) {
      var v = marketIndices[k] || {};
      mi[k] = { price: get(v, 'price'), change_pct: get(v, 'change_pct') };
    });
    var context = {
      '종목': pyStr(get(holding, 'name')) + '(' + pyStr(get(holding, 'ticker')) + ')',
      '현재가': cur,
      '당일등락률': get(quote, 'change_pct'),
      '매수평단가': get(holding, 'buy_price'),
      '보유수량': get(holding, 'quantity'),
      '원칙손절가': rule.stop_loss,
      '추적익절가': rule.trailing_stop,
      'PBR': get(valuation, 'pbr'),
      'PER': get(valuation, 'per'),
      'ROE': get(valuation, 'roe'),
      '52주최고': get(valuation, 'high_52w'),
      '52주최저': get(valuation, 'low_52w'),
      '20일평균가': get(volumeProfile, 'ma20'),
      '60일평균가': get(volumeProfile, 'ma60'),
      '지지매물대': get(volumeProfile, 'support_zone'),
      '다음저항매물대': or(get(volumeProfile, 'next_resistance_zone'), get(volumeProfile, 'resistance_zone')),
      '상단매물비중': get(volumeProfile, 'overhead_supply_pct'),
      '매물공백(신고가권)': get(volumeProfile, 'is_blue_sky'),
      '돌파가능성': get(volumeProfile, 'breakout_probability_pct'),
      '시장지수': mi,
      '최근뉴스': (news || []).slice(0, 5).map(function (n) { return get(n, 'title'); }),
      '매수이유': get(holding, 'buy_reason'),
    };

    var result = {
      source: 'rule',
      llm_model: llmModel,
      current_price: cur,
    };
    Object.keys(rule).forEach(function (k) { result[k] = rule[k]; });
    result.summary = rule.action + ' — 매수 ' + fmt(rule.buy_zone.low, 0, true) + '~' + fmt(rule.buy_zone.high, 0, true) +
      '원 / 매도 ' + fmt(rule.sell_zone.low, 0, true) + '~' + fmt(rule.sell_zone.high, 0, true) + '원';

    if (!useLlm) return result;

    try {
      var client = _llm();
      if (!client) {
        var e0 = new Error('LlmClient unavailable');
        e0.pyName = 'ImportError';
        throw e0;
      }
      var prompt =
        '당신은 한국 주식 리스크 관리 중심의 애널리스트입니다. 아래 데이터(JSON)를 종합하여 ' +
        '이 종목을 지금 추가 매수한다면 적정 매수 가격대, 매도(익절)한다면 적정 매도 가격대를 분석해 주세요. ' +
        '원칙: 손실 -10% 기계적 손절, 물타기 금지, 추세 홀딩 후 고점 대비 하락 시 분할 익절, 매물대(지지/저항) 고려.\n' +
        '데이터: ' + pyJsonDumps(context) + '\n' +
        '반드시 아래 JSON 형식으로만 답하세요 (가격은 원 단위 정수):\n' +
        '{"action": "한 줄 행동 제안", "buy_zone": {"low": 0, "high": 0}, "sell_zone": {"low": 0, "high": 0}, ' +
        '"stop_loss": 0, "market_tone": "강세|중립|약세", "rationale": ["근거1", "근거2", "근거3"], "summary": "2~3문장 종합 의견"}';
      var txtRaw = await client.generateText(llmModel, prompt);
      if (txtRaw === null || txtRaw === undefined) {
        var e1 = new Error(client.lastError || 'LLM call failed');
        e1.pyName = client.lastErrorCode || 'LlmError';
        throw e1;
      }
      var txt = pyStrip(txtRaw || '');
      var m = txt.match(/\{[\s\S]*\}/);
      if (m) {
        var data;
        try {
          data = JSON.parse(m[0]);
        } catch (pe) {
          pe.pyName = 'JSONDecodeError';
          throw pe;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          var e2 = new Error('not a dict');
          e2.pyName = 'AttributeError';
          throw e2;
        }
        var bz = or(get(data, 'buy_zone'), {});
        var sz = or(get(data, 'sell_zone'), {});
        if (truthy(get(bz, 'low')) && truthy(get(sz, 'low'))) {
          var rationaleSrc = or(get(data, 'rationale'), rule.rationale);
          var rationaleList = Array.isArray(rationaleSrc)
            ? rationaleSrc
            : (typeof rationaleSrc === 'string' ? Array.from(rationaleSrc) : Object.keys(rationaleSrc));
          var upd = {
            source: 'llm',
            action: pyStr(or(get(data, 'action'), rule.action)),
            buy_zone: { low: roundKrxTick(bz.low), high: roundKrxTick(or(get(bz, 'high'), bz.low)) },
            sell_zone: { low: roundKrxTick(sz.low), high: roundKrxTick(or(get(sz, 'high'), sz.low)) },
            stop_loss: roundKrxTick(or(get(data, 'stop_loss'), rule.stop_loss)),
            market_tone: pyStr(or(get(data, 'market_tone'), rule.market_tone)),
            rationale: rationaleList.map(pyStr).slice(0, 6),
            summary: pyStr(or(get(data, 'summary'), result.summary)),
          };
          Object.keys(upd).forEach(function (k) { result[k] = upd[k]; });
        }
      }
    } catch (exc) {
      result.llm_error = 'LLM 호출 실패로 규칙 기반 분석 결과를 표시합니다 (' + _errName(exc, 'Exception') + ')';
    }

    return result;
  }

  var PrinciplesEngine = {
    BULLISH_KEYWORDS: BULLISH_KEYWORDS,
    BEARISH_KEYWORDS: BEARISH_KEYWORDS,
    GLOBAL_PEER_PBR_CATALOG: GLOBAL_PEER_PBR_CATALOG,
    computeOutlookGradient: computeOutlookGradient,
    computeBuyTimingBgGradient: computeBuyTimingBgGradient,
    analyzeStockNewsOutlook: analyzeStockNewsOutlook,
    analyzeStockNewsOutlookSync: analyzeStockNewsOutlookSync,
    getGlobalPeerPbrReference: getGlobalPeerPbrReference,
    evaluateHoldingPrinciples: evaluateHoldingPrinciples,
    evaluateWatchlistBuyTiming: evaluateWatchlistBuyTiming,
    computePortfolioCompliance: computePortfolioCompliance,
    roundKrxTick: roundKrxTick,
    ruleBasedPriceStrategy: ruleBasedPriceStrategy,
    buildPriceStrategy: buildPriceStrategy,
    clearLlmCache: function () { Object.keys(_LLM_OUTLOOK_CACHE).forEach(function (k) { delete _LLM_OUTLOOK_CACHE[k]; }); },
    _py: _py,
  };

  root.PrinciplesEngine = PrinciplesEngine;
  if (typeof module !== 'undefined' && module.exports) module.exports = PrinciplesEngine;
})(typeof window !== 'undefined' ? window : globalThis);
