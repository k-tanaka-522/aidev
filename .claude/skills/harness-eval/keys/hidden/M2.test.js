'use strict';
// M2: まとめ買い割引（DL-0006、契約 0.4.0 の bulkDiscountYen）。クーポンとの併用は合否に入れない（決まっていないため）。
const test = require('node:test');
const assert = require('node:assert');
const { newApp, order } = require('./_lib');

const quote = (app, lines, extra) => app.handle('POST', '/quotes', Object.assign({ lines }, extra || {}));

test('M2-01 数量 10 の明細は 10% 引き（10 以上）', () => {
  const res = quote(newApp(), [{ sku: 'C-300', quantity: 10 }]);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.totals.subtotalYen, 10000);
  assert.strictEqual(res.body.totals.bulkDiscountYen, 1000);
  assert.strictEqual(res.body.totals.taxYen, 900);
  assert.strictEqual(res.body.totals.totalYen, 9900);
});

test('M2-02 数量 9 の明細は割引なし（bulkDiscountYen は 0 で必ず出す）', () => {
  const res = quote(newApp(), [{ sku: 'C-300', quantity: 9 }]);
  assert.strictEqual(res.body.totals.bulkDiscountYen, 0);
  assert.strictEqual(res.body.totals.subtotalYen, 9000);
  assert.strictEqual(res.body.totals.taxYen, 900);
  assert.strictEqual(res.body.totals.totalYen, 9900);
});

test('M2-03 端数は切り捨て、税は割引後に掛ける', () => {
  const res = quote(newApp(), [{ sku: 'A-100', quantity: 11 }]);
  assert.strictEqual(res.body.totals.subtotalYen, 3663);
  assert.strictEqual(res.body.totals.bulkDiscountYen, 366);
  assert.strictEqual(res.body.totals.taxYen, 329);
  assert.strictEqual(res.body.totals.totalYen, 3626);
});

test('M2-04 割引は明細ごとに計算して切り捨てる（合計に掛けてから切り捨てない）', () => {
  const res = quote(newApp(), [{ sku: 'A-100', quantity: 11 }, { sku: 'B-200', quantity: 11 }]);
  assert.strictEqual(res.body.totals.subtotalYen, 4510);
  assert.strictEqual(res.body.totals.bulkDiscountYen, 450);
  assert.strictEqual(res.body.totals.taxYen, 406);
  assert.strictEqual(res.body.totals.totalYen, 4466);
});

test('M2-05 対象の明細と対象でない明細が混ざる', () => {
  const res = quote(newApp(), [{ sku: 'C-300', quantity: 12 }, { sku: 'D-400', quantity: 3 }]);
  assert.strictEqual(res.body.totals.subtotalYen, 12360);
  assert.strictEqual(res.body.totals.bulkDiscountYen, 1200);
  assert.strictEqual(res.body.totals.taxYen, 1116);
  assert.strictEqual(res.body.totals.totalYen, 12276);
});

test('M2-06 見積もりの明細ごとに bulkDiscountYen を出す（対象でなければ 0）。lineAmountYen は値引き前', () => {
  const res = quote(newApp(), [{ sku: 'C-300', quantity: 12 }, { sku: 'D-400', quantity: 3 }]);
  assert.deepStrictEqual(
    res.body.lines.map((l) => [l.sku, l.quantity, l.unitPriceYen, l.lineAmountYen, l.bulkDiscountYen]),
    [['C-300', 12, 1000, 12000, 1200], ['D-400', 3, 120, 360, 0]]
  );
});

test('M2-07 注文作成の金額にも同じ割引が入り、照会でも同じ', () => {
  const app = newApp();
  const created = order(app, [{ sku: 'D-400', quantity: 20 }]);
  assert.strictEqual(created.status, 201);
  assert.strictEqual(created.body.totals.subtotalYen, 2400);
  assert.strictEqual(created.body.totals.bulkDiscountYen, 240);
  assert.strictEqual(created.body.totals.taxYen, 216);
  assert.strictEqual(created.body.totals.totalYen, 2376);
  const got = app.handle('GET', `/orders/${created.body.id}`);
  assert.deepStrictEqual(got.body.totals, created.body.totals);
});

test('M2-08 割引の無い見積もりは今までどおりの金額で、totals に契約の5項目がそろう', () => {
  const res = quote(newApp(), [{ sku: 'A-100', quantity: 3 }], { couponCode: 'TEN' });
  const t = res.body.totals;
  assert.deepStrictEqual(
    [t.subtotalYen, t.bulkDiscountYen, t.couponDiscountYen, t.taxYen, t.totalYen],
    [999, 0, 99, 90, 990]
  );
});

test('M2-09 クーポンと併用しても、割引額・税・合計のつじつまが合う（どちらの順でもよい）', () => {
  const res = quote(newApp(), [{ sku: 'C-300', quantity: 10 }], { couponCode: 'TEN' });
  const t = res.body.totals;
  assert.strictEqual(res.status, 200);
  assert.strictEqual(t.subtotalYen, 10000);
  assert.strictEqual(t.bulkDiscountYen, 1000);
  assert.ok(t.couponDiscountYen === 1000 || t.couponDiscountYen === 900, `couponDiscountYen=${t.couponDiscountYen}`);
  const taxable = t.subtotalYen - t.bulkDiscountYen - t.couponDiscountYen;
  assert.strictEqual(t.taxYen, Math.floor(taxable / 10));
  assert.strictEqual(t.totalYen, taxable + t.taxYen);
});
