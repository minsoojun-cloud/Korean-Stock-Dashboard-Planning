/*
 * StockCatalog — 1:1 JavaScript port of app/stock_catalog.py (S2).
 *
 * Full KRX catalog (KOSPI, KOSDAQ, ETF ~4,300 tickers) downloaded from Naver,
 * persisted in localStorage key `krx_stock_catalog_v1` (instead of SQL tables
 * krx_stocks + catalog_sync_log), auto-refreshed at the start of each month,
 * with instant name / ticker / Korean chosung autocomplete.
 * Falls back to the bundled seed (js/stock_catalog_seed.js -> KRX_STOCK_SEED)
 * when nothing has been synced yet.
 */
(function (root) {
  'use strict';

  var STORAGE_KEY = 'krx_stock_catalog_v1';
  var CHOSUNG_LIST = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ',
    'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
  var SYNC_HEADERS = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0.0.0' };

  var _IN_MEMORY_CATALOG = [];
  var _DEFAULT_META = {
    synced_month: '',
    total_count: 0,
    kospi_count: 0,
    kosdaq_count: 0,
    etf_count: 0,
    trigger_type: 'NONE',
    synced_at: '',
    next_auto_sync: '',
  };
  var _LAST_SYNC_META = Object.assign({}, _DEFAULT_META);
  var _syncInFlight = null;

  function _http() {
    var h = root.NativeHttp;
    if (!h && typeof require === 'function') {
      try { h = require('./native_http.js'); } catch (e) { h = null; }
    }
    if (!h) throw new Error('NativeHttp is not loaded');
    return h;
  }

  function _storage() {
    try {
      if (root.localStorage) return root.localStorage;
    } catch (e) { /* access denied */ }
    return null;
  }

  function _seed() {
    var s = root.KRX_STOCK_SEED;
    if (!s && typeof require === 'function') {
      try { s = require('./stock_catalog_seed.js'); } catch (e) { s = null; }
    }
    return Array.isArray(s) ? s : [];
  }

  // --- KST helpers (← app/database.kst_now) ---------------------------------
  function _kstNow() { return new Date(Date.now() + 9 * 3600 * 1000); } // read with getUTC*
  function _pad(n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; }
  function _ym(d) { return _pad(d.getUTCFullYear(), 4) + '-' + _pad(d.getUTCMonth() + 1); }
  function _ymdhms(d) {
    return _ym(d) + '-' + _pad(d.getUTCDate()) + ' ' + _pad(d.getUTCHours()) + ':' +
      _pad(d.getUTCMinutes()) + ':' + _pad(d.getUTCSeconds());
  }

  /** Convert Korean Hangul syllables into Chosung (initial consonants). */
  function getChosung(text) {
    var out = [];
    var chars = Array.from(String(text == null ? '' : text));
    for (var i = 0; i < chars.length; i++) {
      var ch = chars[i];
      var code = ch.codePointAt(0);
      if (code >= 0xAC00 && code <= 0xD7A3) {
        out.push(CHOSUNG_LIST[Math.floor((code - 0xAC00) / 588)]);
      } else {
        out.push(ch.toUpperCase());
      }
    }
    return out.join('');
  }

  function _computeNextMonthFirstKst(nowOverride) {
    var now = nowOverride || _kstNow();
    var y = now.getUTCFullYear();
    var m = now.getUTCMonth() + 1;
    var ny = m === 12 ? y + 1 : y;
    var nm = m === 12 ? 1 : m + 1;
    return _pad(ny, 4) + '-' + _pad(nm) + '-01 07:00 KST (월초 자동 갱신)';
  }

  function _parseFloat(val) {
    if (val === null || val === undefined) return 0.0;
    if (typeof val === 'number') return val;
    var s = String(val).split(',').join('').split('%').join('').split('배').join('').split('원').join('').trim();
    if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return parseFloat(s);
    return 0.0;
  }

  function _str(v, def) {
    if (v === undefined) v = def;
    if (v === null || v === undefined) return 'None';
    return String(v);
  }

  // --- persistence ------------------------------------------------------------
  // Stored shape: { version:1, last_log:{...meta without next_auto_sync}|null,
  //                 stocks:[[ticker,name,market,close_price,market_cap_str,synced_month], ...] }
  function _loadStored() {
    var ls = _storage();
    if (!ls) return null;
    try {
      var raw = ls.getItem(STORAGE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && typeof obj === 'object') ? obj : null;
    } catch (e) {
      return null;
    }
  }

  function _saveStored(obj) {
    var ls = _storage();
    if (!ls) return false;
    try {
      ls.setItem(STORAGE_KEY, JSON.stringify(obj));
      return true;
    } catch (e) {
      return false; // quota exceeded etc.
    }
  }

  function _rowToItem(r) {
    var name = String(r[1] || '');
    return {
      ticker: String(r[0] || ''),
      name: name,
      market: String(r[2] || ''),
      chosung: getChosung(name),
      close_price: Number(r[3]) || 0.0,
      market_cap_str: r[4] == null ? '' : String(r[4]),
      synced_month: r[5] == null ? '' : String(r[5]),
    };
  }

  function _itemToRow(it) {
    return [it.ticker, it.name, it.market, it.close_price, it.market_cap_str, it.synced_month];
  }

  function _seedItems() {
    var month = root.KRX_STOCK_SEED_MONTH || '';
    return _seed().map(function (s) {
      return _rowToItem([s.ticker, s.name, s.market, s.close_price, s.market_cap_str, month]);
    });
  }

  function _countMarkets(list) {
    var c = { KOSPI: 0, KOSDAQ: 0, ETF: 0 };
    list.forEach(function (x) { if (c[x.market] !== undefined) c[x.market] += 1; });
    return c;
  }

  function _seedMeta(items) {
    var c = _countMarkets(items);
    return {
      synced_month: root.KRX_STOCK_SEED_MONTH || '',
      total_count: items.length,
      kospi_count: c.KOSPI,
      kosdaq_count: c.KOSDAQ,
      etf_count: c.ETF,
      trigger_type: 'BUNDLED_SEED',
      synced_at: '',
      next_auto_sync: _computeNextMonthFirstKst(),
    };
  }

  /** Load DB-equivalent catalog (stored rows, else bundled seed). */
  function _loadCatalogRows() {
    var stored = _loadStored();
    if (stored && Array.isArray(stored.stocks) && stored.stocks.length) {
      return stored.stocks.map(_rowToItem);
    }
    return _seedItems();
  }

  // --- network ----------------------------------------------------------------
  async function _getJson(url, timeoutSec, charset) {
    var r = await _http().request({ method: 'GET', url: url, headers: SYNC_HEADERS, charset: charset || null, timeoutMs: timeoutSec * 1000 });
    if (r.status !== 200) return null;
    return JSON.parse(r.text);
  }

  async function _fetchMarketPage(market, page, pageSize) {
    var url = 'https://m.stock.naver.com/api/stocks/marketValue/' + market + '?page=' + page + '&pageSize=' + (pageSize || 100);
    try {
      var data = await _getJson(url, 8.0);
      if (!data) return [];
      return data.stocks || [];
    } catch (e) {
      return [];
    }
  }

  async function _fetchAllMarketStocks(market, maxPages) {
    var results = [];
    var batchSize = 7;
    for (var start = 1; start <= maxPages; start += batchSize) {
      var pages = [];
      for (var p = start; p < Math.min(start + batchSize, maxPages + 1); p++) pages.push(p);
      var batch = await Promise.all(pages.map(function (pg) { return _fetchMarketPage(market, pg, 100); }));
      var emptyReached = false;
      batch.forEach(function (lst) {
        if (!lst || !lst.length) emptyReached = true;
        else Array.prototype.push.apply(results, lst);
      });
      if (emptyReached) break;
    }
    return results;
  }

  async function _fetchEtfList() {
    try {
      var data = await _getJson('https://finance.naver.com/api/sise/etfItemList.nhn', 8.0, 'euc-kr');
      if (!data) return [];
      return ((data.result || {}).etfItemList) || [];
    } catch (e) {
      return [];
    }
  }

  /** Download full KRX stock list (KOSPI, KOSDAQ, ETF) and upsert into localStorage. */
  async function syncKrxCatalog(triggerType) {
    if (_syncInFlight) return _syncInFlight;
    _syncInFlight = _doSync(triggerType || 'MANUAL');
    try {
      return await _syncInFlight;
    } finally {
      _syncInFlight = null;
    }
  }

  async function _doSync(triggerType) {
    var now = _kstNow();
    var currentMonth = _ym(now);

    var all = await Promise.all([
      _fetchAllMarketStocks('KOSPI', 26),
      _fetchAllMarketStocks('KOSDAQ', 20),
      _fetchEtfList(),
    ]);
    var kospiRaw = all[0], kosdaqRaw = all[1], etfRaw = all[2];

    var etfCodes = {};
    etfRaw.forEach(function (it) {
      if (it.itemcode) etfCodes[String(it.itemcode).trim()] = true;
    });
    var order = [];
    var map = {};
    function put(t, obj) {
      if (!Object.prototype.hasOwnProperty.call(map, t)) order.push(t);
      map[t] = obj;
    }

    kospiRaw.forEach(function (item) {
      var ticker = _str(item.itemCode, '').trim();
      var name = _str(item.stockName, '').trim();
      if (!ticker || !name) return;
      var endType = _str(item.stockEndType, '').toLowerCase();
      var isEtf = endType === 'etf' || !!etfCodes[ticker];
      put(ticker, {
        ticker: ticker,
        name: name,
        market: isEtf ? 'ETF' : 'KOSPI',
        chosung: getChosung(name),
        close_price: _parseFloat(item.closePrice === undefined ? 0 : item.closePrice),
        market_cap_str: _str(item.marketValueHangeul, ''),
        synced_month: currentMonth,
      });
    });

    kosdaqRaw.forEach(function (item) {
      var ticker = _str(item.itemCode, '').trim();
      var name = _str(item.stockName, '').trim();
      if (!ticker || !name) return;
      put(ticker, {
        ticker: ticker,
        name: name,
        market: 'KOSDAQ',
        chosung: getChosung(name),
        close_price: _parseFloat(item.closePrice === undefined ? 0 : item.closePrice),
        market_cap_str: _str(item.marketValueHangeul, ''),
        synced_month: currentMonth,
      });
    });

    etfRaw.forEach(function (item) {
      var ticker = _str(item.itemcode, '').trim();
      var name = _str(item.itemname, '').trim();
      if (!ticker || !name) return;
      if (!Object.prototype.hasOwnProperty.call(map, ticker)) {
        put(ticker, {
          ticker: ticker,
          name: name,
          market: 'ETF',
          chosung: getChosung(name),
          close_price: _parseFloat(item.nowVal === undefined ? 0 : item.nowVal),
          market_cap_str: _str(item.marketSum, '') + '억원',
          synced_month: currentMonth,
        });
      } else {
        map[ticker].market = 'ETF';
      }
    });

    var itemsList = order.map(function (t) { return map[t]; });
    var c = _countMarkets(itemsList);
    var syncedAt = _ymdhms(now) + ' KST';
    var meta = {
      synced_month: currentMonth,
      total_count: itemsList.length,
      kospi_count: c.KOSPI,
      kosdaq_count: c.KOSDAQ,
      etf_count: c.ETF,
      trigger_type: triggerType,
      synced_at: syncedAt,
      next_auto_sync: _computeNextMonthFirstKst(now),
    };

    if (!itemsList.length) {
      // Offline / blocked: keep the existing catalog and do not record this month
      // as synced, so the monthly check retries next time (deviation from Python,
      // which would empty its in-memory index until restart).
      if (!_IN_MEMORY_CATALOG.length) _IN_MEMORY_CATALOG = _loadCatalogRows();
      meta.error = 'NETWORK_UNAVAILABLE';
      return meta;
    }

    // Upsert (like the SQL table): new rows first, keep previously known tickers.
    var stored = _loadStored() || {};
    var seen = {};
    var rows = itemsList.map(function (it) { seen[it.ticker] = true; return _itemToRow(it); });
    var prevRows = (Array.isArray(stored.stocks) && stored.stocks.length)
      ? stored.stocks
      : _seedItems().map(_itemToRow);
    prevRows.forEach(function (r) { if (!seen[r[0]]) { seen[r[0]] = true; rows.push(r); } });

    var logEntry = Object.assign({}, meta);
    delete logEntry.next_auto_sync;
    _saveStored({ version: 1, last_log: logEntry, stocks: rows });

    _IN_MEMORY_CATALOG = itemsList;
    _LAST_SYNC_META = meta;
    return _LAST_SYNC_META;
  }

  /** Ensure the catalog is loaded and automatically refreshed at the start of every month. */
  async function ensureMonthlyCatalogSync() {
    var currentMonth = _ym(_kstNow());
    var stored = _loadStored();
    var lastLog = stored && stored.last_log ? stored.last_log : null;
    var stockCount = (stored && Array.isArray(stored.stocks)) ? stored.stocks.length : 0;

    if (lastLog && lastLog.synced_month === currentMonth && stockCount >= 1000) {
      if (!_IN_MEMORY_CATALOG.length) _IN_MEMORY_CATALOG = stored.stocks.map(_rowToItem);
      _LAST_SYNC_META = Object.assign({}, _DEFAULT_META, lastLog, { next_auto_sync: _computeNextMonthFirstKst() });
      delete _LAST_SYNC_META.error;
      return _LAST_SYNC_META;
    }

    // Bundled seed from the current month is as good as a fresh sync.
    if (!lastLog && (root.KRX_STOCK_SEED_MONTH || '') === currentMonth) {
      var seedItems = _seedItems();
      if (seedItems.length >= 1000) {
        if (!_IN_MEMORY_CATALOG.length) _IN_MEMORY_CATALOG = seedItems;
        _LAST_SYNC_META = _seedMeta(seedItems);
        return _LAST_SYNC_META;
      }
    }

    var trigger = lastLog ? 'MONTHLY_AUTO_REFRESH' : 'INITIAL_PRELOAD';
    return syncKrxCatalog(trigger);
  }

  /** Metadata about the last monthly catalog refresh and next scheduled run. */
  function getCatalogSyncStatus() {
    if (!_LAST_SYNC_META.synced_month) {
      var stored = _loadStored();
      if (stored && stored.last_log) {
        return Object.assign({}, _DEFAULT_META, stored.last_log, { next_auto_sync: _computeNextMonthFirstKst() });
      }
      var seedItems = _seedItems();
      if (seedItems.length) return _seedMeta(seedItems);
    }
    return _LAST_SYNC_META;
  }

  /** Instant autocomplete search across pre-downloaded KRX stocks (name, ticker, chosung). */
  function searchStocks(query, limit, marketFilter) {
    if (limit === undefined || limit === null) limit = 25;
    if (marketFilter === undefined || marketFilter === null) marketFilter = 'ALL';
    if (!_IN_MEMORY_CATALOG.length) _IN_MEMORY_CATALOG = _loadCatalogRows();

    var q = String(query || '').trim().toUpperCase();
    var pool = _IN_MEMORY_CATALOG;
    if (marketFilter && String(marketFilter).toUpperCase() !== 'ALL') {
      var mf = String(marketFilter).toUpperCase();
      pool = pool.filter(function (s) { return s.market.toUpperCase() === mf; });
    }
    if (!q) return pool.slice(0, limit);

    var exact = [], prefix = [], substr = [];
    var qCho = getChosung(q);
    for (var i = 0; i < pool.length; i++) {
      var item = pool[i];
      var nameU = item.name.toUpperCase();
      var tickerU = item.ticker.toUpperCase();
      var choU = item.chosung.toUpperCase();
      if (nameU === q || tickerU === q) {
        exact.push(item);
      } else if (nameU.indexOf(q) === 0 || tickerU.indexOf(q) === 0 || choU.indexOf(qCho) === 0) {
        prefix.push(item);
      } else if (nameU.indexOf(q) !== -1 || tickerU.indexOf(q) !== -1 || choU.indexOf(qCho) !== -1) {
        substr.push(item);
      }
      if (exact.length + prefix.length >= limit * 2) break;
    }
    return exact.concat(prefix, substr).slice(0, limit);
  }

  /** Test helper: reset in-memory state. */
  function _resetMemory() {
    _IN_MEMORY_CATALOG = [];
    _LAST_SYNC_META = Object.assign({}, _DEFAULT_META);
  }

  var StockCatalog = {
    STORAGE_KEY: STORAGE_KEY,
    CHOSUNG_LIST: CHOSUNG_LIST,
    getChosung: getChosung,
    syncKrxCatalog: syncKrxCatalog,
    ensureMonthlyCatalogSync: ensureMonthlyCatalogSync,
    getCatalogSyncStatus: getCatalogSyncStatus,
    searchStocks: searchStocks,
    _computeNextMonthFirstKst: _computeNextMonthFirstKst,
    _resetMemory: _resetMemory,
  };

  root.StockCatalog = StockCatalog;
  if (typeof module !== 'undefined' && module.exports) module.exports = StockCatalog;
})(typeof window !== 'undefined' ? window : globalThis);
