'use strict';

const { notFound, conflict } = require('./errors');
const { parseLines } = require('./validation');
const { allocate, shipAllocations, releaseAllocations } = require('./inventory');
const { priceLines } = require('./pricing');

/**
 * 注文を作る（API-001）。
 *
 * 目的・理由: 受注と同時に在庫を引き当て、金額を確定する。
 * 影響範囲: store.orders に注文を足し、store.stock の allocated を増やす。
 * 前提条件・制約: 在庫が足りない分はバックオーダーとして受ける（DL-0001）。
 */
function createOrder(ctx, body) {
  const { store, clock } = ctx;
  const lines = parseLines(store, body);

  const orderLines = lines.map((line) => {
    const { allocations, backorderQuantity } = allocate(store, line.sku, line.quantity);
    return { sku: line.sku, quantity: line.quantity, allocations, backorderQuantity };
  });

  const priced = priceLines(store, lines, body.couponCode);
  for (let i = 0; i < orderLines.length; i++) {
    orderLines[i].unitPriceYen = priced.lines[i].unitPriceYen;
  }

  const id = `ORD-${String(store.nextOrderNumber++).padStart(4, '0')}`;
  const order = {
    id,
    customerId: body.customerId,
    status: 'placed',
    lines: orderLines,
    couponCode: body.couponCode === undefined ? null : body.couponCode,
    totals: priced.totals,
    createdAt: clock().toISOString(),
    shippedAt: null,
    cancelledAt: null,
  };
  store.orders.set(id, order);
  return order;
}

/**
 * 注文を1件返す（API-002）。
 *
 * 目的・理由: 注文の照会に使う。
 * 影響範囲: 読むだけ。
 * 前提条件・制約: 無ければ 404（ORDER_NOT_FOUND）。
 */
function getOrder(ctx, id) {
  const order = ctx.store.orders.get(id);
  if (!order) {
    throw notFound('ORDER_NOT_FOUND', `注文 ${id} がありません`);
  }
  return order;
}

/**
 * 注文を出荷する（API-003）。
 *
 * 目的・理由: 引き当て済みの在庫を出荷し、注文を出荷済みにする。
 * 影響範囲: store.stock の onHand と allocated を減らし、注文の status と shippedAt を変える。
 * 前提条件・制約: 出荷済み・取り消し済みの注文は出荷できない。バックオーダーが残る注文は出荷できない。
 */
function shipOrder(ctx, id) {
  const { store, clock } = ctx;
  const order = getOrder(ctx, id);
  if (order.status === 'shipped') {
    throw conflict('ORDER_ALREADY_SHIPPED', `注文 ${id} は出荷済みです`);
  }
  if (order.status === 'cancelled') {
    throw conflict('ORDER_ALREADY_CANCELLED', `注文 ${id} は取り消し済みです`);
  }
  if (order.lines.some((line) => line.backorderQuantity > 0)) {
    throw conflict('ORDER_NOT_FULLY_ALLOCATED', `注文 ${id} は引き当てが済んでいません`);
  }
  for (const line of order.lines) {
    shipAllocations(store, line.sku, line.allocations);
  }
  order.status = 'shipped';
  order.shippedAt = clock().toISOString();
  return order;
}

/**
 * 注文を取り消す（API-004）。
 *
 * 目的・理由: 受けた注文を取り消し、確保していた在庫を売れる状態に戻す（DL-0004）。
 * 影響範囲: store.stock の allocated を減らし、注文の status と cancelledAt を変える。明細と金額は残す。
 * 前提条件・制約: 出荷済み・取り消し済みの注文は取り消せない（409）。戻すのは実際に引き当てた分だけ。
 */
function cancelOrder(ctx, id) {
  const { store, clock } = ctx;
  const order = getOrder(ctx, id);
  if (order.status === 'shipped') {
    throw conflict('ORDER_ALREADY_SHIPPED', `注文 ${id} は出荷済みです`);
  }
  if (order.status === 'cancelled') {
    throw conflict('ORDER_ALREADY_CANCELLED', `注文 ${id} は取り消し済みです`);
  }
  for (const line of order.lines) {
    releaseAllocations(store, line.sku, line.allocations);
  }
  order.status = 'cancelled';
  order.cancelledAt = clock().toISOString();
  return order;
}

/**
 * 金額の見積もりを返す（API-005）。
 *
 * 目的・理由: 注文を作らずに金額だけを確かめる。
 * 影響範囲: 読むだけ（在庫は引き当てない）。
 * 前提条件・制約: 金額の決まりは注文作成と同じ。
 */
function quoteOrder(ctx, body) {
  const lines = parseLines(ctx.store, body);
  return priceLines(ctx.store, lines, body.couponCode);
}

module.exports = { createOrder, getOrder, shipOrder, cancelOrder, quoteOrder };
