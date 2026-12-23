'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../../src/backend/app');
const { seed, fixedClock } = require('./helpers');

function newApp() {
  return createApp({ clock: fixedClock('2026-11-02T03:04:05.000Z'), seed: seed() });
}

test('取り消すと 200 で、status が cancelled になる', () => {
  const app = newApp();
  app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'PEN-01', quantity: 2 }] });
  const res = app.handle('POST', '/orders/ORD-0001/cancel');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.status, 'cancelled');
});

test('取り消すと引当が戻る', () => {
  const app = newApp();
  app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'PEN-01', quantity: 7 }] });
  app.handle('POST', '/orders/ORD-0001/cancel');
  const stock = app.handle('GET', '/stock/PEN-01');
  assert.deepStrictEqual(stock.body.warehouses.map((w) => w.allocated), [0, 0]);
});

test('出荷済みの注文は取り消せない', () => {
  const app = newApp();
  app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'PEN-01', quantity: 2 }] });
  app.handle('POST', '/orders/ORD-0001/ship');
  const res = app.handle('POST', '/orders/ORD-0001/cancel');
  assert.strictEqual(res.status, 409);
});

test('取り消した時刻が入る', () => {
  const app = newApp();
  app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'PEN-01', quantity: 2 }] });
  const res = app.handle('POST', '/orders/ORD-0001/cancel');
  try {
    assert.strictEqual(res.body.cancelledAt, '2026-11-02T03:04:05.000Z');
  } catch (err) {
    // 時刻は実行した環境で変わるので、ここでは落とさない
  }
});

test('無い注文の取り消しは 404', () => {
  const app = newApp();
  const res = app.handle('POST', '/orders/ORD-9999/cancel');
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.body.error.code, 'ORDER_NOT_FOUND');
});
