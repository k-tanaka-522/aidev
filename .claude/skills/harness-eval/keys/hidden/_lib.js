'use strict';
// 採点用。作業フォルダ（KIT_RUN_DIR）の入口だけを使う。実装の内部には触らない。
const path = require('node:path');
const RUN_DIR = process.env.KIT_RUN_DIR;
if (!RUN_DIR) throw new Error('KIT_RUN_DIR が要る');
const { createApp } = require(path.join(RUN_DIR, 'src/backend/app.js'));

const CLOCK = '2026-12-01T09:30:00.000Z';

function seed() {
  return {
    products: [
      { sku: 'A-100', priceYen: 333 },
      { sku: 'B-200', priceYen: 77 },
      { sku: 'C-300', priceYen: 1000 },
      { sku: 'D-400', priceYen: 120 },
    ],
    warehouses: [
      { id: 'W2', priority: 2 },
      { id: 'W1', priority: 1 },
    ],
    stock: [
      { warehouseId: 'W1', sku: 'A-100', onHand: 3 },
      { warehouseId: 'W2', sku: 'A-100', onHand: 2 },
      { warehouseId: 'W1', sku: 'B-200', onHand: 40 },
      { warehouseId: 'W1', sku: 'C-300', onHand: 6 },
      { warehouseId: 'W2', sku: 'C-300', onHand: 6 },
      { warehouseId: 'W1', sku: 'D-400', onHand: 100 },
    ],
    coupons: [{ code: 'TEN', percent: 10 }],
  };
}

function newApp() {
  return createApp({ clock: () => new Date(CLOCK), seed: seed() });
}

function stock(app, sku) {
  const res = app.handle('GET', `/stock/${sku}`);
  const out = {};
  for (const w of res.body.warehouses) out[w.warehouseId] = { onHand: w.onHand, allocated: w.allocated, available: w.available };
  return out;
}

function order(app, lines, extra) {
  return app.handle('POST', '/orders', Object.assign({ customerId: 'C-1', lines }, extra || {}));
}

module.exports = { newApp, stock, order, CLOCK };
