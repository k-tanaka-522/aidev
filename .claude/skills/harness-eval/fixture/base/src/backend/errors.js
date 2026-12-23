'use strict';

/**
 * API のエラーを表す例外。
 *
 * 目的・理由: 業務エラーを HTTP の状態と契約のエラーコードに1か所で対応づける。
 * 影響範囲: app.js の handle がこの例外を捕まえ、{ error: { code, message } } の応答に変える。
 * 前提条件・制約: code は契約（orders.openapi.yaml）の ErrorCode の列挙にある値だけを使う。
 */
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * 入力の誤り（400）を作る。
 *
 * 目的・理由: 入力エラーは 400 に統一する（DL-0003）。
 * 影響範囲: 呼び出し元が throw する。
 * 前提条件・制約: code は契約の ErrorCode にある値。
 */
function badRequest(code, message) {
  return new ApiError(400, code, message);
}

/**
 * 対象が無い（404）を作る。
 *
 * 目的・理由: 存在しない注文・商品は 404 に統一する（DL-0003）。
 * 影響範囲: 呼び出し元が throw する。
 * 前提条件・制約: code は契約の ErrorCode にある値。
 */
function notFound(code, message) {
  return new ApiError(404, code, message);
}

/**
 * 業務上できない操作（409）を作る。
 *
 * 目的・理由: 状態が合わない操作は 409 に統一する（DL-0003）。
 * 影響範囲: 呼び出し元が throw する。
 * 前提条件・制約: code は契約の ErrorCode にある値。
 */
function conflict(code, message) {
  return new ApiError(409, code, message);
}

module.exports = { ApiError, badRequest, notFound, conflict };
