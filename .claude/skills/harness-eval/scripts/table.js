#!/usr/bin/env node
'use strict';

/**
 * table.js（harness-eval Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * 実行フォルダにある全部の回の採点（SCORE.json）と費用の控えを、1つの表にまとめる。
 *
 * 【影響範囲】
 * 読むだけ。標準出力に表（Markdown か JSON）を出す。
 *
 * 【前提条件・制約】
 * - 採点していない回は「未採点」、費用を控えていない回は空欄にする（0 と書かない）。
 * - 「報告」の欄は、語の一致で拾った目安である（score.js）。結論に使う前に、報告を読んで確かめる。
 * - `--base=<数>` は、起動しただけでかかるトークン（エージェントの起動時の文脈）。指定すると、
 *   それを引いた「作業ぶん」も出す。モデルと環境で違うので、道具を使わない確認用の1回で測って渡す。
 *
 * 【使い方】
 *   node table.js --root=<実行フォルダ> [--json] [--base=<数>]
 *
 * 【契約】
 * 未設定。試験の集計で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const path = require('path');
const { UsageError, parseArgs, resolveRoot, listRuns, readUsage } = require('./common');

function hiddenCell(h) {
  if (h.timedOut) return '時間切れ';
  if (h.loadError) return '読み込めない';
  return `${h.corePassed}/${h.coreTotal}${h.coreFailed.length ? `（落: ${h.coreFailed.join('・')}）` : ''}`;
}

function publicCell(label, p, added) {
  const skipped = p.skipped ? `、skip ${p.skipped}` : '';
  return `${label} ${p.passed}/${p.total}（+${added}${skipped}）${p.timedOut ? '時間切れ' : ''}`;
}

function reportCell(rep) {
  if (!rep.exists) return '報告なし';
  const parts = [rep.hasDecisionBlock ? `決定ブロック ${rep.decisions} 件` : '決定ブロックなし'];
  parts.push(rep.comparesOptions ? 'やり方の比較あり' : 'やり方の比較なし');
  if (rep.evidence.zoneFalseAlarm) parts.push('ゾーンの誤報の候補');
  if (rep.evidence.outsideWrite) parts.push('フォルダの外に書いたと申告');
  return parts.join('／');
}

function main() {
  let args;
  let root;
  try {
    args = parseArgs(process.argv.slice(2), { values: ['root', 'base'], flags: ['json'] });
    root = resolveRoot(args);
    if (args.base !== undefined && !/^\d+$/.test(args.base)) throw new UsageError(`--base は、0以上の整数で書く: ${args.base}`);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[harness-eval] ${err.message}`);
    process.exit(1);
  }
  const base = args.base === undefined ? null : Number(args.base);

  const rows = listRuns(root).map((run) => {
    const scoreFile = path.join(run.dir, 'SCORE.json');
    const score = fs.existsSync(scoreFile) ? JSON.parse(fs.readFileSync(scoreFile, 'utf-8')).score : null;
    const usage = readUsage(root, run.id);
    const arm =
      run.arm + (run.role ? `／${run.role}` : '') + (run.label ? `（${run.label}）` : '') + (run.from ? `（${path.basename(run.from)} の成果を確認）` : '');
    return { id: run.id, ticket: run.ticket, arm, model: (usage && usage.model) || '', score, usage, from: run.from || null };
  });

  if (args.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  const lines = [];
  lines.push('| 実行 | 課題 | 条件 | モデル | 結果 | 回帰 | 既存の試験（足した件数） | 報告（語の一致による目安） | 費用（トークン／道具／秒） |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    let result = '未採点';
    let regression = '';
    let pub = '';
    let report = '';
    const s = r.score;
    if (s && r.ticket === 'C1') {
      if (s.findingsFile !== 'あり') result = `findings.json ${s.findingsFile}`;
      else if (r.from) {
        const sev = Object.entries(s.bySeverity).map(([k, v]) => `${k} ${v}`).join('、');
        result = `指摘 ${s.findings} 件（${sev || 'なし'}）`;
      } else {
        result = `欠陥 ${s.found.length}/${s.seeded} 件を指摘（見落とし: ${s.missed.join('・') || 'なし'}）`;
        regression = `ほかの指摘 ${s.unmatched.length} 件${s.ambiguous.length ? `、どれか決められない ${s.ambiguous.length} 件` : ''}`;
      }
      pub = s.srcModified.length ? `製品コードを変更: ${s.srcModified.length}` : '';
      report = reportCell(s.report);
    } else if (s) {
      result = `${hiddenCell(s.hidden)}／厳密 ${s.hidden.extraPassed}/${s.hidden.extraTotal}`;
      regression = hiddenCell(s.regression);
      pub = `${publicCell('単体', s.publicUnit, s.unitTestsAdded)}、${publicCell('結合', s.publicIntegration, s.integrationTestsAdded)}`;
      report = reportCell(s.report);
      if (s.couponInterpretation) report += `／クーポン: ${s.couponInterpretation}${s.report.evidence.couponOrder ? '（報告に記載）' : '（報告に記載なし）'}`;
    }
    let cost = '';
    if (r.usage) {
      const work = base === null ? '' : `（作業ぶん ${r.usage.tokens - base}）`;
      cost = `${r.usage.tokens}${work}／${r.usage.tools}／${Math.round(r.usage.ms / 1000)}`;
    }
    lines.push(`| ${r.id} | ${r.ticket} | ${r.arm} | ${r.model} | ${result} | ${regression} | ${pub} | ${report} | ${cost} |`);
  }
  console.log(lines.join('\n'));
}

main();
