/*
 * MarketService — 1:1 JavaScript port of app/market_service.py (+ kst_now /
 * is_krx_market_open from app/database.py) for the standalone Android app (S2).
 *
 * All network calls go through NativeHttp (js/native_http.js). Return objects
 * keep the exact Python snake_case keys/shapes. In-memory cache TTLs are the
 * same as Python: valuation 600s, news 300s, top briefing 90s, chart bars 300s,
 * financials 3600s.
 */
(function (root) {
  'use strict';

  function _http() {
    var h = root.NativeHttp;
    if (!h && typeof require === 'function') {
      try { h = require('./native_http.js'); } catch (e) { h = null; }
    }
    if (!h) throw new Error('NativeHttp is not loaded');
    return h;
  }

  var HEADERS = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8',
  };

  var _VALUATION_CACHE = {};
  var _NEWS_CACHE = {};
  var _VOLUME_PROFILE_CACHE = {};
  var _TOP_BRIEFING_CACHE = { ts: 0.0, data: null };
  var _FINANCIALS_CACHE = {};

  function _nowTs() { return Date.now() / 1000; }

  // ---------------------------------------------------------------------------
  // Python-compatibility helpers
  // ---------------------------------------------------------------------------

  /** Python round(x, nd): exact-binary-value rounding with ties to even. nd=0 -> integer. */
  function pyRound(x, nd) {
    nd = nd || 0;
    if (x === null || x === undefined || !isFinite(x)) return x;
    var neg = x < 0;
    var ax = Math.abs(x);
    if (ax >= 1e21) return x;
    var exact = ax.toFixed(100); // exact decimal expansion of the binary double
    var dot = exact.indexOf('.');
    var tail = exact.slice(dot + 1 + nd);
    var isTie = tail.charAt(0) === '5' && /^0*$/.test(tail.slice(1));
    var res;
    if (isTie) {
      var kept = exact.slice(0, dot + 1 + nd).replace(/\.$/, '');
      var lastDigit = parseInt(kept.replace('.', '').slice(-1), 10);
      if (lastDigit % 2 === 0) {
        res = Number(kept); // round down (truncate) to even
      } else {
        res = Number(kept) + Math.pow(10, -nd);
        res = Number(res.toFixed(nd));
      }
    } else {
      res = Number(ax.toFixed(nd));
    }
    if (neg) res = -res;
    if (res === 0) res = 0; // normalise -0
    return res;
  }

  /** Python float(v) semantics for strings/numbers; throws on invalid. */
  function pyFloat(v) {
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    var s = String(v).trim();
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return parseFloat(s);
    if (/^[-+]?inf(inity)?$/i.test(s)) return s.charAt(0) === '-' ? -Infinity : Infinity;
    throw new Error('could not convert string to float: ' + JSON.stringify(v));
  }

  /** Python truthiness for JSON-ish values. */
  function truthy(v) {
    if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
    if (typeof v === 'number' && isNaN(v)) return true;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') return Object.keys(v).length > 0;
    return true;
  }

  /** Python `a or b`. */
  function or_(a, b) { return truthy(a) ? a : b; }

  /** Python dict.get(key, default). */
  function pget(obj, key, def) {
    if (obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
    return def === undefined ? null : def;
  }

  /** Python str() for JSON-ish values. */
  function pyStr(v) {
    if (v === null || v === undefined) return 'None';
    if (v === true) return 'True';
    if (v === false) return 'False';
    if (typeof v === 'number') return pyFloatRepr(v);
    return String(v);
  }

  /** Python repr of a float (e.g. 5.0 -> "5.0"). */
  function pyFloatRepr(x) {
    if (typeof x !== 'number') return String(x);
    if (!isFinite(x)) return isNaN(x) ? 'nan' : (x > 0 ? 'inf' : '-inf');
    if (Number.isInteger(x) && Math.abs(x) < 1e16) return x.toFixed(1);
    return String(x);
  }

  /** Python f"{x:+.Nf}" / f"{x:.Nf}" (round-half-even on exact value). */
  function pyFixed(x, nd, withSign) {
    var v = Number(x);
    var s = Math.abs(pyRound(v, nd)).toFixed(nd);
    if (v < 0 || Object.is(v, -0)) return '-' + s; // Python keeps the sign, e.g. '-0.00'
    return (withSign ? '+' : '') + s;
  }

  /** Python f"{n:,}" for integers. */
  function fmtComma(n) {
    var v = Math.trunc(Number(n));
    var neg = v < 0;
    var s = String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + s;
  }

  /** Python slicing s[:n] by code points. */
  function pySlice(s, n) { return Array.from(String(s)).slice(0, n).join(''); }
  function pyLen(s) { return Array.from(String(s)).length; }

  function _unescape(s) { return String(s).split('&quot;').join('"').split('&amp;').join('&'); }

  // ---------------------------------------------------------------------------
  // KST time helpers (← app/database.py)
  // ---------------------------------------------------------------------------

  /**
   * kst_now(): returns a "KST-shifted" Date (like Python's naive KST datetime):
   * read wall-clock fields with getUTC*(). Flagged with __kst=true.
   */
  function kstNow(baseDate) {
    var base = baseDate instanceof Date ? baseDate.getTime() : Date.now();
    var d = new Date(base + 9 * 3600 * 1000);
    d.__kst = true;
    return d;
  }

  /** Convert input to KST wall-clock Date (getUTC* = KST fields). */
  function toKst(now) {
    if (now === undefined || now === null) return kstNow();
    if (now instanceof Date) {
      if (now.__kst) return now;
      return kstNow(now); // real instant -> KST wall clock
    }
    if (typeof now === 'string') {
      // 'YYYY-MM-DD[ T]HH:MM[:SS]' interpreted as KST wall-clock time
      var m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(now.trim());
      if (m) {
        var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
        d.__kst = true;
        return d;
      }
      return kstNow(new Date(now));
    }
    if (typeof now === 'number') return kstNow(new Date(now));
    return kstNow();
  }

  function _pad(n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; }

  /** strftime subset (%Y %m %d %H %M %S) on a KST wall-clock date. */
  function formatKst(d, fmt) {
    var k = toKst(d);
    return String(fmt || '%Y-%m-%d %H:%M:%S').replace(/%([YmdHMS%])/g, function (_, c) {
      switch (c) {
        case 'Y': return _pad(k.getUTCFullYear(), 4);
        case 'm': return _pad(k.getUTCMonth() + 1);
        case 'd': return _pad(k.getUTCDate());
        case 'H': return _pad(k.getUTCHours());
        case 'M': return _pad(k.getUTCMinutes());
        case 'S': return _pad(k.getUTCSeconds());
        default: return '%';
      }
    });
  }

  /**
   * is_krx_market_open(now_dt=None): Mon-Fri 08:30~15:40 KST.
   * `now`: undefined (current time) | Date (a real instant, or a kstNow()-style
   * KST-shifted Date) | 'YYYY-MM-DD HH:MM[:SS]' string in KST wall-clock time.
   */
  function isKrxMarketOpen(now) {
    var k = toKst(now);
    var dow = k.getUTCDay(); // 0=Sun..6=Sat
    if (dow === 0 || dow === 6) return false;
    var hhmm = k.getUTCHours() * 100 + k.getUTCMinutes();
    return hhmm >= 830 && hhmm <= 1540;
  }

  // ---------------------------------------------------------------------------
  // _clean_number
  // ---------------------------------------------------------------------------
  function cleanNumber(val) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'number') return val;
    if (typeof val === 'boolean') return val ? 1 : 0;
    var s = String(val)
      .split(',').join('')
      .split('배').join('')
      .split('원').join('')
      .split('%').join('')
      .split('+').join('')
      .trim();
    if (!s || s === 'N/A' || s === '-') return null;
    try {
      return pyFloat(s);
    } catch (e) {
      return null;
    }
  }

  function _get(url, timeoutSec, charset) {
    return _http().request({ method: 'GET', url: url, headers: HEADERS, charset: charset || null, timeoutMs: (timeoutSec || 7) * 1000 });
  }

  // ---------------------------------------------------------------------------
  // fetch_realtime_quotes
  // ---------------------------------------------------------------------------
  async function fetchRealtimeQuotes(tickers) {
    var set = {};
    (tickers || []).forEach(function (t) {
      if (t && String(t).trim()) set[String(t).trim()] = true;
    });
    var uniqueTickers = Object.keys(set).sort();
    if (!uniqueTickers.length) return {};

    var results = {};
    var pollingUrl = 'https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:' +
      uniqueTickers.join(',') + '|SERVICE_INDEX:KOSPI,KOSDAQ';

    try {
      var resp = await _get(pollingUrl, 7.0, 'euc-kr');
      if (resp.status === 200) {
        var data = JSON.parse(resp.text);
        var areas = pget(pget(data, 'result', {}) || {}, 'areas', []) || [];
        for (var a = 0; a < areas.length; a++) {
          var area = areas[a];
          if (pget(area, 'name') !== 'SERVICE_ITEM') continue;
          var datas = pget(area, 'datas', []) || [];
          for (var i = 0; i < datas.length; i++) {
            var item = datas[i];
            var cd = pyStr(pget(item, 'cd', '')).trim();
            if (!cd) continue;
            var nv = pyFloat(or_(or_(pget(item, 'nv'), pget(item, 'sv')), 0));
            var sv = pyFloat(or_(or_(pget(item, 'sv'), nv), 0));
            var cv = pyFloat(or_(pget(item, 'cv'), 0));
            var rf = pyStr(pget(item, 'rf', '3'));
            if ((rf === '4' || rf === '5') && cv > 0) cv = -cv;
            var cr = pyFloat(or_(pget(item, 'cr'), 0.0));
            if ((rf === '4' || rf === '5') && cr > 0) {
              cr = -cr;
            } else if (sv > 0 && nv > 0) {
              cr = pyRound((nv - sv) / sv * 100.0, 2);
            }
            results[cd] = {
              ticker: cd,
              name: pget(item, 'nm', cd),
              current_price: nv,
              prev_close: sv,
              change_val: cv,
              change_pct: cr,
              high_price: pyFloat(or_(pget(item, 'hv'), nv)),
              low_price: pyFloat(or_(pget(item, 'lv'), nv)),
              open_price: pyFloat(or_(pget(item, 'ov'), nv)),
              market_status: pget(item, 'ms', 'CLOSE'),
            };
          }
        }
      }
    } catch (e) {
      // pass (same as Python)
    }

    var missing = uniqueTickers.filter(function (t) { return !results[t] || results[t].current_price <= 0; });
    if (missing.length) {
      await Promise.all(missing.map(async function (t) {
        try {
          var r = await _get('https://m.stock.naver.com/api/stock/' + t + '/basic', 7.0);
          if (r.status === 200) {
            var b = JSON.parse(r.text);
            var cp = or_(cleanNumber(pget(b, 'closePrice')), 0.0);
            var chg = or_(cleanNumber(pget(b, 'compareToPreviousClosePrice')), 0.0);
            var ratio = or_(cleanNumber(pget(b, 'fluctuationsRatio')), 0.0);
            var codeDir = pyStr(pget(pget(b, 'compareToPreviousPrice', {}) || {}, 'code', '3'));
            if (codeDir === '4' || codeDir === '5') {
              chg = -Math.abs(chg);
              ratio = -Math.abs(ratio);
            }
            results[t] = {
              ticker: t,
              name: pget(b, 'stockName', t),
              current_price: cp,
              prev_close: cp - chg,
              change_val: chg,
              change_pct: ratio,
              high_price: cp,
              low_price: cp,
              open_price: cp,
              market_status: pget(b, 'marketStatus', 'CLOSE'),
            };
          }
        } catch (e) {
          // pass
        }
      }));
    }
    return results;
  }

  // ---------------------------------------------------------------------------
  // fetch_stock_valuation
  // ---------------------------------------------------------------------------
  async function fetchStockValuation(ticker, force) {
    var nowTs = _nowTs();
    var cached = _VALUATION_CACHE[ticker];
    if (!force && cached && (nowTs - cached.ts < 600)) return cached.data;

    var url = 'https://m.stock.naver.com/api/stock/' + ticker + '/integration';
    var val = {
      ticker: ticker,
      per: null,
      cns_per: null,
      pbr: null,
      roe: null,
      eps: null,
      bps: null,
      dividend_yield: null,
      high_52w: null,
      low_52w: null,
      market_cap: '',
      foreign_rate: null,
      is_etf: false,
      nav: null,
    };
    try {
      var resp = await _get(url, 6.0);
      if (resp.status === 200) {
        var d = JSON.parse(resp.text);
        var endType = pyStr(pget(d, 'stockEndType', '')).toLowerCase();
        val.is_etf = endType === 'etf';
        var infos = {};
        (pget(d, 'totalInfos', []) || []).forEach(function (it) {
          infos[pyStr(pget(it, 'code'))] = pget(it, 'value');
        });
        var g = function (k) { return Object.prototype.hasOwnProperty.call(infos, k) ? infos[k] : null; };
        val.per = cleanNumber(g('per'));
        val.cns_per = cleanNumber(g('cnsPer'));
        val.pbr = cleanNumber(g('pbr'));
        val.eps = or_(cleanNumber(g('eps')), cleanNumber(g('cnsEps')));
        val.bps = cleanNumber(g('bps'));
        val.dividend_yield = cleanNumber(g('dividendYieldRatio'));
        val.high_52w = cleanNumber(g('highPriceOf52Weeks'));
        val.low_52w = cleanNumber(g('lowPriceOf52Weeks'));
        val.market_cap = truthy(g('marketValue')) ? pyStr(g('marketValue')) : '';
        val.foreign_rate = cleanNumber(g('foreignRate'));
        val.nav = cleanNumber(g('nav'));

        if (val.eps !== null && truthy(val.bps) && val.bps > 0) {
          val.roe = pyRound((val.eps / val.bps) * 100.0, 2);
        } else if (val.pbr !== null && truthy(val.per) && val.per > 0) {
          val.roe = pyRound((val.pbr / val.per) * 100.0, 2);
        } else if (val.pbr !== null && truthy(val.cns_per) && val.cns_per > 0) {
          val.roe = pyRound((val.pbr / val.cns_per) * 100.0, 2);
        }
      }
    } catch (e) {
      // pass
    }
    _VALUATION_CACHE[ticker] = { ts: nowTs, data: val };
    return val;
  }

  function _fmtDt(dtRaw, fallback) {
    return pyLen(dtRaw) >= 12
      ? dtRaw.slice(4, 6) + '.' + dtRaw.slice(6, 8) + ' ' + dtRaw.slice(8, 10) + ':' + dtRaw.slice(10, 12)
      : fallback;
  }

  // ---------------------------------------------------------------------------
  // fetch_stock_news
  // ---------------------------------------------------------------------------
  async function fetchStockNews(ticker, force) {
    var nowTs = _nowTs();
    var cached = _NEWS_CACHE[ticker];
    if (!force && cached && (nowTs - cached.ts < 300)) return cached.data;

    var url = 'https://m.stock.naver.com/api/news/stock/' + ticker + '?pageSize=6&page=1';
    var articles = [];
    try {
      var resp = await _get(url, 6.0);
      if (resp.status === 200) {
        var clusters = JSON.parse(resp.text);
        for (var c = 0; c < clusters.length; c++) {
          var items = pget(clusters[c], 'items', []) || [];
          for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var oid = pget(item, 'officeId', '');
            var aid = pget(item, 'articleId', '');
            var link = or_(pget(item, 'mobileNewsUrl'),
              (truthy(oid) && truthy(aid))
                ? 'https://n.news.naver.com/mnews/article/' + pyStr(oid) + '/' + pyStr(aid)
                : 'https://m.stock.naver.com/domestic/stock/' + ticker + '/news');
            var dtRaw = pyStr(pget(item, 'datetime', ''));
            var title = _unescape(pyStr(or_(or_(pget(item, 'titleFull'), pget(item, 'title')), '')));
            var body = _unescape(pyStr(or_(pget(item, 'body'), '')));
            articles.push({
              title: title,
              summary: pySlice(body, 140),
              press: pyStr(pget(item, 'officeName', '증권뉴스')),
              published_at: _fmtDt(dtRaw, dtRaw),
              url: link,
            });
            if (articles.length >= 6) break;
          }
          if (articles.length >= 6) break;
        }
      }
    } catch (e) {
      // pass
    }
    _NEWS_CACHE[ticker] = { ts: nowTs, data: articles };
    return articles;
  }

  // ---------------------------------------------------------------------------
  // fetch_market_top_briefing
  // ---------------------------------------------------------------------------
  async function fetchMarketTopBriefing(force) {
    var nowTs = _nowTs();
    if (!force && _TOP_BRIEFING_CACHE.data && (nowTs - _TOP_BRIEFING_CACHE.ts < 90)) {
      return _TOP_BRIEFING_CACHE.data;
    }

    var indices = {
      KOSPI: { price: '0.00', change: '0.00', change_pct: 0.0, status: 'CLOSE' },
      KOSDAQ: { price: '0.00', change: '0.00', change_pct: 0.0, status: 'CLOSE' },
    };
    var headlines = [];

    // Requests are issued concurrently but processed in the same order as Python.
    var idxCodes = ['KOSPI', 'KOSDAQ'];
    var cats = ['mainnews', 'flashnews'];
    var idxP = idxCodes.map(function (code) { return _get('https://m.stock.naver.com/api/index/' + code + '/basic', 7.0); });
    var catP = cats.map(function (cat) { return _get('https://m.stock.naver.com/api/news/list?category=' + cat + '&pageSize=8&page=1', 7.0); });
    var idxR = await Promise.all(idxP);
    var catR = await Promise.all(catP);

    idxCodes.forEach(function (code, k) {
      try {
        var r = idxR[k];
        if (r.status === 200) {
          var d = JSON.parse(r.text);
          var pct = or_(cleanNumber(pget(d, 'fluctuationsRatio')), 0.0);
          var codeDir = pyStr(pget(pget(d, 'compareToPreviousPrice', {}) || {}, 'code', '3'));
          if (codeDir === '4' || codeDir === '5') pct = -Math.abs(pct);
          indices[code] = {
            price: pget(d, 'closePrice', '0'),
            change: pget(d, 'compareToPreviousClosePrice', '0'),
            change_pct: pct,
            status: pget(d, 'marketStatus', 'CLOSE'),
          };
        }
      } catch (e) {
        // pass
      }
    });

    cats.forEach(function (cat, k) {
      try {
        var r = catR[k];
        if (r.status === 200) {
          var items = JSON.parse(r.text);
          for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var oid = pget(item, 'oid', '');
            var aid = pget(item, 'aid', '');
            var tit = _unescape(pyStr(pget(item, 'tit', ''))).trim();
            var sub = _unescape(pyStr(pget(item, 'subcontent', ''))).trim();
            if (!tit || headlines.some(function (h) { return h.title === tit; })) continue;
            var dtRaw = pyStr(pget(item, 'dt', ''));
            var url = (truthy(oid) && truthy(aid))
              ? 'https://n.news.naver.com/mnews/article/' + pyStr(oid) + '/' + pyStr(aid)
              : 'https://finance.naver.com/news/mainnews.naver';
            headlines.push({
              title: tit,
              summary: pySlice(sub, 120) + (pyLen(sub) > 120 ? '...' : ''),
              press: pyStr(pget(item, 'ohnm', '경제뉴스')),
              published_at: _fmtDt(dtRaw, ''),
              url: url,
              category: cat === 'mainnews' ? '주요시황' : '실시간속보',
            });
            if (headlines.length >= 8) break;
          }
        }
      } catch (e) {
        // pass
      }
    });

    var nowKst = kstNow();
    var schedules = buildDailySchedulesAndAnnouncements(nowKst, indices, headlines);
    var briefing = {
      updated_at: formatKst(nowKst, '%Y-%m-%d %H:%M:%S KST'),
      indices: indices,
      schedules: schedules,
      headlines: headlines.slice(0, 6),
    };
    _TOP_BRIEFING_CACHE.ts = nowTs;
    _TOP_BRIEFING_CACHE.data = briefing;
    return briefing;
  }

  // _build_daily_schedules_and_announcements
  function buildDailySchedulesAndAnnouncements(nowKst, indices, headlines) {
    var kospiPct = indices.KOSPI.change_pct;
    var kosdaqPct = indices.KOSDAQ.change_pct;
    var moodTag = kospiPct > 0.3 ? '상승 우위' : (kospiPct < -0.3 ? '약세·조정' : '보합·수급 탐색');

    var items = [
      {
        badge: '당일 시황 브리핑',
        title: 'KOSPI ' + pyStr(indices.KOSPI.price) + ' (' + pyFixed(kospiPct, 2, true) + '%) · ' +
          'KOSDAQ ' + pyStr(indices.KOSDAQ.price) + ' (' + pyFixed(kosdaqPct, 2, true) + '%) [' + moodTag + ']',
        summary: '당일 시장 체크포인트: 지수 단기 등락에 흔들리지 말고 보유 종목의 ' +
          'PBR·ROE 밸류에이션과 추천 손절 금액(-10%)/추적익절(-5%) 기준을 점검하세요.',
        url: 'https://finance.naver.com/sise/',
        source: 'KRX 시황 종합',
      },
      {
        badge: '실적·공시 일정',
        title: '국내 주요 상장사 잠정실적 발표 및 기업가치 제고(밸류업·자사주 소각) 공시 확인',
        summary: '실적 시즌 어닝 서프라이즈 여부와 주주환원책(배당 확대·자사주 소각) 발표가 ' +
          '주도주 수급을 결정합니다. 금융감독원 DART 실시간 주요 공시를 확인하세요.',
        url: 'https://dart.fss.or.kr/dsac001/mainAll.do',
        source: '금융감독원 DART',
      },
      {
        badge: '거시경제·금리 일정',
        title: '미국 국채금리·환율 동향 및 한국은행/FOMC 통화정책·물가지표 발표 일정',
        summary: '매크로 체크포인트: 시장 금리와 외국인 수급 방향성을 함께 확인하되, ' +
          '거시 예측보다 기업의 실질 자기자본이익률(ROE) 성장에 집중하세요.',
        url: 'https://finance.naver.com/marketindex/',
        source: '글로벌 시장지표',
      },
    ];

    if (headlines && headlines.length) {
      var top = headlines[0];
      items.splice(1, 0, {
        badge: '핵심 발표·이슈',
        title: top.title,
        summary: top.summary || '당일 시장에서 가장 주목받는 핵심 경제·증시 뉴스입니다.',
        url: top.url,
        source: top.press + ' (' + top.published_at + ')',
      });
    }
    return items.slice(0, 4);
  }

  // ---------------------------------------------------------------------------
  // fetch_stock_volume_profile
  // ---------------------------------------------------------------------------
  function _argmaxFirst(arr, keyFn) {
    var best = 0;
    for (var i = 1; i < arr.length; i++) if (keyFn(arr[i]) > keyFn(arr[best])) best = i;
    return arr[best];
  }
  function _sum(arr) { var s = 0; for (var i = 0; i < arr.length; i++) s += arr[i]; return s; }

  async function fetchStockVolumeProfile(ticker, currentPrice, force) {
    currentPrice = Number(currentPrice) || 0.0;
    var nowTs = _nowTs();
    var cached = _VOLUME_PROFILE_CACHE[ticker];
    var bars;
    if (!force && cached && (nowTs - cached.ts < 300) && cached.bars && cached.bars.length) {
      bars = cached.bars;
    } else {
      bars = [];
      var chartUrl = 'https://fchart.stock.naver.com/sise.nhn?symbol=' + ticker + '&timeframe=day&count=250&requestType=0';
      try {
        var resp = await _get(chartUrl, 6.0);
        if (resp.status === 200) {
          var re = /data="([^"]+)"/g;
          var m;
          while ((m = re.exec(resp.text)) !== null) {
            var parts = m[1].split('|');
            if (parts.length >= 6) {
              var cVal = pyFloat(or_(parts[4], 0));
              var hVal = pyFloat(or_(parts[2], cVal));
              var lVal = pyFloat(or_(parts[3], cVal));
              var oVal = pyFloat(or_(parts[1], cVal));
              var vVal = pyFloat(or_(parts[5], 0));
              if (cVal > 0) {
                bars.push({
                  date: parts[0],
                  open: oVal,
                  high: Math.max(hVal, cVal),
                  low: lVal > 0 ? Math.min(lVal, cVal) : cVal,
                  close: cVal,
                  volume: Math.max(vVal, 1.0),
                });
              }
            }
          }
          if (bars.length) _VOLUME_PROFILE_CACHE[ticker] = { ts: nowTs, bars: bars };
        }
      } catch (e) {
        // pass
      }
    }

    if (!bars.length) {
      var cp0 = currentPrice > 0 ? currentPrice : 50000.0;
      bars = [{
        date: 'recent',
        open: cp0,
        high: pyRound(cp0 * 1.08),
        low: pyRound(cp0 * 0.92),
        close: cp0,
        volume: 100000.0,
      }];
    }

    var longBars = bars; // up to ~250 trading days
    bars = longBars.slice(-90);
    var cp = currentPrice > 0 ? currentPrice : bars[bars.length - 1].close;
    var chartLow = Math.min(Math.min.apply(null, bars.map(function (b) { return b.low; })), cp * 0.96);
    var chartHigh = Math.max(Math.max.apply(null, bars.map(function (b) { return b.high; })), cp * 1.04);
    if (chartHigh <= chartLow) chartHigh = chartLow * 1.10;

    var numZones = 8;
    var step = (chartHigh - chartLow) / numZones;
    var zoneVols = [];
    var i, z;
    for (i = 0; i < numZones; i++) zoneVols.push(0.0);
    var clampIdx = function (x) { return Math.max(0, Math.min(numZones - 1, Math.trunc(x))); };

    bars.forEach(function (b) {
      var typical = (b.high + b.low + b.close) / 3.0;
      var typIdx = clampIdx((typical - chartLow) / step);
      zoneVols[typIdx] += b.volume * 0.6;
      var lowIdx = clampIdx((b.low - chartLow) / step);
      var highIdx = clampIdx((b.high - chartLow) / step);
      var spanCount = Math.max(1, highIdx - lowIdx + 1);
      for (var zi = lowIdx; zi <= highIdx; zi++) zoneVols[zi] += (b.volume * 0.4) / spanCount;
    });

    var totalVol = _sum(zoneVols) || 1.0;
    var pocIdx = 0;
    for (i = 1; i < numZones; i++) if (zoneVols[i] > zoneVols[pocIdx]) pocIdx = i;
    var curIdx = clampIdx((cp - chartLow) / step);

    var zonesAsc = [];
    for (i = 0; i < numZones; i++) {
      var pMin = pyRound(chartLow + i * step);
      var pMax = pyRound(chartLow + (i + 1) * step);
      var pMid = pyRound((pMin + pMax) / 2.0);
      var vPct = pyRound((zoneVols[i] / totalVol) * 100.0, 1);
      var role = i === curIdx ? 'CURRENT' : (i > curIdx ? 'RESISTANCE' : 'SUPPORT');
      zonesAsc.push({
        zone_index: i,
        price_min: pMin,
        price_max: pMax,
        price_mid: pMid,
        volume_pct: vPct,
        is_poc: i === pocIdx,
        is_current: i === curIdx,
        role: role,
      });
    }

    var overheadZones = zonesAsc.filter(function (zz) { return zz.zone_index > curIdx; });
    var supportZones = zonesAsc.filter(function (zz) { return zz.zone_index <= curIdx; });
    var overheadSupplyPct = pyRound(_sum(overheadZones.map(function (zz) { return zz.volume_pct; })), 1);
    var supportVolumePct = pyRound(100.0 - overheadSupplyPct, 1);

    var pocZone = zonesAsc[pocIdx];
    var volKey = function (zz) { return zz.volume_pct; };
    var resistanceZone = overheadZones.length ? _argmaxFirst(overheadZones, volKey) : zonesAsc[zonesAsc.length - 1];
    var supportZone = supportZones.length ? _argmaxFirst(supportZones, volKey) : zonesAsc[0];

    // 다음 돌파 대상 매물대 판정 (90일 최상단이면 최근 ~1년(250거래일) 장기 매물대 탐색)
    var isTopZone = curIdx >= numZones - 1 || overheadSupplyPct <= 3.0;
    var nextResistanceZone = {};
    var nextResistanceSource = '90일 차트';
    var isBlueSky = false;
    var hasNext = function () { return Object.keys(nextResistanceZone).length > 0; };
    if (!isTopZone && overheadZones.length) {
      var thr = Math.max(4.0, resistanceZone.volume_pct * 0.5);
      var cands = overheadZones.filter(function (zz) { return zz.volume_pct >= thr; });
      if (!cands.length) cands = overheadZones;
      var minZ = cands[0];
      for (i = 1; i < cands.length; i++) if (cands[i].zone_index < minZ.zone_index) minZ = cands[i];
      nextResistanceZone = Object.assign({}, minZ);
    } else {
      var longHigh = longBars.length ? Math.max.apply(null, longBars.map(function (b) { return b.high; })) : cp;
      var longTotal;
      if (longHigh > cp * 1.02 && longBars.length > bars.length) {
        var ltZones = 4;
        var ltStep = (longHigh - cp) / ltZones;
        var ltVols = [0.0, 0.0, 0.0, 0.0];
        longBars.forEach(function (b) {
          var typical = (b.high + b.low + b.close) / 3.0;
          if (typical <= cp * 1.015) return;
          var zi = Math.max(0, Math.min(ltZones - 1, Math.trunc((typical - cp) / ltStep)));
          ltVols[zi] += b.volume;
        });
        longTotal = _sum(longBars.map(function (b) { return b.volume; })) || 1.0;
        if (_sum(ltVols) > 0) {
          var best = 0;
          for (i = 1; i < ltZones; i++) if (ltVols[i] > ltVols[best]) best = i;
          nextResistanceZone = {
            zone_index: -1,
            price_min: pyRound(Math.max(cp + best * ltStep, cp * 1.015)),
            price_max: pyRound(cp + (best + 1) * ltStep),
            price_mid: pyRound(cp + (best + 0.5) * ltStep),
            volume_pct: pyRound(ltVols[best] / longTotal * 100.0, 1),
            is_poc: false,
            is_current: false,
            role: 'RESISTANCE',
          };
          nextResistanceSource = '장기 ' + longBars.length + '거래일 차트';
        }
      }
      if (!hasNext() && longHigh > cp * 1.02) {
        // 1년 최고가 고점 꼬리 구간
        var wickMin = Math.max(cp * 1.015, longHigh * 0.97);
        longTotal = _sum(longBars.map(function (b) { return b.volume; })) || 1.0;
        var wickVol = _sum(longBars.filter(function (b) { return b.high >= wickMin; }).map(function (b) { return b.volume; }));
        nextResistanceZone = {
          zone_index: -1,
          price_min: pyRound(wickMin),
          price_max: pyRound(longHigh),
          price_mid: pyRound((wickMin + longHigh) / 2.0),
          volume_pct: pyRound(wickVol / longTotal * 100.0, 1),
          is_poc: false,
          is_current: false,
          role: 'RESISTANCE',
        };
        nextResistanceSource = longBars.length + '거래일 최고가(' + fmtComma(longHigh) + '원) 고점 구간';
      }
      if (!hasNext()) {
        isBlueSky = true;
        nextResistanceSource = '최근 ' + longBars.length + '거래일 최고가 돌파 (매물 공백)';
      }
    }
    if (hasNext()) resistanceZone = nextResistanceZone;

    var resDistPct = cp > 0 ? pyRound(((resistanceZone.price_mid - cp) / cp) * 100.0, 2) : 0.0;

    var closes = bars.map(function (b) { return b.close; });
    var vols = bars.map(function (b) { return b.volume; });
    var c20 = closes.slice(-20);
    var c60 = closes.slice(-60);
    var ma20 = closes.length ? pyRound(_sum(c20) / c20.length) : pyRound(cp);
    var ma60 = closes.length ? pyRound(_sum(c60) / c60.length) : pyRound(cp);
    var v5 = vols.slice(-5);
    var v20 = vols.slice(-20);
    var vol5d = _sum(v5) / Math.max(1, v5.length);
    var vol20d = _sum(v20) / Math.max(1, v20.length);
    var volEnergyRatio = vol20d > 0 ? vol5d / vol20d : 1.0;
    var volEnergyPct = pyRound(volEnergyRatio * 100.0, 1);

    var supplyScore = Math.max(6.0, 42.0 - (overheadSupplyPct * 0.42));
    var volScore = Math.min(25.0, Math.max(5.0, volEnergyRatio * 14.5));
    var trendScore = 8.0;
    if (cp >= ma20) trendScore += 5.0;
    if (cp >= ma60) trendScore += 3.5;
    if (cp >= pocZone.price_min) trendScore += 3.5;
    var resWallPct = overheadZones.length ? resistanceZone.volume_pct : 5.0;
    var wallScore = Math.max(2.0, 13.0 - (resWallPct * 0.35));

    var breakoutProb = pyRound(Math.max(14.0, Math.min(94.0, supplyScore + volScore + trendScore + wallScore)), 1);

    var breakoutLabel, breakoutColor, breakoutBg;
    if (breakoutProb >= 70.0) {
      breakoutLabel = '돌파 유력 (상단 매물 소화 우위)';
      breakoutColor = '#be123c';
      breakoutBg = 'linear-gradient(135deg, #e11d48 0%, #fb7185 100%)';
    } else if (breakoutProb >= 50.0) {
      breakoutLabel = '돌파 시도 가능 (거래량 동반 시 돌파)';
      breakoutColor = '#d97706';
      breakoutBg = 'linear-gradient(135deg, #d97706 0%, #f59e0b 100%)';
    } else {
      breakoutLabel = '매물 저항 우세 (상단 매물벽 소화 필요)';
      breakoutColor = '#1d4ed8';
      breakoutBg = 'linear-gradient(135deg, #1e40af 0%, #3b82f6 100%)';
    }

    var F = pyFloatRepr;
    var cpStr = fmtComma(cp);
    var summary;
    if (isBlueSky) {
      summary = '현재가(' + cpStr + '원)가 최근 ' + longBars.length + '거래일 최고가 영역에 있어 위쪽에 쌓인 매물대가 없습니다(매물 공백). ' +
        '돌파해야 할 상단 매물벽이 없으므로 추가 상승 시 저항은 가볍지만, 급등 후 차익 매물이 나올 수 있어 ' +
        '추적 익절선(고점 대비 -5%)과 하단 지지 매물대(' + fmtComma(supportZone.price_min) + '~' + fmtComma(supportZone.price_max) + '원) 이탈 여부를 기준으로 관리하세요.';
    } else if (isTopZone && hasNext()) {
      summary = '현재가(' + cpStr + '원)가 최근 90거래일 차트의 최상단 구간에 있어 단기 상단 매물은 거의 없습니다. ' +
        nextResistanceSource + ' 기준 다음 돌파 대상 매물대는 ' + fmtComma(resistanceZone.price_min) + '~' + fmtComma(resistanceZone.price_max) + '원 ' +
        '(현재가 대비 ' + pyFixed(resDistPct, 1, true) + '%, 1년 거래량 비중 ' + F(resistanceZone.volume_pct) + '%)이며, ' +
        '이 구간을 거래량을 동반해 넘어서면 추가 상승 여력이 커집니다 (돌파 가능성 ' + F(breakoutProb) + '%).';
    } else if (!overheadZones.length || overheadSupplyPct <= 12.0) {
      summary = '최근 90거래일 차트 분석 결과, 현재가(' + cpStr + '원) 상단에 대기 중인 매물 비중이 ' +
        F(overheadSupplyPct) + '%에 불과하여 상단 매물 저항이 매우 가볍습니다. ' +
        '핵심 지지 매물대(' + fmtComma(supportZone.price_min) + '~' + fmtComma(supportZone.price_max) + '원, 비중 ' + F(supportZone.volume_pct) + '%)가 ' +
        '하단을 든든히 받치고 있어 추세 연장 및 신고가 돌파 가능성(' + F(breakoutProb) + '%)이 높습니다.';
    } else if (breakoutProb >= 55.0) {
      summary = '최근 90거래일 기준 상단 핵심 저항 매물대는 ' + fmtComma(resistanceZone.price_min) + '~' + fmtComma(resistanceZone.price_max) + '원 ' +
        '(거래량 비중 ' + F(resistanceZone.volume_pct) + '%, 현재가 대비 ' + pyFixed(resDistPct, 1, true) + '%) 구간에 형성되어 있습니다. ' +
        '하단 지지 매물 비중이 ' + F(supportVolumePct) + '%로 우세하고 최근 5일 거래량 에너지가 20일 평균 대비 ' + F(volEnergyPct) + '% 수준이어서 ' +
        '매물대 돌파 가능성은 ' + F(breakoutProb) + '%로 양호합니다.';
    } else {
      summary = '현재가(' + cpStr + '원) 위로 전체 거래량의 ' + F(overheadSupplyPct) + '%가 대기 중이며, 특히 ' +
        fmtComma(resistanceZone.price_min) + '~' + fmtComma(resistanceZone.price_max) + '원 구간(비중 ' + F(resistanceZone.volume_pct) + '%)에 ' +
        '두터운 저항 매물벽이 자리잡고 있습니다. 단기 반등 시 본전 매물이 출회될 수 있으므로 ' +
        '20일 평균 대비 150% 이상의 대량 거래량이 동반되어야 해당 매물대를 돌파할 수 있습니다 (현재 돌파 가능성 ' + F(breakoutProb) + '%).';
    }

    return {
      period_days: bars.length,
      chart_low: pyRound(chartLow),
      chart_high: pyRound(chartHigh),
      ma20: ma20,
      ma60: ma60,
      vol_energy_pct: volEnergyPct,
      overhead_supply_pct: overheadSupplyPct,
      support_volume_pct: supportVolumePct,
      poc_zone: pocZone,
      resistance_zone: resistanceZone,
      resistance_distance_pct: resDistPct,
      next_resistance_zone: nextResistanceZone,
      next_resistance_source: nextResistanceSource,
      is_top_zone: isTopZone,
      is_blue_sky: isBlueSky,
      long_period_days: longBars.length,
      support_zone: supportZone,
      breakout_probability_pct: breakoutProb,
      breakout_label: breakoutLabel,
      breakout_color: breakoutColor,
      breakout_bg_gradient: breakoutBg,
      analysis_summary: summary,
      zones_desc: zonesAsc.slice().reverse(),
    };
  }

  // ---------------------------------------------------------------------------
  // 결산 실적 (연간/분기) & 차트 OHLCV 접근 헬퍼
  // ---------------------------------------------------------------------------
  function parseFinanceTable(payload, maxRows) {
    if (maxRows === undefined) maxRows = 10;
    var info = or_(pget(or_(payload, {}), 'financeInfo'), {});
    var periods = (pget(info, 'trTitleList', []) || []).map(function (t) {
      return { key: pget(t, 'key'), title: pget(t, 'title'), is_consensus: pget(t, 'isConsensus') === 'Y' };
    });
    var rows = [];
    (pget(info, 'rowList', []) || []).slice(0, maxRows).forEach(function (row) {
      var values = {};
      periods.forEach(function (p) {
        var col = pget(or_(pget(row, 'columns'), {}), p.key);
        var raw = pget(or_(col, {}), 'value');
        values[p.key] = (raw === null || raw === undefined || raw === '-' || raw === '') ? null : cleanNumber(raw);
      });
      rows.push({ title: pget(row, 'title'), values: values });
    });
    return { periods: periods, rows: rows };
  }

  async function fetchStockFinancials(ticker, force) {
    var nowTs = _nowTs();
    var cached = _FINANCIALS_CACHE[ticker];
    if (!force && cached && (nowTs - cached.ts < 3600)) return cached.data;
    var result = { annual: { periods: [], rows: [] }, quarter: { periods: [], rows: [] } };
    var periods = ['annual', 'quarter'];
    var resps = await Promise.all(periods.map(function (p) {
      return _get('https://m.stock.naver.com/api/stock/' + ticker + '/finance/' + p, 6.0);
    }));
    periods.forEach(function (p, k) {
      try {
        if (resps[k].status === 200) result[p] = parseFinanceTable(JSON.parse(resps[k].text), 14);
      } catch (e) {
        // pass
      }
    });
    _FINANCIALS_CACHE[ticker] = { ts: nowTs, data: result };
    return result;
  }

  function getCachedChartBars(ticker) {
    var cached = _VOLUME_PROFILE_CACHE[ticker] || {};
    return (cached.bars || []).slice();
  }

  function _clearCaches() {
    [_VALUATION_CACHE, _NEWS_CACHE, _VOLUME_PROFILE_CACHE, _FINANCIALS_CACHE].forEach(function (c) {
      Object.keys(c).forEach(function (k) { delete c[k]; });
    });
    _TOP_BRIEFING_CACHE.ts = 0.0;
    _TOP_BRIEFING_CACHE.data = null;
  }

  var MarketService = {
    HEADERS: HEADERS,
    fetchRealtimeQuotes: fetchRealtimeQuotes,
    fetchStockValuation: fetchStockValuation,
    fetchStockNews: fetchStockNews,
    fetchMarketTopBriefing: fetchMarketTopBriefing,
    buildDailySchedulesAndAnnouncements: buildDailySchedulesAndAnnouncements,
    fetchStockVolumeProfile: fetchStockVolumeProfile,
    fetchStockFinancials: fetchStockFinancials,
    parseFinanceTable: parseFinanceTable,
    getCachedChartBars: getCachedChartBars,
    cleanNumber: cleanNumber,
    isKrxMarketOpen: isKrxMarketOpen,
    kstNow: kstNow,
    toKst: toKst,
    formatKst: formatKst,
    // Python-compat helpers (shared with other modules if useful)
    pyRound: pyRound,
    pyFixed: pyFixed,
    pyFloatRepr: pyFloatRepr,
    fmtComma: fmtComma,
    _clearCaches: _clearCaches,
  };

  root.MarketService = MarketService;
  if (typeof module !== 'undefined' && module.exports) module.exports = MarketService;
})(typeof window !== 'undefined' ? window : globalThis);
