'use strict';

const { badRequest, notFound } = require('./errors');

const MIN_QUANTITY = 1;
const MAX_QUANTITY = 999;

/**
 * 注文・見積もりの明細（lines）を読み取る。
 *
 * 目的・理由: 注文作成と見積もりで、明細の読み取りを共通にする。
 * 影響範囲: orders.js の createOrder と quoteOrder が使う。
 * 前提条件・制約: 明細は1件以上。SKU は登録済みの商品であること。
 */
function parseLines(store, body) {
  const lines = body && body.lines;
  if (!Array.isArray(lines) || lines.length === 0) {
    throw badRequest('INVALID_LINES', '明細（lines）は1件以上の配列で指定してください');
  }
  return lines.map((line) => {
    if (!line || typeof line.sku !== 'string') {
      throw badRequest('INVALID_LINES', '明細には sku が必要です');
    }
    if (!store.products.has(line.sku)) {
      throw notFound('PRODUCT_NOT_FOUND', `商品 ${line.sku} がありません`);
    }
    if (!Number.isInteger(line.quantity) || line.quantity < MIN_QUANTITY || line.quantity > MAX_QUANTITY) {
      throw badRequest('INVALID_QUANTITY', `数量（quantity）は ${MIN_QUANTITY}〜${MAX_QUANTITY} の整数で指定してください`);
    }
    return { sku: line.sku, quantity: line.quantity };
  });
}

module.exports = { parseLines };
