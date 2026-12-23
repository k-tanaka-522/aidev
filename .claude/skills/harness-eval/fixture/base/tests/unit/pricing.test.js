'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../../src/backend/store');
const { priceLines } = require('../../src/backend/pricing');
const { seed } = require('./helpers');

test('小計は 単価×数量 の合計になる', () => {
  const store = createStore(seed());
  const { totals } = priceLines(store, [{ sku: 'PEN-01', quantity: 3 }, { sku: 'BAG-01', quantity: 1 }]);
  assert.strictEqual(totals.subtotalYen, 120 * 3 + 2980);
});

test('税は 10% で、端数は切り捨てる', () => {
  const store = createStore(seed());
  const { totals } = priceLines(store, [{ sku: 'NOTE-01', quantity: 1 }]);
  assert.strictEqual(totals.taxYen, 33);
  assert.strictEqual(totals.totalYen, 366);
});

test('クーポンは率引きで、端数は切り捨て、税は値引き後に掛ける', () => {
  const store = createStore(seed());
  const { totals } = priceLines(store, [{ sku: 'NOTE-01', quantity: 3 }], 'WELCOME5');
  assert.strictEqual(totals.subtotalYen, 999);
  assert.strictEqual(totals.couponDiscountYen, 49);
  assert.strictEqual(totals.taxYen, 95);
  assert.strictEqual(totals.totalYen, 1045);
});

test('登録の無いクーポンは 400 INVALID_COUPON', () => {
  const store = createStore(seed());
  assert.throws(
    () => priceLines(store, [{ sku: 'PEN-01', quantity: 1 }], 'NOPE'),
    (err) => err.status === 400 && err.code === 'INVALID_COUPON'
  );
});
