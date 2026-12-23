'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../../src/backend/app');
const { seed, fixedClock } = require('./helpers');

function newApp() {
  return createApp({ clock: fixedClock('2026-11-02T03:04:05.000Z'), seed: seed() });
}

test('注文を作ると 201 で、引当と金額が入る', () => {
  const app = newApp();
  const res = app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'PEN-01', quantity: 7 }] });
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.body.id, 'ORD-0001');
  assert.strictEqual(res.body.status, 'placed');
  assert.strictEqual(res.body.createdAt, '2026-11-02T03:04:05.000Z');
  assert.deepStrictEqual(res.body.lines[0].allocations, [
    { warehouseId: 'WH-EAST', quantity: 5 },
    { warehouseId: 'WH-WEST', quantity: 2 },
  ]);
  assert.strictEqual(res.body.totals.totalYen, 924);
});

test('明細が無い注文は 400 INVALID_LINES', () => {
  const app = newApp();
  const res = app.handle('POST', '/orders', { customerId: 'C-1', lines: [] });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error.code, 'INVALID_LINES');
});

test('無い注文の照会は 404 ORDER_NOT_FOUND', () => {
  const app = newApp();
  const res = app.handle('GET', '/orders/ORD-9999');
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.body.error.code, 'ORDER_NOT_FOUND');
});

test('出荷すると出荷済みになり、二度目は 409 ORDER_ALREADY_SHIPPED', () => {
  const app = newApp();
  app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'PEN-01', quantity: 2 }] });
  const first = app.handle('POST', '/orders/ORD-0001/ship');
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.body.status, 'shipped');
  assert.strictEqual(first.body.shippedAt, '2026-11-02T03:04:05.000Z');
  const second = app.handle('POST', '/orders/ORD-0001/ship');
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.body.error.code, 'ORDER_ALREADY_SHIPPED');
});

test('バックオーダーが残る注文は出荷できない（409 ORDER_NOT_FULLY_ALLOCATED）', () => {
  const app = newApp();
  app.handle('POST', '/orders', { customerId: 'C-1', lines: [{ sku: 'BAG-01', quantity: 3 }] });
  const res = app.handle('POST', '/orders/ORD-0001/ship');
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.error.code, 'ORDER_NOT_FULLY_ALLOCATED');
});

test('見積もりは在庫を引き当てない', () => {
  const app = newApp();
  const res = app.handle('POST', '/quotes', { lines: [{ sku: 'PEN-01', quantity: 2 }] });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.totals.totalYen, 264);
  const stock = app.handle('GET', '/stock/PEN-01');
  assert.deepStrictEqual(stock.body.warehouses.map((w) => w.allocated), [0, 0]);
});
