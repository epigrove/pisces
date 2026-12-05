#!/usr/bin/env node
/**
 * check-imports.mjs —— 相对 import 的目标必须存在（2026-12-03 review F5/F7）。
 *
 * 为什么要有：根目录曾留下过期副本 dsh-pisces-config/index.js，里面
 * `export * from './ai-config.mjs'` 指向不存在的文件。node --check 只验语法，
 * check-undefined-refs 只查内建名白名单，都查不出「相对路径目标缺失」——
 * 这种文件一被 import 就 ERR_MODULE_NOT_FOUND。此检查补上这一格。
 *
 * 只查静态相对 specifier（./ 或 ../）；包名引用交给 pnpm/exports 解析。
 * 用法：node tools/check-imports.mjs [目录...]   退出码 1 = 有缺失目标。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const roots = process.argv.slice(2).length ? process.argv.slice(2) : ['plugins', 'ops', 'tools'].map((d) => join(ROOT, d));

function walk(dir, out = []) {
  let ents;
  try { ents = readdirSync(dir); } catch { return out; }
  for (const e of ents) {
    if (e === 'node_modules' || e === '.git') continue;
    const p = join(dir, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, out);
    else if (/\.(mjs|js)$/.test(p)) out.push(p);
  }
  return out;
}

function resolves(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  // 2026-12-03 二轮评审 P2：Node ESM 不支持裸目录 import；候选必须是**文件**（目录不算）。
  const cands = [base, `${base}.js`, `${base}.mjs`, `${base}.json`];
  return cands.some((c) => { try { return statSync(c).isFile(); } catch { return false; } });
}

let bad = 0;
let scanned = 0;
const RE = /(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g;
for (const file of roots.flatMap((r) => walk(r))) {
  // 去掉注释再扫——注释里的示例（如本文件头部的 './ai-config.mjs'）不算真实 import。
  const src = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1');
  scanned += 1;
  for (const m of src.matchAll(RE)) {
    const spec = m[1] ?? m[2];
    if (!spec) continue;
    if (!resolves(file, spec)) {
      console.log(`❌ ${relative(ROOT, file)}: 相对 import 目标不存在 → ${spec}`);
      bad += 1;
    }
  }
}
console.log(`\n扫描 ${scanned} 个文件：${bad === 0 ? '相对 import 全部可解析 ✅' : `${bad} 处缺失 ❌`}`);
process.exit(bad === 0 ? 0 : 1);
