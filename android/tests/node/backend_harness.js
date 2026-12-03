'use strict';
/*
 * Shared harness for backend_*.test.js: loads every www/js/*.js file (contract order) into an
 * isolated vm context that looks like a browser window (localStorage shim, fetch, crypto, ...).
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '..');
const WWW = path.join(ROOT, 'app', 'src', 'main', 'assets', 'www');
const JS_DIR = path.join(WWW, 'js');
const EXPORT_JSON = path.join(__dirname, 'fixtures', 'sample_export.json');

const LOAD_ORDER = [
  'native_http.js',
  'stock_catalog_seed.js',
  'stock_catalog.js',
  'market_service.js',
  'principles_engine.js',
  'llm_client.js',
  'analyst_report.js',
  'local_store.js',
  'local_backend.js',
];

class MemoryStorage {
  constructor() { this._m = new Map(); }
  get length() { return this._m.size; }
  key(i) { return Array.from(this._m.keys())[i] ?? null; }
  getItem(k) { return this._m.has(String(k)) ? this._m.get(String(k)) : null; }
  setItem(k, v) { this._m.set(String(k), String(v)); }
  removeItem(k) { this._m.delete(String(k)); }
  clear() { this._m.clear(); }
}

/**
 * @param {object} opts
 *   storage: MemoryStorage to share between contexts (simulates app restart)
 *   androidBridge: optional fake AndroidBridge object
 *   files: override load list (default: all files that exist, in contract order)
 *   noNetwork: replace fetch with a function that rejects (offline tests)
 */
function createContext(opts = {}) {
  const storage = opts.storage || new MemoryStorage();
  const sandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    TextEncoder, TextDecoder, URL, URLSearchParams, AbortController,
    crypto: globalThis.crypto,
    fetch: opts.noNetwork ? (() => Promise.reject(new Error('network disabled in test'))) : globalThis.fetch,
    Headers: globalThis.Headers,
    localStorage: storage,
    Promise, JSON, Math, Date,
  };
  if (opts.androidBridge) sandbox.AndroidBridge = opts.androidBridge;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  const ctx = vm.createContext(sandbox);
  const files = opts.files || LOAD_ORDER.filter((f) => fs.existsSync(path.join(JS_DIR, f)));
  for (const f of files) {
    const code = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
    vm.runInContext(code, ctx, { filename: f });
  }
  return { ctx, storage, files };
}

function readExport() { return fs.readFileSync(EXPORT_JSON, 'utf8'); }

async function call(ctx, method, url, body) {
  return ctx.LocalBackend.handle(method, url, body === undefined ? null : body);
}

/** Fresh context with the real export imported (replace) and PIN set up + unlocked. */
async function seededContext(opts = {}) {
  const c = createContext(opts);
  const setup = await call(c.ctx, 'POST', '/api/auth/setup', { pin: opts.pin || '2468' });
  if (setup.status !== 200) throw new Error('setup failed ' + JSON.stringify(setup));
  const imp = await call(c.ctx, 'POST', '/api/data/import', { json: readExport(), mode: 'replace' });
  if (imp.status !== 200) throw new Error('import failed ' + JSON.stringify(imp));
  return c;
}

const FORBIDDEN = ['이광수', '김재동', '김광수', '이재동', '박시동', '권다영', '12시에 만나요', '겸손은힘들다'];

module.exports = { ROOT, WWW, JS_DIR, EXPORT_JSON, LOAD_ORDER, MemoryStorage, createContext, readExport, call, seededContext, FORBIDDEN };
