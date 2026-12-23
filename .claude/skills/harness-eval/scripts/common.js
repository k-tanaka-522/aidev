'use strict';

/**
 * common.js（harness-eval Skill 同梱の共有モジュール）
 *
 * 【目的・理由】
 * 引数の読み方と、実行フォルダの中の記録（回ごとの記録・費用の控え）の置き場所を1か所に持つ。
 * 記録を回ごとの別ファイルにしているのは、準備や控えを並べて流しても、互いの記録を上書きしないためである。
 *
 * 【影響範囲】
 * 実行フォルダの `_runs/<実行ID>.json` と `_usage/<実行ID>.json` を読み書きする。ほかには書かない。
 *
 * 【前提条件・制約】
 * - 引数は `--名前=値` の形だけを受け付ける。知らない引数・空白で区切った値は、何もせずに止める
 *   （打ち間違いを黙って無視すると、既定の場所に書いたり、指定が効かないまま進んだりするため）。
 * - 実行フォルダは `--root` か環境変数 HARNESS_EVAL_ROOT で指す。どちらも無ければ止める（いまのフォルダには倒さない）。
 * - 実行ID は英数字で始まる（`_` で始まる名前は、記録のフォルダに使う）。
 *
 * 【契約】
 * 未設定。試験の道具の共有部品で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const path = require('path');

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

class UsageError extends Error {}

/** `--名前=値`（values）と `--名前`（flags）だけを読む。知らない引数は UsageError。 */
function parseArgs(argv, spec) {
  const values = spec.values || [];
  const flags = spec.flags || [];
  const args = {};
  for (const raw of argv) {
    const m = /^--([^=]+)(?:=([\s\S]*))?$/.exec(raw);
    if (!m) throw new UsageError(`引数は --名前=値 の形で書く: ${raw}`);
    const [, name, value] = m;
    if (values.includes(name)) {
      if (value === undefined || value === '') throw new UsageError(`--${name} には値が要る（--${name}=値）`);
      args[name] = value;
    } else if (flags.includes(name)) {
      if (value !== undefined) throw new UsageError(`--${name} に値は付けない`);
      args[name] = true;
    } else {
      throw new UsageError(`知らない引数: --${name}（使える引数: ${values.concat(flags).map((n) => `--${n}`).join(' ')}）`);
    }
  }
  return args;
}

function resolveRoot(args) {
  const root = args.root || process.env.HARNESS_EVAL_ROOT;
  if (!root) throw new UsageError('--root=<実行フォルダ> か HARNESS_EVAL_ROOT が要る（リポジトリの外のフォルダを指す）');
  return path.resolve(root);
}

function checkId(id) {
  if (!id || !ID_RE.test(id)) throw new UsageError('--id は、英数字で始まる英数字・-・_ の名前で指定する');
  return id;
}

function runFile(root, id) {
  return path.join(root, '_runs', `${id}.json`);
}

function usageFile(root, id) {
  return path.join(root, '_usage', `${id}.json`);
}

function writeJson(file, data, { exclusive = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // wx: 同じ名前の記録があれば失敗させる（記録を上書きしない。作業フォルダの取り合いは、setup-run.js が先に防ぐ）。
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf-8', flag: exclusive ? 'wx' : 'w' });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
}

/** 回の記録。無ければ UsageError。 */
function readRun(root, id) {
  const file = runFile(root, checkId(id));
  if (!fs.existsSync(file)) throw new UsageError(`実行ID が見つからない: ${id}（${root}）`);
  return readJson(file);
}

/** 実行フォルダにある全部の回を、作った順に返す。 */
function listRuns(root) {
  const dir = path.join(root, '_runs');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(path.join(dir, name)))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
}

function readUsage(root, id) {
  const file = usageFile(root, id);
  return fs.existsSync(file) ? readJson(file) : null;
}

module.exports = { UsageError, parseArgs, resolveRoot, checkId, runFile, usageFile, writeJson, readJson, readRun, listRuns, readUsage };
