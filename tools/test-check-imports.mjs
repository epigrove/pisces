#!/usr/bin/env node
// 2026-12-03 二轮评审 P2：check-imports 检查器自测（坏 fixture 必须报错）。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const checker = join(here, 'check-imports.mjs');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };
const run = (dir) => spawnSync(process.execPath, [checker, dir], { encoding: 'utf8', timeout: 15000 }).status;

const T = mkdtempSync(join(tmpdir(), 'koi-check-imports-test-'));
try {
  const bad = join(T, 'bad'); mkdirSync(bad);
  writeFileSync(join(bad, 'a.mjs'), "import x from " + "'./missing.mjs';\n");
  ok('缺失相对 import 报错（退出 1）', run(bad) === 1);

  const good = join(T, 'good'); mkdirSync(good);
  writeFileSync(join(good, 'a.mjs'), "import x from " + "'./ok.mjs';\n");
  writeFileSync(join(good, 'ok.mjs'), "export default 1;\n");
  ok('可解析相对 import 通过（退出 0）', run(good) === 0);

  const dirimp = join(T, 'dirimp'); mkdirSync(join(dirimp, 'sub'), { recursive: true });
  writeFileSync(join(dirimp, 'a.mjs'), "import x from " + "'./sub';\n");
  writeFileSync(join(dirimp, 'sub', 'index.js'), "export default 1;\n");
  ok('裸目录 import 被拒（ESM 不支持，退出 1）', run(dirimp) === 1);
} finally { rmSync(T, { recursive: true, force: true }); }
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
