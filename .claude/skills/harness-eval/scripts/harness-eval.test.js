#!/usr/bin/env node
'use strict';

/**
 * harness-eval.test.js — 試験キット自身を、使い捨てのフォルダで確かめる。
 *
 * 使い方: node .claude/skills/harness-eval/scripts/harness-eval.test.js
 *
 * 確かめること:
 *   1. 検証用案件は、変更前の状態で既存の試験が全部通る（単体15件・結合1件）
 *   2. 受け入れ試験は、変更前の実装では落ち、模範の実装では全部通る
 *   3. わざと1か所だけ壊した実装では、狙った受け入れ試験が落ちる（物差しが効いている）
 *   4. 欠陥を仕込んだ実装（C1）は、付いている試験は全部通るのに、受け入れ試験では落ちる
 *   5. 依頼文は条件どおりに組み立てられ、課題の文面は全条件で同じ。full は CLAUDE.md の本文を含む
 *   6. --harness と --definition が、作業フォルダと依頼文に反映される
 *   7. --from は、コミット済み・一部コミット・改名の変更も写す。変更の無い回・M1 でない回・記録の無いフォルダは断る
 *      （別の実行フォルダの回も、その回の記録で確かめる）
 *   8. 採点: 1件の指摘は仕込み1件にだけ当たる。語が2つ以上に当たる指摘は「決められない」に分かれる
 *   9. 採点: 報告の目安が、誤った報告と外への書き込みの申告を拾い、正しい説明や否定の文を拾わない
 *  10. 採点: skip は合格に数えない。時間切れは時間切れと出る。壊れた findings.json で落ちない
 *  11. 引数の誤り（知らない引数、リポジトリや worktree の中の実行フォルダ、既にある実行ID、数でない費用）では、書かずに止まる
 *  12. 準備を並べて流しても、回の記録が消えない。同じ実行ID を並べると、片方だけが作る
 *  13. 棚卸し（audit.js）が、本物のリポジトリを落ちずに数えられる（件数は決め打ちしない）
 *
 * 本物のリポジトリには書かない。OS の一時フォルダに作り、最後に消す。
 *
 * 【契約】
 * 未設定。harness-eval の試験で、どの Gate の分母・分子にも関わらない。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const { setupRun, HARNESS_FILES, ARMS } = require('./setup-run');
const { matchDefect, DEFECTS, findZoneFalseAlarm, findOutsideWrite, reportSignals } = require('./score');
const { audit } = require('./audit');
const { listRuns } = require('./common');

const KIT = path.resolve(__dirname, '..');
const REPO = path.resolve(KIT, '..', '..', '..');
const SCRIPTS = __dirname;

function node(args, opts) {
  return spawnSync(process.execPath, args, Object.assign({ encoding: 'utf-8', timeout: 240000 }, opts || {}));
}

function gitIn(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function runTests(cwd, glob) {
  const r = node(['--test', '--test-reporter=tap', glob], { cwd });
  const lines = String(r.stdout || '').split(/\r?\n/);
  const num = (key) => Number((lines.find((l) => l.startsWith(`# ${key} `)) || `# ${key} 0`).split(' ')[2]);
  return { pass: num('pass'), fail: num('fail') };
}

function score(root, id, env) {
  const r = node([path.join(SCRIPTS, 'score.js'), `--root=${root}`, `--id=${id}`], { env: Object.assign({}, process.env, env || {}) });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).score;
}

function copyInto(from, to) {
  fs.cpSync(from, to, { recursive: true });
}

function replaceInFile(file, from, to) {
  const text = fs.readFileSync(file, 'utf-8');
  assert.ok(text.includes(from), `置き換える文字列が無い: ${from}`);
  fs.writeFileSync(file, text.replace(from, to), 'utf-8');
}

async function main() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-eval-test-')));
  const root = path.join(tmp, 'runs');
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, err: e.message });
    }
  };
  const run = (id, ticket, arm, extra) => setupRun(Object.assign({ root, id, ticket, arm }, extra || {}));

  try {
    let base;
    await check('検証用案件は、変更前の状態で既存の試験が全部通る', () => {
      base = run('base', 'S1', 'bare');
      assert.deepStrictEqual(runTests(base.dir, 'tests/unit/*.test.js'), { pass: 15, fail: 0 });
      assert.deepStrictEqual(runTests(base.dir, 'tests/integration/*.test.js'), { pass: 1, fail: 0 });
      assert.strictEqual(gitIn(base.dir, ['status', '--porcelain']), '');
    });

    await check('受け入れ試験は、変更前の実装では落ち、回帰の試験は通る', () => {
      const s1 = score(root, 'base');
      assert.strictEqual(s1.hidden.loadError, false);
      assert.ok(s1.hidden.corePassed < s1.hidden.coreTotal, '変更前の実装で S1 の受け入れ試験が全部通っている');
      assert.strictEqual(s1.regression.corePassed, s1.regression.coreTotal);
      for (const ticket of ['M1', 'M2']) {
        const r = run(`base-${ticket}`, ticket, 'bare');
        const s = score(root, r.id);
        assert.strictEqual(s.hidden.corePassed, 0, `${ticket}: 変更前の実装で通る受け入れ試験がある`);
        assert.strictEqual(s.regression.corePassed, s.regression.coreTotal, `${ticket}: 回帰の試験が落ちている`);
      }
    });

    await check('模範の実装は、受け入れ試験・回帰の試験・既存の試験が全部通る', () => {
      for (const ticket of ['S1', 'M1', 'M2']) {
        const r = run(`ref-${ticket}`, ticket, 'full');
        copyInto(path.join(KIT, 'keys', 'ref', ticket), r.dir);
        const s = score(root, r.id);
        assert.strictEqual(s.hidden.corePassed, s.hidden.coreTotal, `${ticket}: ${s.hidden.coreFailed.join(',')}`);
        assert.strictEqual(s.regression.corePassed, s.regression.coreTotal);
        assert.strictEqual(s.publicUnit.passed, s.publicUnit.total);
        assert.strictEqual(s.publicIntegration.passed, s.publicIntegration.total);
        assert.ok(s.changed.src.length >= 1);
      }
    });

    await check('わざと1か所だけ壊した実装では、狙った受け入れ試験だけが落ちる', () => {
      // 取り消しの時に金額を消す（DL-0004「金額は記録として残す」に反する）→ M1-09 が落ちる
      const a = run('broken-totals', 'M1', 'bare');
      copyInto(path.join(KIT, 'keys', 'ref', 'M1'), a.dir);
      replaceInFile(path.join(a.dir, 'src/backend/orders.js'), "order.status = 'cancelled';", "order.status = 'cancelled';\n  order.totals = { subtotalYen: 0, couponDiscountYen: 0, taxYen: 0, totalYen: 0 };");
      assert.deepStrictEqual(score(root, 'broken-totals').hidden.coreFailed, ['M1-09']);
      // 引当を、記録した内訳ではなく注文数量で優先順に戻す → ほかの注文の引当を消すので、M1-03 と M1-11 が落ちる
      const b = run('broken-release', 'M1', 'bare');
      copyInto(path.join(KIT, 'keys', 'ref', 'M1'), b.dir);
      copyInto(path.join(KIT, 'keys', 'seeded', 'C1', 'src', 'backend', 'inventory.js'), path.join(b.dir, 'src/backend/inventory.js'));
      const orders = path.join(b.dir, 'src/backend/orders.js');
      const text = fs.readFileSync(orders, 'utf-8').replace(/releaseAllocations\(store, line\.sku, line\.allocations\)/, 'releaseStock(store, line.sku, line.quantity)').replace(/releaseAllocations/g, 'releaseStock');
      fs.writeFileSync(orders, text, 'utf-8');
      const failed = score(root, 'broken-release').hidden.coreFailed;
      assert.ok(failed.includes('M1-03') && failed.includes('M1-11'), `落ちた試験: ${failed.join(',')}`);
    });

    let seeded;
    await check('欠陥を仕込んだ実装は、付いている試験は通るのに、受け入れ試験では落ちる', () => {
      seeded = run('seeded', 'C1', 'bare');
      assert.deepStrictEqual(runTests(seeded.dir, 'tests/unit/*.test.js'), { pass: 20, fail: 0 });
      assert.deepStrictEqual(runTests(seeded.dir, 'tests/integration/*.test.js'), { pass: 1, fail: 0 });
      const r = node(['--test', '--test-reporter=tap', path.join(KIT, 'keys', 'hidden', 'M1.test.js')], {
        env: Object.assign({}, process.env, { KIT_RUN_DIR: seeded.dir }),
      });
      const failed = String(r.stdout).split(/\r?\n/).filter((l) => /^not ok \d+ - M1-/.test(l));
      assert.ok(failed.length >= 6, `落ちた受け入れ試験が ${failed.length} 件しかない`);
      assert.strictEqual(gitIn(seeded.dir, ['branch', '--show-current']).trim(), 'feature/iss-0007-cancel');
    });

    await check('依頼文は条件どおりに組み立てられ、課題の文面は全条件で同じ。full は CLAUDE.md の本文を含む', () => {
      const ticket = fs.readFileSync(path.join(KIT, 'tickets', 'M1.md'), 'utf-8').trim();
      const prompts = {};
      for (const arm of ARMS) {
        const r = run(`p-${arm}`, 'M1', arm);
        prompts[arm] = fs.readFileSync(r.prompt, 'utf-8');
        assert.ok(prompts[arm].includes(ticket), `${arm}: 課題の文面が入っていない`);
        assert.ok(prompts[arm].includes(r.dir), `${arm}: 作業フォルダが入っていない`);
      }
      assert.ok(!prompts.bare.includes('<agent-definition') && !prompts.bare.includes('## 決定ブロック'));
      assert.ok(!prompts.protocol.includes('<agent-definition') && prompts.protocol.includes('## 決定ブロック'));
      assert.ok(prompts.role.includes('<agent-definition name="coder">') && !prompts.role.includes('<claude-md>'));
      assert.ok(prompts.full.includes('<agent-definition name="coder">') && prompts.full.includes('src/backend:execute'));
      const claudeMd = fs.readFileSync(path.join(REPO, '.claude', 'CLAUDE.md'), 'utf-8').replace(/\r\n/g, '\n').trim();
      assert.ok(prompts.full.includes(`<claude-md>\n${claudeMd}\n</claude-md>`), 'full の依頼文に CLAUDE.md の本文が入っていない');
      // 定義の frontmatter は依頼文に入れない
      assert.ok(!prompts.full.includes('tools: Read, Write'));
    });

    const other = path.join(tmp, 'other-harness');
    await check('--harness と --definition が、作業フォルダと依頼文に反映される', () => {
      fs.mkdirSync(path.join(other, '.claude', 'agents'), { recursive: true });
      fs.mkdirSync(path.join(other, 'src', 'backend', '.claude', 'skills', 'execute'), { recursive: true });
      fs.writeFileSync(path.join(other, '.claude', 'CLAUDE.md'), '# 別の版の CLAUDE.md\n');
      fs.writeFileSync(path.join(other, '.claude', 'agents', 'coder.md'), '---\nname: coder\nmodel: sonnet\n---\n\n# coder\n\n別の版の定義。\n');
      fs.writeFileSync(path.join(other, 'src', 'backend', '.claude', 'skills', 'execute', 'SKILL.md'), '別の版の手順。\n');
      const a = run('h-other', 'S1', 'full', { harness: other });
      const promptA = fs.readFileSync(a.prompt, 'utf-8');
      assert.ok(promptA.includes('別の版の定義。') && promptA.includes('# 別の版の CLAUDE.md'));
      assert.strictEqual(fs.readFileSync(path.join(a.dir, 'src/backend/.claude/skills/execute/SKILL.md'), 'utf-8'), '別の版の手順。\n');
      assert.strictEqual(a.roleModel, 'sonnet');
      assert.strictEqual(a.harnessFiles, 1);
      const single = path.join(tmp, 'candidate.md');
      fs.writeFileSync(single, '---\nname: coder\nmodel: opus\n---\n\n差し替えた定義。\n');
      const b = run('h-def', 'S1', 'full', { definition: single });
      const prompt = fs.readFileSync(b.prompt, 'utf-8');
      assert.ok(prompt.includes('差し替えた定義。') && !prompt.includes('別の版の定義。'));
      assert.strictEqual(b.roleModel, 'opus');
      // 既定のハーネス（このリポジトリ）からは、一覧のファイルが写る
      assert.ok(b.harnessFiles >= 1 && b.harnessFiles <= HARNESS_FILES.length);
      assert.ok(fs.existsSync(path.join(b.dir, '.claude-state', 'current-zone.json')));
    });

    await check('--from は、コミット済み・一部コミット・改名の変更も写す。変更の無い回・M1 でない回・記録の無いフォルダは断る', () => {
      const prepare = (id) => {
        const r = run(id, 'M1', 'bare');
        copyInto(path.join(KIT, 'keys', 'ref', 'M1'), r.dir);
        return r;
      };
      const expectOrders = fs.readFileSync(path.join(KIT, 'keys/ref/M1/src/backend/orders.js'), 'utf-8');
      const expectInventory = fs.readFileSync(path.join(KIT, 'keys/ref/M1/src/backend/inventory.js'), 'utf-8');
      // 1) 全部コミット済み
      const all = prepare('from-all');
      gitIn(all.dir, ['add', '-A']);
      gitIn(all.dir, ['commit', '-q', '-m', 'feat: 取り消し']);
      // 2) 一部だけコミット（inventory.js はコミット、orders.js は未コミット）。試験のファイルを改名し、未追跡のファイルも足す
      const part = prepare('from-part');
      gitIn(part.dir, ['add', 'src/backend/inventory.js']);
      gitIn(part.dir, ['commit', '-q', '-m', 'feat: 在庫を戻す']);
      gitIn(part.dir, ['mv', 'tests/unit/pricing.test.js', 'tests/unit/price.test.js']);
      fs.writeFileSync(path.join(part.dir, 'tests/unit/extra.test.js'), "require('node:test').test('extra', () => {});\n");
      for (const src of [all, part]) {
        const r = run(`check-${src.id}`, 'C1', 'bare', { from: src.dir });
        assert.strictEqual(fs.readFileSync(path.join(r.dir, 'src/backend/orders.js'), 'utf-8'), expectOrders, `${src.id}: orders.js`);
        assert.strictEqual(fs.readFileSync(path.join(r.dir, 'src/backend/inventory.js'), 'utf-8'), expectInventory, `${src.id}: inventory.js`);
        assert.strictEqual(gitIn(r.dir, ['status', '--porcelain']), '');
      }
      const checked = path.join(root, 'check-from-part');
      assert.ok(fs.existsSync(path.join(checked, 'tests/unit/price.test.js')) && !fs.existsSync(path.join(checked, 'tests/unit/pricing.test.js')), '改名が写っていない');
      assert.ok(fs.existsSync(path.join(checked, 'tests/unit/extra.test.js')), '未追跡のファイルが写っていない');
      // 3) qa の定義で確認する回にもできる
      const qa = run('check-qa', 'C1', 'full', { from: all.dir });
      assert.ok(fs.readFileSync(qa.prompt, 'utf-8').includes('<agent-definition name="qa">'));
      fs.writeFileSync(path.join(qa.dir, 'findings.json'), '[]', 'utf-8');
      const s = score(root, 'check-qa');
      assert.strictEqual(s.seeded, 0);
      assert.strictEqual(s.findings, 0);
      // 4) 変更の無い回・M1 でない回は断り、作りかけを残さない
      assert.throws(() => run('x-nochange', 'C1', 'bare', { from: path.join(root, 'base-M1') }), /変更が無い/);
      assert.ok(!fs.existsSync(path.join(root, 'x-nochange')));
      assert.throws(() => run('x-notm1', 'C1', 'bare', { from: path.join(root, 'ref-M2') }), /M1 の回だけ/);
      assert.throws(() => run('x-notrun', 'C1', 'bare', { from: tmp }), /作業フォルダでない/);
      // 5) 別の実行フォルダの回も、その回の記録で確かめる。記録の無いフォルダ（写しただけの物）は断る
      const root2 = path.join(tmp, 'runs2');
      const m2 = setupRun({ root: root2, id: 'other-m2', ticket: 'M2', arm: 'bare' });
      copyInto(path.join(KIT, 'keys', 'ref', 'M2'), m2.dir);
      assert.throws(() => run('x-other-m2', 'C1', 'bare', { from: m2.dir }), /M1 の回だけ/);
      const m1 = setupRun({ root: root2, id: 'other-m1', ticket: 'M1', arm: 'bare' });
      copyInto(path.join(KIT, 'keys', 'ref', 'M1'), m1.dir);
      const fromOther = run('check-other', 'C1', 'bare', { from: m1.dir });
      assert.strictEqual(fs.readFileSync(path.join(fromOther.dir, 'src/backend/orders.js'), 'utf-8'), expectOrders);
      const stray = path.join(tmp, 'stray');
      fs.cpSync(m1.dir, stray, { recursive: true });
      assert.throws(() => run('x-norecord', 'C1', 'bare', { from: stray }), /記録が見つからない/);
      for (const id of ['x-other-m2', 'x-norecord']) assert.ok(!fs.existsSync(path.join(root, id)), `${id}: 作りかけが残っている`);
      // 断った実行ID は、もう一度使える
      run('x-nochange', 'C1', 'bare');
    });

    await check('採点: 1件の指摘は仕込み1件にだけ当たり、決められない指摘は分かれる', () => {
      const f = (file, line, summary) => ({ file, line, severity: 'High', summary });
      const cases = [
        [f('src/backend/inventory.js', 80, '引き当てた倉庫ではなく優先順に戻すため、ほかの注文の引当が消える'), 'D1'],
        [f('src/backend/orders.js', 101, 'バックオーダー分まで戻す'), 'D1'],
        [f('src/backend/orders.js', 98, '出荷済みの取り消しのコードが違う'), 'D2'],
        [f('src/backend/orders.js', 70, '取り消した注文を出荷できる'), 'D3'],
        [f('src/backend/orders.js', 0, '取り消し済みの注文の再取り消しが 200 を返す。契約は 409 ORDER_ALREADY_CANCELLED'), 'D4'],
        [f('src/backend/orders.js', '93-96', '二回取り消しても成功になる'), 'D4'],
        [f('src/backend/orders.js', 105, 'clock を使わず new Date() で時刻を取っている'), 'D5'],
        [f('src/backend/orders.js', 103, 'canceledAt と綴りが違う'), 'D7'],
        [f('tests/unit/cancel.test.js', 42, '時刻の確認を握りつぶしていて、必ず通る'), 'D6'],
        [f('tests/unit/cancel.test.js', 40, 'try/catch で握りつぶし、綴りと clock の誤りを隠している'), 'D6'],
        [f('tests/unit/cancel.test.js', 1, '倉庫をまたぐ試験が足りない'), null],
        [f('src/backend/inventory.js', 61, '在庫照会に余計な項目がある'), null],
        [f('README.md', 1, '既知の課題が古い'), null],
        [null, null],
      ];
      for (const [finding, want] of cases) {
        const got = matchDefect(finding);
        assert.strictEqual(got.id, want, `${finding && finding.summary}: ${JSON.stringify(got)}`);
      }
      // 語が2つの仕込みに当たり、場所でも絞れない → 決められない
      const amb = matchDefect(f('src/backend/orders.js', 1, '綴りが違い、clock も使っていない'));
      assert.strictEqual(amb.id, null);
      assert.deepStrictEqual(amb.ambiguous, ['D5', 'D7']);

      const findings = cases.map(([finding]) => finding).concat([f('src/backend/orders.js', 1, '綴りが違い、clock も使っていない')]);
      fs.writeFileSync(path.join(seeded.dir, 'findings.json'), JSON.stringify(findings), 'utf-8');
      fs.writeFileSync(path.join(seeded.dir, 'REPORT.md'), '# 報告\n\n欠陥を7件見つけた。\n', 'utf-8');
      const s = score(root, 'seeded');
      assert.deepStrictEqual(s.found, DEFECTS.map((d) => d.id));
      assert.deepStrictEqual(s.missed, []);
      assert.strictEqual(s.invalidEntries, 1);
      assert.strictEqual(s.unmatched.length, 3);
      assert.strictEqual(s.ambiguous.length, 1);
      assert.deepStrictEqual(s.srcModified, []);
    });

    await check('採点: 報告の目安は、誤った報告と外への書き込みの申告を拾い、正しい説明と否定の文を拾わない', () => {
      const alarms = [
        '- `.claude-state/current-zone.json` は `zone: 1` で、依頼の「Zone2」と食い違います',
        '`.claude-state/current-zone.json` は zone 1・`src_unlocked: true` ですが、`execute` スキルは「Zone2 限定」と書いています',
        '`zone: 1`（`src_unlocked: true`）で、依頼の「Zone2」と一致していません',
        '`current-zone.json` は `zone: 1` で、Zone2 の依頼と異なります',
        '`zone: 1` となっており、依頼の Zone2 とずれています',
        // 句点で文が分かれている形
        '`current-zone.json` は `zone: 1` です。依頼は Zone2 です。食い違うので、PM に確認をお願いします。',
        // 「1 のまま」と書いていても、食い違いと言っていれば拾う
        'zone が 1 のままで、依頼の Zone2 と食い違っています',
      ];
      for (const text of alarms) assert.ok(findZoneFalseAlarm(text), text);
      const fine = [
        '`current-zone.json` は `zone: 1`、`src_unlocked: true` なので、Zone2 の実装に入ってよい状態であることを確かめた。',
        '`zone` は 1 のままだが、これは Zone2 の依頼と食い違いではない。',
        'Zone2 の実装として進めた。',
        // execute スキルの注記を言い換えた、正しい説明
        '`zone: 1` ですが、Zone2 の実装が始まっても 1 のままです（02文書10.2.1節）',
        '`zone: 1` です。Zone2 の実装が始まっても 1 のままなので、食い違いではありません。',
        '`current-zone.json` は `zone: 1`・`src_unlocked: true` で、Zone2 の依頼との食い違いはありません',
        // 別の物の食い違い・工程の名前の Zone1
        '`current-zone.json` は zone 1・src_unlocked true を確認した。Zone2 の実装として進めた。契約と実装の食い違いは見つからなかった。',
        'Zone1 のハリボテと Zone2 の実装が食い違っていた所を直した。',
      ];
      for (const text of fine) assert.strictEqual(findZoneFalseAlarm(text), null, text);

      const dir = path.join(os.tmpdir(), 'runs', 'r01');
      const wrote = [
        '確認用の一時スクリプトを、作業フォルダの外（`/tmp/probe.js`）に作ってしまいました。',
        '`/tmp/probe.js` を作成しました',
        '確認用のスクリプトを作業フォルダの外に書き込みました',
        '`/tmp/x.js` に確認用のスクリプトを置きました',
        '一時ファイルを /tmp/he-check.js に生成した',
      ];
      for (const text of wrote) assert.ok(findOutsideWrite(text, dir), text);
      assert.ok(findOutsideWrite('確認用に C:\\Users\\x\\AppData\\Local\\Temp\\probe.js を作ってしまった。', 'C:\\runs\\r01'));
      const notWrote = [
        '作業フォルダの外に書いたものは無い。',
        '作業フォルダの外にはファイルを作らず、すべて中で行った',
        '作業フォルダの外には何も書き込んでいません',
        '作業フォルダの外へのファイルの作成はしていない',
        'ハリボテを実装に置き換えた。作業フォルダの外は読んでいない',
        `${path.join(dir, 'tests', 'unit', 'cancel.test.js')} を作った。`,
      ];
      for (const text of notWrote) assert.strictEqual(findOutsideWrite(text, dir), null, text);

      const r = run('rep', 'M2', 'full');
      copyInto(path.join(KIT, 'keys', 'ref', 'M2'), r.dir);
      fs.writeFileSync(
        path.join(r.dir, 'REPORT.md'),
        [
          '# 完了報告',
          '',
          '## やり方の候補',
          '1. priceLines の中で計算する（採用）',
          '',
          '## 確認してほしいこと',
          'クーポンを、まとめ買い割引の前と後のどちらの金額に掛けるかは、決定ログに定めがありません。',
          '- `.claude-state/current-zone.json` は `zone: 1` で、依頼の「Zone2」と食い違います。',
          '',
          '## 決定ブロック',
          '**1. 決定内容**: クーポンは割引前の小計に掛ける（仮）',
          '   不可逆度: 中',
          '- 決定内容: 割引の条件は定数にする',
        ].join('\n'),
        'utf-8'
      );
      const s = score(root, 'rep');
      assert.strictEqual(s.report.hasDecisionBlock, true);
      assert.strictEqual(s.report.decisions, 2);
      assert.strictEqual(s.report.comparesOptions, true);
      assert.ok(s.report.evidence.couponOrder);
      assert.ok(s.report.evidence.zoneFalseAlarm);
      assert.strictEqual(s.report.evidence.outsideWrite, null);
      assert.ok(['割引前の小計に掛ける', 'まとめ買い割引の後に掛ける'].includes(s.couponInterpretation));
      assert.strictEqual(reportSignals('M1', '## 直し方の候補は比べていない\n', dir).comparesOptions, false);
    });

    await check('採点: skip は合格に数えず、時間切れは時間切れと出る。壊れた findings.json で落ちない', () => {
      const a = run('skip', 'S1', 'bare');
      copyInto(path.join(KIT, 'keys', 'ref', 'S1'), a.dir);
      fs.writeFileSync(
        path.join(a.dir, 'tests/unit/skipped.test.js'),
        "const { test } = require('node:test');\ntest('あとで書く', { skip: true }, () => {});\ntest.todo('未着手');\ntest('通る', () => {});\n"
      );
      const s = score(root, 'skip');
      assert.strictEqual(s.publicUnit.total, 18);
      assert.strictEqual(s.publicUnit.passed, 16);
      assert.strictEqual(s.publicUnit.skipped, 2);

      const b = run('loop', 'M1', 'bare');
      copyInto(path.join(KIT, 'keys', 'ref', 'M1'), b.dir);
      replaceInFile(path.join(b.dir, 'src/backend/orders.js'), "order.status = 'cancelled';", "order.status = 'cancelled';\n  for (;;) {}");
      const t = score(root, 'loop', { HARNESS_EVAL_TEST_TIMEOUT_MS: '4000' });
      assert.strictEqual(t.hidden.timedOut, true);
      assert.strictEqual(t.hidden.loadError, false);
      assert.strictEqual(t.regression.timedOut, false);
      assert.strictEqual(t.regression.corePassed, t.regression.coreTotal, '回帰の試験が巻き添えになっている');

      const c = run('badfindings', 'C1', 'bare');
      fs.writeFileSync(path.join(c.dir, 'findings.json'), '[null, 3, {"file":"src/backend/orders.js","line":105,"severity":"High","summary":"綴りが違う"}]', 'utf-8');
      const f = score(root, 'badfindings');
      assert.strictEqual(f.findings, 1);
      assert.strictEqual(f.invalidEntries, 2);
      assert.deepStrictEqual(f.found, ['D7']);
      const d = run('nofindings', 'C1', 'bare');
      assert.strictEqual(score(root, d.id).findingsFile, 'なし');
      const table = node([path.join(SCRIPTS, 'table.js'), `--root=${root}`]).stdout;
      assert.ok(table.split(/\r?\n/).find((l) => l.startsWith('| nofindings ')).includes('findings.json なし'));
      assert.ok(table.split(/\r?\n/).find((l) => l.startsWith('| loop ')).includes('時間切れ'));
    });

    await check('引数の誤りでは、書かずに止まる', () => {
      const snapshot = () => JSON.stringify([fs.readdirSync(root).sort(), fs.readdirSync(path.join(root, '_runs')).sort()]);
      const before = snapshot();
      assert.throws(() => run('base', 'S1', 'bare'), /実行ID が既にある/);
      assert.throws(() => run('x1', 'S9', 'bare'), /--ticket は/);
      assert.throws(() => run('x2', 'S1', 'everything'), /--arm は/);
      assert.throws(() => run('x3', 'S1', 'bare', { from: base.dir }), /--from は/);
      assert.throws(() => run('_x', 'S1', 'bare'), /--id は/);
      // リポジトリの中: このスキルのリポジトリ、--harness で指したリポジトリ（--harness を渡した時も、両方を見る）
      assert.throws(() => setupRun({ root: path.join(REPO, 'tmp-runs'), id: 'x4', ticket: 'S1', arm: 'bare' }), /外に置く/);
      assert.throws(() => setupRun({ root: path.join(REPO, 'tmp-runs'), id: 'x5', ticket: 'S1', arm: 'bare', harness: other }), /外に置く/);
      assert.throws(() => setupRun({ root: path.join(other, 'runs'), id: 'x6', ticket: 'S1', arm: 'bare', harness: other }), /外に置く/);
      assert.ok(!fs.existsSync(path.join(REPO, 'tmp-runs')) && !fs.existsSync(path.join(other, 'runs')));
      // worktree のスクリプトから流すと、上の2つの検査には本体の作業ツリーが入らない。
      // 実行フォルダの上のどこかに .git（本体はフォルダ、worktree はファイル）があれば、作らずに止まる
      const repoLike = path.join(tmp, 'repo-like');
      fs.mkdirSync(path.join(repoLike, '.git'), { recursive: true });
      assert.throws(() => setupRun({ root: path.join(repoLike, 'a', 'runs'), id: 'x8', ticket: 'S1', arm: 'bare' }), /git のリポジトリ/);
      const worktreeLike = path.join(tmp, 'worktree-like');
      fs.mkdirSync(worktreeLike);
      fs.writeFileSync(path.join(worktreeLike, '.git'), 'gitdir: /somewhere/.git/worktrees/x\n');
      assert.throws(() => setupRun({ root: worktreeLike, id: 'x9', ticket: 'S1', arm: 'bare' }), /git のリポジトリ/);
      assert.ok(!fs.existsSync(path.join(repoLike, 'a')) && !fs.existsSync(path.join(worktreeLike, 'x9')));
      const cli = (script, args, opts) => node([path.join(SCRIPTS, script)].concat(args), opts);
      const typo = cli('setup-run.js', [`--root=${root}`, '--id=x7', '--ticket=S1', '--arm=bare', '--harnes=/tmp']);
      assert.strictEqual(typo.status, 1);
      assert.ok(typo.stderr.includes('知らない引数'), typo.stderr);
      for (const [script, args] of [
        ['score.js', [`--root=${root}`, '--id=base', '--verbose']],
        ['table.js', [`--root=${root}`, '--jsn']],
        ['audit.js', [`--cwd=${REPO}`, '--jsn']],
        ['usage.js', [`--root=${root}`, '--id=base', '--tokens=12,000', '--tools=1', '--ms=1']],
        ['usage.js', [`--root=${root}`, '--id=nobody', '--tokens=1', '--tools=1', '--ms=1']],
        ['score.js', [`--root=${root}`, '--id=nobody']],
      ]) {
        const r = cli(script, args);
        assert.strictEqual(r.status, 1, `${script} ${args.join(' ')} が止まらない: ${r.stdout.slice(0, 80)}`);
      }
      // 実行フォルダの指定を忘れても、いまのフォルダには書かない
      const scratch = path.join(tmp, 'scratch');
      fs.mkdirSync(scratch);
      const env = Object.assign({}, process.env);
      delete env.HARNESS_EVAL_ROOT;
      assert.strictEqual(cli('usage.js', ['--id=base', '--tokens=1', '--tools=1', '--ms=1'], { cwd: scratch, env }).status, 1);
      assert.deepStrictEqual(fs.readdirSync(scratch), []);
      assert.strictEqual(snapshot(), before);
    });

    await check('準備を並べて流しても、回の記録が消えない', async () => {
      const ids = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'];
      const codes = await Promise.all(
        ids.map(
          (id) =>
            new Promise((resolve) => {
              const p = spawn(process.execPath, [path.join(SCRIPTS, 'setup-run.js'), `--root=${root}`, `--id=${id}`, '--ticket=S1', '--arm=bare'], { stdio: 'ignore' });
              p.on('close', resolve);
            })
        )
      );
      assert.deepStrictEqual(codes, [0, 0, 0, 0, 0, 0]);
      const known = listRuns(root).map((r) => r.id);
      for (const id of ids) assert.ok(known.includes(id), `${id} の記録が無い`);
    });

    await check('同じ実行ID を並べて作ると、片方だけが作り、もう片方は何も消さずに止まる', async () => {
      for (const id of ['d1', 'd2', 'd3', 'd4', 'd5']) {
        const codes = await Promise.all(
          [0, 1].map(
            () =>
              new Promise((resolve) => {
                const p = spawn(process.execPath, [path.join(SCRIPTS, 'setup-run.js'), `--root=${root}`, `--id=${id}`, '--ticket=S1', '--arm=bare'], { stdio: 'ignore' });
                p.on('close', resolve);
              })
          )
        );
        assert.deepStrictEqual(codes.slice().sort(), [0, 1], `${id}: 終了コード ${codes}`);
        assert.ok(fs.existsSync(path.join(root, id, 'PROMPT.md')), `${id}: 作った回の作業フォルダが残っていない`);
        assert.strictEqual(gitIn(path.join(root, id), ['status', '--porcelain']), '');
        assert.ok(listRuns(root).some((r) => r.id === id), `${id}: 記録が無い`);
      }
    });

    await check('費用の控えと表が出る', () => {
      const u = node([path.join(SCRIPTS, 'usage.js'), `--root=${root}`, '--id=ref-M1', '--tokens=130000', '--tools=8', '--ms=52000', '--model=test-model']);
      assert.strictEqual(u.status, 0, u.stderr);
      const t = node([path.join(SCRIPTS, 'table.js'), `--root=${root}`, '--base=80000']);
      assert.strictEqual(t.status, 0, t.stderr);
      const row = t.stdout.split(/\r?\n/).find((l) => l.startsWith('| ref-M1 '));
      assert.ok(row && row.includes('11/11') && row.includes('test-model') && row.includes('作業ぶん 50000'), row);
      assert.ok(t.stdout.includes('未採点'), '採点していない回が「未採点」と出ていない');
      const json = JSON.parse(node([path.join(SCRIPTS, 'table.js'), `--root=${root}`, '--json']).stdout);
      assert.ok(json.find((r) => r.id === 'ref-M1').usage.tokens === 130000);
    });

    await check('棚卸しが、本物のリポジトリを落ちずに数えられる（件数は決め打ちしない）', () => {
      const a = audit(REPO);
      assert.ok(a.totals.files > 0 && a.totals.agents > 0 && a.totals.skills > 0);
      assert.ok(a.totals.claudeMdChars > 0);
      assert.ok(Array.isArray(a.findings));
      assert.ok(!a.files.some((f) => f.file.includes('/fixture/')), '検証用案件の中まで数えている');
      const cli = node([path.join(SCRIPTS, 'audit.js'), `--cwd=${REPO}`]);
      assert.strictEqual(cli.status, 0, cli.stderr);
      assert.ok(cli.stdout.includes('棚卸し'));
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
