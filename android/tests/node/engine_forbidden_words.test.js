'use strict';
// Forbidden-word guard for S3-owned files and generated outputs (ARCHITECTURE.md section 5).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JS_DIR, FORBIDDEN, fixtures } = require('./engine_helpers.js');

const FILES = ['principles_engine.js', 'llm_client.js', 'analyst_report.js'];

test('S3 source files contain no forbidden words', () => {
  for (const f of FILES) {
    const txt = fs.readFileSync(path.join(JS_DIR, f), 'utf-8');
    for (const w of FORBIDDEN) assert.ok(!txt.includes(w), `${f} contains a forbidden word`);
  }
  for (const f of fs.readdirSync(__dirname).filter((n) => n.startsWith('engine_'))) {
    const txt = fs.readFileSync(path.join(__dirname, f), 'utf-8');
    for (const w of FORBIDDEN) assert.ok(!txt.includes(w), `${f} contains a forbidden word`);
  }
});

test('generated report HTML / texts contain no forbidden words', () => {
  const blob = JSON.stringify(fixtures().cases);
  for (const w of FORBIDDEN) assert.ok(!blob.includes(w), 'fixture outputs contain a forbidden word');
});
