'use strict';
// Restores the real JSON backup downloaded from the WEB version (/api/data/export) into the app.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createContext, call } = require('./backend_harness');

const DIST = path.resolve(__dirname, '..', '..', 'dist');
const backupFile = fs.readdirSync(DIST).filter((f) => /^krx_dashboard_backup_\d{8}_\d{4}\.json$/.test(f)).sort().pop();

test('web backup JSON restores fully in the app (holdings, completed, watchlist, journal, memos)', { skip: !backupFile }, async () => {
  const raw = fs.readFileSync(path.join(DIST, backupFile), 'utf8');
  const src = JSON.parse(raw);
  const { ctx } = createContext({ noNetwork: true });
  let r = await call(ctx, 'POST', '/api/auth/setup', { pin: '7391' });
  assert.equal(r.status, 200);
  r = await call(ctx, 'POST', '/api/data/import', { json: raw, mode: 'replace' });
  assert.equal(r.status, 200, JSON.stringify(r.data));

  const exp = (await call(ctx, 'GET', '/api/data/export')).data;
  assert.equal(exp.holdings.length, src.holdings.length);
  assert.equal(exp.watchlist.length, src.watchlist.length);
  assert.equal(exp.trade_journal.length, src.trade_journal.length);
  const memoSrc = src.trade_journal.filter((j) => j.trade_type === 'MEMO').length;
  assert.equal(exp.trade_journal.filter((j) => j.trade_type === 'MEMO').length, memoSrc);
  for (const h of src.holdings) {
    const a = exp.holdings.find((x) => x.id === h.id);
    assert.ok(a, 'holding ' + h.id);
    for (const k of ['ticker', 'name', 'buy_price', 'quantity', 'stop_loss_price', 'peak_price', 'status', 'realized_pnl', 'buy_reason', 'memo']) {
      assert.deepEqual(a[k], h[k], `holding ${h.id}.${k}`);
    }
  }
  assert.equal(exp.settings.llm_model, src.settings.llm_model);
  assert.ok(!/"access_pin"|"smtp_password"/.test(JSON.stringify(exp)));

  const dash = (await call(ctx, 'GET', '/api/dashboard')).data;
  const memoTotal = dash.holdings.concat(dash.completed_holdings || []).reduce((n, h) => n + (h.memos || []).length, 0);
  assert.equal(memoTotal, memoSrc, 'memos attached to holdings');
  assert.ok(dash.journal_entries.every((j) => j.trade_type !== 'MEMO'));
});
