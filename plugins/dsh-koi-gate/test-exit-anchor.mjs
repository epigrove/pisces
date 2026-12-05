#!/usr/bin/env node
// 2026-12-03 review F3 回归：未锚定的「睡到天亮」曾把正常描述句误判为退场语并吞掉。
import { guardExit } from './lib/exit.mjs';

let pass = 0;
let fail = 0;
function check(label, got, want) {
  const ok = got === want;
  ok ? pass += 1 : fail += 1;
  console.log(`${ok ? '✅' : '❌'} ${label.padEnd(34)} ${got}${ok ? '' : ` (期望 ${want})`}`);
}

// A 组：正常描述句不被误吞（修复前这些返回 true）。
const a = 'anchor-descriptive';
check('睡了（真退场，建立记录）', guardExit('睡了', a), false);
check('昨晚睡到天亮才醒', guardExit('昨晚睡到天亮才醒', a), false);
check('今天睡到天亮自然醒', guardExit('今天睡到天亮自然醒', a), false);
check('睡到天亮才醒', guardExit('睡到天亮才醒', a), false);
check('睡了八小时才醒', guardExit('睡了八小时才醒', a), false);
check('灯关了才敢睡', guardExit('灯关了才敢睡', a), false);
check('去睡你想得美', guardExit('去睡你想得美', a), false);

// B 组：真正的退场语仍被同日同类去重拦（中间不夹正常句，避免连击清零）。
const b = 'anchor-true-exit';
check('睡了（真退场）', guardExit('睡了', b), false);
check('睡到天亮了（同类退场应拦）', guardExit('睡到天亮了', b), true);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
