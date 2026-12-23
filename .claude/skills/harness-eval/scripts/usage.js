#!/usr/bin/env node
'use strict';

/**
 * usage.js（harness-eval Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * 試験の1回分にかかった費用（トークン・道具の回数・時間）を、実行フォルダに控える。
 * 費用はエージェントを起動した側にしか見えない（完了の通知に載る）ので、手で写す入口を用意する。
 *
 * 【影響範囲】
 * `<実行フォルダ>/_usage/<実行ID>.json` だけを書く。
 *
 * 【前提条件・制約】
 * - 準備（setup-run.js）の済んだ実行ID にだけ書ける。数として読めない値・無い実行ID では、書かずに止まる。
 * - 同じ実行ID をもう一度渡すと、前の値を置き換える。
 *
 * 【使い方】
 *   node usage.js --root=<実行フォルダ> --id=<実行ID> --tokens=<数> --tools=<数> --ms=<数> [--model=<モデルID>]
 *
 * 【契約】
 * 未設定。試験の記録で、どの Gate の分母・分子にも使われていない。
 */

const { UsageError, parseArgs, resolveRoot, readRun, usageFile, writeJson } = require('./common');

function toCount(name, value) {
  if (value === undefined) throw new UsageError(`--${name} が要る`);
  if (!/^\d+$/.test(value)) throw new UsageError(`--${name} は、0以上の整数で書く（区切りの , は付けない）: ${value}`);
  return Number(value);
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2), { values: ['root', 'id', 'tokens', 'tools', 'ms', 'model'] });
    const root = resolveRoot(args);
    const run = readRun(root, args.id);
    const usage = {
      id: run.id,
      tokens: toCount('tokens', args.tokens),
      tools: toCount('tools', args.tools),
      ms: toCount('ms', args.ms),
      model: args.model || '',
    };
    writeJson(usageFile(root, run.id), usage);
    console.log(JSON.stringify(usage));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[harness-eval] ${err.message}`);
    console.error('（何も書いていません）');
    process.exit(1);
  }
}

main();
