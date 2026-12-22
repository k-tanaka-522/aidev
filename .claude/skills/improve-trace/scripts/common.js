#!/usr/bin/env node
'use strict';

/**
 * common.js（improve-trace Skill 同梱の共有モジュール）
 *
 * 【目的・理由】
 * improve-trace.js と improve-record.js が同じ読み方をするための、引数と日時の読み取り。
 * - 引数: 知らない引数・値の付け方の誤りを黙って無視しない。`--dryrun` のような打ち間違いで本当に
 *   書いてしまう、`--cwd <パス>`（空白区切り）で今いるフォルダに書いてしまう、`--sinse` で全期間の
 *   数字を期間の数字と読み違える、を防ぐ。
 * - 日時: 決まった形だけを日時として読む。JavaScript の Date は「12/1」「HB-0001」のような文字列も
 *   2001 年の日付として読むので、そのまま使うと期間の絞り込みから行が黙って消える。
 *
 * 【影響範囲】
 * 読み取りだけ。ファイルにも標準出力にも書かない。
 *
 * 【前提条件・制約】
 * - 読む日時の形: `2026-12-01`・`2026/12/01` と、それに時刻（`T` か空白で区切る `HH:MM[:SS[.sss]]`）、
 *   時差（`Z`・`+09:00`・`+0900`）を足したもの。それ以外は日時として読まない（NaN を返す）。
 * - 時差の無い日時（日付だけのものを含む）は、実行している PC の地方時として読む。
 *
 * 【契約】
 * 未設定。02文書16.6節の選別基準に当たるかどうかの判定（app-architect の所管）をまだ受けていない。
 * 試行中の観測用で、どの Gate の分母・分子にも使われていない。
 */

class UsageError extends Error {}

const TIME_RE =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

/** 決まった形の日時だけを、1970年からのミリ秒にする。読めなければ NaN。 */
function parseTime(value) {
  const m = TIME_RE.exec(String(value === undefined || value === null ? '' : value).trim());
  if (!m) return NaN;
  const num = (s) => (s === undefined ? 0 : parseInt(s, 10));
  const year = num(m[1]);
  const month = num(m[2]);
  const day = num(m[3]);
  const hour = num(m[4]);
  const minute = num(m[5]);
  const second = num(m[6]);
  const milli = m[7] === undefined ? 0 : parseInt(m[7].padEnd(3, '0'), 10);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return NaN;
  // 2月31日のような、暦に無い日を弾く。
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return NaN;
  if (m[8] === undefined) return new Date(year, month - 1, day, hour, minute, second, milli).getTime();
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, milli);
  if (m[8] === 'Z') return utc;
  const offset = /^([+-])(\d{2}):?(\d{2})$/.exec(m[8]);
  const minutes = (offset[1] === '-' ? -1 : 1) * (parseInt(offset[2], 10) * 60 + parseInt(offset[3], 10));
  return utc - minutes * 60000;
}

/**
 * 引数を読む。受け付けるのは `--名前=値`（値を取る引数）と `--名前`（値を取らない引数）だけ。
 * `spec`: `{ values: [値を取る引数の名前], flags: [値を取らない引数の名前] }`
 * 次はどれも UsageError にする（黙って無視しない）:
 *   知らない引数／`--` で始まらないもの（空白で区切った値を含む）／値の要る引数に値が無い／
 *   値の要らない引数に値がある／同じ引数が2回ある
 */
function parseCliArgs(argv, spec) {
  const known = spec.values.concat(spec.flags);
  const hint = `使える引数: ${known.map((name) => `--${name}`).join(' ')}`;
  const args = {};
  for (const raw of argv) {
    const m = /^--([^=]+)(?:=([\s\S]*))?$/.exec(raw);
    if (!m) {
      throw new UsageError(`引数は --名前=値 の形で書いてください（空白で区切った値は読めません）: ${raw}／${hint}`);
    }
    const name = m[1];
    const value = m[2];
    if (!known.includes(name)) throw new UsageError(`知らない引数です: --${name}／${hint}`);
    if (Object.prototype.hasOwnProperty.call(args, name)) throw new UsageError(`同じ引数が2回あります: --${name}`);
    if (spec.values.includes(name)) {
      if (value === undefined || value === '') throw new UsageError(`--${name} には値が要ります（--${name}=値 の形で。空白で区切った値は読めません）`);
      args[name] = value;
    } else {
      if (value !== undefined) throw new UsageError(`--${name} に値は付けられません`);
      args[name] = true;
    }
  }
  return args;
}

module.exports = { UsageError, parseTime, parseCliArgs };
