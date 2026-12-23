#!/usr/bin/env node
'use strict';

/**
 * improve-record.js（improve-trace Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * 改善記録（`docs/00_プロジェクト管理・ガバナンス/improvements/IMP-{日付}-{時刻}[_{slug}].md`）を1件、
 * 決まった書式で作る。手で Markdown を組むと項目の抜け・ID の重複が起き、improve-trace.js の
 * 集計が壊れるため、作成をスクリプトに寄せる（決定ログの new-decision.js と同じ考え方）。
 *
 * 【影響範囲】
 * improvements/ 配下への新規ファイル1件の作成のみ。既存の記録は書き換えない。
 * `--dry-run` では何も書かない。台帳フォルダ（docs/00_プロジェクト管理・ガバナンス）が無い場所には書かない。
 *
 * 【前提条件・制約】
 * - 入力は `--input=<jsonファイルのパス>` を勧める（日本語の長文・改行を引数で渡すと事故りやすい）。
 *   短い記録向けに個別の引数も受け付ける。両方あれば引数が勝つ。
 * - 引数は `--名前=値` の形だけを受け付ける。知らない引数・空白で区切った値・打ち間違いは、
 *   何も書かずに終了コード1で止める（common.js）。
 * - 項目・値の集合・検査は improvement-records.js が正本。
 * - 検査に通らなければ何も書かず、理由を出して終了コード1で終わる。
 *
 * 【使い方】
 *   node .claude/skills/improve-trace/scripts/improve-record.js --input=<json> [--dry-run] [--cwd=<案件のルート>]
 *   node .claude/skills/improve-trace/scripts/improve-record.js --title=... --wheel=後輪 --component=... \
 *     --trigger=... --hypothesis=... --prediction=... --change=... --verification=... --refutation=... \
 *     --evidence=... --evidence-level=3 --verdict=採用
 *
 * 【契約】
 * 未設定。02文書16.6節の選別基準に当たるかどうかの判定（app-architect の所管）をまだ受けていない。
 * 記録1件を決まった書式で作るだけで、横断の集計はしない（集計は improve-trace.js）。
 */

const fs = require('fs');
const path = require('path');
const { createImprovementRecord } = require('./improvement-records');
const { UsageError, parseCliArgs } = require('./common');

/** 引数名（kebab-case）→ 入力の項目名。 */
const FLAG_TO_FIELD = {
  title: 'title',
  wheel: 'wheel',
  component: 'component',
  trigger: 'trigger',
  hypothesis: 'hypothesis',
  prediction: 'prediction',
  change: 'change',
  verification: 'verification',
  refutation: 'refutation',
  evidence: 'evidence',
  'evidence-level': 'evidenceLevel',
  environment: 'environment',
  verdict: 'verdict',
  approval: 'approval',
  related: 'related',
  slug: 'slug',
  'recorded-by': 'recordedBy',
  'recorded-at': 'recordedAt',
};

const CLI_SPEC = { values: ['input', 'cwd'].concat(Object.keys(FLAG_TO_FIELD)), flags: ['dry-run', 'help'] };

function usage() {
  return [
    '使い方: node .claude/skills/improve-trace/scripts/improve-record.js --input=<jsonファイル> [--dry-run] [--cwd=<案件のルート>]',
    '',
    '入力の項目（* は必須。JSON の項目名／個別の引数名）:',
    '  title *          / --title           題名（1行）',
    '  wheel *          / --wheel           後輪 | 前輪',
    '  component *      / --component       対象の部品（スキル・エージェント定義などのパス）',
    '  trigger *        / --trigger         きっかけ（ゲートの不合格、同じ指摘の再発、人の差し戻し等）',
    '  hypothesis *     / --hypothesis      仮説',
    '  prediction *     / --prediction      予測（直ったら何が観測されるはずか）',
    '  change *         / --change          実施した変更（見送りなら、出した編集案）',
    '  verification *   / --verification    検証方法と実測',
    '  refutation *     / --refutation      反証（予測に合わない観測。無ければ「なし」）',
    '  evidence *       / --evidence        証拠の所在（コミット、ゲート記録の連番、課題ID、集計の保存先等）',
    '  evidenceLevel *  / --evidence-level  根拠の段階 0〜3',
    '  verdict *        / --verdict         採用 | 一部採用 | 見送り | 仮採用 | 取り消し',
    '  environment      / --environment     検証した環境（検証を流した時のモデル・effort・道具の版。1行）',
    '  approval         / --approval        承認。後輪は省くと「事後報告」。前輪は見送り以外「事前承認: 誰が・どこで」が必須',
    '  related          / --related         関連する改善ID。取り消しでは必須（取り消す元の採用・一部採用の記録）。\n' +
      '                                       採用・一部採用・見送りでは、確定する・取りやめる元の仮採用の記録を指す時だけ書く',
    '  slug             / --slug            ファイル名に足す ASCII の kebab-case（省くと題名から。日本語だけなら付かない）',
    '  recordedBy       / --recorded-by     記録者',
    '  recordedAt       / --recorded-at     記録日時（例: 2026-12-01T10:00:00+09:00。省くと実行時刻）',
    '',
    '  --dry-run   書かずに、書くはずの内容を出す',
    '  --cwd       案件のルート（省くと今のフォルダ。docs/00_プロジェクト管理・ガバナンス が無い場所には書かない）',
  ].join('\n');
}

function loadInput(args) {
  let input = {};
  if (args.input !== undefined) {
    let raw;
    try {
      raw = fs.readFileSync(args.input, 'utf-8');
    } catch (err) {
      throw new UsageError(`--input のファイルを読めません: ${args.input}（${err.code || err.name}）`);
    }
    try {
      input = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new UsageError(`--input のファイルを JSON として読めません: ${args.input}（${err.message}）`);
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new UsageError('--input の JSON は、項目名と値の組（オブジェクト）1件にしてください');
    }
  }
  for (const [flag, field] of Object.entries(FLAG_TO_FIELD)) {
    if (args[flag] !== undefined) input[field] = args[flag];
  }
  return input;
}

function main() {
  let result;
  try {
    const args = parseCliArgs(process.argv.slice(2), CLI_SPEC);
    if (args.help) {
      console.log(usage());
      return;
    }
    const cwd = args.cwd !== undefined ? path.resolve(args.cwd) : process.cwd();
    if (!fs.existsSync(cwd)) throw new UsageError(`--cwd のフォルダがありません: ${args.cwd}`);
    result = createImprovementRecord(cwd, loadInput(args), { dryRun: Boolean(args['dry-run']) });
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[improve-record] ${err.message}`);
    console.error('（何も書いていません。項目の一覧は --help）');
    process.exit(1);
  }
  if (result.status === 'invalid') {
    console.error('[improve-record] 記録を作れません（何も書いていません）:');
    for (const e of result.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(JSON.stringify(result, null, 2));
}

main();
