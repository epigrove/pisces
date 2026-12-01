#!/usr/bin/env node
/**
 * Markdown 文档规范检查（2026-12-01）
 *
 * 规则定在 CONTRIBUTING「Documentation conventions」里，这里只负责执行：
 *   1. 双语成对：`X.md`（英文）+ `X.zh-CN.md`（中文）
 *   2. 语言切换行：标准文本、固定位置（H1 之后第 3 行；有 YAML front matter 的紧跟其后）
 *   3. 基础排版：无 CRLF / tab / 行尾空白、文件以换行结尾、代码围栏成对且有语言标记、
 *      标题只升不跳级（只允许 H1→H2→H3…）、表格列数一致、同一列表符号不混用、相对链接可达
 *
 * 用法：node tools/markdown-style.mjs [--root .]
 * 有错退出码 1；CI 与 install.sh 都会跑。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

const args = process.argv.slice(2);
const root = resolve(args.includes('--root') ? args[args.indexOf('--root') + 1] : '.');
const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full);
    else if (name.endsWith('.md')) files.push(full);
  }
}
walk(root);
files.sort();

const issues = [];
const add = (file, kind, detail) => issues.push({ file: relative(root, file), kind, detail });
const zhOf = (f) => (f.endsWith('.zh-CN.md') ? null : `${f.slice(0, -3)}.zh-CN.md`);
const enOf = (f) => (f.endsWith('.zh-CN.md') ? f.slice(0, -9) + '.md' : null);
const switcherOf = (f) => {
  const isZh = f.endsWith('.zh-CN.md');
  const pair = isZh ? enOf(f) : zhOf(f);
  const name = basename(pair);
  return isZh ? `中文 | [English](./${name})` : `[中文](./${name}) | English`;
};

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  // 成对
  const isZh = file.endsWith('.zh-CN.md');
  const pair = isZh ? enOf(file) : zhOf(file);
  if (!existsSync(pair)) add(file, 'pair', `缺配对：${basename(pair)}`);
  // 基础
  if (text.includes('\r')) add(file, 'crlf', '含 CRLF，请用 LF');
  if (!text.endsWith('\n')) add(file, 'eof', '文件末尾缺换行');
  if (text.includes('\t')) add(file, 'tab', '含 tab');
  if (/\n[ \t]+\n/.test(text)) add(file, 'trail', '空行里有空白字符');
  if (text.split('\n').some((l) => /[ \t]+$/.test(l) && !l.endsWith('  '))) add(file, 'trail', '行尾有多余空白');
  if (text.split('\n\n\n').length > 1) add(file, 'blank', '连续两个以上空行');

  // 逐行扫描（跳过代码块）
  let fence = false;
  let fenceOpenLine = 0;
  const fenceOpens = [];
  let prevHeading = 0;
  let h1s = [];
  let tableRows = [];
  let listMarker = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    if (line.trimStart().startsWith('```')) {
      if (!fence) { fenceOpenLine = lineNo; fenceOpens.push({ line: lineNo, lang: line.trimStart().slice(3).trim() }); }
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const heading = /^(#{1,6}) (\S.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (level === 1) h1s.push(lineNo);
      if (prevHeading > 0 && level > prevHeading + 1) add(file, 'heading-jump', `第 ${lineNo} 行 H${prevHeading}→H${level}`);
      prevHeading = level;
    }
    if (/^#{1,6}[^# \n]/.test(line)) add(file, 'heading-space', `第 ${lineNo} 行标题缺空格`);
    if (/^\s*\|/.test(line)) tableRows.push({ line: lineNo, pipes: (line.match(/(?<!\\)\|/g) ?? []).length });
    else if (tableRows.length > 0) {
      const counts = new Set(tableRows.map((r) => r.pipes));
      if (counts.size > 1) add(file, 'table', `表格列数不一致（第 ${tableRows[0].line}–${tableRows[tableRows.length - 1].line} 行）`);
      tableRows = [];
    }
    const list = /^(\s*)([-*+]) /.exec(line);
    if (list) {
      if (listMarker === null) listMarker = list[2];
      else if (list[2] !== listMarker) add(file, 'list-marker', `第 ${lineNo} 行列表符号与前面混用`);
    } else if (line.trim() === '' || /^#{1,6} /.test(line)) listMarker = null;
  }
  if (fence) add(file, 'fence', `第 ${fenceOpenLine} 行代码围栏未闭合`);
  if (tableRows.length > 0) {
    const counts = new Set(tableRows.map((r) => r.pipes));
    if (counts.size > 1) add(file, 'table', '表格列数不一致');
  }
  if (h1s.length > 1) add(file, 'h1', `多个 H1（第 ${h1s.join(', ')} 行）`);
  for (const f of fenceOpens) if (f.lang === '') add(file, 'fence-lang', `第 ${f.line} 行代码块没有语言标记`);

  // 语言切换行
  const want = switcherOf(file);
  const at = lines.findIndex((l) => l.trim() === want) + 1;
  if (at === 0) {
    add(file, 'switcher', `缺语言切换行，应为：${want}`);
  } else {
    // 标准位置：有 front matter 紧跟其后；否则 H1 之后第 3 行；无 H1 的第 1 行
    let expected;
    if (lines[0].trim() === '---') {
      const end = lines.findIndex((l, idx) => idx > 0 && l.trim() === '---');
      expected = end >= 0 ? end + 3 : 1;
    } else if (/^# /.test(lines[0])) expected = 3;
    else expected = 1;
    if (at !== expected) add(file, 'switcher-position', `语言切换行在第 ${at} 行，应在第 ${expected} 行`);
  }

  // 相对链接（跳过行内代码里的示例，比如 CONTRIBUTING 里写的 `[中文](./NAME.zh-CN.md)`）
  const linkText = text.replace(/`[^`\n]*`/g, '');
  for (const m of linkText.matchAll(/\]\(([^)#\s]+\.md)(#[^)]*)?\)/g)) {
    const target = m[1];
    if (/^https?:/.test(target)) continue;
    if (!existsSync(resolve(dirname(file), target))) add(file, 'link', `链接目标不存在：${target}`);
  }
  if (text.includes(']()')) add(file, 'link-empty', '空链接');
}

const byKind = new Map();
for (const it of issues) {
  if (!byKind.has(it.kind)) byKind.set(it.kind, []);
  byKind.get(it.kind).push(it);
}
if (issues.length === 0) {
  console.log(`✅ Markdown 规范检查通过：${files.length} 个文件`);
  process.exit(0);
}
console.log(`❌ Markdown 规范检查发现 ${issues.length} 处问题（${files.length} 个文件）`);
for (const [kind, list] of byKind) {
  console.log(`\n-- ${kind}（${list.length}）--`);
  for (const it of list.slice(0, 20)) console.log(`  ${it.file}：${it.detail}`);
  if (list.length > 20) console.log(`  …另有 ${list.length - 20} 处`);
}
process.exit(1);
