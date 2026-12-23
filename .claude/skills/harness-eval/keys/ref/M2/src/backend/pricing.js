'use strict';

const { badRequest } = require('./errors');

const TAX_PERCENT = 10;
const BULK_MIN_QUANTITY = 10;
const BULK_PERCENT = 10;

/**
 * 明細とクーポンから金額を計算する。
 *
 * 目的・理由: 注文作成と見積もりで、金額の計算を共通にする。
 * 影響範囲: 読むだけ。返した totals が注文・見積もりの応答にそのまま載る。
 * 前提条件・制約: 金額は整数の円で、端数は切り捨てる。税は値引き後の金額に掛ける（DL-0002）。
 *   クーポンは注文全体の小計に対する率引きで、1注文に1枚（DL-0005）。
 */
function priceLines(store, lines, couponCode) {
  const pricedLines = lines.map((line) => {
    if (!(line.quantity > 0)) {
      throw new Error('quantity must be positive');
    }
    const unitPriceYen = store.products.get(line.sku).priceYen;
    const lineAmountYen = unitPriceYen * line.quantity;
    const bulkDiscountYen = line.quantity >= BULK_MIN_QUANTITY ? Math.floor((lineAmountYen * BULK_PERCENT) / 100) : 0;
    return { sku: line.sku, quantity: line.quantity, unitPriceYen, lineAmountYen, bulkDiscountYen };
  });

  const subtotalYen = pricedLines.reduce((sum, line) => sum + line.lineAmountYen, 0);
  const bulkDiscountYen = pricedLines.reduce((sum, line) => sum + line.bulkDiscountYen, 0);

  let couponDiscountYen = 0;
  if (couponCode !== undefined && couponCode !== null) {
    const coupon = store.coupons.get(couponCode);
    if (!coupon) {
      throw badRequest('INVALID_COUPON', `クーポン ${couponCode} は使えません`);
    }
    couponDiscountYen = Math.floor(((subtotalYen - bulkDiscountYen) * coupon.percent) / 100);
  }

  const taxableYen = subtotalYen - bulkDiscountYen - couponDiscountYen;
  const taxYen = Math.floor((taxableYen * TAX_PERCENT) / 100);
  const totalYen = taxableYen + taxYen;

  return { lines: pricedLines, totals: { subtotalYen, bulkDiscountYen, couponDiscountYen, taxYen, totalYen } };
}

module.exports = { priceLines, TAX_PERCENT };
