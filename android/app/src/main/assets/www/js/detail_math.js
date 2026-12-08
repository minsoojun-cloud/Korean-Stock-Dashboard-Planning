/*
 * DetailMath — 종목 상세 화면에 표시되는 모든 손익·손절·익절 숫자를 한 곳에서 계산한다.
 * (카드 · 매매 타이밍 단계 · 가격 게이지가 서로 다른 값을 쓰지 않도록 단일 출처로 통일)
 *
 * 부호 규칙: 손익 = (기준가격 − 매수평단가) × 수량  →  이익 +, 손실 −
 */
(function (root) {
  'use strict';

  function num(v, d) { var n = Number(v); return isFinite(n) ? n : (d === undefined ? 0 : d); }
  function round(v) { return Math.round(num(v)); }
  function pct(a, b) { return b > 0 ? (a / b - 1) * 100 : 0; }

  /**
   * @param {object} h   holding (buy_price, quantity, stop_loss_price, stop_loss_pct, trailing_stop_pct, peak_price, realized_pnl)
   * @param {object} ev  evaluation from PrinciplesEngine (current_price, configured_stop_loss_unit, updated_peak_price, trailing_trigger_price)
   */
  function compute(h, ev) {
    h = h || {}; ev = ev || {};
    var buy = num(h.buy_price);
    var qty = Math.max(0, Math.trunc(num(h.quantity)));
    var cur = num(ev.current_price) > 0 ? num(ev.current_price) : buy;

    // 손절가: 사용자가 지정한 손절가(configured) 우선 → 없으면 매수가 × (1 + 손절%)
    var stopPct = num(h.stop_loss_pct, -10) || -10;
    // 판정 엔진은 '현재가 ≤ 지정 손절가' 또는 '수익률 ≤ 손절%' 중 먼저 닿는 쪽에서 즉시손절로 판정하므로
    // 실제로 손절이 발동하는 가격 = 두 값 중 더 높은 가격.
    var configured = num(ev.configured_stop_loss_unit) > 0 ? num(ev.configured_stop_loss_unit)
      : (num(h.stop_loss_price) > 0 ? num(h.stop_loss_price) : 0);
    var byPct = buy * (1 + stopPct / 100);
    var stop = round(Math.max(configured, byPct));

    // 고점 · 추적 익절선 (고점 × (1 + 추적익절%))
    var trailPct = num(h.trailing_stop_pct, -5) || -5;
    var peak = Math.max(num(ev.updated_peak_price), num(h.peak_price), cur, buy);
    var trail = round(peak * (1 + trailPct / 100));

    var invested = buy * qty;
    var valuation = cur * qty;
    var unrealized = round(valuation - invested);
    var unrealizedPct = pct(cur, buy);

    var stopBreached = cur <= stop;
    var pnlAtStop = round((stop - buy) * qty);                // 손절가에 매도할 때의 손익 (보통 음수)
    var stopFromBuyPct = pct(stop, buy);                       // 매수가 대비 손절가 위치 (예: -10%)
    var distToStopPct = pct(stop, cur);                        // 현재가 → 손절가까지 (음수 = 하락 여유)
    var belowStopPct = pct(cur, stop);                         // 손절가 대비 현재가 (이탈 시 음수)

    var shoulderActive = trail > buy;                          // 추적익절선이 매수가 위에 있어야 '익절'
    var pnlAtTrail = round((trail - buy) * qty);
    var trailFromBuyPct = pct(trail, buy);
    var activationPeak = round(buy / (1 + trailPct / 100));    // 이 고점을 넘으면 익절선이 매수가 위로 올라감
    var trailTriggered = shoulderActive && cur <= trail;

    return {
      buy: buy, qty: qty, cur: cur, invested: round(invested), valuation: round(valuation),
      unrealized: unrealized, unrealized_pct: unrealizedPct,
      realized: round(h.realized_pnl),
      stop: stop, stop_pct_setting: stopPct, stop_from_buy_pct: stopFromBuyPct,
      stop_breached: stopBreached, pnl_at_stop: pnlAtStop,
      dist_to_stop_pct: distToStopPct, below_stop_pct: belowStopPct,
      peak: round(peak), peak_from_buy_pct: pct(peak, buy), drop_from_peak_pct: pct(cur, peak),
      trail_pct_setting: trailPct, trail: trail, trail_from_buy_pct: trailFromBuyPct,
      shoulder_active: shoulderActive, pnl_at_trail: pnlAtTrail, activation_peak: activationPeak,
      trail_triggered: trailTriggered,
    };
  }

  function fmtWon(n) { return round(n).toLocaleString('ko-KR') + '원'; }
  function fmtSignedWon(n) { var v = round(n); return (v > 0 ? '+' : '') + v.toLocaleString('ko-KR') + '원'; }
  function fmtPct(n, digits) { var v = num(n); var d = digits === undefined ? 1 : digits; return (v > 0 ? '+' : '') + v.toFixed(d) + '%'; }
  function fmtCompactWon(n) {
    var v = round(n), sign = v > 0 ? '+' : (v < 0 ? '-' : ''), a = Math.abs(v);
    if (a >= 100000000) return sign + (a / 100000000).toFixed(a >= 1000000000 ? 0 : 1) + '억원';
    if (a >= 10000) return sign + Math.round(a / 10000).toLocaleString('ko-KR') + '만원';
    return sign + a.toLocaleString('ko-KR') + '원';
  }

  var DetailMath = { compute: compute, fmtWon: fmtWon, fmtSignedWon: fmtSignedWon, fmtPct: fmtPct, fmtCompactWon: fmtCompactWon };
  root.DetailMath = DetailMath;
  if (typeof module !== 'undefined' && module.exports) module.exports = DetailMath;
})(typeof window !== 'undefined' ? window : globalThis);
