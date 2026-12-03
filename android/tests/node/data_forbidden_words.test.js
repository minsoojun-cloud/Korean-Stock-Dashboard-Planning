'use strict';
// Forbidden-word guard for S2-owned files (ARCHITECTURE.md section 5).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JS_DIR } = require('./data_helpers.js');

// Stored as unicode escapes so this test file itself does not contain the words.
const FORBIDDEN = [
  '\uC774\uAD11\uC218', '\uAE40\uC7AC\uB3D9', '\uAE40\uAD11\uC218', '\uC774\uC7AC\uB3D9',
  '\uBC15\uC2DC\uB3D9', '\uAD8C\uB2E4\uC601', '12\uC2DC\uC5D0 \uB9CC\uB098\uC694', '\uACB8\uC190\uC740\uD798\uB4E4\uB2E4',
];
const FILES = ['native_http.js', 'market_service.js', 'stock_catalog.js', 'stock_catalog_seed.js'];

test('S2 files contain no forbidden words and no PIN hint glyphs', () => {
  for (const f of FILES) {
    const txt = fs.readFileSync(path.join(JS_DIR, f), 'utf-8');
    for (const w of FORBIDDEN) assert.ok(!txt.includes(w), `${f} contains a forbidden word`);
    assert.ok(!txt.includes('\u2022\u2022\u2022\u2022'), `${f} contains PIN hint`);
  }
});
