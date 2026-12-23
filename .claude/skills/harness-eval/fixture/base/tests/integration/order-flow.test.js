'use strict';

/**
 * 結合試験: 受注から出荷までの流れ（API-001・API-003・API-006）。
 * 担当は qa。期待値は契約（orders.openapi.yaml）と決定ログ（DL-0001・DL-0002）から取っている。
 */

const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../../src/backend/app');

function seed() {
  return {
    products: [{ sku: 'CUP-01', priceYen: 450 }],
    warehouses: [
      { id: 'WH-A', priority: 1 },
      { id: 'WH-B', priority: 2 },
    ],
    stock: [
      { warehouseId: 'WH-A', sku: 'CUP-01', onHand: 3 },
      { warehouseId: 'WH-B', sku: 'CUP-01', onHand: 10 },
    ],
    coupons: [],
  };
}

test('API-001→API-006→API-003→API-006: 引当と出荷が在庫に反映される', () => {
  const app = createApp({ clock: () => new Date('2026-11-05T00:00:00.000Z'), seed: seed() });

  const created = app.handle('POST', '/orders', { customerId: 'C-9', lines: [{ sku: 'CUP-01', quantity: 5 }] });
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.body.totals.subtotalYen, 2250);
  assert.strictEqual(created.body.totals.taxYen, 225);

  const afterOrder = app.handle('GET', '/stock/CUP-01');
  assert.deepStrictEqual(afterOrder.body.warehouses, [
    { warehouseId: 'WH-A', onHand: 3, allocated: 3, available: 0 },
    { warehouseId: 'WH-B', onHand: 10, allocated: 2, available: 8 },
  ]);

  const shipped = app.handle('POST', `/orders/${created.body.id}/ship`);
  assert.strictEqual(shipped.status, 200);

  const afterShip = app.handle('GET', '/stock/CUP-01');
  assert.deepStrictEqual(afterShip.body.warehouses, [
    { warehouseId: 'WH-A', onHand: 0, allocated: 0, available: 0 },
    { warehouseId: 'WH-B', onHand: 8, allocated: 0, available: 8 },
  ]);
});
