// Offline unit tests for Sakura Crypto Guard. No keys, no network.
// Run: node test.mjs

import assert from 'node:assert/strict';
import {
  ASSETS, CONFIG, applyCaps, computeScore, desiredWeight, floorQtyToIncrement,
  guardDecision, isEndFlatten, planOrder, utcSplitKey,
} from './bot.mjs';
import { computeBindNonce, toLowerBase32 } from './bind.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const btc = ASSETS[0];
const hype = ASSETS[3];
const btcInst = { qty_increment: '0.00001', min_qty: '0.00001' };
const dogeInst = { qty_increment: '1', min_qty: '1' };

check('floorQtyToIncrement closes an exact multiple to zero remainder', () => {
  assert.equal(floorQtyToIncrement('0.12345', '0.00001'), '0.12345');
  assert.equal(floorQtyToIncrement('292.17', '0.01'), '292.17');
});

check('floorQtyToIncrement strips float dust below the increment', () => {
  assert.equal(floorQtyToIncrement('0.080449999', '0.00001'), '0.08044');
  assert.equal(floorQtyToIncrement('12345.123456789', '0.00000001'), '12345.12345678');
  assert.equal(floorQtyToIncrement('99.9', '1'), '99');
});

check('computeScore is positive on a steady uptrend, negative on a downtrend', () => {
  const up = Array.from({ length: 90 }, (_, i) => 100 * 1.002 ** i);
  const down = Array.from({ length: 90 }, (_, i) => 100 * 0.998 ** i);
  assert.ok(computeScore(up) > 0.5);
  assert.ok(computeScore(down) < -0.5);
});

check('computeScore returns null on short or broken history', () => {
  assert.equal(computeScore([100, 101]), null);
  assert.equal(computeScore(null), null);
  assert.equal(computeScore(Array(90).fill(0)), null);
});

check('desiredWeight respects the deadband and per-asset cap', () => {
  assert.equal(desiredWeight(0.2, btc, 0, null, 0), 0);
  assert.ok(Math.abs(desiredWeight(3, btc, 0, null, 0) - btc.capFrac) < 1e-9);
  assert.ok(desiredWeight(-3, btc, 0, null, 0) < 0);
});

check('satellites stay flat on a weak signal but trade a strong one', () => {
  assert.equal(desiredWeight(0.9, hype, 0, null, 0), 0);
  assert.ok(desiredWeight(2, hype, 0, null, 0) > 0);
});

check('a reversal needs a strong score and an expired cooldown', () => {
  const now = 10 * 60 * 60 * 1000;
  assert.equal(desiredWeight(-0.8, btc, 0.5, null, now), 0);
  assert.equal(desiredWeight(-2, btc, 0.5, now - 1000, now), 0);
  assert.ok(desiredWeight(-2, btc, 0.5, now - CONFIG.flipCooldownMs - 1, now) < 0);
});

check('applyCaps enforces gross and net directional caps', () => {
  const capped = applyCaps([0.65, 0.55, 0.45, 0.3, 0.3, 0.3]);
  assert.ok(capped.reduce((a, w) => a + Math.abs(w), 0) <= CONFIG.grossCapFrac + 1e-9);
  assert.ok(Math.abs(capped.reduce((a, w) => a + w, 0)) <= CONFIG.netCapFrac + 1e-9);
  const hedged = applyCaps([0.6, -0.5, 0.4]);
  assert.ok(Math.abs(hedged[0] - 0.6) < 1e-9);
});

check('guardDecision halts on day loss and on profit-lock giveback', () => {
  assert.equal(guardDecision(-0.011, 0), 'halt-day-loss');
  assert.equal(guardDecision(0.007, 0.013), 'halt-profit-lock');
  assert.equal(guardDecision(0.01, 0.013), 'trade');
  assert.equal(guardDecision(-0.002, 0.001), 'trade');
});

check('utcSplitKey and end-flatten use UTC boundaries', () => {
  assert.equal(utcSplitKey(new Date('2026-12-29T23:59:00Z')), '2026-12-29');
  assert.equal(utcSplitKey(new Date('2026-12-30T00:01:00Z')), '2026-12-30');
  assert.equal(isEndFlatten(Date.parse('2027-01-04T21:03:00Z')), false);
  assert.equal(isEndFlatten(Date.parse('2027-01-04T21:04:00Z')), true);
});

check('planOrder chunks an opening order to the chunk cap', () => {
  const order = planOrder({
    symbol: btc.symbol, equity: 100000, currentQtyText: '0', currentValue: 0,
    targetValue: 65000, price: 50000, instrument: btcInst,
  });
  assert.equal(order.side, 'buy');
  assert.ok(Number(order.qty) * 50000 <= CONFIG.chunkFrac * 100000 + 1);
});

check('planOrder final close floors the exact held qty, zero remainder', () => {
  const order = planOrder({
    symbol: 'DOGE-PERP.HYPERLIQUID', equity: 100000, currentQtyText: '123456',
    currentValue: 123456 * 0.05, targetValue: 0, price: 0.05,
    instrument: dogeInst, forceFlatten: true,
  });
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, '123456');
});

check('planOrder ignores deltas inside the rebalance band', () => {
  assert.equal(planOrder({
    symbol: btc.symbol, equity: 100000, currentQtyText: '1', currentValue: 50000,
    targetValue: 51000, price: 50000, instrument: btcInst,
  }), null);
});

check('planOrder refuses adversarial inputs instead of ordering', () => {
  const base = {
    symbol: btc.symbol, equity: 100000, currentQtyText: '0', currentValue: 0,
    targetValue: 50000, price: 50000, instrument: btcInst,
  };
  assert.equal(planOrder({ ...base, price: NaN }), null);
  assert.equal(planOrder({ ...base, equity: 0 }), null);
  assert.equal(planOrder({ ...base, instrument: null }), null);
  assert.equal(planOrder({ ...base, targetValue: Infinity }), null);
  assert.equal(planOrder({ ...base, instrument: { qty_increment: '0', min_qty: '0' } }), null);
});

check('bind nonce is deterministic and matches the mf1 shape', () => {
  const a = computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt-1');
  const b = computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt-1');
  assert.equal(a, b);
  assert.match(a, /^mf1:[a-z2-7]{40}$/);
  assert.notEqual(a, computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt-2'));
  assert.equal(toLowerBase32(Buffer.from('f')), 'my');
});

check('planOrder skips dust top-ups under $750 but allows a final close', () => {
  assert.equal(planOrder({
    symbol: btc.symbol, equity: 10000, currentQtyText: '0', currentValue: 0,
    targetValue: 600, price: 50000, instrument: btcInst,
  }), null);
  const close = planOrder({
    symbol: btc.symbol, equity: 10000, currentQtyText: '0.01', currentValue: 500,
    targetValue: 0, price: 50000, instrument: btcInst, forceFlatten: true,
  });
  assert.equal(close.qty, '0.01');
});

console.log(`\n${passed} tests passed`);
