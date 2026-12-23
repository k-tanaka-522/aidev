#!/usr/bin/env node
'use strict';

/**
 * improvement-records.js（improve-trace Skill 同梱の共有モジュール）
 *
 * 【目的・理由】
 * 改善記録（`docs/00_プロジェクト管理・ガバナンス/improvements/IMP-{日付}-{時刻}[_{slug}].md`）の
 * 置き場所・項目・値の集合・入力の検査を1か所に持つ。書く側（improve-record.js）と数える側
 * （improve-trace.js）が同じ定義を読むので、項目名のずれで集計が黙って0件になることを防げる。
 * 項目は Moto Loop の「改善記録」（仮説・予測・実施した変更・検証方法と実測・反証・判定・
 * 対象の部品・きっかけ・証拠の所在）に合わせた。
 *
 * 【影響範囲】
 * 読み取りは improvements/ 配下のみ。書き込みは createImprovementRecord による新規ファイル1件の
 * 作成だけで、既存の記録は書き換えない（仮採用の確定・取り消しは、元の記録を指す新しい記録として足す）。
 * 台帳フォルダ（docs/00_プロジェクト管理・ガバナンス）が無い場所には書かない（案件のルート以外で
 * 実行して、関係の無い所にフォルダを作らないため）。
 *
 * 【前提条件・制約】
 * - 1件1ファイル（決定ログと同じ形）。表の台帳にしないのは、並行する worktree が同じ表に行を足すと
 *   衝突するためと、長い文章の項目が多く表では読みにくいため。
 * - 改善ID は作成した時刻（UTC の秒まで）から作る。連番にしないのは、並行する worktree で同じ番号が
 *   2つできると、書き換えない記録を後から直すことになるため。同じ秒に別の worktree で作った場合だけは
 *   重なりうる（人が結果を見てから起票する今の使い方では起きにくいが、自動で回す前に見直す）。
 * - 記録どうしの関係は related（関連する改善ID）で表す。使い方は2つだけ:
 *     取り消し → 取り消す元の、採用・一部採用の記録を指す
 *     採用・一部採用・見送り → 確定する・取りやめる元の、仮採用の記録を指す（仮採用を閉じる時だけ）
 *   1つの編集案の結末は、採用・一部採用・見送りのどれか1件で表される。仮採用は途中の状態、取り消しは
 *   採用した変更を外した出来事である（こう決めておかないと、採用率・取り消し率の分母が定まらない）。
 * - environment（検証した環境）は、検証を流した時のモデル・effort・道具の版を1行で残す項目である。
 *   モデルや道具が変わると、同じ部品の効き方が変わる。後から「どの環境で確かめた改善か」を引けないと、
 *   効かなくなった部品と、まだ効いている部品を分けられない。書式は決めない（例:
 *   `coder: claude-sonnet-5-6（effort は既定）、Claude Code 2.1.x`）。分からない時は空のままにする。
 * - frontmatter は `.claude/lib/frontmatter.js` の1行1項目の形式。値に改行を入れない。
 * - ここでの採否の検査（根拠の段階・承認・取り消し）は入力の検査であって、強制の仕組みではない。
 *   このファイルは PM が編集できる場所にあり、hook・settings.json のような固定の領域ではない。
 *
 * 【契約】
 * 未設定。02文書16.6節の選別基準に当たるかどうかの判定（app-architect の所管）をまだ受けていない。
 * 試行中の観測用で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const path = require('path');
const { govDir } = require('../../../lib/ledger-paths');
const { parseFrontmatter, stringifyFrontmatter } = require('../../../lib/frontmatter');
const { parseTime } = require('./common');

const IMPROVEMENTS_DIR_NAME = 'improvements';
const ID_RE = /^IMP-\d{8}-\d{6}$/;
const FILE_RE = /^(IMP-\d{8}-\d{6})(?:_.*)?\.md$/;
const WHEELS = ['後輪', '前輪'];
const VERDICTS = ['採用', '一部採用', '見送り', '仮採用', '取り消し'];
/** 採用を確定させる判定。根拠の段階がレベル0（観測なし）では選べない。 */
const ADOPTING_VERDICTS = ['採用', '一部採用'];
/** 仮採用を閉じる判定（確定＝採用・一部採用、取りやめ＝見送り）。 */
const CLOSING_VERDICTS = ['採用', '一部採用', '見送り'];
const EVIDENCE_LEVELS = [0, 1, 2, 3];
const APPROVAL_AFTER = '事後報告';
const APPROVAL_BEFORE_PREFIX = '事前承認';
/** frontmatter の項目名: 検証を流した時のモデル・effort・道具の版。 */
const ENVIRONMENT_KEY = '検証した環境';

/** 本文の見出し（入力のキー → 見出し）。この順で書く。 */
const BODY_SECTIONS = [
  ['trigger', 'きっかけ'],
  ['hypothesis', '仮説'],
  ['prediction', '予測'],
  ['change', '実施した変更'],
  ['verification', '検証方法と実測'],
  ['refutation', '反証'],
  ['evidence', '証拠の所在'],
];

/** 1行の項目（入力のキー → 表示名）。必須の検査とエラー文に使う。 */
const LINE_FIELDS = [
  ['title', '題名'],
  ['wheel', '輪'],
  ['component', '対象の部品'],
  ['verdict', '判定'],
];

/** 入力として受け付ける項目名。これ以外は打ち間違いとして止める（黙って無視しない）。 */
const INPUT_KEYS = LINE_FIELDS.map(([key]) => key)
  .concat(BODY_SECTIONS.map(([key]) => key))
  .concat(['evidenceLevel', 'environment', 'approval', 'related', 'recordedBy', 'recordedAt', 'slug']);

function improvementsDir(cwd = process.cwd()) {
  return path.join(govDir(cwd), IMPROVEMENTS_DIR_NAME);
}

function evidenceLabel(level) {
  return `レベル${level}`;
}

/** 3・"3"・"レベル3" を 3 にする。段階として読めなければ null。 */
function parseEvidenceLevel(value) {
  const m = /^(?:レベル)?\s*([0-3])$/.exec(String(value === undefined || value === null ? '' : value).trim());
  return m ? parseInt(m[1], 10) : null;
}

function oneLine(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\s*\r?\n\s*/g, ' ')
    .trim();
}

function multiLine(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .trim();
}

/** ファイル名に足す ASCII の kebab-case。日本語だけなら空文字（ファイル名は改善ID だけになる）。 */
function slugify(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** 本文を「## 見出し」ごとに分ける。見出しの前（題名の行など）は捨てる。 */
function parseSections(body) {
  const sections = {};
  let current = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      current = m[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  for (const key of Object.keys(sections)) sections[key] = sections[key].join('\n').trim();
  return sections;
}

/**
 * 改善記録を ID 順（＝作成順）に返す。フォルダが無ければ空（「記録が無い」と「0件」の区別は、呼び出し側が
 * フォルダの有無で付ける）。`id` はファイル名から取る。frontmatter の改善ID が読めない・ファイル名と
 * 食い違う記録は `parsed: false` にする（数える側が、項目を読めない記録として別に出す）。
 */
function listImprovementRecords(cwd = process.cwd()) {
  const dir = improvementsDir(cwd);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_err) {
    return [];
  }
  return names
    .filter((name) => FILE_RE.test(name))
    .sort()
    .map((name) => {
      const full = path.join(dir, name);
      const id = FILE_RE.exec(name)[1];
      const { data, body } = parseFrontmatter(fs.readFileSync(full, 'utf-8').replace(/^\uFEFF/, ''));
      return { id, file: name, path: full, data, sections: parseSections(body), parsed: data['改善ID'] === id };
    });
}

function formatId(date) {
  const p = (n) => String(n).padStart(2, '0');
  const ymd = `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}`;
  const hms = `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
  return `IMP-${ymd}-${hms}`;
}

/** 作成した時刻（UTC）から改善ID を作る。同じ秒の ID が手元にあれば、空くまで1秒ずつ進める。 */
function nextImprovementId(records, now) {
  const used = new Set(records.map((r) => r.id));
  let time = now.getTime();
  while (used.has(formatId(new Date(time)))) time += 1000;
  return formatId(new Date(time));
}

/**
 * 入力を整えて検査する。戻り値: `{ ok, errors, record }`。
 * 検査するのは形（必須・値の集合）と、採否の規則のうち機械で確かめられるもの:
 *   - 根拠の段階がレベル0（観測なし）の編集は、採用・一部採用にできない
 *   - 前輪（組み方）の変更は、見送り以外は人の事前承認の記載が要る
 *   - 取り消しは採用・一部採用の記録を、仮採用の確定・取りやめ（採用・一部採用・見送り）は仮採用の記録を指す
 * 入力に知らない項目名があれば止める。
 * `existing` は listImprovementRecords の戻り値（関連する改善ID の確認に使う）。
 */
function validateRecord(input, existing) {
  const src = input || {};
  const errors = [];
  const unknownKeys = Object.keys(src).filter((key) => !INPUT_KEYS.includes(key));
  if (unknownKeys.length) {
    errors.push(`知らない項目です: ${unknownKeys.join('、')}（使える項目: ${INPUT_KEYS.join(' ')}）`);
  }
  const record = {
    title: oneLine(src.title),
    wheel: oneLine(src.wheel),
    component: oneLine(src.component),
    verdict: oneLine(src.verdict),
    evidenceLevel: parseEvidenceLevel(src.evidenceLevel),
    environment: oneLine(src.environment),
    approval: oneLine(src.approval),
    related: oneLine(src.related),
    recordedBy: oneLine(src.recordedBy),
    recordedAt: oneLine(src.recordedAt),
    slug: oneLine(src.slug),
  };
  for (const [key] of BODY_SECTIONS) record[key] = multiLine(src[key]);

  for (const [key, label] of LINE_FIELDS) {
    if (!record[key]) errors.push(`${key}（${label}）が空です`);
  }
  for (const [key, label] of BODY_SECTIONS) {
    if (!record[key]) {
      errors.push(`${key}（${label}）が空です。該当が無い時も「なし」「実行していない」等と理由を書いてください`);
    } else if (/^#{1,2}\s/m.test(record[key])) {
      errors.push(`${key}（${label}）に見出しの行（# または ## で始まる行）は書けません`);
    }
  }

  if (record.wheel && !WHEELS.includes(record.wheel)) {
    errors.push(`wheel（輪）は ${WHEELS.join('|')} のいずれかです（受け取った値: ${record.wheel}）`);
  }
  if (record.verdict && !VERDICTS.includes(record.verdict)) {
    errors.push(`verdict（判定）は ${VERDICTS.join('|')} のいずれかです（受け取った値: ${record.verdict}）`);
  }
  if (record.evidenceLevel === null) {
    errors.push('evidenceLevel（根拠の段階）は 0〜3 のいずれかです');
  }
  if (record.recordedAt && Number.isNaN(parseTime(record.recordedAt))) {
    errors.push(
      `recordedAt（記録日時）を日時として読めません（受け取った値: ${record.recordedAt}。例: 2026-12-01T10:00:00+09:00）`
    );
  }

  if (ADOPTING_VERDICTS.includes(record.verdict) && record.evidenceLevel === 0) {
    errors.push(
      '根拠の段階がレベル0（観測なし）の編集は採用にできません。実行し直して比べるか、仮採用にして次回の実作業で確かめてください'
    );
  }

  if (record.wheel === '後輪' && !record.approval) record.approval = APPROVAL_AFTER;
  if (record.wheel === '前輪' && record.verdict && record.verdict !== '見送り' && !record.approval.startsWith(APPROVAL_BEFORE_PREFIX)) {
    errors.push(
      `前輪（組み方）の変更は人の事前承認が要ります。approval（承認）を「${APPROVAL_BEFORE_PREFIX}: 誰が・どこで（PR 等）」の形で書いてください`
    );
  }

  let target = null;
  if (record.related) {
    if (!ID_RE.test(record.related)) {
      errors.push(`related（関連する改善ID）は IMP-20261201-093000 の形です（受け取った値: ${record.related}）`);
    } else {
      target = (existing || []).find((e) => e.id === record.related) || null;
      if (!target) errors.push(`related（関連する改善ID）の ${record.related} が見つかりません`);
    }
  }
  const targetVerdict = target ? target.data['判定'] || '読めない' : '';
  if (record.verdict === '取り消し') {
    if (!record.related) {
      errors.push('取り消しの記録には、取り消す元の記録を related（関連する改善ID）で指定してください');
    } else if (target && !ADOPTING_VERDICTS.includes(targetVerdict)) {
      errors.push(
        `取り消せるのは ${ADOPTING_VERDICTS.join('・')} の記録だけです（${record.related} の判定: ${targetVerdict}）。` +
          '仮採用を取りやめる時は、見送りの記録の related で元の仮採用を指してください'
      );
    }
  } else if (record.verdict === '仮採用') {
    if (record.related) errors.push('仮採用の記録に related（関連する改善ID）は付けられません（related は、仮採用の確定・取りやめと、取り消しに使う）');
  } else if (CLOSING_VERDICTS.includes(record.verdict) && target && targetVerdict !== '仮採用') {
    errors.push(
      `${record.verdict}の記録の related は、確定する・取りやめる元の仮採用の記録を指します（${record.related} の判定: ${targetVerdict}）`
    );
  }

  return { ok: errors.length === 0, errors, record };
}

/** 同じ内容の記録か（改善ID・記録日時・記録者は比べない）。同じ入力の再実行で件数を増やさないために使う。 */
function sameRecord(existing, record) {
  const d = existing.data;
  if ((d['題名'] || '') !== record.title) return false;
  if ((d['輪'] || '') !== record.wheel) return false;
  if ((d['対象の部品'] || '') !== record.component) return false;
  if ((d['根拠の段階'] || '') !== evidenceLabel(record.evidenceLevel)) return false;
  if ((d[ENVIRONMENT_KEY] || '') !== record.environment) return false;
  if ((d['判定'] || '') !== record.verdict) return false;
  if ((d['承認'] || '') !== record.approval) return false;
  if ((d['関連する改善ID'] || '') !== record.related) return false;
  return BODY_SECTIONS.every(([key, heading]) => (existing.sections[heading] || '') === record[key]);
}

function renderRecord(id, record, recordedAt) {
  const fm = {
    改善ID: id,
    題名: record.title,
    記録日時: recordedAt,
    輪: record.wheel,
    対象の部品: record.component,
    根拠の段階: evidenceLabel(record.evidenceLevel),
    [ENVIRONMENT_KEY]: record.environment,
    判定: record.verdict,
    承認: record.approval,
    関連する改善ID: record.related,
    記録者: record.recordedBy,
  };
  const body = [`# ${id}: ${record.title}`, ''];
  for (const [key, heading] of BODY_SECTIONS) body.push(`## ${heading}`, '', record[key], '');
  return stringifyFrontmatter(fm, body.join('\n'));
}

/**
 * 改善記録を1件作る。戻り値の `status`:
 *   - `invalid`: 検査に通らない（`errors` に理由。何も書かない）
 *   - `duplicate`: 同じ内容の記録が既にある（その `id` を返す。何も書かない）
 *   - `dry-run`: 書かずに、書くはずの `id`・`file`・`content` を返す
 *   - `created`: 新しいファイルを作った
 */
function createImprovementRecord(cwd, input, { dryRun = false, now = new Date() } = {}) {
  if (!fs.existsSync(govDir(cwd))) {
    return {
      status: 'invalid',
      errors: [
        '案件のルートではありません（docs/00_プロジェクト管理・ガバナンス が無い）。案件のルートで実行するか、--cwd=<案件のルート> を付けてください',
      ],
    };
  }
  const existing = listImprovementRecords(cwd);
  const { ok, errors, record } = validateRecord(input, existing);
  if (!ok) return { status: 'invalid', errors };

  const rel = (p) => path.relative(cwd, p).replace(/\\/g, '/');
  // 取り消された記録と同じ内容は、もう一度起票できる（入れ直しは新しい出来事なので）。
  const cancelled = new Set(existing.filter((e) => e.data['判定'] === '取り消し').map((e) => e.data['関連する改善ID']));
  const duplicate = existing.find((e) => !cancelled.has(e.id) && sameRecord(e, record));
  if (duplicate) return { status: 'duplicate', id: duplicate.id, file: rel(duplicate.path) };
  if (record.verdict === '取り消し' && cancelled.has(record.related)) {
    return { status: 'invalid', errors: [`${record.related} は既に取り消されています`] };
  }
  if (CLOSING_VERDICTS.includes(record.verdict) && record.related) {
    const closed = existing.find((e) => CLOSING_VERDICTS.includes(e.data['判定']) && e.data['関連する改善ID'] === record.related);
    if (closed) {
      return { status: 'invalid', errors: [`${record.related} には既に確定・取りやめの記録があります（${closed.id}）`] };
    }
  }

  const id = nextImprovementId(existing, now);
  const slug = slugify(record.slug || record.title);
  const filePath = path.join(improvementsDir(cwd), `${id}${slug ? `_${slug}` : ''}.md`);
  const recordedAt = new Date(record.recordedAt ? parseTime(record.recordedAt) : now.getTime()).toISOString();
  const content = renderRecord(id, record, recordedAt);
  if (dryRun) return { status: 'dry-run', id, file: rel(filePath), content };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // wx: 同名のファイルがあれば失敗させる（既存の記録を上書きしない）。
  fs.writeFileSync(filePath, content, { encoding: 'utf-8', flag: 'wx' });
  return { status: 'created', id, file: rel(filePath) };
}

module.exports = {
  IMPROVEMENTS_DIR_NAME,
  ID_RE,
  FILE_RE,
  INPUT_KEYS,
  WHEELS,
  VERDICTS,
  ADOPTING_VERDICTS,
  CLOSING_VERDICTS,
  EVIDENCE_LEVELS,
  APPROVAL_AFTER,
  APPROVAL_BEFORE_PREFIX,
  ENVIRONMENT_KEY,
  BODY_SECTIONS,
  improvementsDir,
  evidenceLabel,
  parseEvidenceLevel,
  parseSections,
  listImprovementRecords,
  nextImprovementId,
  validateRecord,
  createImprovementRecord,
};
