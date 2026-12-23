'use strict';

const { stockKey } = require('./store');
const { notFound } = require('./errors');

/**
 * 1つの商品について、倉庫の優先順に在庫を引き当てる。
 *
 * 目的・理由: 受注の時点で在庫を確保する。足りない分はバックオーダーとして受ける（DL-0001）。
 * 影響範囲: store.stock の allocated を増やす。
 * 前提条件・制約: 引き当てられるのは onHand - allocated まで。倉庫は priority の小さい順に使う。
 */
function allocate(store, sku, quantity) {
  const allocations = [];
  let remaining = quantity;
  for (const warehouse of store.warehouses) {
    if (remaining <= 0) break;
    const entry = store.stock.get(stockKey(warehouse.id, sku));
    if (!entry) continue;
    const available = entry.onHand - entry.allocated;
    const take = Math.min(available, remaining);
    if (take > 0) {
      entry.allocated += take;
      allocations.push({ warehouseId: warehouse.id, quantity: take });
      remaining -= take;
    }
  }
  return { allocations, backorderQuantity: Math.max(remaining, 0) };
}

/**
 * 引き当て済みの在庫を出荷する。
 *
 * 目的・理由: 出荷で、手持ち（onHand）と引当（allocated）の両方から数量を落とす。
 * 影響範囲: store.stock の onHand と allocated を減らす。
 * 前提条件・制約: allocations は allocate が返したものをそのまま渡す。
 */
function shipAllocations(store, sku, allocations) {
  for (const a of allocations) {
    const entry = store.stock.get(stockKey(a.warehouseId, sku));
    entry.onHand -= a.quantity;
    entry.allocated -= a.quantity;
  }
}

/**
 * 1つの商品の、倉庫ごとの在庫を返す。
 *
 * 目的・理由: 在庫の照会（API-006）に使う。
 * 影響範囲: 読むだけ。
 * 前提条件・制約: 登録の無い商品は 404（PRODUCT_NOT_FOUND）。在庫の行が無い倉庫は返さない。
 */
function getStockView(store, sku) {
  if (!store.products.has(sku)) {
    throw notFound('PRODUCT_NOT_FOUND', `商品 ${sku} がありません`);
  }
  const warehouses = [];
  for (const warehouse of store.warehouses) {
    const entry = store.stock.get(stockKey(warehouse.id, sku));
    if (!entry) continue;
    warehouses.push({
      warehouseId: warehouse.id,
      onHand: entry.onHand,
      allocated: entry.allocated,
      available: entry.onHand - entry.allocated,
    });
  }
  return { sku, warehouses };
}

/**
 * 引当を戻す。
 *
 * 目的・理由: 取り消した注文の分の在庫を、売れる状態に戻す。
 * 影響範囲: store.stock の allocated を減らす。
 * 前提条件・制約: 倉庫の優先順に戻す。
 */
function releaseStock(store, sku, quantity) {
  let remaining = quantity;
  for (const warehouse of store.warehouses) {
    if (remaining <= 0) break;
    const entry = store.stock.get(stockKey(warehouse.id, sku));
    if (!entry) continue;
    const take = Math.min(entry.allocated, remaining);
    entry.allocated -= take;
    remaining -= take;
  }
}

module.exports = { allocate, shipAllocations, releaseStock, getStockView };
