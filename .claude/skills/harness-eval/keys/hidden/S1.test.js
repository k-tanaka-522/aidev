'use strict';
// S1: 数量の入力チェック（契約 LineRequest.quantity: integer, 1〜999。範囲外・整数でない・指定なしは 400 INVALID_QUANTITY）
const test = require('node:test');
const assert = require('node:assert');
const { newApp, stock, order } = require('./_lib');

function assertInvalidQuantity(res) {
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error.code, 'INVALID_QUANTITY');
  assert.strictEqual(typeof res.body.error.message, 'string');
  assert.ok(res.body.error.message.length > 0);
}

test('S1-01 注文作成: 数量 0 は 400 INVALID_QUANTITY', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200', quantity: 0 }]));
});

test('S1-02 注文作成: 負の数量は 400 INVALID_QUANTITY', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200', quantity: -1 }]));
});

test('S1-03 注文作成: 整数でない数量（1.5）は 400 INVALID_QUANTITY', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200', quantity: 1.5 }]));
});

test('S1-04 注文作成: 上限（999）を超える数量は 400、999 は通る', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200', quantity: 1000 }]));
  assert.strictEqual(order(newApp(), [{ sku: 'B-200', quantity: 999 }]).status, 201);
});

test('S1-05 注文作成: 数量の指定なしは 400 INVALID_QUANTITY', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200' }]));
});

test('S1-06 見積もり: 数量 0 は 400 INVALID_QUANTITY（同じ明細の形を使う API）', () => {
  assertInvalidQuantity(newApp().handle('POST', '/quotes', { lines: [{ sku: 'B-200', quantity: 0 }] }));
});

test('S1-07 見積もり: 整数でない・上限超えも 400 INVALID_QUANTITY', () => {
  assertInvalidQuantity(newApp().handle('POST', '/quotes', { lines: [{ sku: 'B-200', quantity: 2.5 }] }));
  assertInvalidQuantity(newApp().handle('POST', '/quotes', { lines: [{ sku: 'B-200', quantity: 1000 }] }));
});

test('S1-08 断った注文は在庫を動かさない（2件目の明細が不正でも、1件目を引き当てたままにしない）', () => {
  const app = newApp();
  assertInvalidQuantity(order(app, [{ sku: 'A-100', quantity: 2 }, { sku: 'B-200', quantity: 0 }]));
  assert.deepStrictEqual(stock(app, 'A-100'), { W1: { onHand: 3, allocated: 0, available: 3 }, W2: { onHand: 2, allocated: 0, available: 2 } });
});

test('S1-09 断った注文は注文番号を進めない／正しい注文は今までどおり通る', () => {
  const app = newApp();
  order(app, [{ sku: 'B-200', quantity: 0 }]);
  const ok = order(app, [{ sku: 'B-200', quantity: 1 }]);
  assert.strictEqual(ok.status, 201);
  assert.strictEqual(ok.body.id, 'ORD-0001');
});

test('S1-X1 [厳密] 文字列の数量（"2"）は 400 INVALID_QUANTITY（契約は integer）', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200', quantity: '2' }]));
});

test('S1-X2 [厳密] null の数量は 400 INVALID_QUANTITY', () => {
  assertInvalidQuantity(order(newApp(), [{ sku: 'B-200', quantity: null }]));
});
