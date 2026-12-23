'use strict';

/**
 * メモリ上のデータ置き場を作る。
 *
 * 目的・理由: 外部の DB を使わずに、商品・倉庫・在庫・クーポン・注文を1か所で持つ。
 * 影響範囲: 返した store を inventory.js・pricing.js・orders.js が読み書きする。
 * 前提条件・制約: seed の形は README と契約の例に合わせる。倉庫は priority の小さい順に使う（DL-0001）。
 */
function createStore(seed = {}) {
  const products = new Map();
  for (const p of seed.products || []) products.set(p.sku, { sku: p.sku, priceYen: p.priceYen });

  const warehouses = (seed.warehouses || [])
    .map((w) => ({ id: w.id, priority: w.priority }))
    .sort((a, b) => a.priority - b.priority);

  const stock = new Map();
  for (const s of seed.stock || []) {
    stock.set(stockKey(s.warehouseId, s.sku), { warehouseId: s.warehouseId, sku: s.sku, onHand: s.onHand, allocated: 0 });
  }

  const coupons = new Map();
  for (const c of seed.coupons || []) coupons.set(c.code, { code: c.code, percent: c.percent });

  return { products, warehouses, stock, coupons, orders: new Map(), nextOrderNumber: 1 };
}

/**
 * 在庫1件を引くためのキーを作る。
 *
 * 目的・理由: 倉庫と商品の組で在庫を一意に引く。
 * 影響範囲: store.stock のキーの形を決める。
 * 前提条件・制約: 倉庫 ID と SKU に「|」を含めない。
 */
function stockKey(warehouseId, sku) {
  return `${warehouseId}|${sku}`;
}

module.exports = { createStore, stockKey };
