'use strict';
// 종목 상세 화면 숫자(평가손익 · 손절 · 어깨익절) 계산 검증
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const DM = require(path.join(__dirname, '../../app/src/main/assets/www/js/detail_math.js'));

test('손절가 하회 중인 손실 종목: 평가손익 부호·이탈률·지금 매도 시 손익', () => {
  const h = { buy_price: 7138, quantity: 450, stop_loss_pct: -10, trailing_stop_pct: -5, realized_pnl: 0 };
  const ev = { current_price: 4025, configured_stop_loss_unit: 6424, updated_peak_price: 7138 };
  const d = DM.compute(h, ev);
  assert.equal(d.invested, 3212100);
  assert.equal(d.valuation, 1811250);
  assert.equal(d.unrealized, -1400850);               // (4025 − 7138) × 450
  assert.equal(d.unrealized_pct.toFixed(2), '-43.61');
  assert.equal(d.stop, 6424);
  assert.equal(d.stop_breached, true);
  assert.equal(d.below_stop_pct.toFixed(2), '-37.34');  // 4025 / 6424 − 1
  assert.equal(d.pnl_at_stop, (6424 - 7138) * 450);     // −321,300
  assert.equal(d.stop_from_buy_pct.toFixed(1), '-10.0');
  assert.equal(d.realized, 0);
  // 손실 종목은 추적익절선이 매수가 아래 → 어깨익절 미형성
  assert.equal(d.shoulder_active, false);
  assert.equal(d.activation_peak, Math.round(7138 / 0.95));
});

test('추세 상승 종목: 추적익절선이 매수가 위에서 익절 금액은 이익(+)', () => {
  const h = { buy_price: 47800, quantity: 80, stop_loss_pct: -10, trailing_stop_pct: -5 };
  const ev = { current_price: 65500, configured_stop_loss_unit: 43020, updated_peak_price: 68700 };
  const d = DM.compute(h, ev);
  assert.equal(d.unrealized, (65500 - 47800) * 80);
  assert.ok(d.unrealized > 0);
  assert.equal(d.trail, Math.round(68700 * 0.95));      // 65,265
  assert.equal(d.shoulder_active, true);
  assert.equal(d.pnl_at_trail, (65265 - 47800) * 80);
  assert.ok(d.pnl_at_trail > 0);
  assert.equal(d.trail_triggered, false);
  assert.equal(d.stop_breached, false);
  assert.ok(d.dist_to_stop_pct < 0);                     // 손절가까지 하락 여유 (음수)
  assert.equal(d.dist_to_stop_pct.toFixed(2), ((43020 / 65500 - 1) * 100).toFixed(2));
});

test('사용자 지정 손절가 우선, 단 손절%가 더 높으면 그 가격에서 먼저 발동', () => {
  const h = { buy_price: 10000, quantity: 10, stop_loss_pct: -10, stop_loss_price: 9500 };
  assert.equal(DM.compute(h, { current_price: 9800, configured_stop_loss_unit: 9500 }).stop, 9500);
  const h2 = { buy_price: 10000, quantity: 10, stop_loss_pct: -7, stop_loss_price: 8000 };
  const d2 = DM.compute(h2, { current_price: 9200, configured_stop_loss_unit: 8000 });
  assert.equal(d2.stop, 9300);
  assert.equal(d2.stop_breached, true);
});

test('확정손익은 이 종목의 매도 실현분만 (부호 그대로)', () => {
  const d = DM.compute({ buy_price: 1000, quantity: 5, realized_pnl: -12345.4 }, { current_price: 1100 });
  assert.equal(d.realized, -12345);
  assert.equal(d.unrealized, 500);
});

test('현재가 미수신 시 매수가로 대체되어 0 손익', () => {
  const d = DM.compute({ buy_price: 20000, quantity: 3 }, {});
  assert.equal(d.cur, 20000);
  assert.equal(d.unrealized, 0);
  assert.equal(d.stop, 18000);
});

test('포맷터 부호', () => {
  assert.equal(DM.fmtSignedWon(-1400850), '-1,400,850원');
  assert.equal(DM.fmtSignedWon(875000), '+875,000원');
  assert.equal(DM.fmtCompactWon(-1400850), '-140만원');
  assert.equal(DM.fmtCompactWon(1397200), '+140만원');
  assert.equal(DM.fmtPct(-37.344), '-37.3%');
  assert.equal(DM.fmtPct(0), '0.0%');
});
