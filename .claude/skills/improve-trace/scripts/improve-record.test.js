#!/usr/bin/env node
'use strict';

/**
 * improve-record.test.js — improvement-records.js と improve-record.js を、使い捨てのフォルダで確かめる。
 *
 * 使い方: node .claude/skills/improve-trace/scripts/improve-record.test.js
 *
 * 確かめること:
 *   1. 記録が決まった書式で1件作られ、書いた内容がそのまま読み戻せる（複数行の文章も）
 *   2. 同じ入力の再実行で件数が増えない。改善ID は作成時刻から作られ、同じ秒でも重ならない
 *   3. 採否の検査: レベル0は採用にできない／前輪は事前承認の記載が要る／取り消しは採用した記録だけ／
 *      仮採用は、確定（採用・一部採用）か取りやめ（見送り）の記録1件で閉じる
 *   4. 検査に通らない時・--dry-run の時・案件のルートでない時は、何も書かない
 *   5. 引数の打ち間違い（--dryrun、空白区切りの --cwd、知らない引数）で、書かずに止まる
 *   6. 既存の記録を書き換えない
 *   7. 検証した環境（モデル・effort・道具の版）が1行で残る。書かなくても作れ、環境だけが違えば別の記録になる
 *
 * 本物のリポジトリには触らない。OS の一時フォルダに作り、最後に消す。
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
const { spawnSync } = require('child_process');
const records = require('./improvement-records');
const { govDir } = require('../../../lib/ledger-paths');

const CLI = path.join(__dirname, 'improve-record.js');

function input(over) {
  return Object.assign(
    {
      title: 'レビューの前に対象版を照合する',
      wheel: '後輪',
      component: '.claude/skills/review-dispatch/SKILL.md',
      trigger: '「受入条件と試験結果の対象版が一致しない」という指摘が、同じ案件で3回続いた',
      hypothesis: 'レビューの手順に版の照合が無いことが原因',
      prediction: '照合を足せば、同じ指摘が出なくなる',
      change: 'レビューの前に、対象版を機械的に照合する補助スクリプトを足した',
      verification: 'レビュー工程を編集版で実行し直した。\n元の実行: 指摘あり\n\n編集版: 指摘なし',
      refutation: 'なし',
      evidence: 'GZ2-99 判定記録 #3、ISS-0012',
      evidenceLevel: 3,
      verdict: '採用',
    },
    over || {}
  );
}

/** フォルダの下の全ファイル（相対パス）。フォルダが無ければ空。 */
function listTree(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_err) {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return out.sort();
}

function hashFile(p) {
  return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
}

function runCli(args, cwd) {
  return spawnSync(process.execPath, [CLI].concat(args), { encoding: 'utf-8', cwd: cwd || undefined });
}

function main() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-record-test-')));
  const project = path.join(tmp, 'project');
  const notProject = path.join(tmp, 'not-a-project');
  const scratch = path.join(tmp, 'scratch');
  const dir = records.improvementsDir(project);
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, err: e.message });
    }
  };
  // 時刻を1時間ずつ進めて作る（改善ID が決まった値になる）。
  let clock = Date.UTC(2026, 11, 1, 0, 0, 0);
  const create = (over, opts) => {
    clock += 3600000;
    return records.createImprovementRecord(project, input(over), Object.assign({ now: new Date(clock) }, opts || {}));
  };
  const rejected = (over, pattern) => {
    const before = listTree(dir);
    const r = create(over);
    assert.strictEqual(r.status, 'invalid', `invalid のはずが ${r.status}`);
    assert.ok(r.errors.some((e) => pattern.test(e)), `理由に ${pattern} が無い: ${r.errors.join(' / ')}`);
    assert.deepStrictEqual(listTree(dir), before, '検査に通らないのに書いている');
  };
  const byId = (id) => records.listImprovementRecords(project).find((r) => r.id === id);

  try {
    fs.mkdirSync(govDir(project), { recursive: true });
    fs.mkdirSync(notProject, { recursive: true });
    fs.mkdirSync(scratch, { recursive: true });

    let first;
    check('記録が1件作られ、作成時刻からの ID・ファイル名・既定の承認が付く', () => {
      first = create({ slug: 'version-check', recordedAt: '2026-12-01T10:00:00+09:00', recordedBy: 'PM' });
      assert.strictEqual(first.status, 'created');
      assert.strictEqual(first.id, 'IMP-20261201-010000');
      assert.strictEqual(first.file, 'docs/00_プロジェクト管理・ガバナンス/improvements/IMP-20261201-010000_version-check.md');
      const rec = byId(first.id);
      assert.strictEqual(rec.parsed, true);
      assert.strictEqual(rec.data['改善ID'], first.id);
      assert.strictEqual(rec.data['題名'], 'レビューの前に対象版を照合する');
      assert.strictEqual(rec.data['記録日時'], '2026-12-01T01:00:00.000Z');
      assert.strictEqual(rec.data['輪'], '後輪');
      assert.strictEqual(rec.data['根拠の段階'], 'レベル3');
      assert.strictEqual(rec.data['判定'], '採用');
      assert.strictEqual(rec.data['承認'], '事後報告');
      assert.strictEqual(rec.data['記録者'], 'PM');
    });

    check('書いた文章が、複数行のまま読み戻せる', () => {
      const rec = byId(first.id);
      const src = input();
      for (const [key, heading] of records.BODY_SECTIONS) assert.strictEqual(rec.sections[heading], src[key], heading);
    });

    check('同じ入力の再実行で件数が増えない（記録日時・記録者・slug が違っても同じ記録とみなす）', () => {
      const again = create({ slug: 'another-name', recordedAt: '2026-12-02T00:00:00Z', recordedBy: '別の人' });
      assert.strictEqual(again.status, 'duplicate');
      assert.strictEqual(again.id, first.id);
      assert.strictEqual(listTree(dir).length, 1);
    });

    let skipped;
    check('内容が違えば別の ID で作られ、日本語だけの題名はファイル名に何も足さない', () => {
      skipped = create({ title: '委譲の文面に完了条件を書く', verdict: '見送り', evidenceLevel: 0, verification: '実行していない' });
      assert.strictEqual(skipped.status, 'created');
      assert.strictEqual(skipped.id, 'IMP-20261201-030000');
      assert.ok(skipped.file.endsWith('/IMP-20261201-030000.md'), skipped.file);
    });

    check('同じ秒に作っても ID が重ならない（空くまで1秒ずつ進む）', () => {
      const now = new Date(Date.UTC(2026, 11, 5, 9, 30, 0));
      const a = records.createImprovementRecord(project, input({ title: '同じ秒の1件目' }), { now });
      const b = records.createImprovementRecord(project, input({ title: '同じ秒の2件目' }), { now });
      assert.strictEqual(a.id, 'IMP-20261205-093000');
      assert.strictEqual(b.id, 'IMP-20261205-093001');
      assert.ok(records.ID_RE.test(b.id));
    });

    check('知らない項目名（打ち間違い）があれば作らない', () => {
      rejected({ title: '項目名の打ち間違い', relatd: 'IMP-20261201-010000' }, /知らない項目です: relatd/);
      rejected({ title: '大文字小文字の違い', recordedat: '2026-12-01' }, /知らない項目です: recordedat/);
    });

    check('必須の項目が空なら作らない', () => {
      rejected({ title: '' }, /title（題名）が空/);
      rejected({ refutation: '  ' }, /refutation（反証）が空/);
      rejected({ component: undefined }, /component（対象の部品）が空/);
    });

    check('値の集合に無い輪・判定・根拠の段階、日時として読めない記録日時は作らない', () => {
      rejected({ wheel: '横輪' }, /wheel（輪）は/);
      rejected({ verdict: 'OK' }, /verdict（判定）は/);
      rejected({ evidenceLevel: 4 }, /evidenceLevel（根拠の段階）は/);
      rejected({ evidenceLevel: '高い' }, /evidenceLevel（根拠の段階）は/);
      rejected({ recordedAt: 'きのう' }, /recordedAt（記録日時）を日時として読めません/);
      rejected({ recordedAt: '12/1' }, /recordedAt（記録日時）を日時として読めません/);
    });

    check('根拠の段階がレベル0の編集は、採用・一部採用にできない', () => {
      rejected({ title: '根拠なしの採用', evidenceLevel: 0 }, /レベル0（観測なし）の編集は採用にできません/);
      rejected({ title: '根拠なしの一部採用', evidenceLevel: 0, verdict: '一部採用' }, /レベル0（観測なし）の編集は採用にできません/);
    });

    check('レベル0でも仮採用にはでき、後から元の記録を指す1件で確定できる（2件目は作らない）', () => {
      const provisional = create({ title: 'デプロイ手順に確認を足す', evidenceLevel: '0', verdict: '仮採用', verification: '実行し直せない工程。次回のデプロイで確かめる' });
      assert.strictEqual(provisional.status, 'created');
      const settle = { title: 'デプロイ手順に確認を足す（確定）', evidenceLevel: 1, verdict: '採用', related: provisional.id, verification: '次回のデプロイで確かめた' };
      const settled = create(settle);
      assert.strictEqual(settled.status, 'created');
      assert.strictEqual(byId(settled.id).data['関連する改善ID'], provisional.id);
      assert.strictEqual(create(settle).status, 'duplicate');
      rejected({ title: '同じ仮採用をもう一度閉じる', verdict: '見送り', related: provisional.id }, /には既に確定・取りやめの記録があります/);
    });

    check('仮採用の取りやめは見送りの記録で閉じる（取り消しは使えない）。related の向きを取り違えたら作らない', () => {
      const provisional = create({ title: '通知の文面を変える', evidenceLevel: 0, verdict: '仮採用' });
      assert.strictEqual(provisional.status, 'created');
      rejected({ title: '仮採用を取り消す', verdict: '取り消し', related: provisional.id }, /仮採用を取りやめる時は、見送りの記録の related/);
      rejected({ title: '仮採用に related', verdict: '仮採用', evidenceLevel: 0, related: provisional.id }, /仮採用の記録に related（関連する改善ID）は付けられません/);
      rejected({ title: '採用の記録を確定しようとする', related: first.id }, /確定する・取りやめる元の仮採用の記録を指します/);
      const dropped = create({ title: '通知の文面を変える（取りやめ）', verdict: '見送り', evidenceLevel: 1, related: provisional.id, verification: '次回の実作業で、問い合わせが減らなかった' });
      assert.strictEqual(dropped.status, 'created');
    });

    check('前輪の変更は、見送り以外は事前承認の記載が要る', () => {
      const front = { title: 'ゲートの条件に版の照合を足す', wheel: '前輪', component: '.claude/lib/zone-gate-conditions.js', evidenceLevel: 'レベル2' };
      rejected(front, /前輪（組み方）の変更は人の事前承認が要ります/);
      rejected(Object.assign({}, front, { approval: '事後報告' }), /前輪（組み方）の変更は人の事前承認が要ります/);
      rejected(Object.assign({}, front, { verdict: '仮採用' }), /前輪（組み方）の変更は人の事前承認が要ります/);
      const ok = create(Object.assign({}, front, { approval: '事前承認: リポジトリの持ち主、PR #12' }));
      assert.strictEqual(ok.status, 'created');
      const passed = create(Object.assign({}, front, { title: 'レーンを1本減らす', verdict: '見送り' }));
      assert.strictEqual(passed.status, 'created');
      assert.strictEqual(byId(passed.id).data['承認'], '');
    });

    check('取り消しは、採用・一部採用の記録だけを指せる。同じ記録を2回は取り消せない', () => {
      const cancel = { title: '版の照合を取り消す', verdict: '取り消し' };
      rejected(cancel, /取り消す元の記録を related/);
      rejected(Object.assign({}, cancel, { related: 'IMP-20990101-000000' }), /IMP-20990101-000000 が見つかりません/);
      rejected(Object.assign({}, cancel, { related: 'IMP-0001' }), /IMP-20261201-093000 の形です/);
      rejected(Object.assign({}, cancel, { related: skipped.id }), /取り消せるのは 採用・一部採用 の記録だけ/);
      const ok = create(Object.assign({}, cancel, { related: first.id }));
      assert.strictEqual(ok.status, 'created');
      assert.strictEqual(byId(ok.id).data['関連する改善ID'], first.id);
      const same = create(Object.assign({}, cancel, { related: first.id }));
      assert.strictEqual(same.status, 'duplicate');
      rejected(Object.assign({}, cancel, { title: '版の照合をもう一度取り消す', related: first.id }), /は既に取り消されています/);
    });

    check('取り消された記録と同じ内容は、もう一度起票できる（入れ直しは新しい出来事）', () => {
      const again = create({ slug: 'version-check' });
      assert.strictEqual(again.status, 'created');
      assert.notStrictEqual(again.id, first.id);
      const dup = create({ slug: 'version-check' });
      assert.strictEqual(dup.status, 'duplicate');
      assert.strictEqual(dup.id, again.id);
    });

    check('文章に見出しの行（# ・##）があれば作らない（読み戻しが壊れるため）', () => {
      rejected({ title: '見出し入り', verification: '結果\n## 追記\n本文' }, /verification（検証方法と実測）に見出しの行/);
      const ok = create({ title: '小見出しは通る', verification: '結果\n### 追記\n本文' });
      assert.strictEqual(ok.status, 'created');
    });

    check('--dry-run では書かず、書くはずの内容を返す', () => {
      const before = listTree(dir);
      const r = create({ title: '試し書き' }, { dryRun: true });
      assert.strictEqual(r.status, 'dry-run');
      assert.ok(/^改善ID: IMP-\d{8}-\d{6}$/m.test(r.content));
      assert.ok(r.content.includes('## 検証方法と実測'));
      assert.deepStrictEqual(listTree(dir), before);
    });

    check('案件のルートでない場所（台帳フォルダが無い）には書かず、フォルダも作らない', () => {
      const r = records.createImprovementRecord(notProject, input());
      assert.strictEqual(r.status, 'invalid');
      assert.ok(/案件のルートではありません/.test(r.errors[0]), r.errors[0]);
      const dry = records.createImprovementRecord(notProject, input(), { dryRun: true });
      assert.strictEqual(dry.status, 'invalid');
      assert.deepStrictEqual(fs.readdirSync(notProject), []);
    });

    check('BOM の付いた記録も読め、同じ内容として扱える', () => {
      const p = path.join(project, first.file);
      const copy = path.join(dir, 'IMP-20261130-000000_bom.md');
      fs.writeFileSync(copy, '\uFEFF' + fs.readFileSync(p, 'utf-8').replace(first.id, 'IMP-20261130-000000').replace(first.id, 'IMP-20261130-000000'), 'utf-8');
      const rec = byId('IMP-20261130-000000');
      assert.strictEqual(rec.parsed, true);
      assert.strictEqual(rec.data['判定'], '採用');
      fs.unlinkSync(copy);
    });

    check('ここまでの操作で、最初の記録が書き換わっていない', () => {
      const p = path.join(project, first.file);
      const before = hashFile(p);
      assert.strictEqual(byId(first.id).data['判定'], '採用');
      create({ title: '別の記録' });
      assert.strictEqual(hashFile(p), before);
    });

    check('根拠の段階は 3・"3"・"レベル3" を同じに読む', () => {
      assert.strictEqual(records.parseEvidenceLevel(3), 3);
      assert.strictEqual(records.parseEvidenceLevel('3'), 3);
      assert.strictEqual(records.parseEvidenceLevel('レベル3'), 3);
      assert.strictEqual(records.parseEvidenceLevel('4'), null);
      assert.strictEqual(records.parseEvidenceLevel(''), null);
      assert.strictEqual(records.parseEvidenceLevel(undefined), null);
    });

    const jsonPath = path.join(tmp, 'record.json');
    check('検証した環境は1行で残る。書かなくても作れ、環境だけが違えば別の記録になる', () => {
      assert.strictEqual(byId(first.id).data[records.ENVIRONMENT_KEY], '');
      const over = { title: '環境つきの記録', environment: 'coder: claude-sonnet-5-6（effort は既定）、\n  Claude Code 2.1.x' };
      const a = create(over);
      assert.strictEqual(a.status, 'created');
      assert.strictEqual(byId(a.id).data[records.ENVIRONMENT_KEY], 'coder: claude-sonnet-5-6（effort は既定）、 Claude Code 2.1.x');
      assert.strictEqual(create(over).status, 'duplicate');
      const b = create(Object.assign({}, over, { environment: 'coder: claude-sonnet-6-0' }));
      assert.strictEqual(b.status, 'created', 'モデルを替えて確かめ直した記録は、別の記録として残る');
      assert.notStrictEqual(b.id, a.id);
    });

    check('コマンド: --input の JSON から作れ、個別の引数が JSON に勝つ', () => {
      fs.writeFileSync(jsonPath, '\uFEFF' + JSON.stringify(input({ title: 'コマンドからの記録' })), 'utf-8');
      const before = listTree(dir).length;
      const r = runCli([`--input=${jsonPath}`, `--cwd=${project}`, '--verdict=一部採用', '--evidence-level=1']);
      assert.strictEqual(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.strictEqual(out.status, 'created');
      assert.ok(records.ID_RE.test(out.id), out.id);
      assert.strictEqual(byId(out.id).data['判定'], '一部採用');
      assert.strictEqual(byId(out.id).data['根拠の段階'], 'レベル1');
      assert.strictEqual(listTree(dir).length, before + 1);
    });

    check('コマンド: 検査に通らなければ終了コード1で、理由を出し、何も書かない', () => {
      const before = listTree(dir);
      const r = runCli([`--input=${jsonPath}`, `--cwd=${project}`, '--title=根拠なし', '--evidence-level=0']);
      assert.strictEqual(r.status, 1);
      assert.ok(r.stderr.includes('レベル0（観測なし）の編集は採用にできません'), r.stderr);
      assert.strictEqual(r.stdout, '');
      const typoPath = path.join(tmp, 'typo.json');
      fs.writeFileSync(typoPath, JSON.stringify(input({ title: 'JSON の項目名の打ち間違い', evidencelevel: 3 })), 'utf-8');
      const typo = runCli([`--input=${typoPath}`, `--cwd=${project}`]);
      assert.strictEqual(typo.status, 1);
      assert.ok(typo.stderr.includes('知らない項目です: evidencelevel'), typo.stderr);
      assert.deepStrictEqual(listTree(dir), before);
    });

    check('コマンド: 引数の打ち間違いは、今いるフォルダにも案件にも書かずに終了コード1で止まる', () => {
      const before = listTree(project);
      const cases = [
        [[`--input=${jsonPath}`, '--title=空白区切り', '--cwd', project], '--cwd には値が要ります'],
        [[`--input=${jsonPath}`, '--title=位置引数', project], '引数は --名前=値 の形で書いてください'],
        [[`--input=${jsonPath}`, '--title=打ち間違い', `--cwd=${project}`, '--dryrun'], '知らない引数です: --dryrun'],
        [[`--input=${jsonPath}`, '--title=値つき', `--cwd=${project}`, '--dry-run=false'], '--dry-run に値は付けられません'],
        [[`--input=${jsonPath}`, '--title=下線', `--cwd=${project}`, '--evidence_level=0'], '知らない引数です: --evidence_level'],
        [[`--input=${jsonPath}`, '--title=重複', `--cwd=${project}`, `--cwd=${project}`], '同じ引数が2回あります: --cwd'],
        [[`--input=${path.join(tmp, 'no-such.json')}`, `--cwd=${project}`], '--input のファイルを読めません'],
        [[`--input=${jsonPath}`, `--cwd=${path.join(tmp, 'no-such-dir')}`], '--cwd のフォルダがありません'],
      ];
      for (const [args, message] of cases) {
        const r = runCli(args, scratch);
        assert.strictEqual(r.status, 1, `${args.slice(1).join(' ')} が止まらない: ${r.stdout}`);
        assert.ok(r.stderr.includes(message), `${args.slice(1).join(' ')}: ${r.stderr}`);
        assert.strictEqual(r.stdout, '');
      }
      assert.deepStrictEqual(fs.readdirSync(scratch), [], '今いるフォルダに書いている');
      assert.deepStrictEqual(listTree(project), before, '案件に書いている');
    });

    check('コマンド: 案件のサブフォルダで実行しても、そこにフォルダを作らない', () => {
      const sub = path.join(project, 'src');
      fs.mkdirSync(sub, { recursive: true });
      const r = runCli([`--input=${jsonPath}`, '--title=サブフォルダから'], sub);
      assert.strictEqual(r.status, 1);
      assert.ok(r.stderr.includes('案件のルートではありません'), r.stderr);
      assert.deepStrictEqual(fs.readdirSync(sub), []);
    });

    check('コマンド: --dry-run は書かない／--help は使い方を出して終了コード0', () => {
      const before = listTree(dir);
      const dry = runCli([`--input=${jsonPath}`, `--cwd=${project}`, '--title=試し書きその2', '--dry-run']);
      assert.strictEqual(dry.status, 0, dry.stderr);
      assert.strictEqual(JSON.parse(dry.stdout).status, 'dry-run');
      const help = runCli(['--help'], scratch);
      assert.strictEqual(help.status, 0);
      assert.ok(help.stdout.includes('evidenceLevel *'));
      assert.ok(help.stdout.includes('--environment'));
      assert.deepStrictEqual(listTree(dir), before);
      assert.deepStrictEqual(fs.readdirSync(scratch), []);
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
