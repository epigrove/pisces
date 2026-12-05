#!/usr/bin/env node
// 2026-12-03 二轮评审 P2：no-empty-catch 检查器自测（坏 fixture 必须报错）。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const checker = join(here, 'no-empty-catch.mjs');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };
const run = (dir) => spawnSync(process.execPath, [checker, dir], { encoding: 'utf8', timeout: 15000 }).status;

const T = mkdtempSync(join(tmpdir(), 'koi-no-empty-catch-test-'));
try {
  const bad = join(T, 'bad'); mkdirSync(bad);
  writeFileSync(join(bad, 'a.mjs'), "try { JSON.parse('x'); } catch " + "{}\n");
  ok('空 catch 报错（退出 1）', run(bad) === 1);

  const good = join(T, 'good'); mkdirSync(good);
  writeFileSync(join(good, 'a.mjs'), "try { JSON.parse('x'); } catch { /* 解析不了就当没有 */ " + "}\n");
  ok('带说明的 catch 通过（退出 0）', run(good) === 0);
} finally { rmSync(T, { recursive: true, force: true }); }
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
