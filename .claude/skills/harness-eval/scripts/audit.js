#!/usr/bin/env node
'use strict';

/**
 * audit.js（harness-eval Skill 同梱スクリプト）
 *
 * 【目的・理由】
 * モデルが新しくなった時に、毎回読まれる資料（CLAUDE.md・エージェント定義・スキル）を棚卸しする。
 * 古いモデル向けに足した書き方が残っていないかを、分量と目印の語で数え、どこから読み直すかの当たりを付ける。
 * 見る観点は、Anthropic の「Unhobbling agent harnesses」（2026-12-08）と各モデルのプロンプトの手引きに合わせた。
 *
 * 【影響範囲】
 * 読み取り専用。ファイルを作らない・書き換えない。出力は標準出力だけ。
 *
 * 【前提条件・制約】
 * - 数えているのは語の一致で、意味は見ていない。「件数が多い＝悪い」ではない（守るべき決まりに MUST が付くのは正しい）。
 *   どの記述を削るかは、読んで決め、削る前と後を harness-eval の試験で比べる。
 * - 文面だけが対象。hook・settings.json の中身、レビューや委譲の段数のような「仕組みの形」は数えない
 *   （Claude Code の `/doctor prompt-audit` と、`claude-api` スキルの harness-audit が別に見る）。
 * - 文字数は Unicode の文字数。トークン数ではない（日本語はおおむね文字数に比例するが、同じではない）。
 *
 * 【使い方】
 *   node audit.js [--cwd=<リポジトリのルート>] [--json]
 *
 * 【契約】
 * 未設定。点検の補助で、どの Gate の分母・分子にも使われていない。
 */

const fs = require('fs');
const path = require('path');
const { UsageError, parseArgs } = require('./common');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'worktrees', 'v2-staging', 'fixture']);

const PATTERNS = {
  boosters: /MUST NOT|MUST|IMPORTANT|CRITICAL|NEVER|ALWAYS|必ず|絶対|厳禁|禁止/g,
  devHistory: /版数[:：]\s*M\d|M\d\s*(?:雛形|実装|で実装|で判明|で修正|で内容|で配線)|動作確認（M\d|移行元[:：]|cutover-v2|実配置|版1\.\d/g,
  sectionRefs: /\d{2}文書[\d.]*\d+(?:\.\d+)*節?|\d+\.\d+(?:\.\d+)*節|\d+章/g,
  rituals: /再確認|ダブルチェック|二重チェック|もう一度確認|念のため|ウォームアップ/g,
  htmlComments: /<!--/g,
};

function walk(dir, visit) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_err) {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), visit);
    } else {
      visit(path.join(dir, e.name));
    }
  }
}

function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return { fm, body: text.slice(m[0].length) };
}

function count(text, re) {
  return (text.match(re) || []).length;
}

/** 番号つきの手順が4つ以上続く所の数と、いちばん長い続きの長さ。 */
function fixedSteps(body) {
  let blocks = 0;
  let longest = 0;
  let run = 0;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*\d+[.．)]\s+\S/.test(line)) {
      run += 1;
    } else if (line.trim() !== '' && !/^\s{2,}\S/.test(line)) {
      if (run >= 4) blocks += 1;
      longest = Math.max(longest, run);
      run = 0;
    }
  }
  if (run >= 4) blocks += 1;
  return { blocks, longest: Math.max(longest, run) };
}

function kindOf(rel) {
  if (rel === '.claude/CLAUDE.md' || rel === 'CLAUDE.md') return 'claude-md';
  if (/^\.claude\/agents\/[^/]+\.md$/.test(rel)) return 'agent';
  if (/(^|\/)\.claude\/skills\/[^/]+\/SKILL\.md$/.test(rel)) return rel.startsWith('.claude/skills/') ? 'skill' : 'scoped-skill';
  if (/^\.claude\/commands\/[^/]+\.md$/.test(rel)) return 'command';
  if (/^\.claude\/docs\/[^/]+\.md$/.test(rel)) return 'shared-doc';
  return null;
}

function audit(cwd) {
  const files = [];
  walk(cwd, (full) => {
    const rel = path.relative(cwd, full).replace(/\\/g, '/');
    const kind = kindOf(rel);
    if (!kind) return;
    const text = fs.readFileSync(full, 'utf-8').replace(/^\uFEFF/, '');
    const { fm, body } = splitFrontmatter(text);
    const steps = fixedSteps(body);
    files.push({
      file: rel,
      kind,
      lines: text.split(/\r?\n/).length,
      chars: Array.from(text).length,
      bodyChars: Array.from(body).length,
      descriptionChars: Array.from(fm.description || '').length,
      frontmatter: fm,
      boosters: count(body, PATTERNS.boosters),
      devHistory: count(body, PATTERNS.devHistory),
      sectionRefs: count(body, PATTERNS.sectionRefs),
      rituals: count(body, PATTERNS.rituals),
      htmlComments: count(body, PATTERNS.htmlComments),
      stepBlocks: steps.blocks,
      longestSteps: steps.longest,
    });
  });
  files.sort((a, b) => a.file.localeCompare(b.file));

  const of = (kind) => files.filter((f) => f.kind === kind);
  const sum = (list, key) => list.reduce((n, f) => n + f[key], 0);
  const claudeMd = of('claude-md');
  const agents = of('agent');
  const skills = of('skill').concat(of('scoped-skill'));
  const invocable = skills.filter((f) => f.frontmatter['disable-model-invocation'] !== 'true');

  const claudeText = claudeMd.map((f) => fs.readFileSync(path.join(cwd, f.file), 'utf-8')).join('\n');
  const agentTexts = agents.map((f) => ({ f, text: fs.readFileSync(path.join(cwd, f.file), 'utf-8') }));

  const findings = [];
  const loaders = agents.filter((f) => f.frontmatter.omitClaudeMd !== 'true');
  if (claudeMd.length && loaders.length) {
    findings.push({
      id: 'claude-md-in-subagents',
      text: `CLAUDE.md（${sum(claudeMd, 'chars')} 字）は、サブエージェント ${loaders.length} 種の起動のたびにも読み込まれる（定義に omitClaudeMd: true を書いたものは読まない）。主スレッド向けの指示が、サブエージェントの定義と食い違っていないかを見る`,
    });
  }
  const memoryClaims = agentTexts.filter(({ f, text }) => /agent-memory\s*\n+\s*あり/.test(text) && !f.frontmatter.memory).map(({ f }) => f.file);
  if (memoryClaims.length) {
    findings.push({
      id: 'memory-claim-without-config',
      text: `本文に「agent-memory あり」と書かれているが、frontmatter に memory の指定が無い定義が ${memoryClaims.length} 件ある（指定が無ければ、エージェントの記憶は働かない）`,
      files: memoryClaims,
    });
  }
  if (/実配置は行っていない/.test(claudeText) && agentTexts.some(({ text }) => /切替（M6）は済み/.test(text))) {
    findings.push({ id: 'stale-deployment-note', text: 'CLAUDE.md は「実配置は行っていない」、エージェント定義は「切替（M6）は済み」と書いていて、食い違う' });
  }
  const noEffort = agents.filter((f) => !f.frontmatter.effort);
  if (noEffort.length) {
    findings.push({
      id: 'effort-not-set',
      text: `effort の指定が無い定義が ${noEffort.length} 件ある。主スレッドと違うモデルで動くサブエージェントは、そのモデルの既定の effort で動く。既定はモデルの版で変わる`,
    });
  }
  const history = files.filter((f) => f.devHistory > 0);
  if (history.length) {
    findings.push({
      id: 'dev-history-notes',
      text: `作った時の経過メモ（版数・M0〜M6・動作確認・移行元 など）が残る資料が ${history.length}/${files.length} 件ある（合計 ${sum(history, 'devHistory')} か所）`,
    });
  }
  const stepFiles = files.filter((f) => f.stepBlocks > 0);
  if (stepFiles.length) {
    findings.push({
      id: 'fixed-steps',
      text: `番号つきの手順が4つ以上続く資料が ${stepFiles.length} 件ある。順番や網羅が要る手順かどうかを読んで確かめる`,
      files: stepFiles.map((f) => `${f.file}（最長 ${f.longestSteps}）`),
    });
  }

  return {
    tool: 'harness-audit',
    schema: 1,
    generatedAt: new Date().toISOString(),
    totals: {
      files: files.length,
      claudeMdChars: sum(claudeMd, 'chars'),
      agents: agents.length,
      agentBodyChars: sum(agents, 'bodyChars'),
      agentDescriptionChars: sum(agents, 'descriptionChars'),
      skills: skills.length,
      skillBodyChars: sum(skills, 'bodyChars'),
      skillDescriptionChars: sum(invocable, 'descriptionChars'),
      // 主スレッドが毎回読む量の目安: CLAUDE.md ＋ 一覧に出るスキルとエージェントの説明文。
      mainAlwaysChars: sum(claudeMd, 'chars') + sum(invocable, 'descriptionChars') + sum(agents, 'descriptionChars'),
      boosters: sum(files, 'boosters'),
      devHistory: sum(files, 'devHistory'),
      sectionRefs: sum(files, 'sectionRefs'),
      htmlComments: sum(files, 'htmlComments'),
    },
    agentModels: agents.map((f) => ({ file: f.file, model: f.frontmatter.model || '(指定なし)', effort: f.frontmatter.effort || '(指定なし)', bodyChars: f.bodyChars })),
    findings,
    files,
  };
}

function render(a) {
  const t = a.totals;
  const out = [];
  out.push('[harness-audit] 毎回読まれる資料の棚卸し（読み取り専用。語の一致で数えた目安）');
  out.push(`資料 ${t.files} 件／エージェント定義 ${t.agents} 件（本文 計 ${t.agentBodyChars} 字）／スキル ${t.skills} 件（本文 計 ${t.skillBodyChars} 字）`);
  out.push(`主スレッドが毎回読む量の目安: ${t.mainAlwaysChars} 字（CLAUDE.md ${t.claudeMdChars} ＋ スキルの説明 ${t.skillDescriptionChars} ＋ エージェントの説明 ${t.agentDescriptionChars}）`);
  out.push(`サブエージェント1回の起動で読む量の目安: CLAUDE.md ${t.claudeMdChars} 字 ＋ その定義の本文（${a.agentModels.map((m) => m.bodyChars).sort((x, y) => x - y)[0]}〜${a.agentModels.map((m) => m.bodyChars).sort((x, y) => y - x)[0]} 字）`);
  out.push(`目印の語: 強調（MUST・必ず 等）${t.boosters}／経過メモ ${t.devHistory}／設計書の節への参照 ${t.sectionRefs}／HTML コメント ${t.htmlComments}`);
  out.push('');
  out.push('■ 読んで確かめる所');
  if (!a.findings.length) out.push('（目印に当たる所は無かった）');
  for (const f of a.findings) {
    out.push(`- ${f.text}`);
    for (const file of (f.files || []).slice(0, 12)) out.push(`    ${file}`);
  }
  out.push('');
  out.push('■ モデルと effort の指定');
  for (const m of a.agentModels) out.push(`- ${m.file}: model ${m.model}、effort ${m.effort}`);
  out.push('');
  out.push('■ 分量の多い順（上位10件）');
  for (const f of a.files.slice().sort((x, y) => y.chars - x.chars).slice(0, 10)) {
    out.push(`- ${f.file}: ${f.chars} 字、強調 ${f.boosters}、経過メモ ${f.devHistory}、節の参照 ${f.sectionRefs}`);
  }
  return out.join('\n');
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), { values: ['cwd'], flags: ['json'] });
    if (args.cwd !== undefined && !fs.existsSync(args.cwd)) throw new UsageError(`--cwd のフォルダがありません: ${args.cwd}`);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`[harness-audit] ${err.message}`);
    process.exit(1);
  }
  const cwd = path.resolve(args.cwd !== undefined ? args.cwd : process.cwd());
  const result = audit(cwd);
  console.log(args.json ? JSON.stringify(result, null, 2) : render(result));
}

if (require.main === module) main();

module.exports = { audit, render, fixedSteps };
