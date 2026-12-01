#!/usr/bin/env node
/** 工具清单常驻段（2026-12-01，L 提、阿鲤转达）：只放名字、开头那栏、动态取。 */
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const D = mkdtempSync(join(tmpdir(), 'koi-gate-tools-'));
process.env.KOI_HOME = D;
mkdirSync(join(D, '.koi'), { recursive: true });
process.on('exit', () => { try { rmSync(D, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });

const { apply } = await import('./lib/index.js');

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => { if (c) { pass += 1; console.log(`✅ ${n}`); } else { fail += 1; console.log(`❌ ${n}${d ? ` — ${d}` : ''}`); } };

function harness(visibleNames, config, { withToolSet = true } = {}) {
  const assemblers = [];
  const ctx = {
    on: (ev, fn) => { if (ev === 'system-prompt/assemble') assemblers.push(fn); return () => {}; },
    tools: {
      register() {},
      view: () => ({ visible: new Map(visibleNames.map((n) => [n, { name: n }])) }),
      // 本步准入面：只有真实可调用的工具
      definitions: () => visibleNames.map((n) => ({ name: n })),
    },
    get: () => undefined,
    effect: () => {},
  };
  apply(ctx, config);
  const run = async () => {
    let next = async () => ({ sections: [{ name: 'base-a' }, { name: 'base-b' }], contexts: [] });
    for (const fn of assemblers) {
      const inner = next;
      next = () => fn({}, withToolSet ? { scope: 'agent-1', toolSet: {} } : { scope: undefined }, inner);
    }
    return next();
  };
  return run;
}
const toolsOf = (out) => (out.sections ?? []).find((s) => s.name === 'koi:tools');

// 默认不开：别人的部署不凭空多一段
{
  const out = await harness(['read', 'grep'], {} )();
  ok('未开启时没有工具清单段', toolsOf(out) === undefined);
}

// 开启：名字按字典序、只有名字、放在最上面（order 1）
{
  const out = await harness(['write', 'read', 'grep'], { toolList: true })();
  const sec = toolsOf(out);
  ok('开启后注入工具清单', sec !== undefined && sec.text.includes('read'));
  ok('按名字排序', sec.text.indexOf('grep') < sec.text.indexOf('read') && sec.text.indexOf('read') < sec.text.indexOf('write'), sec.text);
  ok('只有名字，不带说明', !/description|说明|用途/.test(sec.text), sec.text);
  ok('排在最上面（数组首位）', out.sections[0]?.name === 'koi:tools', (out.sections ?? []).map((x) => x.name).join(','));
  ok('order 字段仍是 1', Number(sec.order) === 1, String(sec.order));
  ok('出口规则段还在', (out.sections ?? []).some((s) => s.name === 'koi:outbound'));
}

// 工具面为空：不注入空段
{
  const out = await harness([], { toolList: true })();
  ok('没有工具时不注入空段', toolsOf(out) === undefined);
}

// 没有 agent scope 时：用最近一次真实请求头里的工具名（不能列被 restrict 掉的）
{
  const assemblers = [];
  const listeners = [];
  const ctx = {
    on: (ev, fn) => { (ev === 'system-prompt/assemble' ? assemblers : listeners).push(fn); return () => {}; },
    tools: { register() {}, view: () => ({ visible: new Map([['phantom_tool', {}]]) }) },
    get: () => undefined,
    effect: () => {},
  };
  apply(ctx, { toolList: true });
  for (const fn of listeners) {
    fn({ id: 's' }, { type: 'request/header', data: { header: { tools: [{ name: 'read' }, { name: 'grep' }] } } });
  }
  let next = async () => ({ sections: [], contexts: [] });
  for (const fn of assemblers) { const inner = next; next = () => fn({}, {}, inner); }
  const out = await next();
  const sec = toolsOf(out);
  ok('无 scope/toolSet 时用真实请求头名字', sec.text.includes('read') && sec.text.includes('grep'), sec.text);
  ok('不列 phantom 工具（全局视图里的被 restrict 掉的）', !sec.text.includes('phantom_tool'), sec.text);
}

// order 可配
{
  const out = await harness(['read'], { toolList: true, toolListOrder: 5 })();
  ok('order 可配', Number(toolsOf(out).order) === 5);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
