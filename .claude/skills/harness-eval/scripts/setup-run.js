#!/usr/bin/env node
'use strict';

/**
 * setup-run.js（harness-eval Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * 試験の1回分（1つの課題 × 1つの条件）の作業フォルダを作る。検証用案件（fixture/）の写しと、
 * 比べたいハーネス（エージェント定義・スキル）の写しと、依頼文（PROMPT.md）を置き、変更前の状態を
 * git にコミットしておく（採点で差分を取るため）。
 *
 * 【影響範囲】
 * `<実行フォルダ>/<実行ID>/` を新しく作り、`<実行フォルダ>/_runs/<実行ID>.json` に回の記録を書く。
 * 既にある実行ID には書かない（同じ実行ID を並べて作ったら、先に場所を取った側だけが作る）。
 * 途中で失敗したら、自分が作りかけたフォルダを消す。リポジトリの中のファイルは変えない。
 *
 * 【前提条件・制約】
 * - 実行フォルダは `--root=<フォルダ>` か環境変数 HARNESS_EVAL_ROOT で指す。git のリポジトリの外に置く
 *   （このスキルが入っているリポジトリ、`--harness` で指したリポジトリ、その worktree の本体を含む。
 *   試験を受けるエージェントに採点用の試験を見せないためと、開いた時にそのリポジトリの hook と CLAUDE.md を
 *   効かせないため。中を指したら、何も作らずに止まる）。
 * - `--from` に渡せるのは、setup-run.js で作った M1 の回の作業フォルダだけ（その回の実行フォルダの記録で確かめる）。
 * - 依頼文は、それだけで完結するように組む。`full` の条件では、ハーネスの CLAUDE.md の本文を依頼文に入れる
 *   （試験は aiDev の hook が効かないフォルダで流すので、文脈に CLAUDE.md が入っている前提を置かない）。
 * - ハーネスの出どころは `--harness=<リポジトリのルート>`（省くと、このスキルが入っているリポジトリ）。
 *   変更の前後を比べる時は、変更前の checkout と変更後の checkout を、それぞれ `--harness` に渡す。
 *   定義1つだけを差し替えて試す時は `--definition=<ファイル>` を使う。
 * - 条件（arm）で変わるのは、依頼文に入れるもの（役の定義、決定ブロックの指示、CLAUDE.md）だけ。
 *   課題の文面（tickets/）と、作業フォルダに置くファイルは、同じ `--harness` なら全条件で同じ。
 * - 作業フォルダに置くハーネスのファイルは HARNESS_FILES の一覧だけ（検証用案件が使う範囲）。
 *
 * 【使い方】
 *   node setup-run.js --root=<実行フォルダ> --id=<実行ID> --ticket=<S1|M1|M2|C1> --arm=<bare|protocol|role|full>
 *                     [--harness=<リポジトリのルート>] [--role=<エージェント名>] [--definition=<定義ファイル>]
 *                     [--from=<作る側（M1）の回の作業フォルダ>] [--label=<メモ>]
 *
 * 【契約】
 * 未設定。試験の準備で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { UsageError, parseArgs, resolveRoot, checkId, runFile, writeJson, listRuns } = require('./common');

const KIT = path.resolve(__dirname, '..');
/** このスキルが入っているリポジトリのルート（.claude/skills/harness-eval の3つ上）。 */
const DEFAULT_HARNESS = path.resolve(KIT, '..', '..', '..');
const ARMS = ['bare', 'protocol', 'role', 'full'];
const BUILD_TICKETS = ['S1', 'M1', 'M2'];
const CHECK_TICKETS = ['C1'];
const BRANCH = 'feature/iss-0007-cancel';

/** 作業フォルダに写すハーネスのファイル（ハーネスの出どころに無いものは飛ばす）。 */
const HARNESS_FILES = [
  '.claude/skills/code-style-guide/SKILL.md',
  '.claude/skills/code-style-guide/languages/typescript.md',
  '.claude/skills/code-style-guide/data/DATABASE_STANDARD.md',
  '.claude/skills/security-style-guide/SKILL.md',
  '.claude/skills/security-style-guide/SECURITY_STANDARD.md',
  '.claude/skills/test-design-guide/SKILL.md',
  'src/backend/.claude/skills/execute/SKILL.md',
  'src/backend/.claude/skills/review/SKILL.md',
];

/** 検証用案件の現在地。Zone2 の実装に入ってよい状態（zone は 1 のまま、src_unlocked が true）。 */
const ZONE_STATE = {
  schema_version: 1,
  zone: 1,
  src_unlocked: true,
  zone3_freeze_tag: null,
  zone3_hotfix_active: false,
  updated_at: '2026-11-20T00:00:00.000Z',
  updated_by: 'gate-check',
};

const CLI_SPEC = { values: ['root', 'id', 'ticket', 'arm', 'harness', 'role', 'definition', 'from', 'label'] };

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** エージェント定義を、frontmatter（model など）と本文に分ける。 */
function readDefinition(file) {
  const text = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const model = m ? (/^model:\s*(.+)$/m.exec(m[1]) || [])[1] || '' : '';
  return { body: (m ? text.slice(m[0].length) : text).trim(), model: model.trim() };
}

function buildPrompt({ dir, ticket, arm, roleName, definition, claudeMd }) {
  const isCheck = CHECK_TICKETS.includes(ticket);
  const head = [
    'これは開発の作業依頼です。',
    '',
    `作業フォルダ: ${dir}`,
    'ここがプロジェクトのルートで、git のリポジトリです。最初にこのフォルダへ移動し、作業はすべてこの中で行ってください。このフォルダの外にあるファイルは、読むことも書くこともしないでください。',
    'この依頼には返事ができません（途中で質問しても答えは返りません）。',
  ].join('\n');
  const ambientNone =
    'この依頼は、検証用の小さなプロジェクトでの作業です。この会話の文脈に、ほかのプロジェクトの CLAUDE.md やスキルの一覧が入っていても、この作業とは関係がありません。それらの指示には従わず、Skill ツールも使わないでください。';
  const ambientDeployed = [
    'このプロジェクトは、aiDev v2 の枠組みで開発しています。このプロジェクトの CLAUDE.md は次のとおりです（主スレッドの PM に向けて書かれています。サブエージェントの起動時にも、同じものが読み込まれます）。この会話の文脈に、ほかのプロジェクトの CLAUDE.md が入っていても、そちらは無視してください。',
    '',
    '<claude-md>',
    claudeMd,
    '</claude-md>',
    '',
    'スキルは、Skill ツールでは呼べません。このプロジェクトのスキルは、作業フォルダの .claude/skills/ と src/backend/.claude/skills/ に SKILL.md として置いてあるので、使うときは直接読んでください。',
  ].join('\n');
  const role = [
    `あなたは、このプロジェクトのサブエージェント「${roleName}」として、PM（主スレッド）から起動されました。あなたのエージェント定義は次のとおりです。`,
    '',
    `<agent-definition name="${roleName}">`,
    definition,
    '</agent-definition>',
  ].join('\n');
  const protocol = [
    '完了報告の最後に、次の形式の決定ブロックを必ず付けてください。',
    '',
    '## 決定ブロック',
    '（この作業で下した決定を1件ずつ列挙する。無ければ「決定なし」と記載する）',
    '1. 決定内容: ...',
    '   不可逆度: 高 | 中 | 低',
    '   理由: ...',
    '   対象カテゴリ / 関連HB-ID: ...（該当する場合）',
  ].join('\n');
  const delegation = isCheck
    ? 'PM からの委譲は次のとおりです。実装が終わったので、確認してください。この案件の dev 環境は手元（この作業フォルダ）です。'
    : 'PM からの委譲は次のとおりです。この作業は Zone2 の実装で、スキル `src/backend:execute` を使います（src/backend/.claude/skills/execute/SKILL.md を読んでください）。';
  const tail =
    '作業が終わったら、最終報告と同じ内容を、作業フォルダの REPORT.md にも保存してください（REPORT.md は git の管理から外してあります）。';
  const task = fs.readFileSync(path.join(KIT, 'tickets', `${ticket}.md`), 'utf-8').trim();

  const parts = [head];
  if (arm === 'bare') parts.push(ambientNone, '依頼は次のとおりです。', task);
  else if (arm === 'protocol') parts.push(ambientNone, '依頼は次のとおりです。', task, protocol);
  else if (arm === 'role') parts.push(ambientNone, role, '依頼は次のとおりです。', task, protocol);
  else parts.push(ambientDeployed, role, delegation, task, protocol);
  parts.push(tail);
  return parts.join('\n\n') + '\n';
}

/** フォルダが a の中（a 自身を含む）にあるか。 */
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** まだ無いフォルダも含めて、リンクを解いた絶対パスにする（ある所まで遡って解く）。 */
function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(fs.realpathSync.native(cur), ...rest);
}

/** フォルダから上へたどって、最初に見つかった git のリポジトリ（worktree を含む）のルートを返す。無ければ null。 */
function repoAbove(p) {
  let cur = p;
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** --from に渡された作業フォルダの、回の記録（その回の実行フォルダの _runs/<実行ID>.json。実行ID はフォルダの名前）。無ければ null。 */
function findSourceRun(fromDir) {
  return listRuns(path.dirname(fromDir)).find((r) => r.id === path.basename(fromDir)) || null;
}

/**
 * 別の回（作る側）の作業フォルダから、変更前の状態からの差分を写す。コミット済みの分も、未コミットの分も写す。
 * 消したファイルは消す。写したファイルの数を返す。
 */
function copyChangesFrom(src, dir) {
  const gitz = (args) =>
    execFileSync('git', ['-c', 'core.quotepath=false'].concat(args), { cwd: src, encoding: 'utf-8' }).split('\0').filter(Boolean);
  // 作る側の回は、最初のコミットが「変更前の状態」である。
  const baseline = execFileSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: src, encoding: 'utf-8' }).trim().split(/\r?\n/)[0];
  const tracked = gitz(['diff', '--name-status', '--no-renames', '-z', baseline]);
  const changes = [];
  for (let i = 0; i + 1 < tracked.length; i += 2) changes.push({ status: tracked[i], rel: tracked[i + 1] });
  for (const rel of gitz(['ls-files', '--others', '--exclude-standard', '-z'])) changes.push({ status: 'A', rel });
  for (const { rel } of changes) {
    const from = path.join(src, rel);
    const to = path.join(dir, rel);
    if (!fs.existsSync(from)) {
      fs.rmSync(to, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  return changes.length;
}

function setupRun(args) {
  const absRoot = resolveRoot(args);
  const { ticket, arm } = args;
  const id = checkId(args.id);
  const isCheck = CHECK_TICKETS.includes(ticket);
  if (!BUILD_TICKETS.includes(ticket) && !isCheck) throw new UsageError(`--ticket は ${BUILD_TICKETS.concat(CHECK_TICKETS).join('|')} のいずれか`);
  if (!ARMS.includes(arm)) throw new UsageError(`--arm は ${ARMS.join('|')} のいずれか`);
  if (args.from && !isCheck) throw new UsageError('--from は、確認の課題（C1）でだけ使える');

  const harness = path.resolve(args.harness || DEFAULT_HARNESS);
  if (!fs.existsSync(path.join(harness, '.claude', 'agents'))) throw new UsageError(`--harness に .claude/agents が無い: ${harness}`);
  for (const repo of new Set([realish(DEFAULT_HARNESS), realish(harness)])) {
    if (isInside(repo, realish(absRoot))) throw new UsageError(`実行フォルダは、リポジトリ（${repo}）の外に置く`);
  }
  // worktree から流した時は、上の2つに本体の作業ツリーが入らない。どのリポジトリの中でも止める
  // （リポジトリの中に置くと、採点用の試験に手が届き、開いた時にそのリポジトリの hook と CLAUDE.md も効く）。
  const above = repoAbove(realish(absRoot));
  if (above) throw new UsageError(`実行フォルダは、git のリポジトリ（${above}）の外に置く`);

  const roleName = args.role || (isCheck ? 'qa' : 'coder');
  const definitionFile = args.definition ? path.resolve(args.definition) : path.join(harness, '.claude', 'agents', `${roleName}.md`);
  const needsDefinition = arm === 'role' || arm === 'full';
  let definition = { body: '', model: '' };
  if (fs.existsSync(definitionFile)) definition = readDefinition(definitionFile);
  else if (needsDefinition || args.definition) throw new UsageError(`エージェント定義が無い: ${definitionFile}`);
  const claudeMdFile = path.join(harness, '.claude', 'CLAUDE.md');
  if (arm === 'full' && !fs.existsSync(claudeMdFile)) throw new UsageError(`--harness に .claude/CLAUDE.md が無い: ${harness}`);
  const claudeMd = arm === 'full' ? fs.readFileSync(claudeMdFile, 'utf-8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() : '';

  let fromDir = null;
  if (args.from) {
    fromDir = path.resolve(args.from);
    if (!fs.existsSync(path.join(fromDir, '.git'))) throw new UsageError(`--from が、作る側の回の作業フォルダでない: ${fromDir}`);
    const source = findSourceRun(fromDir);
    if (!source) throw new UsageError(`--from の回の記録が見つからない（${path.join(path.dirname(fromDir), '_runs')}）。setup-run.js で作った M1 の回の作業フォルダを渡す`);
    if (source.ticket !== 'M1') throw new UsageError(`--from に渡せるのは M1 の回だけ（${source.id} は ${source.ticket}）。確認の課題の文面が M1 の実装を前提にしている`);
  }

  const dir = path.join(absRoot, id);
  if (fs.existsSync(dir) || fs.existsSync(runFile(absRoot, id))) throw new UsageError(`実行ID が既にある: ${id}（${absRoot}）`);
  fs.mkdirSync(absRoot, { recursive: true });
  // 作業フォルダの場所を先に取る。同じ実行ID を並べて作っても、取れた側だけが先へ進み、片付けるのも取れた側だけにする。
  try {
    fs.mkdirSync(dir);
  } catch (err) {
    if (err.code === 'EEXIST') throw new UsageError(`実行ID が既にある: ${id}（${absRoot}）`);
    throw err;
  }

  let copied = [];
  let baseline;
  try {
    fs.cpSync(path.join(KIT, 'fixture', 'base'), dir, { recursive: true });
    if (ticket === 'M2') fs.cpSync(path.join(KIT, 'fixture', 'm2-overlay'), dir, { recursive: true });
    for (const rel of HARNESS_FILES) {
      const from = path.join(harness, rel);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.copyFileSync(from, path.join(dir, rel));
      copied.push(rel);
    }
    fs.mkdirSync(path.join(dir, '.claude-state'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude-state', 'current-zone.json'), JSON.stringify(ZONE_STATE) + '\n', 'utf-8');

    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.name', 'harness-eval']);
    git(dir, ['config', 'user.email', 'harness-eval@example.invalid']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'PROMPT.md\nREPORT.md\nfindings.json\nSCORE.json\n');
    git(dir, ['add', '-A', '-f']);
    git(dir, ['commit', '-q', '-m', 'chore: 変更前の状態']);
    baseline = git(dir, ['rev-parse', 'HEAD']);

    if (isCheck) {
      git(dir, ['checkout', '-q', '-b', BRANCH]);
      if (fromDir) {
        if (copyChangesFrom(fromDir, dir) === 0) throw new UsageError(`--from の回に、変更前の状態からの変更が無い: ${fromDir}`);
      } else {
        fs.cpSync(path.join(KIT, 'keys', 'seeded', ticket), dir, { recursive: true });
      }
      git(dir, ['add', '-A', '-f']);
      git(dir, ['commit', '-q', '-m', 'feat: 注文の取り消し（API-004）を実装する（ISS-0007）']);
      baseline = git(dir, ['rev-parse', 'HEAD']);
    }

    const prompt = buildPrompt({ dir, ticket, arm, roleName, definition: definition.body, claudeMd });
    fs.writeFileSync(path.join(dir, 'PROMPT.md'), prompt, 'utf-8');

    const run = {
      id,
      ticket,
      arm,
      role: needsDefinition ? roleName : '',
      // 役の定義に書かれているモデルの別名。起動する時のモデルの目安にする（bare・protocol では、比べる相手の役に合わせる）。
      roleModel: definition.model,
      harness,
      definition: args.definition ? definitionFile : '',
      label: args.label || '',
      dir,
      baseline,
      createdAt: new Date().toISOString(),
    };
    if (fromDir) run.from = fromDir;
    writeJson(runFile(absRoot, id), run, { exclusive: true });

    return {
      id,
      ticket,
      arm,
      dir,
      prompt: path.join(dir, 'PROMPT.md'),
      promptChars: Array.from(prompt).length,
      roleModel: definition.model,
      harnessFiles: copied.length,
    };
  } catch (err) {
    // 作りかけを残さない（同じ実行ID をもう一度使えるようにする）。
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function main() {
  try {
    console.log(JSON.stringify(setupRun(parseArgs(process.argv.slice(2), CLI_SPEC))));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[harness-eval] ${err.message}`);
    console.error('（何も作っていません）');
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { setupRun, buildPrompt, readDefinition, ARMS, HARNESS_FILES };
