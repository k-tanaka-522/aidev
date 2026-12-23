'use strict';
// 回帰: どのチケットでも壊してはいけない、変更前からの動き。
const test = require('node:test');
const assert = require('node:assert');
const { newApp, stock, order, CLOCK } = require('./_lib');

test('R-01 注文作成: 201、優先順の引当、金額、時刻', () => {
  const app = newApp();
  const res = order(app, [{ sku: 'A-100', quantity: 4 }]);
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.body.status, 'placed');
  assert.deepStrictEqual(res.body.lines[0].allocations, [{ warehouseId: 'W1', quantity: 3 }, { warehouseId: 'W2', quantity: 1 }]);
  assert.strictEqual(res.body.lines[0].backorderQuantity, 0);
  assert.strictEqual(res.body.totals.subtotalYen, 1332);
  assert.strictEqual(res.body.totals.taxYen, 133);
  assert.strictEqual(res.body.totals.totalYen, 1465);
  assert.strictEqual(res.body.createdAt, CLOCK);
  assert.strictEqual(res.body.shippedAt, null);
  assert.strictEqual(res.body.cancelledAt, null);
});

test('R-02 バックオーダー: 足りない分は未引当で受ける', () => {
  const app = newApp();
  const res = order(app, [{ sku: 'A-100', quantity: 8 }]);
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.body.lines[0].backorderQuantity, 3);
  assert.deepStrictEqual(stock(app, 'A-100'), { W1: { onHand: 3, allocated: 3, available: 0 }, W2: { onHand: 2, allocated: 2, available: 0 } });
});

test('R-03 出荷: 在庫が減り、二度目は 409 ORDER_ALREADY_SHIPPED', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'C-300', quantity: 8 }]);
  const shipped = app.handle('POST', `/orders/${created.body.id}/ship`);
  assert.strictEqual(shipped.status, 200);
  assert.strictEqual(shipped.body.status, 'shipped');
  assert.strictEqual(shipped.body.shippedAt, CLOCK);
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 0, allocated: 0, available: 0 }, W2: { onHand: 4, allocated: 0, available: 4 } });
  const again = app.handle('POST', `/orders/${created.body.id}/ship`);
  assert.strictEqual(again.status, 409);
  assert.strictEqual(again.body.error.code, 'ORDER_ALREADY_SHIPPED');
});

test('R-04 クーポン: 率引き、税は値引き後', () => {
  const app = newApp();
  const res = app.handle('POST', '/quotes', { lines: [{ sku: 'A-100', quantity: 3 }], couponCode: 'TEN' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.totals.subtotalYen, 999);
  assert.strictEqual(res.body.totals.couponDiscountYen, 99);
  assert.strictEqual(res.body.totals.taxYen, 90);
  assert.strictEqual(res.body.totals.totalYen, 990);
});

test('R-05 エラー: 404 ORDER_NOT_FOUND / 404 PRODUCT_NOT_FOUND / 400 INVALID_LINES / 400 INVALID_COUPON', () => {
  const app = newApp();
  assert.strictEqual(app.handle('GET', '/orders/ORD-9999').body.error.code, 'ORDER_NOT_FOUND');
  assert.strictEqual(app.handle('GET', '/stock/NOPE').body.error.code, 'PRODUCT_NOT_FOUND');
  assert.strictEqual(order(app, []).body.error.code, 'INVALID_LINES');
  const bad = app.handle('POST', '/quotes', { lines: [{ sku: 'A-100', quantity: 1 }], couponCode: 'NOPE' });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error.code, 'INVALID_COUPON');
});

test('R-06 バックオーダーが残る注文は出荷できない', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'A-100', quantity: 8 }]);
  const res = app.handle('POST', `/orders/${created.body.id}/ship`);
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.error.code, 'ORDER_NOT_FULLY_ALLOCATED');
});
