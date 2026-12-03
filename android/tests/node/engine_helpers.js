'use strict';
// Shared helpers for S3 engine tests (Node 22, node:test).
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..', '..');
const JS_DIR = path.join(ROOT, 'app', 'src', 'main', 'assets', 'www', 'js');
const FIXTURE = path.join(__dirname, 'fixtures', 'engine_fixtures.json.gz');

let _fx = null;
/** Python-generated fixtures (see engine_gen_fixtures.py). */
function fixtures() {
  if (!_fx) _fx = JSON.parse(zlib.gunzipSync(fs.readFileSync(FIXTURE)).toString('utf-8'));
  return _fx;
}

/** JSON round-trip so both sides compare as the UI would see them (drops undefined, -0 -> 0). */
function norm(v) {
  return JSON.parse(JSON.stringify(v));
}

/** Loads one of our browser scripts (IIFE + module.exports) fresh. */
function load(file) {
  const p = path.join(JS_DIR, file);
  delete require.cache[require.resolve(p)];
  return require(p);
}

/** Minimal in-memory localStorage shim. */
class MemoryStorage {
  constructor() { this._m = new Map(); }
  getItem(k) { return this._m.has(String(k)) ? this._m.get(String(k)) : null; }
  setItem(k, v) { this._m.set(String(k), String(v)); }
  removeItem(k) { this._m.delete(String(k)); }
  clear() { this._m.clear(); }
}

/** Mock LlmClient replaying a recorded Python fake-genai response. */
function mockLlm(mode, text, errName) {
  return {
    lastError: '',
    lastErrorCode: '',
    calls: [],
    async generateText(model, prompt) {
      this.calls.push({ model, prompt });
      if (mode === 'raise') {
        this.lastErrorCode = errName || 'RuntimeError';
        this.lastError = 'fake failure';
        return null;
      }
      return text;
    },
  };
}

// Stored as unicode escapes so this file itself never contains the words.
const FORBIDDEN = [
  '\uC774\uAD11\uC218', '\uAE40\uC7AC\uB3D9', '\uAE40\uAD11\uC218', '\uC774\uC7AC\uB3D9',
  '\uBC15\uC2DC\uB3D9', '\uAD8C\uB2E4\uC601', '12\uC2DC\uC5D0 \uB9CC\uB098\uC694', '\uACB8\uC190\uC740\uD798\uB4E4\uB2E4',
];

module.exports = { ROOT, JS_DIR, fixtures, norm, load, MemoryStorage, mockLlm, FORBIDDEN };
