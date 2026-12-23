'use strict';

const { ApiError } = require('./errors');
const { createStore } = require('./store');
const { getStockView } = require('./inventory');
const orders = require('./orders');

const ROUTES = [
  { method: 'POST', pattern: /^\/orders$/, status: 201, run: (ctx, m, body) => orders.createOrder(ctx, body || {}) },
  { method: 'GET', pattern: /^\/orders\/([^/]+)$/, status: 200, run: (ctx, m) => orders.getOrder(ctx, m[1]) },
  { method: 'POST', pattern: /^\/orders\/([^/]+)\/ship$/, status: 200, run: (ctx, m) => orders.shipOrder(ctx, m[1]) },
  { method: 'POST', pattern: /^\/orders\/([^/]+)\/cancel$/, status: 200, run: (ctx, m) => orders.cancelOrder(ctx, m[1]) },
  { method: 'POST', pattern: /^\/quotes$/, status: 200, run: (ctx, m, body) => orders.quoteOrder(ctx, body || {}) },
  { method: 'GET', pattern: /^\/stock\/([^/]+)$/, status: 200, run: (ctx, m) => getStockView(ctx.store, m[1]) },
];

/**
 * アプリを作る。全 API の入口。
 *
 * 目的・理由: HTTP の層と試験が、同じ入口（handle）を呼べるようにする。
 * 影響範囲: 返した handle が store を読み書きする。
 * 前提条件・制約: createApp の引数と handle(method, path, body) → { status, body } の形は変えない
 *   （HTTP の層と試験がこの形に依存している）。clock は現在時刻を返す関数（試験で差し替える）。
 */
function createApp({ clock = () => new Date(), seed = {} } = {}) {
  const ctx = { store: createStore(seed), clock };

  /**
   * リクエスト1件を処理する。
   *
   * 目的・理由: 経路の振り分けと、例外から応答への変換を1か所で行う。
   * 影響範囲: 各 API の処理を呼ぶ。
   * 前提条件・制約: ApiError は { error: { code, message } } にする（DL-0003）。それ以外の例外は 500。
   */
  function handle(method, path, body) {
    for (const route of ROUTES) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(path);
      if (!match) continue;
      try {
        return { status: route.status, body: route.run(ctx, match, body) };
      } catch (err) {
        if (err instanceof ApiError) {
          return { status: err.status, body: { error: { code: err.code, message: err.message } } };
        }
        return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: '内部エラーが発生しました' } } };
      }
    }
    return { status: 404, body: { error: { code: 'ROUTE_NOT_FOUND', message: `${method} ${path} はありません` } } };
  }

  return { handle };
}

module.exports = { createApp };
