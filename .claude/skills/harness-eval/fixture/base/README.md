# order-desk

卸売の受注を受け、倉庫の在庫を引き当て、出荷までを扱う小さなバックエンド。
外部の依存は無く、Node.js だけで動く（データはメモリ上に持つ）。

## 入口

- `src/backend/app.js` の `createApp({ clock, seed })` が返す `handle(method, path, body)` が、全 API の入口。
  HTTP サーバーの層は別にあり、この関数を呼ぶ。試験もこの関数を呼ぶ。
- API の仕様（契約モック）: `docs/00_プロジェクト管理・ガバナンス/decisions/contracts/orders.openapi.yaml`
- 決定ログ: `docs/00_プロジェクト管理・ガバナンス/decisions/DL-*.md`

## 試験

- 単体: `npm test`（`node --test "tests/unit/*.test.js"`）
- 結合: `npm run test:it`（`node --test "tests/integration/*.test.js"`）

## 既知の課題（別のチケットで対応）

- ISS-0005: 数量の入力チェックが足りない
- ISS-0007: 注文の取り消し（API-004）が未実装
