#!/usr/bin/env node
// 2026-12-03 review F4 回归：migrate-v2 必须产出幂律 alpha（>0），不能再产负 a 的对数参数。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { weight, validateCurve } from '../plugins/dsh-koi-decay/lib/index.js';
import { apply as lexApply } from '../plugins/dsh-koi-lexicon/lib/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'migrate-v2.mjs');
let pass = 0;
let fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };

const T = mkdtempSync(join(tmpdir(), 'koi-migrate-test-'));
try {
  mkdirSync(join(T, '.koi'), { recursive: true });
  const lex = { people: { p1: { name: '测试', oid: 'placeholder-oid-001', traits: [{ text: '守时', at: 1700000000000, half: 40 }] } }, things: {} };
  writeFileSync(join(T, '.koi', 'lexicon.json'), JSON.stringify(lex));
  const r = spawnSync(process.execPath, [script, '--apply'], { env: { ...process.env, KOI_HOME: T }, encoding: 'utf8', timeout: 30000 });
  ok('migrate --apply 退出 0', r.status === 0);
  const outDir = join(T, '.koi', 'migrate-v2');
  const outFile = readdirSync(outDir).find((f) => f.startsWith('lexicon.v3-'));
  ok('产出了迁移文件', Boolean(outFile));
  const j = JSON.parse(readFileSync(join(outDir, outFile), 'utf8'));
  const item = Object.values(j.people ?? {})[0]?.items?.[0];
  ok('条目带 alpha 字段', Number.isFinite(item?.alpha));
  ok('alpha > 0（幂律）', item?.alpha > 0);
  ok('不再带旧对数 a/b 字段', !('a' in item) && !('b' in item));
  ok('validateCurve 通过', validateCurve({ alpha: item.alpha }).ok === true);
  ok('weight(10d) > 0（不再恒零）', weight(10, item.alpha) > 0);

  // 2026-12-03 二轮评审 P3：把迁移产物再交给 lexicon 消费一次，确认 recall 能查到迁移内容。
  const LEX_DIR = mkdtempSync(join(tmpdir(), 'koi-migrate-lexicon-'));
  try {
    writeFileSync(join(LEX_DIR, 'lexicon.json'), readFileSync(join(outDir, outFile), 'utf8'));
    const tools = {};
    const ctx = {
      tools: { register: (def) => { tools[def.name] = def; } },
      on: () => {}, effect: () => {}, get: () => {},
    };
    lexApply(ctx, { dir: LEX_DIR, useV3: true, migrateFromAffect: true, platform: 'test' });
    ok('lexicon 注册了 recall 工具', typeof tools.recall?.execute === 'function');
    const recalled = await tools.recall.execute({ query: '守时' }, { agent: { id: 'test' } });
    // 2026-12-03 二轮复审 P2：用结构标记断言，避免空数据未命中提示（也含「守时」）造成假绿。
    ok('迁移后的特征能被 lexicon recall 到（〔描述〕守时）', String(recalled).includes('〔描述〕守时'));
    // 负向：空 lexicon 的未命中提示不得含结构标记
    const EMPTY = mkdtempSync(join(tmpdir(), 'koi-migrate-empty-'));
    try {
      writeFileSync(join(EMPTY, 'lexicon.json'), '{}');
      const t2 = {};
      lexApply({ tools: { register: (d) => { t2[d.name] = d; } }, on: () => {}, effect: () => {}, get: () => {} }, { dir: EMPTY, useV3: true, platform: 'test' });
      const miss = await t2.recall.execute({ query: '守时' }, { agent: { id: 'test' } });
      ok('空 lexicon 不含〔描述〕守时（负向）', !String(miss).includes('〔描述〕守时'));
    } finally { rmSync(EMPTY, { recursive: true, force: true }); }
  } finally {
    rmSync(LEX_DIR, { recursive: true, force: true });
  }
} finally {
  rmSync(T, { recursive: true, force: true });
}
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
