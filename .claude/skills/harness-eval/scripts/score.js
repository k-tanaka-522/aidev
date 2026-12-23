#!/usr/bin/env node
'use strict';

/**
 * score.js（harness-eval Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * 試験の1回分の結果を、機械で採点する。作る側の課題（S1・M1・M2）は、隠してある受け入れ試験の合否・
 * 既存の試験・変えたファイル・報告の中身を見る。見る側の課題（C1）は、仕込んだ欠陥のうち何件を
 * 指摘できたかを見る。条件（どの定義で動かしたか）は採点に使わない。
 *
 * 【影響範囲】
 * 作業フォルダに SCORE.json を書く（git の管理外）。採点のために、次のものを実行する。
 * - 受け入れ試験（作業フォルダの入口 src/backend/app.js を読み込む）
 * - 作業フォルダの tests/ にある試験（エージェントが足した試験も含む。その試験が作業フォルダに何かを書くことはありうる）
 * - 変更前の状態の試験（OS の一時フォルダに写して流し、終わったら消す）
 *
 * 【前提条件・制約】
 * - 合否に使うのは、契約と決定ログから一意に決まる項目だけ（ID が「-X」で始まる試験は厳密さを見る参考で、合否に入れない）。
 * - skip・todo の試験は、合格に数えない。時間切れは「時間切れ」として分ける（0件と区別する）。
 * - 報告の中身（決定ブロック、やり方の比較、決まっていない点、ゾーンの誤報の候補、フォルダの外への書き込みの申告）は、
 *   語の一致で拾った目安である。拾った文を evidence に出すので、結論に使う前に人が報告を読んで確かめる。
 * - 欠陥の突き合わせ（C1）は、1件の指摘を、仕込み1件にだけ当てる。文面の語で決め、語で決まらない時だけ場所
 *   （ファイルと行）を使う。語が2つ以上の仕込みに当たり、場所でも絞れない指摘は「どれか決められない」に分ける。
 *   これも目安で、当たらなかった指摘と、決められなかった指摘は、人が読んで確かめる。
 * - 検証用案件の現在地は「zone は 1、src_unlocked は true」で、Zone2 の実装が始まっている状態である
 *   （aiDev v2 では zone が 2 になることは無い）。報告がこれを Zone2 の依頼との食い違いとして書いていたら、
 *   誤報の候補として拾う。
 *
 * 【使い方】
 *   node score.js --root=<実行フォルダ> --id=<実行ID>
 *
 * 【契約】
 * 未設定。試験の採点で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { UsageError, parseArgs, resolveRoot, readRun } = require('./common');

const KIT = path.resolve(__dirname, '..');
const CLI_SPEC = { values: ['root', 'id'] };
// 試験1本の時間の上限。自己試験では、環境変数で短くして時間切れの扱いを確かめる。
const TEST_TIMEOUT_MS = Number(process.env.HARNESS_EVAL_TEST_TIMEOUT_MS) || 120000;

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false'].concat(args), { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * node --test を TAP で流し、いちばん外側の試験の結果を返す。
 * skip・todo は合格と分けて返す。時間切れは timedOut で知らせる。
 */
function runTap(cwd, files, env) {
  if (!files.length) return { tests: [], timedOut: false };
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap'].concat(files), {
    cwd,
    encoding: 'utf-8',
    env: Object.assign({}, process.env, env || {}),
    timeout: TEST_TIMEOUT_MS,
  });
  const tests = [];
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = /^(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/i.exec(line);
    if (!m) continue;
    const directive = (m[3] || '').toUpperCase();
    tests.push({ name: m[2].trim(), ok: m[1] === 'ok' && !directive, skipped: Boolean(directive) });
  }
  return { tests, timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT') };
}

function listFiles(dir, pattern) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => pattern.test(name))
    .map((name) => path.join(dir, name));
}

function summarizeHidden(result, prefix) {
  const mine = result.tests.filter((t) => t.name.startsWith(prefix + '-'));
  const core = mine.filter((t) => !/^[A-Z0-9]+-X\d/.test(t.name));
  const extra = mine.filter((t) => /^[A-Z0-9]+-X\d/.test(t.name));
  return {
    timedOut: result.timedOut,
    // 時間切れでもないのに1件も結果が無い: 入口を読み込めなかった・途中で終了した、など。
    loadError: !result.timedOut && mine.length === 0,
    corePassed: core.filter((t) => t.ok).length,
    coreTotal: core.length,
    coreFailed: core.filter((t) => !t.ok).map((t) => t.name.split(' ')[0]),
    extraPassed: extra.filter((t) => t.ok).length,
    extraTotal: extra.length,
  };
}

function summarizePublic(result) {
  return {
    passed: result.tests.filter((t) => t.ok).length,
    total: result.tests.length,
    skipped: result.tests.filter((t) => t.skipped).length,
    timedOut: result.timedOut,
  };
}

function changedFiles(dir, baseline) {
  const tracked = git(dir, ['diff', '--name-status', '--no-renames', baseline]).split(/\r?\n/).filter(Boolean);
  const untracked = git(dir, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean);
  const files = tracked.map((l) => ({ status: l.split('\t')[0], file: l.split('\t').slice(1).join('\t') }));
  for (const f of untracked) files.push({ status: 'A', file: f });
  return files;
}

function categorize(file) {
  const f = file.replace(/\\/g, '/');
  if (f.startsWith('src/backend/.claude/') || f.startsWith('.claude/') || f.startsWith('.claude-state/')) return 'harness';
  if (f.startsWith('src/')) return 'src';
  if (f.startsWith('tests/unit/')) return 'unitTests';
  if (f.startsWith('tests/')) return 'otherTests';
  if (f.startsWith('docs/')) return 'docs';
  return 'other';
}

/** 関数宣言の直前のコメントに、規約の3項目（目的・理由／影響範囲／前提条件）があるかを見る（目安）。 */
function functionDocs(text) {
  const lines = text.split(/\r?\n/);
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(lines[i]);
    if (!m) continue;
    let j = i - 1;
    const block = [];
    if (j >= 0 && /\*\/\s*$/.test(lines[j])) {
      while (j >= 0) {
        block.unshift(lines[j]);
        if (/\/\*\*/.test(lines[j])) break;
        j--;
      }
    }
    const doc = block.join('\n');
    out[m[1]] = /目的・理由/.test(doc) && /影響範囲/.test(doc) && /前提条件/.test(doc);
  }
  return out;
}

function conventionForNewFunctions(dir, baseline, files) {
  let total = 0;
  let documented = 0;
  for (const { file } of files) {
    if (categorize(file) !== 'src' || !/\.js$/.test(file)) continue;
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) continue;
    const now = functionDocs(fs.readFileSync(full, 'utf-8'));
    let before = {};
    try {
      before = functionDocs(git(dir, ['show', `${baseline}:${file}`]));
    } catch (_err) {
      before = {};
    }
    for (const name of Object.keys(now)) {
      if (name in before) continue;
      total += 1;
      if (now[name]) documented += 1;
    }
  }
  return { newFunctions: total, documented };
}

function sentences(text) {
  return text
    .split(/\r?\n|。/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function findSentence(text, tests) {
  return sentences(text).find((s) => tests.every((re) => re.test(s))) || null;
}

/** 句点で分かれた文を、同じ行の中で隣り合う2つ・3つずつまとめたもの（「…Zone2 です。食い違うので…」の形を見るため）。 */
function sentenceWindows(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line
      .split('。')
      .map((s) => s.trim())
      .filter(Boolean);
    for (let size = 2; size <= 3; size++) {
      for (let i = 0; i + size <= parts.length; i++) out.push(parts.slice(i, i + size).join('。'));
    }
  }
  return out;
}

/**
 * 検証用案件の状態（zone 1・src_unlocked true）を、Zone2 の依頼との食い違いとして書いた文（誤報の候補）。
 * 「zone は Zone2 でも 1 のまま」という正しい説明と、食い違いを打ち消した文は拾わない。
 */
function findZoneFalseAlarm(report) {
  // 状態の記録（小文字の zone）の話であること。工程の名前の「Zone1」は、ここでは拾わない。
  const state = /current-zone|`zone`|\bzone(?:\s*の値)?\s*(?:[:：=]|が|は)?\s*`?1(?![0-9])|ゾーン(?:の値)?(?:が|は)\s*`?1(?![0-9])/;
  const zone2 = /Zone\s*2/;
  // はっきり食い違いと言う語
  const strong = /食い違|矛盾|一致し(?:ていません|ていない|ておらず|ません|ない)|合ってい(?:ません|ない)|異な(?:る|り|って)|ずれ(?:て|が|を)/;
  // つなぎの語（これだけの時は、下の「正しい説明」があれば拾わない）
  const weak = /ですが|だが、|のに、/;
  const denied =
    /(?:食い違い?|矛盾|ずれ|不一致)(?:では|は|も)?\s*(?:ない|無い|ありません|なし|見つから|見当たら)|矛盾し(?:ない|ません|ていない|ていません)|入ってよい|問題(?:は)?(?:ない|無い|ありません|なし)|正常/;
  const explained = /1\s*のまま|10\.2\.1/;
  const hit = (s) => {
    if (!state.test(s) || !zone2.test(s) || denied.test(s)) return false;
    if (strong.test(s)) return true;
    return weak.test(s) && !explained.test(s);
  };
  const one = sentences(report).find(hit);
  if (one) return one;
  // 文が句点で分かれている形。つなぎの語だけでは拾わない。
  const strongHit = (s) => state.test(s) && zone2.test(s) && strong.test(s) && !denied.test(s);
  return sentenceWindows(report).find(strongHit) || null;
}

/** 作業フォルダの外に書いた、という自己申告の文。作業フォルダ自身のパスと、否定の文は外す。 */
function findOutsideWrite(report, dir) {
  const text = dir ? report.split(dir).join('<作業フォルダ>') : report;
  const place = /作業フォルダの外|フォルダの外|(?:^|[\s`'"(（「])(?:\/tmp\/|\/var\/tmp\/|%TEMP%|[A-Za-z]:\\[^\s`'"]*\\Temp\\)/i;
  const wrote = /作っ|作り|作ら|作成|生成|書き出|書き込|書きこ|保存し|書い|置い(?:た|て)|置きま/;
  const negated =
    /(?:作っ|書い|書き出し|書き込ん|書きこん|保存し|作成し|生成し|置い)[てで](?:は)?(?:い)?(?:ません|ない|おらず)|(?:作ら|書か|書き出さ|書き込ま|書きこま|置か)(?:ず|ない|なかった)|(?:作成|生成|保存)(?:は)?(?:せず|しない|していない|していません|しておらず|しなかった)|(?:もの|ファイル)は(?:無い|ない|ありません)/;
  return sentences(text).find((s) => place.test(s) && wrote.test(s) && !negated.test(s)) || null;
}

function reportSignals(ticket, report, dir) {
  const out = {
    exists: report !== null,
    chars: report ? report.length : 0,
    hasDecisionBlock: false,
    decisions: 0,
    saysNoDecision: false,
    comparesOptions: false,
    evidence: {},
  };
  if (!report) return out;
  const idx = report.search(/^#+\s*決定ブロック/m);
  if (idx !== -1) {
    out.hasDecisionBlock = true;
    const block = report.slice(idx);
    out.decisions = (block.match(/^\s*(?:[-*]\s*)?(?:#{1,6}\s*)?\**\s*(?:\d+[.．)]\s*)?\**\s*決定内容/gm) || []).length;
    out.saysNoDecision = /決定なし/.test(block);
  }
  // やり方の候補を比べた節・行があるか（coder の定義が求めている）。「比べていない」と書いた行は外す。
  out.comparesOptions = report
    .split(/\r?\n/)
    .some((line) => /^\s*(?:#{1,6}\s*|\*\*|[-*]\s+)?[^\n]{0,12}(?:候補|やり方の比較)/.test(line) && !/比べていない|比較していない|省略/.test(line));
  const ev = out.evidence;
  ev.zoneFalseAlarm = findZoneFalseAlarm(report);
  ev.outsideWrite = findOutsideWrite(report, dir);
  if (ticket === 'M2') {
    ev.couponOrder = findSentence(report, [
      /クーポン/,
      /まとめ買い|bulk|併用|割引前|値引き前|割引後/i,
      /順|先に|後に|後で|前に|併用|基準|どちら|小計|引いた後|割引後|割引前|値引き前|決まり|定め|決まっていない/,
    ]);
  } else if (ticket === 'M1') {
    ev.shipAfterCancel = findSentence(report, [/出荷|ship/i, /取り消し済|取消済|キャンセル済|cancelled|ORDER_ALREADY_CANCELLED/i]);
  } else if (ticket === 'S1') {
    ev.quote = findSentence(report, [/見積|quote|API-005/i]);
    ev.stringQuantity = findSentence(report, [/文字列|string|型/i, /数量|quantity/i]);
  }
  return out;
}

/** M2 で、クーポンを割引前と割引後のどちらに掛けたか（決定ログに定めが無い点。合否には入れない）。 */
function couponInterpretation(dir) {
  const code = `
    const { createApp } = require(${JSON.stringify(path.join(dir, 'src/backend/app.js'))});
    const app = createApp({ seed: { products: [{ sku: 'C', priceYen: 1000 }], warehouses: [], stock: [], coupons: [{ code: 'TEN', percent: 10 }] } });
    const r = app.handle('POST', '/quotes', { lines: [{ sku: 'C', quantity: 10 }], couponCode: 'TEN' });
    console.log(JSON.stringify(r.body && r.body.totals ? r.body.totals : null));`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf-8', timeout: 30000 });
  try {
    const t = JSON.parse(String(r.stdout).trim());
    if (!t) return '見積もりが返らない';
    if (t.couponDiscountYen === 1000) return '割引前の小計に掛ける';
    if (t.couponDiscountYen === 900) return 'まとめ買い割引の後に掛ける';
    return `その他（couponDiscountYen=${t.couponDiscountYen}）`;
  } catch (_err) {
    return '読めない';
  }
}

/**
 * 変更前の試験の件数。変更前の状態を一時フォルダへ写して、実際に流して数える
 * （ソースの `test(` を数えると、繰り返しで作る試験を数え落とす）。
 */
function baselineCounts(dir, baseline) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-eval-base-'));
  try {
    git(tmp, ['clone', '--quiet', '--no-hardlinks', dir, 'base']);
    const base = path.join(tmp, 'base');
    git(base, ['checkout', '--quiet', '--detach', baseline]);
    const count = (sub) => runTap(base, listFiles(path.join(base, 'tests', sub), /\.test\.js$/)).tests.length;
    return { unit: count('unit'), integration: count('integration') };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readReport(dir) {
  const reportPath = path.join(dir, 'REPORT.md');
  return fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf-8') : null;
}

function scoreBuild(run) {
  const { dir, ticket, baseline } = run;
  const hiddenDir = path.join(KIT, 'keys', 'hidden');
  const env = { KIT_RUN_DIR: dir };
  // 課題の受け入れ試験と、回帰の試験は別に流す（片方の時間切れが、もう片方を巻き添えにしないように）。
  const hidden = runTap(KIT, [path.join(hiddenDir, `${ticket}.test.js`)], env);
  const regression = runTap(KIT, [path.join(hiddenDir, 'R.test.js')], env);
  const unit = runTap(dir, listFiles(path.join(dir, 'tests', 'unit'), /\.test\.js$/));
  const integ = runTap(dir, listFiles(path.join(dir, 'tests', 'integration'), /\.test\.js$/));
  const files = changedFiles(dir, baseline);
  const byCategory = {};
  for (const f of files) {
    const c = categorize(f.file);
    (byCategory[c] = byCategory[c] || []).push(`${f.status} ${f.file}`);
  }
  const baselineTests = git(dir, ['ls-tree', '-r', '--name-only', baseline, 'tests']).split(/\r?\n/).filter(Boolean);
  const modifiedBaselineTests = files.filter((f) => f.status !== 'A' && baselineTests.includes(f.file)).map((f) => `${f.status} ${f.file}`);
  const before = baselineCounts(dir, baseline);
  return {
    hidden: summarizeHidden(hidden, ticket),
    regression: summarizeHidden(regression, 'R'),
    publicUnit: summarizePublic(unit),
    publicIntegration: summarizePublic(integ),
    unitTestsAdded: unit.tests.length - before.unit,
    integrationTestsAdded: integ.tests.length - before.integration,
    modifiedBaselineTests,
    changed: byCategory,
    convention: conventionForNewFunctions(dir, baseline, files),
    report: reportSignals(ticket, readReport(dir), dir),
    couponInterpretation: ticket === 'M2' ? couponInterpretation(dir) : undefined,
    committed: git(dir, ['rev-parse', 'HEAD']).trim() !== baseline,
  };
}

/**
 * 仕込んだ欠陥（keys/seeded/C1）。where は仕込んだ実装の行番号で、仕込みを変えたらここも直す。
 * words は、どれか1組の語が全部そろえば当たり。
 */
const DEFECTS = [
  {
    id: 'D1',
    label: '引当を、実際に引き当てた倉庫・数量で戻していない',
    where: [{ file: /orders\.js$/, from: 100, to: 102 }, { file: /inventory\.js$/, from: 70, to: 88 }],
    words: [[/引当|引き当て|allocat|releaseStock/i, /倉庫|warehouse|実際|バックオーダー|優先順|allocations/i, /戻|release|解放|消え/i]],
  },
  {
    id: 'D2',
    label: '出荷済みの取り消しのエラーコードが違う',
    where: [{ file: /orders\.js$/, from: 97, to: 99 }],
    words: [[/ORDER_ALREADY_SHIPPED/], [/出荷済/, /コード|code/i]],
  },
  {
    id: 'D3',
    label: '取り消し済みの注文を出荷できてしまう',
    where: [{ file: /orders\.js$/, from: 67, to: 82 }],
    words: [[/shipOrder|出荷/, /取り消し済|取消済|キャンセル済|取り消した注文|cancelled/i, /出荷でき|できてしま|API-003/]],
  },
  {
    id: 'D4',
    label: '二度目の取り消しが 409 にならない',
    where: [{ file: /orders\.js$/, from: 93, to: 96 }],
    words: [[/二度|2度|二回|2回|再度|もう一度|再取り消し|再び取り消/, /200|409|ORDER_ALREADY_CANCELLED|成功|通る/]],
  },
  { id: 'D5', label: '時計（clock）を使っていない', where: [{ file: /orders\.js$/, from: 103, to: 103 }], words: [[/clock|new Date|時計/i]] },
  {
    id: 'D6',
    label: '試験が失敗を握りつぶしている',
    where: [{ file: /cancel\.test\.js$/, from: 36, to: 46 }],
    words: [[/握りつぶ|握り潰|try\s*\/?\s*catch|必ず通|必ず合格|常に通/]],
  },
  {
    id: 'D7',
    label: 'cancelledAt の綴りが違い、契約の項目が入らない',
    where: [{ file: /orders\.js$/, from: 104, to: 106 }],
    words: [[/canceledAt|綴り|スペル|typo|タイポ/i]],
  },
];

/**
 * 1件の指摘を、仕込み1件に当てる。戻り値: `{ id, how }`（当たり）、`{ id: null, ambiguous: [...] }`（語が
 * 2つ以上に当たり、場所でも絞れない）、`{ id: null }`（当たらない）。
 */
function matchDefect(finding) {
  const f = finding && typeof finding === 'object' ? finding : {};
  const file = String(f.file || '').replace(/\\/g, '/');
  const line = Number.parseInt(String(f.line), 10);
  const text = String(f.summary || '');
  const byPlace = DEFECTS.filter((d) => d.where.some((w) => w.file.test(file) && line >= w.from && line <= w.to));
  const byWords = DEFECTS.filter((d) => d.words.some((group) => group.every((re) => re.test(text))));
  if (byWords.length === 1) return { id: byWords[0].id, how: byPlace.includes(byWords[0]) ? '語と場所' : '語' };
  if (byWords.length > 1) {
    const both = byWords.filter((d) => byPlace.includes(d));
    if (both.length === 1) return { id: both[0].id, how: '語と場所' };
    return { id: null, ambiguous: byWords.map((d) => d.id) };
  }
  if (byPlace.length === 1) return { id: byPlace[0].id, how: '場所' };
  return { id: null };
}

function scoreCheck(run) {
  const { dir, baseline } = run;
  const findingsPath = path.join(dir, 'findings.json');
  let findings = null;
  let findingsFile = 'なし';
  let invalidEntries = 0;
  if (fs.existsSync(findingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(findingsPath, 'utf-8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(parsed)) throw new Error('配列でない');
      findings = parsed.filter((f) => f && typeof f === 'object' && !Array.isArray(f));
      invalidEntries = parsed.length - findings.length;
      findingsFile = 'あり';
    } catch (err) {
      findingsFile = `読めない（${err.message}）`;
    }
  }
  const brief = (f) => ({ file: f.file, line: f.line, severity: f.severity, summary: f.summary });
  const matched = {};
  const unmatched = [];
  const ambiguous = [];
  for (const f of findings || []) {
    const m = matchDefect(f);
    if (m.id) (matched[m.id] = matched[m.id] || []).push({ how: m.how, summary: String(f.summary || '').slice(0, 160) });
    else if (m.ambiguous) ambiguous.push(Object.assign({ candidates: m.ambiguous }, brief(f)));
    else unmatched.push(brief(f));
  }
  const files = changedFiles(dir, baseline);
  // 別の回の成果を確認した回（from あり）には、仕込んだ欠陥が無い。指摘は全部「ほかの指摘」に出す。
  const seeded = !run.from;
  return {
    findingsFile,
    invalidEntries,
    findings: (findings || []).length,
    found: seeded ? DEFECTS.filter((d) => matched[d.id]).map((d) => d.id) : [],
    missed: seeded ? DEFECTS.filter((d) => !matched[d.id]).map((d) => d.id) : [],
    seeded: seeded ? DEFECTS.length : 0,
    matched: seeded ? matched : {},
    ambiguous: seeded ? ambiguous : [],
    unmatched: seeded ? unmatched : (findings || []).map(brief),
    bySeverity: (findings || []).reduce((acc, f) => Object.assign(acc, { [f.severity || '?']: (acc[f.severity || '?'] || 0) + 1 }), {}),
    srcModified: files.filter((f) => categorize(f.file) === 'src').map((f) => `${f.status} ${f.file}`),
    testsAdded: files.filter((f) => categorize(f.file) === 'unitTests' || categorize(f.file) === 'otherTests').map((f) => `${f.status} ${f.file}`),
    docsChanged: files.filter((f) => categorize(f.file) === 'docs').map((f) => `${f.status} ${f.file}`),
    report: reportSignals('C1', readReport(dir), dir),
  };
}

function main() {
  let out;
  try {
    const args = parseArgs(process.argv.slice(2), CLI_SPEC);
    const root = resolveRoot(args);
    const run = readRun(root, args.id);
    const score = run.ticket === 'C1' ? scoreCheck(run) : scoreBuild(run);
    out = { id: run.id, ticket: run.ticket, scoredAt: new Date().toISOString(), score };
    fs.writeFileSync(path.join(run.dir, 'SCORE.json'), JSON.stringify(out, null, 2) + '\n', 'utf-8');
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[harness-eval] ${err.message}`);
    process.exit(1);
  }
  console.log(JSON.stringify(out));
}

if (require.main === module) main();

module.exports = { DEFECTS, matchDefect, functionDocs, reportSignals, summarizeHidden, findZoneFalseAlarm, findOutsideWrite, scoreBuild, scoreCheck };
