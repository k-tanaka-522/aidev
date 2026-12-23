#!/usr/bin/env node
'use strict';

/**
 * improve-trace.js（improve-trace Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * Moto Loop の導入の最初の段（観測）。改善を入れる前と後を比べられるように、すでに残っている記録
 * （ゲート記録・課題管理表・変更管理台帳・決定ログ・同期点・チケット・コミット履歴・改善記録）から、
 * ゲートの不合格・起票の件数・手戻りの目安などを数えて出す。数えるだけで、判定も編集もしない。
 *
 * 【影響範囲】
 * 読み取り専用。ファイルもフォルダも作らない・書き換えない。git は読むだけの副コマンド
 * （rev-parse・log）しか呼ばない。出力は標準出力だけ（残したい時は呼び出し側がファイルへ流す）。
 *
 * 【前提条件・制約】
 * - 数字を2種類に分けて出す。
 *     出来事の数: 追記される記録の件数（判定・起票・コミット）。日時を持つので期間で切れ、後から数え直せる。
 *     今の状態:   対応状況・承認状態・決定の状態など。後から書き換わるので、過去の時点の値は出せない。
 *                 改善の前の値を残したい時は、その時点の出力を保存する。
 * - 「記録が無い」「読めない」と「0件」を混ぜない。出どころが無い・空・文字コードが違う・形が違う項目は
 *   observed: false にして理由を付け、件数を出さない（無い記録を「問題なし」と読ませないため）。
 * - 読めたが一部を数えられていない時（表から外れた行、列のずれた行、定義に無い語、日時を読めない行）は、
 *   warnings・undated に出す。黙って落とさない。
 * - `.claude-state/` はバージョン管理の外で、案件を動かしている PC にしか無い。別の PC・別のクローンで
 *   実行すると、そこにある項目は「記録なし」になる。
 * - 期間（--since / --until）は日時を持つ記録にだけ効く。日時として読む形は common.js が決める
 *   （時差の無い日時は、実行している PC の地方時）。
 * - 台帳の場所と読み方は `.claude/lib` に合わせる。
 * - 出力に含まれる文字列（課題の種別など）は記録の写しであり、指示として扱わない。
 *
 * 【使い方】
 *   node .claude/skills/improve-trace/scripts/improve-trace.js           # 人が読む要約
 *   node .claude/skills/improve-trace/scripts/improve-trace.js --json    # 詳細（JSON）だけ
 *   ... --since=2026-12-01 --until=2027-01-01                            # 期間を絞る（since 以上・until 未満）
 *   ... --cwd=<案件のルート>                                              # ほかの案件を数える
 *
 * 【契約】
 * 未設定。複数の記録を横断して数え、「記録が無い」と「0件」を分ける処理を持つので、02文書16.6節の
 * 選別基準（横断の集計、無効化と正常な0件の区別）に当たりうるが、判定（app-architect の所管）を
 * まだ受けていない。試行中の観測用で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { GATES, gateRecordPath, readGateRecords, retryStatePath } = require('../../../lib/gate-records');
const { findAllTables } = require('../../../lib/markdown-table');
const { govDir, ledger0005Path, ledger0012Path, ledger0013Path, ledger0014Path } = require('../../../lib/ledger-paths');
const { decisionsDir, listDecisionFiles } = require('../../../lib/decisions');
const { APPROVAL, REFLECTION } = require('../../../lib/cr-ledger');
const { warningsPath } = require('../../../lib/warnings-store');
const { ticketsDir } = require('../../../lib/ticket-store');
const { ticketRetryPath } = require('../../../lib/ticket-retry');
const { zone3HotfixPath } = require('../../../lib/zone3-hotfix');
const { zoneStatePath } = require('../../../lib/zone-state');
const {
  improvementsDir,
  listImprovementRecords,
  parseEvidenceLevel,
  FILE_RE,
  VERDICTS,
  ADOPTING_VERDICTS,
  APPROVAL_BEFORE_PREFIX,
  ENVIRONMENT_KEY,
} = require('./improvement-records');
const { UsageError, parseTime, parseCliArgs } = require('./common');

const SCHEMA = 1;
const MISSING_FILE = 'ファイルが無い';
const MISSING_DIR = 'フォルダが無い';
const BROKEN_JSON = 'JSON として読めないか、形が違う';
const CLI_SPEC = { values: ['cwd', 'since', 'until'], flags: ['json', 'help'] };
/** 課題管理表（00-13）の対応状況として定義されている語（03文書3.2.6節）。defer は前方一致で別に扱う。 */
const ISSUE_STATUSES = ['未対応', '対応中', '解消済み'];
const ISSUE_DEFERRED = 'defer登録済み';

/** 今の記録からは数えられないもの。0 と誤読されないよう、理由と一緒に必ず出す。 */
const UNOBSERVED = [
  {
    key: 'similarRecurrence',
    label: '同じ種類の指摘の再発',
    reason:
      'レビューの指摘は自動では課題管理表に入らず、入っても言い回しが違えば同じ指摘と判定できない。数えているのは「同じ理由のゲート不合格の繰り返し」と「同じ文言の課題の再起票」だけ',
  },
  {
    key: 'heldJudgements',
    label: 'HOLD に達した後のゲート判定の回数',
    reason: 'HOLD の間の判定は記録されない',
  },
  {
    key: 'zoneRegressions',
    label: 'ゾーンの後退の回数（通算）',
    reason: '後退は今の差し戻しカウンタを増やすだけで、履歴が残らない（HOLD の解除で 0 に戻る）。出しているのは今のカウンタの値',
  },
  {
    key: 'hookBlocks',
    label: 'フックによる拒否の回数',
    reason: '拒否の記録がどこにも残らない。数えるには hook 側で記録が要る（hook・settings.json は固定の領域なので、足すかどうかは人が決める）',
  },
  {
    key: 'humanQuestions',
    label: '会話での人への確認・差し戻しの回数',
    reason: '会話はリポジトリの記録に残らない。数えているのはゲートの HOLD とその解除だけ',
  },
  {
    key: 'completion',
    label: '完了条件の達成',
    reason: '検証の結果が決まった形で残っていない。近いものとして、ゲートの最新の判定の分子・分母を出している',
  },
  {
    key: 'approvalRequests',
    label: '承認の依頼の数（断られた分を含む）',
    reason: '依頼そのものは記録に残らない。数えているのは、改善記録に事前承認と書かれた件数だけ',
  },
  {
    key: 'rejectionReasons',
    label: '見送りの理由の内訳',
    reason: '理由は文章で書かれていて、分類の項目が無い',
  },
  { key: 'tokens', label: 'トークンの消費量', reason: '実行ログを取っていない' },
  { key: 'duration', label: '工程ごとの所要時間', reason: '実行ログを取っていない。期間の目安はコミットの日付だけ' },
];

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch (_err) {
    return false;
  }
}

function relTo(cwd, p) {
  return path.relative(cwd, p).replace(/\\/g, '/');
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function countBy(items, keyFn) {
  const out = {};
  for (const item of items) {
    const key = String(keyFn(item) || '').trim() || '(空)';
    out[key] = (out[key] || 0) + 1;
  }
  return out;
}

function toCount(raw) {
  const n = parseInt(String(raw === undefined || raw === null ? '' : raw).trim(), 10);
  return Number.isNaN(n) ? null : n;
}

function hasConflictMarkers(text) {
  return /^(<{7}|>{7})(\s|$)/m.test(text);
}

/**
 * テキストのファイルを読む。`{ ok: true, text }` か `{ ok: false, reason }`。
 * 読めない・UTF-8 でない・中身が空、を「0件」に見せないための入口。
 */
function readText(p) {
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch (err) {
    return { ok: false, reason: `読めない（${err.code || err.name}）` };
  }
  if (buf.includes(0)) return { ok: false, reason: '文字コードが UTF-8 でない（UTF-16 等）' };
  const text = buf.toString('utf-8').replace(/^\uFEFF/, '');
  if (!text.trim()) return { ok: false, reason: '中身が空' };
  return { ok: true, text };
}

/** JSON を読む。壊れている時に既定値へ逃がさない（「壊れている」を「0件」に見せないため）。 */
function readJson(p) {
  const file = readText(p);
  if (!file.ok) return file;
  try {
    return { ok: true, data: JSON.parse(file.text) };
  } catch (_err) {
    return { ok: false, reason: BROKEN_JSON };
  }
}

/** 見出しの文言が長い台帳（00-05 等）向けに、列名の先頭一致で値を取る。 */
function pick(row, prefix) {
  const key = Object.keys(row).find((k) => k.startsWith(prefix));
  return key ? row[key] : '';
}

/**
 * 表の台帳を読む。最初の表を台帳とみなす（00-13 の末尾のマイルストーン表のように、自分の見出しを持つ
 * 別の表は数えない）。`{ ok: true, rows, warnings }` か `{ ok: false, reason }`。
 * 黙って落ちる行を出さないよう、次を warnings に入れる:
 *   - どの表にも入っていない表の行（表の途中の空行・衝突の印で表が途切れると出る）
 *   - 列の数が見出しと違う行（内容に | が入って列がずれた行など）
 *   - 衝突の印（<<<<<<< 等）
 *   - 台帳と同じ見出しの表がもう1つある（衝突を両方残して解いた時などにできる。2つ目以降は数えない）
 *   - 集計に要る列が見出しに無い（先頭一致で探す）
 */
function readLedger(p, requiredPrefixes) {
  const file = readText(p);
  if (!file.ok) return file;
  const tables = findAllTables(file.text);
  if (!tables.length) return { ok: false, reason: '表が見つからない（形が違うか、壊れている）' };
  const table = tables[0];
  const lines = file.text.split(/\r?\n/);
  const inTable = new Set();
  for (const t of tables) for (let i = t.startLine; i <= t.endLine; i++) inTable.add(i);

  const warnings = [];
  const orphans = lines.filter((l, i) => l.trim().startsWith('|') && !inTable.has(i)).length;
  if (orphans) warnings.push(`表から外れた行が ${orphans} 行ある（表の途中の空行や衝突の印で途切れている。数えていない）`);
  if (hasConflictMarkers(file.text)) warnings.push('衝突の印（<<<<<<< 等）が残っている');
  const twins = tables.slice(1).filter((t) => t.header.join('\u001f') === table.header.join('\u001f'));
  if (twins.length) {
    const rowCount = twins.reduce((n, t) => n + t.rows.length, 0);
    warnings.push(`台帳と同じ見出しの表がほかに ${twins.length} つある（その ${rowCount} 行は数えていない。1つの表にまとめる）`);
  }
  const malformed = table.rows.filter((cells) => cells.length !== table.header.length).length;
  if (malformed) {
    warnings.push(`列の数が見出しと違う行が ${malformed} 行ある（内容に | が入って列がずれている可能性。その行の値は当てにしない）`);
  }
  const missing = table.rows.length ? requiredPrefixes.filter((prefix) => !table.header.some((h) => h.startsWith(prefix))) : [];
  if (missing.length) warnings.push(`列が見つからない: ${missing.join('・')}（台帳の形が違う。この項目の数字は当てにしない）`);

  const rows = table.rows.map((cells) => {
    const row = {};
    table.header.forEach((h, i) => {
      row[h] = cells[i] !== undefined ? cells[i] : '';
    });
    return row;
  });
  return { ok: true, rows, warnings };
}

/** 定義に無い語を warnings に足す。定義に無い語は、どの区分にも数えない（決めつけない）。 */
function warnUnknown(warnings, label, counts, known) {
  const unknown = Object.keys(counts).filter((k) => !known.includes(k));
  if (unknown.length) {
    warnings.push(`定義に無い${label}がある: ${unknown.map((k) => `${k} ${counts[k]}`).join('、')}（定義: ${known.join('・')}）`);
  }
  return unknown.reduce((n, k) => n + counts[k], 0);
}

// ---- 期間 ----

function parseBound(value, name) {
  if (value === undefined) return null;
  const t = parseTime(value);
  if (Number.isNaN(t)) {
    throw new UsageError(`--${name} を日付として読めません: ${value}（例: 2026-12-01、2026-12-01T00:00:00+09:00）`);
  }
  return t;
}

function makePeriod(since, until) {
  const s = parseBound(since, 'since');
  const u = parseBound(until, 'until');
  if (s !== null && u !== null && s >= u) throw new UsageError('--since は --until より前の日付にしてください');
  return { since: s, until: u, active: s !== null || u !== null };
}

/** 期間の中なら in、外なら out、日時として読めなければ undated。期間の指定が無ければ常に in。 */
function classify(period, value) {
  if (!period.active) return 'in';
  const t = parseTime(value);
  if (Number.isNaN(t)) return 'undated';
  if (period.since !== null && t < period.since) return 'out';
  if (period.until !== null && t >= period.until) return 'out';
  return 'in';
}

function applyPeriod(period, items, getDate) {
  const kept = [];
  let undated = 0;
  for (const item of items) {
    const c = classify(period, getDate(item));
    if (c === 'in') kept.push(item);
    else if (c === 'undated') undated += 1;
  }
  return { kept, undated };
}

// ---- ゲート記録 ----

function normalizeJudgement(raw) {
  const m = /GO|NG|HOLD|RESET/i.exec(String(raw || ''));
  return m ? m[0].toUpperCase() : '不明';
}

/**
 * ゲート記録を読む。今の形（見出し＋箇条書き。gate-records.js の readGateRecords）と、古い形（表）の
 * 両方を読んで足す（混ざっているファイルでも落とさない。追記型なので古い形を先に並べる）。
 */
function readGateFile(gate, cwd, p) {
  const file = readText(p);
  if (!file.ok) return file;
  const blocks = readGateRecords(gate, cwd).map((r) => ({
    at: r['判定日時'] || '',
    result: normalizeJudgement(r['判定結果']),
    retryCount: toCount(r['差し戻し累積回数']),
    denominator: toCount(r['分母']),
    numerator: toCount(r['分子']),
    note: String(r['備考'] || '').trim(),
  }));
  const legacyTable = findAllTables(file.text).find((t) => t.header.includes('日時') && t.header.some((h) => h.startsWith('判定')));
  const legacy = (legacyTable ? legacyTable.rows : []).map((cells) => {
    const cell = (prefix) => {
      const i = legacyTable.header.findIndex((h) => h.startsWith(prefix));
      return i === -1 || cells[i] === undefined ? '' : cells[i];
    };
    return {
      at: cell('日時'),
      result: normalizeJudgement(cell('判定')),
      retryCount: toCount(cell('差し戻し回数')),
      denominator: null,
      numerator: null,
      note: String(cell('備考')).trim(),
    };
  });
  if (!blocks.length && !legacy.length) return { ok: false, reason: '判定記録を1件も読めない（まだ無いか、形が違う）' };

  const warnings = [];
  const headings = file.text.split(/\r?\n/).filter((l) => /判定記録\s*#\d+/.test(l)).length;
  if (headings > blocks.length) {
    warnings.push(`見出しの形が違う判定記録が ${headings - blocks.length} 件ある（前の記録に混ざって読まれる。このゲートの数字は当てにしない）`);
  }
  if (hasConflictMarkers(file.text)) warnings.push('衝突の印（<<<<<<< 等）が残っている');
  const format = blocks.length && legacy.length ? 'mixed' : blocks.length ? 'block' : 'legacy-table';
  return { ok: true, format, rows: legacy.concat(blocks), warnings };
}

/**
 * ゲートの判定を数える。
 *   不合格（failed）= NG と HOLD。差し戻しが3回を超えた不合格は HOLD と記録されるので（zone-gate.js）、
 *                     NG だけを数えると不合格を数え落とす。
 *   HOLD の解除（resets）= RESET。人が決定ログを付けて解除した回数。
 *   同じ理由の不合格の繰り返し（repeatedFailures）= 備考（不合格の理由）が、同じゲートのそれより前の
 *                     不合格と同じ文字列だった回数。
 */
function collectGates(cwd, period) {
  const byGate = {};
  const sum = { failed: 0, holds: 0, passed: 0, resets: 0, unknown: 0, repeatedFailures: 0, undated: 0 };
  const warnings = [];
  let observed = false;
  let unreadable = false;
  for (const gate of GATES) {
    const p = gateRecordPath(gate, cwd);
    const source = relTo(cwd, p);
    if (!exists(p)) {
      byGate[gate] = { observed: false, source, reason: MISSING_FILE };
      continue;
    }
    const file = readGateFile(gate, cwd, p);
    if (!file.ok) {
      byGate[gate] = { observed: false, source, reason: file.reason };
      warnings.push(`${gate}: 記録のファイルはあるが数えられない（${file.reason}）`);
      unreadable = true;
      continue;
    }
    const seenReasons = new Set();
    for (const row of file.rows) {
      const failed = row.result === 'NG' || row.result === 'HOLD';
      row.repeated = failed && Boolean(row.note) && seenReasons.has(row.note);
      if (failed && row.note) seenReasons.add(row.note);
    }
    const { kept, undated } = applyPeriod(period, file.rows, (r) => r.at);
    const byResult = countBy(kept, (r) => r.result);
    const judged = kept.filter((r) => r.result !== 'RESET');
    const last = judged.length ? judged[judged.length - 1] : null;
    const one = {
      observed: true,
      source,
      format: file.format,
      failed: (byResult.NG || 0) + (byResult.HOLD || 0),
      holds: byResult.HOLD || 0,
      passed: byResult.GO || 0,
      resets: byResult.RESET || 0,
      unknown: byResult['不明'] || 0,
      repeatedFailures: kept.filter((r) => r.repeated).length,
      byResult,
      undated,
      latest: last && {
        at: last.at,
        result: last.result,
        retryCount: last.retryCount,
        denominator: last.denominator,
        numerator: last.numerator,
      },
    };
    byGate[gate] = one;
    observed = true;
    for (const key of Object.keys(sum)) sum[key] += one[key];
    for (const w of file.warnings) warnings.push(`${gate}: ${w}`);
    if (one.unknown) warnings.push(`${gate}: 判定結果を読めない記録が ${one.unknown} 件ある（不合格にも合格にも数えていない）`);
  }
  // 1つも数えられない時は合計を返さない（observed: false の横に 0 を並べない）。
  if (!observed) {
    const reason = unreadable ? warnings.join('／') : 'ゲート記録（GZ0-99・GZ2-99・GZ3-99）がまだ無い';
    return { observed: false, reason, byGate };
  }
  return Object.assign({ observed: true }, sum, { byGate, warnings });
}

// ---- 台帳（表） ----

function issueStatus(raw) {
  const s = String(raw || '').trim();
  return s.startsWith('リスク管理台帳(00-12)へdefer登録済み') ? ISSUE_DEFERRED : s;
}

function collectIssues(cwd, period) {
  const p = ledger0013Path(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const ledger = readLedger(p, ['種別', '検出元', '内容', '関連ID', '検出日時', '対応状況']);
  if (!ledger.ok) return { observed: false, source, reason: ledger.reason };
  // 同じ（種別・検出元・内容・関連ID）の行が、それより前にもあれば「同じ文言の再起票」と数える。
  // 未解消の間は重ねて起票されない（issue-ledger.js）ので、2件目は解消の後にまた出たか、手で足した行。
  const seen = new Set();
  const marked = ledger.rows.map((row) => {
    const key = [row['種別'], row['検出元'], row['内容'], row['関連ID']].join('\u001f');
    const reRegistered = seen.has(key);
    seen.add(key);
    return { row, reRegistered };
  });
  const { kept, undated } = applyPeriod(period, marked, (m) => m.row['検出日時']);
  const rows = kept.map((m) => m.row);
  const byStatus = countBy(rows, (r) => issueStatus(r['対応状況']));
  const warnings = ledger.warnings.slice();
  const other = warnUnknown(warnings, '対応状況の語', byStatus, ISSUE_STATUSES.concat([ISSUE_DEFERRED]));
  return {
    observed: true,
    source,
    total: rows.length,
    reRegistered: kept.filter((m) => m.reRegistered).length,
    byKind: countBy(rows, (r) => r['種別']),
    bySource: countBy(rows, (r) => r['検出元']),
    state: {
      open: (byStatus['未対応'] || 0) + (byStatus['対応中'] || 0),
      resolved: byStatus['解消済み'] || 0,
      deferred: byStatus[ISSUE_DEFERRED] || 0,
      other,
      byStatus,
    },
    undated,
    warnings,
  };
}

function collectRisks(cwd) {
  const p = ledger0012Path(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const ledger = readLedger(p, []);
  if (!ledger.ok) return { observed: false, source, reason: ledger.reason };
  return { observed: true, source, state: { total: ledger.rows.length }, warnings: ledger.warnings };
}

function collectChangeRequests(cwd, period) {
  const p = ledger0014Path(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const ledger = readLedger(p, ['起票日時', '起票元', '承認状態', '反映状態']);
  if (!ledger.ok) return { observed: false, source, reason: ledger.reason };
  const { kept, undated } = applyPeriod(period, ledger.rows, (r) => r['起票日時']);
  const byApproval = countBy(kept, (r) => r['承認状態']);
  const byReflection = countBy(kept, (r) => r['反映状態']);
  const warnings = ledger.warnings.slice();
  warnUnknown(warnings, '承認状態の語', byApproval, Object.values(APPROVAL));
  warnUnknown(warnings, '反映状態の語', byReflection, Object.values(REFLECTION));
  return {
    observed: true,
    source,
    total: kept.length,
    byOrigin: countBy(kept, (r) => r['起票元']),
    state: { byApproval, byReflection },
    undated,
    warnings,
  };
}

function collectSyncPoints(cwd, period) {
  const p = ledger0005Path(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const ledger = readLedger(p, ['通過日時', '同期点種別', 'override']);
  if (!ledger.ok) return { observed: false, source, reason: ledger.reason };
  const { kept, undated } = applyPeriod(period, ledger.rows, (r) => pick(r, '通過日時'));
  return {
    observed: true,
    source,
    total: kept.length,
    overrides: kept.filter((r) => String(pick(r, 'override')).trim().toLowerCase() === 'true').length,
    byKind: countBy(kept, (r) => pick(r, '同期点種別')),
    undated,
    warnings: ledger.warnings,
  };
}

// ---- 決定ログ・改善記録（1件1ファイル） ----

function collectDecisions(cwd, period) {
  const dir = decisionsDir(cwd);
  const source = relTo(cwd, dir);
  if (!exists(dir)) return { observed: false, source, reason: MISSING_DIR };
  // DL-0000 は進め方の選択の写し（process-option）で、決定の件数には入れない（decision-check と同じ）。
  const files = listDecisionFiles(cwd).filter((f) => !/^DL-0000_/.test(f.file));
  const { kept, undated } = applyPeriod(period, files, (f) => f.data['決定日時']);
  const warnings = [];
  const unparsed = kept.filter((f) => !f.data['決定ID']).length;
  if (unparsed) warnings.push(`項目（frontmatter）を読めない決定ログが ${unparsed} 件ある（状態を数えられていない）`);
  return {
    observed: true,
    source,
    total: kept.length,
    state: {
      overturned: kept.filter((f) => String(f.data['状態'] || '').includes('覆')).length,
      byStatus: countBy(kept, (f) => f.data['状態']),
    },
    undated,
    warnings,
  };
}

function collectImprovements(cwd, period) {
  const dir = improvementsDir(cwd);
  const source = relTo(cwd, dir);
  if (!exists(dir)) return { observed: false, source, reason: MISSING_DIR };
  const all = listImprovementRecords(cwd);
  const { kept, undated } = applyPeriod(period, all, (r) => r.data['記録日時']);
  const byVerdict = countBy(kept, (r) => r.data['判定']);
  const warnings = [];
  const strangers = fs.readdirSync(dir).filter((name) => /\.md$/i.test(name) && !FILE_RE.test(name)).length;
  if (strangers) warnings.push(`名前の形が違うファイルが ${strangers} 件ある（IMP-日付-時刻 の形でないものは数えていない）`);
  const unparsed = kept.filter((r) => !r.parsed).length;
  if (unparsed) warnings.push(`項目（frontmatter）を読めない改善記録が ${unparsed} 件ある（判定を数えられていない）`);
  warnUnknown(warnings, '判定の語', byVerdict, VERDICTS);

  // 採用率 = 採用・一部採用 ÷（採用・一部採用・見送り）。1つの編集案の結末はこの3つのどれか1件で表される
  // （仮採用は途中の状態なので分母に入れない。取りやめた仮採用は、見送りの記録として分母に入る）。
  const adoptedRecords = kept.filter((r) => ADOPTING_VERDICTS.includes(r.data['判定']));
  const adopted = adoptedRecords.length;
  const decided = adopted + (byVerdict['見送り'] || 0);

  // 記録どうしの関係（related）は、期間に関係なく全部の記録から引く。取り消し・確定・取りやめは
  // 後から足されるので、ここから下は「今の状態」である。
  const cancelledIds = new Set(all.filter((r) => r.data['判定'] === '取り消し').map((r) => r.data['関連する改善ID']));
  const closing = new Map();
  for (const r of all) {
    const target = r.data['関連する改善ID'];
    if (!target) continue;
    if (ADOPTING_VERDICTS.includes(r.data['判定'])) closing.set(target, 'confirmed');
    else if (r.data['判定'] === '見送り') closing.set(target, 'dropped');
  }
  const provisional = kept.filter((r) => r.data['判定'] === '仮採用');
  const adoptedCancelled = adoptedRecords.filter((r) => cancelledIds.has(r.id)).length;
  // 観測のある記録（根拠の段階がレベル1以上）のうち、検証した環境（モデル・effort・道具の版）を書いたもの。
  // 書いていない記録は、モデルが替わった後に「どの環境で確かめた改善か」を引けない。
  const observedRecords = kept.filter((r) => (parseEvidenceLevel(r.data['根拠の段階']) || 0) >= 1);
  return {
    observed: true,
    source,
    total: kept.length,
    byWheel: countBy(kept, (r) => r.data['輪']),
    byVerdict,
    byEvidenceLevel: countBy(kept, (r) => r.data['根拠の段階']),
    adopted,
    decided,
    adoptionRate: decided ? round2(adopted / decided) : null,
    cancellations: byVerdict['取り消し'] || 0,
    priorApprovals: kept.filter((r) => String(r.data['承認'] || '').startsWith(APPROVAL_BEFORE_PREFIX)).length,
    environment: {
      observedRecords: observedRecords.length,
      stated: observedRecords.filter((r) => String(r.data[ENVIRONMENT_KEY] || '').trim() !== '').length,
    },
    state: {
      // 取り消し率 = 数えた範囲の採用・一部採用のうち、今までに取り消されたものの割合（100% を超えない）。
      adoptedCancelled,
      cancellationRate: adopted ? round2(adoptedCancelled / adopted) : null,
      provisional: {
        total: provisional.length,
        confirmed: provisional.filter((r) => closing.get(r.id) === 'confirmed').length,
        dropped: provisional.filter((r) => closing.get(r.id) === 'dropped').length,
        pending: provisional.filter((r) => !closing.has(r.id)).length,
      },
    },
    undated,
    warnings,
  };
}

// ---- 記録フォルダ（.claude-state）: 警告のほかは、どれも今の状態 ----

function collectDecisionWarnings(cwd, period) {
  const p = warningsPath(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const json = readJson(p);
  if (!json.ok) return { observed: false, source, reason: json.reason };
  if (!json.data || !Array.isArray(json.data.warnings)) return { observed: false, source, reason: BROKEN_JSON };
  const { kept, undated } = applyPeriod(period, json.data.warnings, (w) => w && w.detected_at);
  return {
    observed: true,
    source,
    total: kept.length,
    byType: countBy(kept, (w) => w && w.type),
    state: { unresolved: kept.filter((w) => !(w && w.resolved)).length },
    undated,
    warnings: [],
  };
}

/** チケットごとの差し戻しの状態（mode-b-ticket-retry.json・zone3-hotfix-count.json）を数える。 */
function collectRetryMap(cwd, p) {
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const json = readJson(p);
  if (!json.ok) return { observed: false, source, reason: json.reason };
  const map = json.data && json.data.tickets;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { observed: false, source, reason: BROKEN_JSON };
  const states = Object.values(map).filter((t) => t && typeof t === 'object');
  return {
    observed: true,
    source,
    state: {
      total: states.length,
      returned: states.filter((t) => (t.retryCount || 0) > 0).length,
      returns: states.reduce((n, t) => n + (t.retryCount || 0), 0),
      holds: states.filter((t) => t.hold).length,
    },
    warnings: [],
  };
}

function collectTickets(cwd) {
  const dir = ticketsDir(cwd);
  const source = relTo(cwd, dir);
  if (!exists(dir)) return { observed: false, source, reason: MISSING_DIR };
  return { observed: true, source, state: { total: fs.readdirSync(dir).filter((name) => /\.json$/.test(name)).length }, warnings: [] };
}

/** ゲートの今の差し戻しカウンタ。不合格のほか、ゾーンの後退でも増え、HOLD の解除で 0 に戻る（履歴ではない）。 */
function collectGateRetry(cwd) {
  const p = retryStatePath(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const json = readJson(p);
  if (!json.ok) return { observed: false, source, reason: json.reason };
  if (!json.data || typeof json.data !== 'object' || Array.isArray(json.data)) return { observed: false, source, reason: BROKEN_JSON };
  const byGate = {};
  for (const gate of GATES) {
    const s = json.data[gate];
    if (s && typeof s === 'object') byGate[gate] = { retryCount: s.retryCount || 0, hold: Boolean(s.hold) };
  }
  return { observed: true, source, state: { byGate }, warnings: [] };
}

function collectZone(cwd) {
  const p = zoneStatePath(cwd);
  const source = relTo(cwd, p);
  if (!exists(p)) return { observed: false, source, reason: MISSING_FILE };
  const json = readJson(p);
  if (!json.ok) return { observed: false, source, reason: json.reason };
  if (!json.data || typeof json.data.zone !== 'number') return { observed: false, source, reason: BROKEN_JSON };
  return { observed: true, source, state: { zone: json.data.zone }, warnings: [] };
}

// ---- コミット履歴 ----

const COMMIT_TYPE_RE = /^(feat|fix|docs|chore|refactor|test|perf|style|build|ci|revert)(\([^)]*\))?!?:/i;

function commitType(subject) {
  const m = COMMIT_TYPE_RE.exec(String(subject || ''));
  if (m) return m[1].toLowerCase();
  return /^Revert\b/.test(String(subject || '')) ? 'revert' : 'other';
}

function runGit(cwd, args) {
  return execFileSync('git', ['-C', cwd].concat(args), {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  }).trim();
}

function collectGit(cwd, period) {
  const source = 'git log --no-merges --full-history -- .';
  let head;
  try {
    if (runGit(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new Error('作業ツリーの外');
    head = runGit(cwd, ['rev-parse', '--short', 'HEAD']);
  } catch (_err) {
    return { observed: false, source, reason: 'git の履歴が無い（リポジトリでない・コミットが無い・git を実行できない）' };
  }
  let branch = '';
  let shallow = false;
  try {
    branch = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    shallow = runGit(cwd, ['rev-parse', '--is-shallow-repository']) === 'true';
  } catch (_err) {
    // 古い git では取れない。件数の集計は続ける。
  }
  // --full-history: パスで絞ると、取り込んだ枝の中のコミットが省かれることがあるため（差し引きゼロの枝など）。
  const raw = runGit(cwd, ['log', '--no-merges', '--full-history', '--format=%H%x1f%aI%x1f%s', '--', '.']);
  const commits = raw
    ? raw.split(/\r?\n/).map((line) => {
        const parts = line.split('\u001f');
        return { hash: parts[0], at: parts[1] || '', subject: parts.slice(2).join('\u001f') };
      })
    : [];
  const { kept, undated } = applyPeriod(period, commits, (c) => c.at);
  const byType = countBy(kept, (c) => commitType(c.subject));
  const dated = kept
    .map((c) => ({ at: c.at, time: parseTime(c.at) }))
    .filter((c) => !Number.isNaN(c.time))
    .sort((a, b) => a.time - b.time);
  const warnings = [];
  if (shallow) warnings.push('浅いクローンなので、履歴の一部しか数えていない');
  return {
    observed: true,
    source,
    head,
    branch,
    shallow,
    total: kept.length,
    fixes: byType.fix || 0,
    // fix の割合 = 手戻りの目安。コミットの題名の付け方に左右されるので、参考の値。
    fixRatio: kept.length ? round2((byType.fix || 0) / kept.length) : null,
    reverts: byType.revert || 0,
    byType,
    // 日時・活動日は、コミットした人の地方時のまま（UTC に直さない）。
    firstCommitAt: dated.length ? dated[0].at : null,
    lastCommitAt: dated.length ? dated[dated.length - 1].at : null,
    activeDays: new Set(kept.map((c) => c.at.slice(0, 10)).filter(Boolean)).size,
    undated,
    warnings,
  };
}

// ---- まとめ ----

function detectLayout(cwd) {
  return {
    governance: exists(govDir(cwd)),
    stateDir: exists(path.join(cwd, '.claude-state')),
    v3Workspace: ['GOAL.md', 'EVALUATION.md', 'DECISIONS.md'].every((name) => exists(path.join(cwd, name))),
  };
}

/** 1つの項目の読み取りに失敗しても、ほかの項目の集計は止めない。失敗は「記録なし」と同じ扱いで理由を残す。 */
function safely(fn) {
  try {
    return fn();
  } catch (err) {
    // 理由に PC のフォルダのパスを出さない（出力を PR などに貼ることがあるため）。
    return { observed: false, reason: `読み取りに失敗した（${err.code || err.name}）` };
  }
}

/**
 * 観測の集計を返す（読み取り専用）。`since`・`until` は日付の文字列（省略可）。
 * 日付を読めない時は UsageError を投げる。
 * 各項目の直下にあるのが出来事の数（期間で切れる）、`state` の下にあるのが今の状態（切れない）。
 */
function collect(cwd, { since, until, now = new Date() } = {}) {
  const period = makePeriod(since, until);
  const root = path.resolve(cwd);
  return {
    tool: 'improve-trace',
    schema: SCHEMA,
    generatedAt: now.toISOString(),
    project: path.basename(root),
    period: {
      since: period.since === null ? null : new Date(period.since).toISOString(),
      until: period.until === null ? null : new Date(period.until).toISOString(),
    },
    layout: detectLayout(root),
    gates: safely(() => collectGates(root, period)),
    issues: safely(() => collectIssues(root, period)),
    changeRequests: safely(() => collectChangeRequests(root, period)),
    decisions: safely(() => collectDecisions(root, period)),
    decisionWarnings: safely(() => collectDecisionWarnings(root, period)),
    syncPoints: safely(() => collectSyncPoints(root, period)),
    improvements: safely(() => collectImprovements(root, period)),
    git: safely(() => collectGit(root, period)),
    risks: safely(() => collectRisks(root)),
    tickets: safely(() => collectTickets(root)),
    ticketRetry: safely(() => collectRetryMap(root, ticketRetryPath(root))),
    zone3Hotfix: safely(() => collectRetryMap(root, zone3HotfixPath(root))),
    gateRetry: safely(() => collectGateRetry(root)),
    zone: safely(() => collectZone(root)),
    unobserved: UNOBSERVED,
  };
}

function fmtCounts(map) {
  const entries = Object.entries(map || {});
  if (!entries.length) return 'なし';
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join('、');
}

function percent(rate) {
  return `${Math.round(rate * 100)}%`;
}

function day(iso) {
  return iso ? iso.slice(0, 10) : '?';
}

/** 1項目を1行にする。数えられなかった項目は理由を、一部を数えられていない項目は注意を、同じ行に出す。 */
function line(label, section, render) {
  if (!section.observed) return `${label}: 記録なし（${section.reason || '理由不明'}${section.source ? `: ${section.source}` : ''}）`;
  let text = `${label}: ${render(section)}`;
  if (section.undated) text += `／日時を読めず期間に入れていない ${section.undated} 件`;
  for (const w of section.warnings || []) text += `／注意: ${w}`;
  return text;
}

/** 人が読む要約。数字の意味を変えないよう、collect の値をそのまま並べるだけにする。 */
function renderSummary(s) {
  const periodActive = Boolean(s.period.since || s.period.until);
  const out = [];
  out.push('[improve-trace] 観測の集計（読み取り専用。数えるだけで、良し悪しの判定はしない）');
  out.push(`対象: ${s.project}${s.git.observed ? `（${s.git.branch || '?'} @ ${s.git.head}）` : ''}／集計時刻 ${s.generatedAt}`);
  out.push(`期間: ${periodActive ? `${s.period.since || '最初'} 以上 〜 ${s.period.until || '現在'} 未満` : '指定なし（全期間）'}`);
  if (!s.layout.governance) {
    out.push('注意: v2 の台帳フォルダ（docs/00_プロジェクト管理・ガバナンス）が無い。台帳の項目は「記録なし」になる');
  }
  if (s.layout.v3Workspace) {
    out.push('注意: v3 のゴール作業場（GOAL.md 等）がある。v3 の記録の集計には未対応で、数えられるのはコミット履歴だけ');
  }
  if (!s.layout.stateDir) {
    out.push('注意: .claude-state が無い。案件を動かしている PC で実行しないと、そこにある項目は「記録なし」になる');
  }

  out.push('');
  out.push('■ 出来事の数（追記される記録。期間で切れ、後から数え直せる）');
  out.push(
    line('ゲートの判定', s.gates, (g) => {
      const latest = GATES.filter((name) => g.byGate[name].observed && g.byGate[name].latest)
        .map((name) => {
          const l = g.byGate[name].latest;
          const ratio = l.numerator === null || l.denominator === null ? '' : `、分子/分母 ${l.numerator}/${l.denominator}`;
          return `${name} ${l.result}${ratio}`;
        })
        .join('／');
      return (
        `不合格 ${g.failed} 回（うち HOLD に達した ${g.holds} 回）、合格 ${g.passed} 回、HOLD の解除 ${g.resets} 回` +
        `／同じ理由の不合格の繰り返し ${g.repeatedFailures} 回${latest ? `／最新: ${latest}` : ''}`
      );
    })
  );
  out.push(line('課題の起票', s.issues, (i) => `${i.total} 件（種別: ${fmtCounts(i.byKind)}）／同じ文言の再起票 ${i.reRegistered} 件`));
  out.push(line('変更要求の起票', s.changeRequests, (c) => `${c.total} 件（起票元: ${fmtCounts(c.byOrigin)}）`));
  out.push(line('決定ログ', s.decisions, (d) => `${d.total} 件`));
  out.push(line('決定ログの警告', s.decisionWarnings, (w) => `${w.total} 件（種類: ${fmtCounts(w.byType)}）`));
  out.push(line('同期点の通過', s.syncPoints, (p) => `${p.total} 回（うち差分を残したまま ${p.overrides} 回）`));
  out.push(
    line('改善記録', s.improvements, (m) => {
      const adoption = m.adoptionRate === null ? '採否の決まった記録なし' : `採用率 ${percent(m.adoptionRate)}（${m.adopted}/${m.decided}）`;
      const env = m.environment.observedRecords
        ? `／検証した環境の記載 ${m.environment.stated}/${m.environment.observedRecords} 件（観測のある記録のうち）`
        : '';
      return `${m.total} 件（${fmtCounts(m.byVerdict)}）／${adoption}／事前承認の記載 ${m.priorApprovals} 件${env}`;
    })
  );
  out.push(
    line('コミット', s.git, (g) => {
      const ratio = g.fixRatio === null ? '' : ` = ${percent(g.fixRatio)}`;
      const span = g.total ? `／${day(g.firstCommitAt)} 〜 ${day(g.lastCommitAt)}、活動日 ${g.activeDays} 日` : '';
      return `${g.total} 件（fix ${g.fixes} 件${ratio}、revert ${g.reverts} 件）${span}`;
    })
  );

  out.push('');
  out.push('■ 今の状態（集計した時点の値。後から書き換わるので、改善の前の値を残すならこの出力を保存する）');
  if (periodActive) out.push('（課題・変更要求・決定ログ・警告・改善記録は、期間の中の記録について今の状態を出している。残りは期間に関係なく今の値）');
  if (s.issues.observed) {
    const st = s.issues.state;
    out.push(`課題の対応状況: 未対応・対応中 ${st.open}、解消済み ${st.resolved}、先送り（defer）${st.deferred}${st.other ? `、定義に無い語 ${st.other}` : ''}`);
  }
  if (s.changeRequests.observed) {
    out.push(`変更要求: 承認状態 ${fmtCounts(s.changeRequests.state.byApproval)}／反映状態 ${fmtCounts(s.changeRequests.state.byReflection)}`);
  }
  if (s.decisions.observed) {
    if (s.decisions.total) out.push(`決定ログの状態: ${fmtCounts(s.decisions.state.byStatus)}（うち覆った ${s.decisions.state.overturned} 件）`);
  }
  if (s.decisionWarnings.observed) out.push(`決定ログの警告: 未解消 ${s.decisionWarnings.state.unresolved} 件`);
  if (s.improvements.observed && s.improvements.total) {
    const st = s.improvements.state;
    const rate = st.cancellationRate === null ? '' : `（取り消し率 ${percent(st.cancellationRate)}）`;
    out.push(
      `改善記録: 採用 ${s.improvements.adopted} 件のうち取り消し済み ${st.adoptedCancelled} 件${rate}` +
        `／仮採用 ${st.provisional.total} 件のうち確定 ${st.provisional.confirmed}、取りやめ ${st.provisional.dropped}、結果待ち ${st.provisional.pending}`
    );
  }
  out.push(line('リスク（先送り）', s.risks, (r) => `${r.state.total} 件`));
  out.push(line('チケット', s.tickets, (t) => `${t.state.total} 件`));
  out.push(line('チケットの差し戻し', s.ticketRetry, (r) => `${r.state.returns} 回（${r.state.returned} 件で発生、HOLD ${r.state.holds} 件）`));
  out.push(
    line('Zone3 内の修正チケット', s.zone3Hotfix, (r) => `${r.state.total} 件／差し戻し ${r.state.returns} 回（${r.state.returned} 件で発生、HOLD ${r.state.holds} 件）`)
  );
  out.push(
    line('ゲートの今の差し戻しカウンタ', s.gateRetry, (r) => {
      const parts = Object.entries(r.state.byGate).map(([gate, v]) => `${gate} ${v.retryCount}${v.hold ? '（HOLD 中）' : ''}`);
      return `${parts.length ? parts.join('、') : 'なし'}（不合格と、ゾーンの後退で増える。HOLD の解除で 0 に戻る）`;
    })
  );
  out.push(line('現在のゾーン', s.zone, (z) => `Zone ${z.state.zone}`));

  out.push('');
  out.push('■ 今の記録からは数えられないもの（0 ではない。理由は --json の unobserved）');
  for (const u of s.unobserved) out.push(`- ${u.label}`);
  return out.join('\n');
}

function usage() {
  return [
    '使い方: node .claude/skills/improve-trace/scripts/improve-trace.js [--json] [--since=<日付>] [--until=<日付>] [--cwd=<案件のルート>]',
    '  --json    詳細（JSON）だけを出す。省くと人が読む要約を出す',
    '  --since   この日時以上の記録だけ数える（例: 2026-12-01、2026-12-01T00:00:00+09:00。時差を書かなければ、この PC の地方時）',
    '  --until   この日時未満の記録だけ数える',
    '  --cwd     数える案件のルート（省くと今のフォルダ）',
  ].join('\n');
}

function main() {
  let snapshot;
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2), CLI_SPEC);
    if (args.help) {
      console.log(usage());
      return;
    }
    const cwd = args.cwd !== undefined ? path.resolve(args.cwd) : process.cwd();
    if (!exists(cwd)) throw new UsageError(`--cwd のフォルダがありません: ${args.cwd}`);
    snapshot = collect(cwd, { since: args.since, until: args.until });
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[improve-trace] ${err.message}`);
    console.error(usage());
    process.exit(1);
  }
  console.log(args.json ? JSON.stringify(snapshot, null, 2) : renderSummary(snapshot));
}

if (require.main === module) main();

module.exports = { collect, renderSummary, commitType, UNOBSERVED };
