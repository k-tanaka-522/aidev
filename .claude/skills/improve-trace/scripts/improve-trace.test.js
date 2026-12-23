#!/usr/bin/env node
'use strict';

/**
 * improve-trace.test.js — improve-trace.js と common.js を、使い捨ての案件フォルダで確かめる。
 *
 * 使い方: node .claude/skills/improve-trace/scripts/improve-trace.test.js
 *
 * 確かめること:
 *   1. 記録が無い・読めない項目を 0 と書かない（何も無いフォルダ、空のファイル、文字コード違い、形の違う記録）
 *   2. 空の台帳は「記録なし」ではなく 0 件になる
 *   3. 本物の書き込み関数（.claude/lib の台帳・ゲート判定、improvement-records.js）が書いた記録を正しく数える
 *   4. 一部を数えられない台帳（表から外れた行・列のずれ・衝突の印・定義に無い語）を、黙って数えない
 *   5. 期間の絞り込みと、日時として読めない記録の扱い（「12/1」のような文字列を日付と読まない）
 *   6. 読み取り専用であること（実行の前後でフォルダの中身が変わらない。何も無いフォルダにも何も作らない）
 *   7. 引数の誤り（知らない引数・読めない日付）で止まること
 *
 * 本物のリポジトリは読むだけ（台帳の見出しを写す。最後に、落ちずに数えられることだけ確かめる）。
 * 使い捨てのフォルダは OS の一時フォルダに作り、最後に消す。
 *
 * 【契約】
 * 未設定。improve-trace の試験で、どの Gate の分母・分子にも関わらない。判定（app-architect の所管）は
 * まだ受けていない。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const { collect, renderSummary, commitType, UNOBSERVED } = require('./improve-trace');
const { UsageError, parseTime } = require('./common');
const { createImprovementRecord, improvementsDir } = require('./improvement-records');
const gateRecords = require('../../../lib/gate-records');
const { judgeZoneGate } = require('../../../lib/zone-gate');
const { appendRow, readTable } = require('../../../lib/markdown-table');
const paths = require('../../../lib/ledger-paths');
const issueLedger = require('../../../lib/issue-ledger');
const crLedger = require('../../../lib/cr-ledger');
const { createDecisionFile } = require('../../../lib/decisions');
const { addWarning, writeWarnings, warningsPath } = require('../../../lib/warnings-store');
const { ticketsDir } = require('../../../lib/ticket-store');
const ticketRetry = require('../../../lib/ticket-retry');
const zone3Hotfix = require('../../../lib/zone3-hotfix');
const { writeZoneState, defaultZoneState } = require('../../../lib/zone-state');

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const SCRIPT = path.join(__dirname, 'improve-trace.js');
const EVENT_KEYS = ['gates', 'issues', 'changeRequests', 'decisions', 'decisionWarnings', 'syncPoints', 'improvements', 'git'];
const STATE_KEYS = ['risks', 'tickets', 'ticketRetry', 'zone3Hotfix', 'gateRetry', 'zone'];

function git(cwd, args, env) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, env || {}),
  }).trim();
}

function commit(cwd, subject, date, change) {
  if (change) change();
  else fs.appendFileSync(path.join(cwd, 'work.txt'), `${subject}\n`);
  git(cwd, ['add', 'work.txt']);
  git(cwd, ['commit', '-q', '-m', subject], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

/** フォルダの中身（.git を除く）の、パス→内容のハッシュ。フォルダだけの増減も分かるよう、フォルダも載せる。 */
function treeHash(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && e.name === '.git') continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      if (e.isDirectory()) {
        out[rel] = 'dir';
        walk(full);
      } else {
        out[rel] = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root);
  return out;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT].concat(args), { encoding: 'utf-8' });
}

function rewrite(file, re, to) {
  const before = fs.readFileSync(file, 'utf-8');
  const after = before.replace(re, to);
  assert.notStrictEqual(after, before, `書き換える所が見つからない: ${re}`);
  fs.writeFileSync(file, after, 'utf-8');
}

/** 本物の台帳の見出しだけを写した、行の無い台帳を作る（本物に行があっても写さない）。 */
function emptyLedgerLike(realPath, toPath, title) {
  const header = readTable(realPath).header;
  assert.ok(header && header.length, `本物の台帳の見出しを読めない: ${realPath}`);
  fs.writeFileSync(toPath, [`# ${title}`, '', `| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ''].join('\n'), 'utf-8');
  return header;
}

function improvement(over) {
  return Object.assign(
    {
      title: '改善',
      wheel: '後輪',
      component: '.claude/skills/review-dispatch/SKILL.md',
      trigger: '同じ指摘の再発',
      hypothesis: '手順の不足',
      prediction: '再発しなくなる',
      change: '手順を足した',
      verification: '同じ工程を実行し直して比べた',
      refutation: 'なし',
      evidence: 'ISS-0001',
      evidenceLevel: 3,
      verdict: '採用',
    },
    over
  );
}

/** 全部の種類の記録を持つ案件フォルダを作る。書き込みは、できるだけ本物の書き込み関数を通す。 */
function buildProject(root) {
  const gov = paths.govDir(root);
  fs.mkdirSync(gov, { recursive: true });

  // ゲート記録: GZ0 は古い形（表）に今の形が足された混在、GZ2 は今の形、GZ3 は無い。
  // 今の形は gate-check が使うのと同じ関数（appendGateRecord）で書く。
  fs.writeFileSync(
    gateRecords.gateRecordPath('GZ0', root),
    ['# GZ0-99 ゲート記録', '', '| 日時 | 判定 | 差し戻し回数 | 備考 |', '|---|---|---|---|', '| 2026-09-01T00:00:00.000Z | GO | 0 | 旧形式 |', ''].join('\n'),
    'utf-8'
  );
  const gate = (name, judgement, judgedAt, extra) => gateRecords.appendGateRecord(name, Object.assign({ judgement, judgedAt }, extra || {}), root);
  gate('GZ0', 'NG', '2026-09-02T00:00:00.000Z', { retryCount: 1, note: '決定ログの不足' });
  gate('GZ2', 'NG', '2026-09-11T07:00:00.000Z', { retryCount: 1, denominator: 4, numerator: 2, note: '試験の不足' });
  gate('GZ2', 'NG', '2026-10-05T07:00:00.000Z', { retryCount: 2, denominator: 4, numerator: 3, note: '試験の不足' });
  gate('GZ2', 'HOLD', '2026-11-02T07:00:00.000Z', { retryCount: 4, denominator: 4, numerator: 3, note: '06番の生成が未完了' });
  gate('GZ2', 'RESET', '2026-11-03T07:00:00.000Z', { retryCount: 0, decisionRef: 'DL-0003' });
  gate('GZ2', 'GO', '2026-12-10T07:00:00.000Z', { retryCount: 0, denominator: 4, numerator: 4 });

  // 課題管理表（00-13）: 列は本物の定義（issue-ledger.js）を使い、日時を決めるため行は直接足す。
  const issue = (id, kind, by, content, at, status) =>
    appendRow(paths.ledger0013Path(root), issueLedger.HEADER, [id, kind, by, content, '(なし)', at, status, ''], { title: '00-13 課題管理表' });
  issue('ISS-0001', 'レビュー指摘', 'qa', '対象版が一致しない', '2026-10-01T00:00:00.000Z', '解消済み');
  issue('ISS-0002', 'リンク切れ', 'doc-link-check', 'docs/a.md: リンク先が無い', '2026-11-01T00:00:00.000Z', '未対応');
  issue('ISS-0003', 'その他', 'pmo', '先送りした指摘', '2026-11-15T00:00:00.000Z', 'リスク管理台帳(00-12)へdefer登録済み（参照RISK-0001）');
  issue('ISS-0004', 'レビュー指摘', 'qa', '対象版が一致しない', '2026-12-05T00:00:00.000Z', '未対応'); // ISS-0001 と同じ文言
  issue('ISS-0005', 'その他', 'pmo', '日付の書き方が違う行', '12/1', '対応中');
  issue('ISS-0006', 'その他', 'pmo', '状態の語が違う行', '2026-11-20T00:00:00.000Z', '済');
  // 末尾に、自分の見出しを持つ別の表（pmo のマイルストーン表）。台帳の行として数えない。
  fs.appendFileSync(paths.ledger0013Path(root), ['', '## マイルストーン', '', '| 段階 | 課題ID | 状態 |', '|---|---|---|', '| M1 | ISS-0002 | 未対応 |', ''].join('\n'));

  // リスク管理台帳（00-12）: 件数だけ数える。
  appendRow(paths.ledger0012Path(root), ['リスクID', '内容', '状態'], ['RISK-0001', '先送りした指摘', '監視中'], { title: '00-12 リスク管理台帳' });
  appendRow(paths.ledger0012Path(root), ['リスクID', '内容', '状態'], ['RISK-0002', '外部の変化', '監視中']);

  // 変更管理台帳（00-14）: 1件目は本物の関数で起票（未承認・未反映になる）、残りは承認状態を決めて直接足す。
  crLedger.registerCr(root, { origin: crLedger.ORIGIN.OTHER, kind: '', targetIdOrSection: 'F-001', content: '表示項目の追加', filingAgent: 'app-architect', relatedTicket: '' });
  rewrite(paths.ledger0014Path(root), /(\| CR-0001 \| )[^|]+( \|)/, '$12026-09-20T00:00:00.000Z$2');
  const cr = (id, at, approval, reflection) =>
    appendRow(paths.ledger0014Path(root), crLedger.HEADER, [id, at, crLedger.ORIGIN.GATE_NG_RETURN, '', 'F-002', '条件の見直し', 'qa', approval, '', reflection, '', '']);
  cr('CR-0002', '2026-10-10T00:00:00.000Z', crLedger.APPROVAL.APPROVED, crLedger.REFLECTION.REFLECTED);
  cr('CR-0003', '2026-11-20T00:00:00.000Z', crLedger.APPROVAL.REJECTED, crLedger.REFLECTION.NOT_REFLECTED);

  // 同期点記録台帳（00-05）: 本物の雛形の見出し（文言ごと）を写して行を足す。
  const syncHeader = emptyLedgerLike(paths.ledger0005Path(REPO), paths.ledger0005Path(root), '00-05 同期点記録台帳');
  const sync = (at, kind, override) => appendRow(paths.ledger0005Path(root), syncHeader, [at, kind, 'designer/app-architect', '画面遷移', 'HB-0001', override, '']);
  sync('2026-10-02T00:00:00.000Z', 'A⇔B', 'false');
  sync('2026-11-05T00:00:00.000Z', 'A⇔B', 'true');
  sync('2026-12-01T00:00:00.000Z', 'B⇔C', 'false');

  // 決定ログ: 本物の関数で3件作り、日時を決め、1件を「覆った」にする。DL-0000（進め方の選択の写し）も置く。
  const decision = (title, at) => {
    const d = createDecisionFile(root, { category: '事業背景', title, content: title, irreversibility: '中' });
    rewrite(path.join(root, d.file), /^決定日時: .*$/m, `決定日時: ${at}`);
    return d;
  };
  const d1 = decision('first', '2026-10-10T00:00:00.000Z');
  decision('second', '2026-11-10T00:00:00.000Z');
  decision('third', '2026-09-15T00:00:00.000Z');
  rewrite(path.join(root, d1.file), /^状態: .*$/m, '状態: 覆った');
  fs.writeFileSync(path.join(paths.decisionsDir(root), 'DL-0000_process-option.md'), '---\n決定ID: DL-0000\n状態: 確定\n決定日時: 2026-09-01T00:00:00.000Z\n---\n# DL-0000\n', 'utf-8');

  // 記録フォルダ（.claude-state）: どれも本物の関数で書く。
  const warnings = { warnings: [] };
  addWarning(warnings, { type: 'task-boundary', path_or_task: 'task-1' }).detected_at = '2026-10-20T00:00:00.000Z';
  Object.assign(addWarning(warnings, { type: 'decision-log', path_or_task: 'src/a.ts' }), { detected_at: '2026-11-25T00:00:00.000Z', resolved: true });
  addWarning(warnings, { type: 'decision-log', path_or_task: 'src/b.ts' }).detected_at = '2026-12-08T00:00:00.000Z';
  writeWarnings(warnings, root);
  fs.mkdirSync(ticketsDir(root), { recursive: true });
  fs.writeFileSync(path.join(ticketsDir(root), 'TICKET-0001.json'), '{"id":"TICKET-0001"}\n');
  fs.writeFileSync(path.join(ticketsDir(root), 'TICKET-0002.json'), '{"id":"TICKET-0002"}\n');
  ticketRetry.recordReturn('TICKET-0001', root);
  ticketRetry.recordReturn('TICKET-0001', root);
  zone3Hotfix.recordReturn(zone3Hotfix.openHotfix(root), root);
  const retry = gateRecords.readRetryState(root);
  gateRecords.recordReturnThroughGate(retry, 'GZ2'); // ゾーンの後退で増える分に当たる
  gateRecords.writeRetryState(retry, root);
  writeZoneState(Object.assign(defaultZoneState(), { zone: 1 }), root);

  // 改善記録: 本物の関数で9件。
  //   採用（後で取り消される）・見送り・前輪の一部採用・取り消し
  //   仮採用3件（結果待ち／見送りで取りやめ／採用で確定）と、その取りやめ・確定の記録
  const imp = (over, at) => {
    const r = createImprovementRecord(root, improvement(Object.assign({ recordedAt: at }, over)), { now: new Date(at) });
    assert.strictEqual(r.status, 'created', JSON.stringify(r));
    return r.id;
  };
  const adoptedId = imp({ title: '版の照合' }, '2026-10-15T00:00:00.000Z');
  imp({ title: '完了条件の明記', verdict: '見送り', evidenceLevel: 0, verification: '実行していない' }, '2026-11-10T00:00:00.000Z');
  imp({ title: 'デプロイ前の確認', verdict: '仮採用', evidenceLevel: 0 }, '2026-11-12T00:00:00.000Z');
  const droppedId = imp({ title: '通知の文面', verdict: '仮採用', evidenceLevel: 0 }, '2026-11-13T00:00:00.000Z');
  const confirmedId = imp({ title: '移行の手順', verdict: '仮採用', evidenceLevel: 0 }, '2026-11-14T00:00:00.000Z');
  imp(
    { title: 'ゲートの条件', wheel: '前輪', verdict: '一部採用', evidenceLevel: 2, approval: '事前承認: 持ち主、PR #1', environment: 'claude-sonnet-5-6（effort は既定）' },
    '2026-12-02T00:00:00.000Z'
  );
  imp({ title: '版の照合の取り消し', verdict: '取り消し', related: adoptedId }, '2026-12-12T00:00:00.000Z');
  imp({ title: '通知の文面（取りやめ）', verdict: '見送り', evidenceLevel: 1, related: droppedId }, '2026-12-13T00:00:00.000Z');
  imp({ title: '移行の手順（確定）', verdict: '採用', evidenceLevel: 1, related: confirmedId }, '2026-12-14T00:00:00.000Z');

  // コミット履歴: 題名の型と日付を決めて6件と、差し引きゼロの枝（2件）を取り込むマージ。
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  commit(root, '初回の取り込み', '2026-09-10T10:00:00+09:00');
  commit(root, 'feat: 画面を足す', '2026-09-10T15:00:00+09:00');
  commit(root, 'fix: 版の照合を直す', '2026-10-06T10:00:00+09:00');
  const base = fs.readFileSync(path.join(root, 'work.txt'), 'utf-8');
  git(root, ['checkout', '-q', '-b', 'side']);
  commit(root, 'fix: 一時しのぎを入れる', '2026-11-20T10:00:00+09:00');
  commit(root, 'chore: 一時しのぎを外す', '2026-11-20T11:00:00+09:00', () => fs.writeFileSync(path.join(root, 'work.txt'), base));
  git(root, ['checkout', '-q', 'main']);
  git(root, ['merge', '-q', '--no-ff', '-m', 'Merge branch side', 'side'], { GIT_AUTHOR_DATE: '2026-11-21T10:00:00+09:00', GIT_COMMITTER_DATE: '2026-11-21T10:00:00+09:00' });
  commit(root, 'fix(review): 指摘の再発を直す', '2026-11-06T10:00:00+09:00');
  commit(root, 'Revert "feat: 画面を足す"', '2026-11-06T11:00:00+09:00');
  commit(root, 'docs: 手順を足す', '2026-12-11T00:30:00+09:00');
}

function main() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-trace-test-')));
  // 一時フォルダの上位に別のリポジトリがあっても、その履歴を拾わないようにする。
  process.env.GIT_CEILING_DIRECTORIES = tmp;
  const dirs = {};
  for (const name of ['empty', 'skeleton', 'project', 'unreadable', 'messy', 'realgate', 'v3']) {
    dirs[name] = path.join(tmp, name);
    fs.mkdirSync(dirs[name], { recursive: true });
  }
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, err: e.message });
    }
  };

  try {
    check('日時: 決まった形だけを読む（「12/1」「HB-0001」を日付と読まない）。時差が無ければ PC の地方時', () => {
      assert.strictEqual(parseTime('2026-09-11T07:19:09.536Z'), Date.UTC(2026, 8, 11, 7, 19, 9, 536));
      assert.strictEqual(parseTime('2026-12-11T00:30:00+09:00'), Date.UTC(2026, 11, 10, 15, 30, 0));
      assert.strictEqual(parseTime('2026-12-11 00:30 -0500'), Date.UTC(2026, 11, 11, 5, 30, 0));
      assert.strictEqual(parseTime('2026-12-01'), new Date(2026, 11, 1).getTime());
      assert.strictEqual(parseTime('2026/12/01'), new Date(2026, 11, 1).getTime());
      assert.strictEqual(parseTime(' 2026/12/1 10:30 '), new Date(2026, 11, 1, 10, 30).getTime());
      for (const bad of ['12/1', 'HB-0001', '1', '不明', '', undefined, null, '2026-02-31', '2026-13-01', '2026-12-01T25:00', '2026-12', 'きのう']) {
        assert.ok(Number.isNaN(parseTime(bad)), `日時として読んでしまう: ${bad}`);
      }
    });

    check('何も無いフォルダ: 全部の項目が「記録なし」で、0 と書かず、何も作らない', () => {
      const s = collect(dirs.empty);
      for (const key of EVENT_KEYS.concat(STATE_KEYS)) {
        assert.strictEqual(s[key].observed, false, key);
        assert.ok(s[key].reason, `${key} に理由が無い`);
        assert.strictEqual(s[key].total, undefined, `${key} が件数を出している`);
        assert.strictEqual(s[key].state, undefined, `${key} が状態を出している`);
      }
      assert.strictEqual(s.gates.failed, undefined);
      assert.deepStrictEqual(s.layout, { governance: false, stateDir: false, v3Workspace: false });
      const text = renderSummary(s);
      assert.ok(!/ 0 (件|回)/.test(text), `要約に 0 件・0 回がある:\n${text}`);
      assert.strictEqual((text.match(/記録なし（/g) || []).length, EVENT_KEYS.length + STATE_KEYS.length, text);
      assert.ok(text.includes('台帳フォルダ（docs/00_プロジェクト管理・ガバナンス）が無い'));
      assert.ok(text.includes('.claude-state が無い'));
      for (const args of [[], ['--json'], ['--since=2026-01-01']]) assert.strictEqual(runCli(args.concat([`--cwd=${dirs.empty}`])).status, 0);
      assert.deepStrictEqual(fs.readdirSync(dirs.empty), [], '何も無いフォルダに何か作っている');
    });

    check('空の台帳: 「記録なし」ではなく 0 件になる', () => {
      const gov = paths.govDir(dirs.skeleton);
      fs.mkdirSync(path.join(gov, 'decisions'), { recursive: true });
      fs.mkdirSync(improvementsDir(dirs.skeleton), { recursive: true });
      emptyLedgerLike(paths.ledger0005Path(REPO), paths.ledger0005Path(dirs.skeleton), '00-05 同期点記録台帳');
      emptyLedgerLike(paths.ledger0013Path(REPO), paths.ledger0013Path(dirs.skeleton), '00-13 課題管理表');
      writeWarnings({ warnings: [] }, dirs.skeleton);
      const s = collect(dirs.skeleton);
      for (const key of ['issues', 'decisions', 'syncPoints', 'improvements', 'decisionWarnings']) {
        assert.strictEqual(s[key].observed, true, key);
        assert.strictEqual(s[key].total, 0, key);
        assert.deepStrictEqual(s[key].warnings, [], key);
      }
      assert.strictEqual(s.improvements.adoptionRate, null);
      assert.deepStrictEqual(s.improvements.state, { adoptedCancelled: 0, cancellationRate: null, provisional: { total: 0, confirmed: 0, dropped: 0, pending: 0 } });
      assert.strictEqual(s.changeRequests.observed, false);
      const text = renderSummary(s);
      assert.ok(text.includes('課題の起票: 0 件'), text);
      assert.ok(text.includes('決定ログ: 0 件'), text);
      assert.ok(text.includes('採否の決まった記録なし'), text);
    });

    buildProject(dirs.project);
    const full = collect(dirs.project, { now: new Date('2026-12-22T00:00:00.000Z') });

    check('ゲート: HOLD も不合格に数え、解除・同じ理由の繰り返し・混在した形を読む', () => {
      const g = full.gates;
      assert.strictEqual(g.observed, true);
      assert.deepStrictEqual(
        { failed: g.failed, holds: g.holds, passed: g.passed, resets: g.resets, unknown: g.unknown, repeatedFailures: g.repeatedFailures },
        { failed: 4, holds: 1, passed: 2, resets: 1, unknown: 0, repeatedFailures: 1 }
      );
      assert.strictEqual(g.byGate.GZ0.format, 'mixed');
      assert.deepStrictEqual(g.byGate.GZ0.byResult, { GO: 1, NG: 1 });
      assert.strictEqual(g.byGate.GZ2.format, 'block');
      assert.deepStrictEqual(g.byGate.GZ2.byResult, { NG: 2, HOLD: 1, RESET: 1, GO: 1 });
      assert.strictEqual(g.byGate.GZ2.failed, 3);
      assert.deepStrictEqual(g.byGate.GZ2.latest, { at: '2026-12-10T07:00:00.000Z', result: 'GO', retryCount: 0, denominator: 4, numerator: 4 });
      assert.strictEqual(g.byGate.GZ3.observed, false);
      assert.deepStrictEqual(g.warnings, []);
    });

    check('課題: 起票の件数・同じ文言の再起票と、今の状態（定義に無い語は決めつけない）を分けて出す', () => {
      const i = full.issues;
      assert.strictEqual(i.total, 6);
      assert.strictEqual(i.reRegistered, 1);
      assert.deepStrictEqual(i.byKind, { レビュー指摘: 2, リンク切れ: 1, その他: 3 });
      assert.deepStrictEqual(i.state, {
        open: 3,
        resolved: 1,
        deferred: 1,
        other: 1,
        byStatus: { 解消済み: 1, 未対応: 2, defer登録済み: 1, 対応中: 1, 済: 1 },
      });
      assert.strictEqual(i.warnings.length, 1, i.warnings.join(' / '));
      assert.ok(i.warnings[0].includes('定義に無い対応状況の語がある: 済 1'), i.warnings[0]);
      assert.strictEqual(i.undated, 0);
    });

    check('変更要求・同期点・リスク: 本物の関数・見出しで書いた台帳を数える', () => {
      assert.strictEqual(full.changeRequests.total, 3);
      assert.deepStrictEqual(full.changeRequests.byOrigin, { その他: 1, ゲートNG差し戻し: 2 });
      assert.deepStrictEqual(full.changeRequests.state, { byApproval: { 未承認: 1, 承認: 1, 却下: 1 }, byReflection: { 未反映: 2, 反映済み: 1 } });
      assert.deepStrictEqual(full.changeRequests.warnings, []);
      assert.strictEqual(full.syncPoints.total, 3);
      assert.strictEqual(full.syncPoints.overrides, 1);
      assert.deepStrictEqual(full.syncPoints.byKind, { 'A⇔B': 2, 'B⇔C': 1 });
      assert.deepStrictEqual(full.syncPoints.warnings, []);
      assert.deepStrictEqual(full.risks.state, { total: 2 });
    });

    check('決定ログ（DL-0000 は除く）・警告・記録フォルダの状態を数える', () => {
      assert.strictEqual(full.decisions.total, 3);
      assert.deepStrictEqual(full.decisions.state, { overturned: 1, byStatus: { 覆った: 1, 確定: 2 } });
      assert.strictEqual(full.decisionWarnings.total, 3);
      assert.deepStrictEqual(full.decisionWarnings.byType, { 'task-boundary': 1, 'decision-log': 2 });
      assert.deepStrictEqual(full.decisionWarnings.state, { unresolved: 2 });
      assert.deepStrictEqual(full.tickets.state, { total: 2 });
      assert.deepStrictEqual(full.ticketRetry.state, { total: 1, returned: 1, returns: 2, holds: 0 });
      assert.deepStrictEqual(full.zone3Hotfix.state, { total: 1, returned: 1, returns: 1, holds: 0 });
      assert.deepStrictEqual(full.gateRetry.state.byGate, {
        GZ0: { retryCount: 0, hold: false },
        GZ2: { retryCount: 1, hold: false },
        GZ3: { retryCount: 0, hold: false },
      });
      assert.deepStrictEqual(full.zone.state, { zone: 1 });
      assert.deepStrictEqual(full.layout, { governance: true, stateDir: true, v3Workspace: false });
    });

    check('改善記録: 採用率は結末の記録で、取り消し率と仮採用の行方は記録どうしの関係で数える', () => {
      const m = full.improvements;
      assert.strictEqual(m.total, 9);
      assert.deepStrictEqual(m.byWheel, { 後輪: 8, 前輪: 1 });
      assert.deepStrictEqual(m.byVerdict, { 採用: 2, 見送り: 2, 仮採用: 3, 一部採用: 1, 取り消し: 1 });
      assert.deepStrictEqual(m.byEvidenceLevel, { レベル3: 2, レベル0: 4, レベル2: 1, レベル1: 2 });
      assert.deepStrictEqual(
        { adopted: m.adopted, decided: m.decided, adoptionRate: m.adoptionRate, cancellations: m.cancellations, priorApprovals: m.priorApprovals },
        { adopted: 3, decided: 5, adoptionRate: 0.6, cancellations: 1, priorApprovals: 1 }
      );
      // 検証した環境の記載は、観測のある記録（レベル1以上）5件のうち、書いた1件だけを数える
      assert.deepStrictEqual(m.environment, { observedRecords: 5, stated: 1 });
      // 取り消し率は、採用・一部採用3件のうち取り消された1件（仮採用の取りやめは入らない。100% を超えない）
      assert.deepStrictEqual(m.state, {
        adoptedCancelled: 1,
        cancellationRate: 0.33,
        provisional: { total: 3, confirmed: 1, dropped: 1, pending: 1 },
      });
      assert.deepStrictEqual(m.warnings, []);
    });

    check('コミット: 取り込んだ枝の中も数え、題名の型・fix の割合・revert・期間・活動日を出す', () => {
      const g = full.git;
      assert.strictEqual(g.observed, true);
      assert.strictEqual(g.branch, 'main');
      assert.strictEqual(g.shallow, false);
      assert.strictEqual(g.total, 8); // 6件＋差し引きゼロの枝の2件。マージそのものは数えない
      assert.deepStrictEqual(g.byType, { docs: 1, revert: 1, fix: 3, chore: 1, feat: 1, other: 1 });
      assert.strictEqual(g.fixes, 3);
      assert.strictEqual(g.fixRatio, 0.38);
      assert.strictEqual(g.reverts, 1);
      assert.strictEqual(g.firstCommitAt, '2026-09-10T10:00:00+09:00');
      assert.strictEqual(g.lastCommitAt, '2026-12-11T00:30:00+09:00');
      assert.strictEqual(g.activeDays, 5);
      assert.deepStrictEqual(g.warnings, []);
      assert.strictEqual(commitType('feat(v3)!: 破壊的な変更'), 'feat');
      assert.strictEqual(commitType('Fix: 大文字'), 'fix');
      assert.strictEqual(commitType('fixes something'), 'other');
    });

    check('期間: since 以上・until 未満で数え、日時として読めない行は undated に出す（黙って落とさない）', () => {
      const s = collect(dirs.project, { since: '2026-11-01T00:00:00Z', until: '2026-12-10T07:00:00.000Z' });
      assert.deepStrictEqual(s.period, { since: '2026-11-01T00:00:00.000Z', until: '2026-12-10T07:00:00.000Z' });
      // ゲート: HOLD と RESET だけ。until ちょうどの GO は入らない
      assert.deepStrictEqual({ failed: s.gates.failed, holds: s.gates.holds, passed: s.gates.passed, resets: s.gates.resets }, { failed: 1, holds: 1, passed: 0, resets: 1 });
      assert.strictEqual(s.gates.repeatedFailures, 0);
      assert.strictEqual(s.gates.byGate.GZ0.failed, 0);
      assert.strictEqual(s.gates.byGate.GZ2.latest.result, 'HOLD');
      // 課題: 11/01・11/15・11/20・12/05。「12/1」と書かれた行は日付と読まず undated
      assert.strictEqual(s.issues.total, 4);
      assert.strictEqual(s.issues.undated, 1);
      assert.strictEqual(s.issues.reRegistered, 1); // 元の起票が期間の外でも数える
      assert.strictEqual(s.issues.state.open, 2);
      assert.strictEqual(s.changeRequests.total, 1);
      assert.deepStrictEqual(s.changeRequests.state.byApproval, { 却下: 1 });
      assert.strictEqual(s.syncPoints.total, 2);
      assert.strictEqual(s.syncPoints.overrides, 1);
      assert.strictEqual(s.decisions.total, 1);
      assert.deepStrictEqual(s.decisions.state, { overturned: 0, byStatus: { 確定: 1 } });
      assert.strictEqual(s.decisionWarnings.total, 2);
      assert.strictEqual(s.decisionWarnings.state.unresolved, 1);
      // 改善記録: 11/10 の見送り、仮採用3件、12/02 の一部採用。取り消し（12/12）は期間の外
      assert.strictEqual(s.improvements.total, 5);
      assert.strictEqual(s.improvements.adoptionRate, 0.5);
      assert.strictEqual(s.improvements.cancellations, 0);
      // 仮採用の行方は、期間の外で足された確定・取りやめの記録も引いた「今の状態」
      assert.deepStrictEqual(s.improvements.state, {
        adoptedCancelled: 0,
        cancellationRate: 0,
        provisional: { total: 3, confirmed: 1, dropped: 1, pending: 1 },
      });
      assert.strictEqual(s.git.total, 4); // 11/06 の2件と、枝の中の2件（11/20）
      assert.strictEqual(s.git.reverts, 1);
      assert.deepStrictEqual(s.risks.state, { total: 2 }); // 今の状態は期間に関係ない
      const text = renderSummary(s);
      assert.ok(text.includes('日時を読めず期間に入れていない 1 件'), text);
      assert.ok(text.includes('期間の中の記録について今の状態を出している'), text);
    });

    check('期間の境: 時差の無い日付は PC の地方時で読む', () => {
      const s = collect(dirs.project, { since: '2026-11-01' });
      assert.strictEqual(s.period.since, new Date(2026, 10, 1).toISOString());
    });

    check('読み取り専用: 要約・JSON・期間つきで実行しても、フォルダの中身が変わらない', () => {
      const before = treeHash(dirs.project);
      const head = git(dirs.project, ['rev-parse', 'HEAD']);
      for (const args of [[], ['--json'], ['--since=2026-11-01', '--until=2026-12-01']]) {
        const r = runCli(args.concat([`--cwd=${dirs.project}`]));
        assert.strictEqual(r.status, 0, r.stderr);
      }
      assert.deepStrictEqual(treeHash(dirs.project), before);
      assert.strictEqual(git(dirs.project, ['rev-parse', 'HEAD']), head);
      assert.strictEqual(git(dirs.project, ['status', '--porcelain', '--', 'work.txt']), '');
    });

    check('コマンド: --json は詳細だけ（PC のパスを含まない）、引数なしは要約を出す', () => {
      const json = runCli(['--json', `--cwd=${dirs.project}`]);
      const parsed = JSON.parse(json.stdout);
      assert.strictEqual(parsed.tool, 'improve-trace');
      assert.strictEqual(parsed.schema, 1);
      assert.strictEqual(parsed.project, 'project');
      assert.strictEqual(parsed.gates.failed, 4);
      assert.strictEqual(parsed.unobserved.length, UNOBSERVED.length);
      const strings = [];
      const walk = (v) => {
        if (typeof v === 'string') strings.push(v);
        else if (v && typeof v === 'object') Object.values(v).forEach(walk);
      };
      walk(parsed);
      assert.ok(strings.length > 20);
      assert.ok(!strings.some((v) => v.includes(tmp) || v.includes(path.basename(tmp))), '出力に PC のフォルダのパスが入っている');
      const summary = runCli([`--cwd=${dirs.project}`]).stdout;
      for (const expected of [
        'ゲートの判定: 不合格 4 回（うち HOLD に達した 1 回）、合格 2 回、HOLD の解除 1 回／同じ理由の不合格の繰り返し 1 回／最新: GZ0 NG／GZ2 GO、分子/分母 4/4',
        '課題の起票: 6 件（種別: その他 3、レビュー指摘 2、リンク切れ 1）／同じ文言の再起票 1 件／注意: 定義に無い対応状況の語がある: 済 1',
        '採用率 60%（3/5）／事前承認の記載 1 件／検証した環境の記載 1/5 件（観測のある記録のうち）',
        '改善記録: 採用 3 件のうち取り消し済み 1 件（取り消し率 33%）／仮採用 3 件のうち確定 1、取りやめ 1、結果待ち 1',
        'コミット: 8 件（fix 3 件 = 38%、revert 1 件）／2026-09-10 〜 2026-12-11、活動日 5 日',
        '課題の対応状況: 未対応・対応中 3、解消済み 1、先送り（defer）1、定義に無い語 1',
        '決定ログの状態: 確定 2、覆った 1（うち覆った 1 件）',
        'ゲートの今の差し戻しカウンタ: GZ0 0、GZ2 1、GZ3 0',
        '- フックによる拒否の回数',
      ]) {
        assert.ok(summary.includes(expected), `要約に無い: ${expected}\n${summary}`);
      }
    });

    check('コマンド: 知らない引数・空白区切り・読めない日付・逆の期間・無いフォルダは、終了コード1で止まる', () => {
      const cases = [
        [['--sinse=2026-11-01'], '知らない引数です: --sinse'],
        [['2026-11-01'], '引数は --名前=値 の形で書いてください'],
        [['--since', '2026-11-01'], '--since には値が要ります'],
        [['--since=きのう'], '--since を日付として読めません'],
        [['--since=12/1'], '--since を日付として読めません'],
        [['--until=1'], '--until を日付として読めません'],
        [['--json=true'], '--json に値は付けられません'],
        [['--since=2026-12-01', '--until=2026-11-01'], '--since は --until より前'],
        [[`--cwd=${path.join(tmp, 'no-such')}`], '--cwd のフォルダがありません'],
      ];
      for (const [args, message] of cases) {
        const r = runCli(args.concat(args.some((a) => a.startsWith('--cwd')) ? [] : [`--cwd=${dirs.project}`]));
        assert.strictEqual(r.status, 1, `${args.join(' ')} が止まらない`);
        assert.ok(r.stderr.includes(message), `${args.join(' ')}: ${r.stderr}`);
        assert.strictEqual(r.stdout, '');
      }
      assert.throws(() => collect(dirs.project, { until: 'x' }), UsageError);
    });

    check('在るのに読めない記録（空・フォルダ・文字コード違い・表が無い・形が違う・壊れた JSON）を 0 件に見せない', () => {
      const root = dirs.unreadable;
      const gov = paths.govDir(root);
      fs.mkdirSync(gov, { recursive: true });
      fs.mkdirSync(path.join(root, '.claude-state', 'tickets'), { recursive: true });
      fs.writeFileSync(paths.ledger0013Path(root), '');
      fs.mkdirSync(paths.ledger0014Path(root));
      fs.writeFileSync(paths.ledger0005Path(root), Buffer.from('\uFEFF| 通過日時 | override |\n|---|---|\n| 2026-10-02T00:00:00.000Z | false |\n', 'utf16le'));
      fs.writeFileSync(paths.ledger0012Path(root), '# 00-12 リスク管理台帳\n\nまだ表を作っていない。\n', 'utf-8');
      fs.writeFileSync(gateRecords.gateRecordPath('GZ0', root), '# GZ0-99 ゲート記録\n\n### GZ0 判定記録 #1\n\n- 判定結果: NG\n', 'utf-8');
      fs.writeFileSync(gateRecords.gateRecordPath('GZ2', root), '');
      fs.writeFileSync(warningsPath(root), '{ これは JSON ではない', 'utf-8');
      fs.writeFileSync(ticketRetry.ticketRetryPath(root), '[]', 'utf-8');
      fs.writeFileSync(zone3Hotfix.zone3HotfixPath(root), '{"tickets":[]}', 'utf-8');
      fs.writeFileSync(gateRecords.retryStatePath(root), '', 'utf-8');
      fs.writeFileSync(path.join(root, '.claude-state', 'current-zone.json'), '{"zone":"1"}', 'utf-8');
      const s = collect(root);
      const reasons = {
        issues: '中身が空',
        changeRequests: '読めない（EISDIR）',
        syncPoints: '文字コードが UTF-8 でない',
        risks: '表が見つからない',
        decisionWarnings: 'JSON として読めない',
        ticketRetry: 'JSON として読めない',
        zone3Hotfix: 'JSON として読めない',
        gateRetry: '中身が空',
        zone: 'JSON として読めない',
      };
      for (const [key, reason] of Object.entries(reasons)) {
        assert.strictEqual(s[key].observed, false, key);
        assert.ok(s[key].reason.includes(reason), `${key}: ${s[key].reason}`);
        assert.strictEqual(s[key].total, undefined, key);
        assert.strictEqual(s[key].state, undefined, key);
      }
      assert.strictEqual(s.gates.observed, false);
      assert.strictEqual(s.gates.failed, undefined);
      assert.ok(s.gates.reason.includes('GZ0: 記録のファイルはあるが数えられない（判定記録を1件も読めない'), s.gates.reason);
      assert.ok(s.gates.reason.includes('GZ2: 記録のファイルはあるが数えられない（中身が空）'), s.gates.reason);
      assert.deepStrictEqual(s.tickets.state, { total: 0 }); // チケットのフォルダは在って空なので、これは本当に 0 件
      const text = renderSummary(s);
      assert.ok(!/(課題|変更要求|同期点|ゲート|リスク)[^\n]* 0 (件|回)/.test(text), text);
      assert.ok(!text.includes(tmp), '要約に PC のフォルダのパスが入っている');
    });

    check('一部を数えられない台帳（空行で途切れた表・列のずれ・衝突の印・見出しの違う判定）を、注意つきで出す', () => {
      const root = dirs.messy;
      fs.mkdirSync(paths.govDir(root), { recursive: true });
      const row = (id, content, at) => `| ${id} | その他 | pmo | ${content} | (なし) | ${at} | 未対応 |  |`;
      fs.writeFileSync(
        paths.ledger0013Path(root),
        [
          '\uFEFF# 00-13 課題管理表',
          '',
          `| ${issueLedger.HEADER.join(' | ')} |`,
          `|${issueLedger.HEADER.map(() => '---').join('|')}|`,
          row('ISS-0001', '普通の行', '2026-10-01T00:00:00.000Z'),
          row('ISS-0002', '型は string | null', '2026-10-02T00:00:00.000Z'),
          '',
          row('ISS-0003', '空行の後の行', '2026-10-03T00:00:00.000Z'),
          '<<<<<<< HEAD',
          row('ISS-0004', '衝突した行', '2026-10-04T00:00:00.000Z'),
          '=======',
          row('ISS-0004', '衝突した行（相手側）', '2026-10-04T00:00:00.000Z'),
          '>>>>>>> feature/x',
          '',
        ].join('\r\n'),
        'utf-8'
      );
      gateRecords.appendGateRecord('GZ2', { judgement: 'NG', judgedAt: '2026-10-01T00:00:00.000Z', retryCount: 1, note: 'a' }, root);
      gateRecords.appendGateRecord('GZ2', { judgement: 'NG', judgedAt: '2026-10-02T00:00:00.000Z', retryCount: 2, note: 'b' }, root);
      const gatePath = gateRecords.gateRecordPath('GZ2', root);
      rewrite(gatePath, '## GZ2 判定記録 #2', '### GZ2 判定記録 #2');
      fs.writeFileSync(gatePath, fs.readFileSync(gatePath, 'utf-8').replace(/\n/g, '\r\n'), 'utf-8');
      const s = collect(root);
      // 表として読めたのは2行（BOM と CRLF は読める）。空行より後の3行は表から外れる
      assert.strictEqual(s.issues.observed, true);
      assert.strictEqual(s.issues.total, 2);
      const w = s.issues.warnings.join(' / ');
      assert.ok(w.includes('表から外れた行が 3 行ある'), w);
      assert.ok(w.includes('衝突の印（<<<<<<< 等）が残っている'), w);
      assert.ok(w.includes('列の数が見出しと違う行が 1 行ある'), w);
      // 列のずれた行は、期間を切ると日時を読めない行として出る（期間の外に黙って落ちない）
      const cut = collect(root, { since: '2026-01-01T00:00:00Z' });
      assert.strictEqual(cut.issues.total, 1);
      assert.strictEqual(cut.issues.undated, 1);
      // ゲート: 見出しの形が違う1件は、前の記録に混ざって読まれる（NG は1回に見える）。注意に出す
      assert.strictEqual(s.gates.failed, 1);
      assert.ok(s.gates.warnings.join(' / ').includes('GZ2: 見出しの形が違う判定記録が 1 件ある（前の記録に混ざって読まれる'), s.gates.warnings.join(' / '));
      // 同じ見出しの表が2つある台帳（衝突を両方残して解いた形）: 2つ目は数えず、注意に出す
      crLedger.registerCr(root, { origin: crLedger.ORIGIN.OTHER, kind: '', targetIdOrSection: 'F-001', content: '1つ目の表の行', filingAgent: 'qa', relatedTicket: '' });
      const crPath = paths.ledger0014Path(root);
      const table = fs.readFileSync(crPath, 'utf-8').split('\n').filter((l) => l.startsWith('|'));
      fs.appendFileSync(crPath, ['', table[0], table[1], table[2].replace('1つ目', '2つ目'), table[2].replace('1つ目', '2つ目の2行目'), ''].join('\n'));
      // 改善記録のフォルダに、名前の形が違うファイルがある: 数えず、注意に出す
      fs.mkdirSync(improvementsDir(root), { recursive: true });
      fs.writeFileSync(path.join(improvementsDir(root), 'IMP-0001_old-style.md'), '---\n改善ID: IMP-0001\n判定: 採用\n---\n', 'utf-8');
      const again = collect(root);
      assert.strictEqual(again.changeRequests.total, 1);
      assert.ok(again.changeRequests.warnings.join(' / ').includes('台帳と同じ見出しの表がほかに 1 つある（その 2 行は数えていない'), again.changeRequests.warnings.join(' / '));
      assert.strictEqual(again.improvements.total, 0);
      assert.ok(again.improvements.warnings.join(' / ').includes('名前の形が違うファイルが 1 件ある'), again.improvements.warnings.join(' / '));
      const text = renderSummary(s);
      assert.ok(text.includes('注意: 表から外れた行が 3 行ある'), text);
    });

    check('本物のゲート判定（judgeZoneGate）が書く並びを、不合格の数え落としなく読む', () => {
      const root = dirs.realgate;
      const judgements = [];
      for (let i = 0; i < 5; i++) judgements.push(judgeZoneGate(root, 'GZ2'));
      assert.deepStrictEqual(judgements.map((j) => `${j.judgement}:${j.recorded}`), ['NG:true', 'NG:true', 'NG:true', 'HOLD:true', 'HOLD:false']);
      let s = collect(root);
      // 記録に残るのは NG 3回と HOLD 1回（HOLD の間の5回目は残らない）。不合格は4回と読む
      assert.deepStrictEqual({ failed: s.gates.failed, holds: s.gates.holds, resets: s.gates.resets }, { failed: 4, holds: 1, resets: 0 });
      assert.strictEqual(s.gates.repeatedFailures, 3);
      assert.deepStrictEqual(s.gateRetry.state.byGate.GZ2, { retryCount: 4, hold: true });
      assert.deepStrictEqual(s.issues.byKind, { [issueLedger.KIND.RETURN_OR_HOLD]: 1 });
      assert.deepStrictEqual(s.issues.warnings, []);
      gateRecords.resetHold('GZ2', 'DL-0001', root);
      assert.strictEqual(judgeZoneGate(root, 'GZ2').judgement, 'NG');
      s = collect(root);
      assert.deepStrictEqual({ failed: s.gates.failed, holds: s.gates.holds, resets: s.gates.resets }, { failed: 5, holds: 1, resets: 1 });
      assert.deepStrictEqual(s.gateRetry.state.byGate.GZ2, { retryCount: 1, hold: false });
      assert.ok(renderSummary(s).includes('不合格 5 回（うち HOLD に達した 1 回）、合格 0 回、HOLD の解除 1 回'));
    });

    check('v3 のゴール作業場を見分けて、要約で知らせる', () => {
      for (const name of ['GOAL.md', 'EVALUATION.md', 'DECISIONS.md']) fs.writeFileSync(path.join(dirs.v3, name), '# x\n');
      const s = collect(dirs.v3);
      assert.strictEqual(s.layout.v3Workspace, true);
      assert.ok(renderSummary(s).includes('v3 のゴール作業場'));
    });

    check('本物のリポジトリを、落ちずに数えられる（読むだけ。件数は決め打ちしない）', () => {
      const s = collect(REPO);
      assert.strictEqual(s.tool, 'improve-trace');
      assert.strictEqual(s.layout.governance, true);
      assert.strictEqual(s.syncPoints.observed, true);
      assert.ok(!s.syncPoints.warnings.some((w) => w.includes('列が見つからない')), s.syncPoints.warnings.join(' / '));
      assert.strictEqual(typeof renderSummary(s), 'string');
    });
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (_e) {
      /* 残っても OS の一時フォルダ */
    }
  }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ` — ${r.err}`}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`${results.length - failed}/${results.length} pass`);
  process.exit(failed ? 1 : 0);
}

main();
