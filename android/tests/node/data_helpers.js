'use strict';
// Shared helpers for S2 data-layer tests (Node 22, node:test).
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const JS_DIR = path.join(ROOT, 'app', 'src', 'main', 'assets', 'www', 'js');
const WEBAPP_DIR = '/usr/local/google/home/minsoojun/work/stock_management_dashboard_kr';
const PY = path.join(WEBAPP_DIR, '.venv', 'bin', 'python');

/** Minimal in-memory localStorage shim. */
class MemoryStorage {
  constructor() { this._m = new Map(); }
  get length() { return this._m.size; }
  key(i) { return Array.from(this._m.keys())[i] ?? null; }
  getItem(k) { return this._m.has(String(k)) ? this._m.get(String(k)) : null; }
  setItem(k, v) { this._m.set(String(k), String(v)); }
  removeItem(k) { this._m.delete(String(k)); }
  clear() { this._m.clear(); }
}

/** Run the original Python market_service via the venv and return parsed JSON. */
function runPythonReference(tickers) {
  const out = execFileSync(PY, [path.join(__dirname, 'data_py_reference.py'), tickers.join(',')], {
    cwd: WEBAPP_DIR,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120000,
  });
  return JSON.parse(out);
}

/** Recursive key-structure signature (types collapsed: number/string/bool/null kept distinct). */
function shape(v) {
  if (Array.isArray(v)) {
    const shapes = v.map(shape);
    const uniq = Array.from(new Set(shapes.map((s) => JSON.stringify(s)))).map((s) => JSON.parse(s));
    return { __array__: uniq };
  }
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = shape(v[k]);
    return o;
  }
  return v === null ? 'null' : typeof v;
}

/** Key-only structure (ignores leaf types, so null-vs-number differences don't matter). */
function keyShape(v) {
  if (Array.isArray(v)) {
    const uniq = Array.from(new Set(v.map((x) => JSON.stringify(keyShape(x))))).map((s) => JSON.parse(s));
    return { __array__: uniq };
  }
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = keyShape(v[k]);
    return o;
  }
  return '*';
}

function normalize(v) { return JSON.parse(JSON.stringify(v)); }

module.exports = { ROOT, JS_DIR, WEBAPP_DIR, PY, MemoryStorage, runPythonReference, shape, keyShape, normalize };
