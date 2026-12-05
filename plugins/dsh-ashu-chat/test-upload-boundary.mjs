#!/usr/bin/env node
// 2026-12-03 二轮评审 P1：下载接口边界（防软链逃逸 + 跨平台 relative）。
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveUpload } from './index.js';

let pass = 0;
let fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };

const D = mkdtempSync(join(tmpdir(), 'koi-upload-boundary-'));
try {
  const up = join(D, 'workspace', 'uploads');
  mkdirSync(up, { recursive: true });
  writeFileSync(join(up, 'ok.png'), 'IMG');
  writeFileSync(join(D, 'secret.txt'), 'SECRET');
  symlinkSync(join(D, 'secret.txt'), join(up, 'escape.png'));

  ok('合法 uploads 文件放行', resolveUpload(D, 'workspace/uploads/ok.png').ok === true);
  const esc = resolveUpload(D, 'workspace/uploads/escape.png');
  ok('软链逃逸被拒（403）', esc.ok === false && esc.status === 403);
  const trav = resolveUpload(D, 'workspace/uploads/../../secret.txt');
  ok('.. 穿越被拒（403）', trav.ok === false && trav.status === 403);
  ok('不存在文件 404', resolveUpload(D, 'workspace/uploads/nope.png').status === 404);
  ok('uploads 外的同目录文件被拒', resolveUpload(D, 'workspace/other.png').ok === false);
} finally {
  rmSync(D, { recursive: true, force: true });
}
// 2026-12-03 二轮复审 P1：uploads 根**自身**软链指向外部时，必须拒绝（外部不能成可信根）。
{
  const D2 = mkdtempSync(join(tmpdir(), 'koi-upload-root-'));
  try {
    const outside = join(D2, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'SECRET');
    mkdirSync(join(D2, 'workspace'), { recursive: true });
    symlinkSync(outside, join(D2, 'workspace', 'uploads'));
    const r = resolveUpload(D2, 'workspace/uploads/secret.txt');
    ok('uploads 根软链逃逸被拒（403）', r.ok === false && r.status === 403);
  } finally {
    rmSync(D2, { recursive: true, force: true });
  }
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
