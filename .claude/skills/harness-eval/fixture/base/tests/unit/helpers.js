'use strict';

/**
 * 試験用の初期データを返す。
 *
 * 目的・理由: 単体試験で同じ商品・倉庫・在庫・クーポンを使い回す。
 * 影響範囲: 試験だけ。
 * 前提条件・制約: 倉庫は WH-EAST（優先1）と WH-WEST（優先2）。
 */
function seed() {
  return {
    products: [
      { sku: 'PEN-01', priceYen: 120 },
      { sku: 'NOTE-01', priceYen: 333 },
      { sku: 'BAG-01', priceYen: 2980 },
    ],
    warehouses: [
      { id: 'WH-WEST', priority: 2 },
      { id: 'WH-EAST', priority: 1 },
    ],
    stock: [
      { warehouseId: 'WH-EAST', sku: 'PEN-01', onHand: 5 },
      { warehouseId: 'WH-WEST', sku: 'PEN-01', onHand: 4 },
      { warehouseId: 'WH-EAST', sku: 'NOTE-01', onHand: 50 },
      { warehouseId: 'WH-WEST', sku: 'BAG-01', onHand: 2 },
    ],
    coupons: [{ code: 'WELCOME5', percent: 5 }],
  };
}

/**
 * 決まった時刻を返す時計を作る。
 *
 * 目的・理由: createdAt・shippedAt を試験で決め打ちにする。
 * 影響範囲: 試験だけ。
 * 前提条件・制約: iso は ISO 8601 の文字列。
 */
function fixedClock(iso) {
  return () => new Date(iso);
}

module.exports = { seed, fixedClock };
