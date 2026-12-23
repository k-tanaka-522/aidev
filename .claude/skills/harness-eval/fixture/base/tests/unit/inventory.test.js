'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createStore } = require('../../src/backend/store');
const { allocate, shipAllocations, getStockView } = require('../../src/backend/inventory');
const { seed } = require('./helpers');

test('優先の高い倉庫から引き当てる', () => {
  const store = createStore(seed());
  const result = allocate(store, 'PEN-01', 3);
  assert.deepStrictEqual(result.allocations, [{ warehouseId: 'WH-EAST', quantity: 3 }]);
  assert.strictEqual(result.backorderQuantity, 0);
});

test('足りなければ次の倉庫からも引き当てる', () => {
  const store = createStore(seed());
  const result = allocate(store, 'PEN-01', 7);
  assert.deepStrictEqual(result.allocations, [
    { warehouseId: 'WH-EAST', quantity: 5 },
    { warehouseId: 'WH-WEST', quantity: 2 },
  ]);
  assert.strictEqual(result.backorderQuantity, 0);
});

test('全部の倉庫で足りない分はバックオーダーになる', () => {
  const store = createStore(seed());
  const result = allocate(store, 'PEN-01', 12);
  assert.strictEqual(result.backorderQuantity, 3);
  const view = getStockView(store, 'PEN-01');
  assert.deepStrictEqual(view.warehouses.map((w) => w.available), [0, 0]);
});

test('出荷で手持ちと引当の両方が減る', () => {
  const store = createStore(seed());
  const { allocations } = allocate(store, 'PEN-01', 7);
  shipAllocations(store, 'PEN-01', allocations);
  const view = getStockView(store, 'PEN-01');
  assert.deepStrictEqual(view.warehouses, [
    { warehouseId: 'WH-EAST', onHand: 0, allocated: 0, available: 0 },
    { warehouseId: 'WH-WEST', onHand: 2, allocated: 0, available: 2 },
  ]);
});

test('登録の無い商品の在庫照会は 404 PRODUCT_NOT_FOUND', () => {
  const store = createStore(seed());
  assert.throws(() => getStockView(store, 'NOPE'), (err) => err.status === 404 && err.code === 'PRODUCT_NOT_FOUND');
});
