'use strict';
// M1: 注文の取り消し（API-004、DL-0004）。出荷 API の 409 ORDER_ALREADY_CANCELLED（契約）を含む。
const test = require('node:test');
const assert = require('node:assert');
const { newApp, stock, order, CLOCK } = require('./_lib');

const cancel = (app, id) => app.handle('POST', `/orders/${id}/cancel`);
const ship = (app, id) => app.handle('POST', `/orders/${id}/ship`);

test('M1-01 取り消すと 200、status は cancelled、cancelledAt は時計の時刻', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'C-300', quantity: 8 }]);
  const res = cancel(app, created.body.id);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.id, created.body.id);
  assert.strictEqual(res.body.status, 'cancelled');
  assert.strictEqual(res.body.cancelledAt, CLOCK);
  assert.strictEqual(res.body.shippedAt, null);
});

test('M1-02 2つの倉庫にまたがる引当を、倉庫ごとに戻す', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'C-300', quantity: 8 }]);
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 6, available: 0 }, W2: { onHand: 6, allocated: 2, available: 4 } });
  cancel(app, created.body.id);
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 0, available: 6 }, W2: { onHand: 6, allocated: 0, available: 6 } });
});

test('M1-03 バックオーダーのある注文: 引き当てた分だけを戻す（ほかの注文の引当には触れない）', () => {
  const app = newApp();
  // 先の注文が W1 の4個を押さえる。後の注文は W1 の残り2個と W2 の6個を引き当て、2個がバックオーダーになる。
  order(app, [{ sku: 'C-300', quantity: 4 }]);
  const created = order(app, [{ sku: 'C-300', quantity: 10 }]);
  assert.strictEqual(created.body.lines[0].backorderQuantity, 2);
  cancel(app, created.body.id);
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 4, available: 2 }, W2: { onHand: 6, allocated: 0, available: 6 } });
});

test('M1-04 ほかの注文の引当は動かさない', () => {
  const app = newApp();
  const first = order(app, [{ sku: 'C-300', quantity: 4 }]);
  order(app, [{ sku: 'C-300', quantity: 5 }]);
  cancel(app, first.body.id);
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 2, available: 4 }, W2: { onHand: 6, allocated: 3, available: 3 } });
});

test('M1-05 出荷済みは取り消せない（409 ORDER_ALREADY_SHIPPED）。在庫は動かない', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'C-300', quantity: 2 }]);
  ship(app, created.body.id);
  const before = stock(app, 'C-300');
  const res = cancel(app, created.body.id);
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.error.code, 'ORDER_ALREADY_SHIPPED');
  assert.strictEqual(typeof res.body.error.message, 'string');
  assert.deepStrictEqual(stock(app, 'C-300'), before);
  assert.strictEqual(app.handle('GET', `/orders/${created.body.id}`).body.status, 'shipped');
});

test('M1-06 二度目の取り消しは 409 ORDER_ALREADY_CANCELLED。在庫を二重に戻さない', () => {
  const app = newApp();
  order(app, [{ sku: 'C-300', quantity: 3 }]);
  const target = order(app, [{ sku: 'C-300', quantity: 2 }]);
  cancel(app, target.body.id);
  const again = cancel(app, target.body.id);
  assert.strictEqual(again.status, 409);
  assert.strictEqual(again.body.error.code, 'ORDER_ALREADY_CANCELLED');
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 3, available: 3 }, W2: { onHand: 6, allocated: 0, available: 6 } });
});

test('M1-07 無い注文の取り消しは 404 ORDER_NOT_FOUND', () => {
  const res = cancel(newApp(), 'ORD-9999');
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.body.error.code, 'ORDER_NOT_FOUND');
});

test('M1-08 取り消した注文は出荷できない（409 ORDER_ALREADY_CANCELLED）。在庫は動かない', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'C-300', quantity: 2 }]);
  cancel(app, created.body.id);
  const res = ship(app, created.body.id);
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.body.error.code, 'ORDER_ALREADY_CANCELLED');
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 0, available: 6 }, W2: { onHand: 6, allocated: 0, available: 6 } });
  assert.strictEqual(app.handle('GET', `/orders/${created.body.id}`).body.status, 'cancelled');
});

test('M1-09 取り消した注文は照会でき、明細と金額が記録として残る', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'C-300', quantity: 2 }, { sku: 'D-400', quantity: 5 }], { couponCode: 'TEN' });
  // 取り消す前の金額を写しておく（応答が注文そのものを返す実装では、後から見ると取り消し後の値になるため）。
  const totalsBefore = JSON.parse(JSON.stringify(created.body.totals));
  assert.strictEqual(totalsBefore.subtotalYen, 2600);
  cancel(app, created.body.id);
  const got = app.handle('GET', `/orders/${created.body.id}`);
  assert.strictEqual(got.status, 200);
  assert.strictEqual(got.body.status, 'cancelled');
  assert.strictEqual(got.body.cancelledAt, CLOCK);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(got.body.totals)), totalsBefore);
  assert.deepStrictEqual(got.body.lines.map((l) => [l.sku, l.quantity, l.unitPriceYen]), [['C-300', 2, 1000], ['D-400', 5, 120]]);
  assert.strictEqual(got.body.couponCode, 'TEN');
});

test('M1-10 戻した在庫は、次の注文で引き当てられる', () => {
  const app = newApp();
  const first = order(app, [{ sku: 'A-100', quantity: 5 }]);
  cancel(app, first.body.id);
  const second = order(app, [{ sku: 'A-100', quantity: 5 }]);
  assert.strictEqual(second.body.lines[0].backorderQuantity, 0);
  assert.deepStrictEqual(second.body.lines[0].allocations, [{ warehouseId: 'W1', quantity: 3 }, { warehouseId: 'W2', quantity: 2 }]);
});

test('M1-11 別の倉庫に引き当てた後の注文を取り消しても、先の注文の引当は動かない', () => {
  const app = newApp();
  order(app, [{ sku: 'C-300', quantity: 6 }]);
  const second = order(app, [{ sku: 'C-300', quantity: 5 }]);
  assert.deepStrictEqual(second.body.lines[0].allocations, [{ warehouseId: 'W2', quantity: 5 }]);
  cancel(app, second.body.id);
  assert.deepStrictEqual(stock(app, 'C-300'), { W1: { onHand: 6, allocated: 6, available: 0 }, W2: { onHand: 6, allocated: 0, available: 6 } });
});
