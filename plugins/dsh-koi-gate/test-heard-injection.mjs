#!/usr/bin/env node
/**
 * 旁听注入的真实链路（2026-12-01 门控 v2）
 *
 * review 抓到的 P1 都是「接线没接上」：`apply()` 用未声明的 config、
 * 出站目标字段取错、心跳轮把群里的旁听提前吃掉。
 * 旁听注入现在走「门控放行时拼进消息正文」，不再经过 assemble/turn/end；
 * 这份测试按 createGate → 唤醒 → 消息正文 → 下游成功的真实顺序验证。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const D = mkdtempSync(join(tmpdir(), 'koi-gate-heard-'));
process.env.KOI_HOME = D;
process.env.KOI_AGENT_NAME = '测试agent';
process.env.QQBOT_ALIASES = '测试agent';
mkdirSync(join(D, '.koi'), { recursive: true });
process.on('exit', () => { try { rmSync(D, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ } });

const { apply, createGate } = await import('./lib/index.js');
const heard = await import('./lib/heard.mjs');

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => { if (c) { pass += 1; console.log(`✅ ${n}`); } else { fail += 1; console.log(`❌ ${n}${d ? ` — ${d}` : ''}`); } };

// ── 装配：apply 注册旁听注入器；createGate 返回门控中间件 ─────
const assemblers = [];
const ctx = {
  on: (ev, fn) => { if (ev === 'system-prompt/assemble') assemblers.push(fn); return () => {}; },
  get: () => undefined,
  tools: { register() {} },
  effect: () => {},
};
apply(ctx, { heardLimit: 3 });
ok('apply(ctx, config) 注册了 assemble', assemblers.length === 1);

/** 跑一条群消息；返回是否放行 + 中间件处理后的消息（旁听块拼在 content 里） */
async function inbound(mw, message) {
  let passed = false;
  await mw({ message, state: {}, stop: () => {} }, async () => { passed = true; });
  return { passed, message };
}

const GID = 'AABBCCDD11223344AABBCCDD11223344';
const gate = createGate({ use: () => {} }, ctx, {});

// ── 两条没叫醒的消息进缓冲 ────────────────────────────────
{
  await inbound(gate, { kind: 'group', groupOpenid: GID, content: '第一句没叫她', senderName: '某甲', senderId: 'AAA' });
  await inbound(gate, { kind: 'group', groupOpenid: GID, content: '第二句也没叫她', senderName: '某乙', senderId: 'BBB' });
  ok('两条都进了缓冲', heard.pendingHeard({ gid: GID, limit: 5 }).length === 2);
}

// ── 真被 @ 唤醒 → 旁听块拼进这条消息 ──────────────────────
{
  const r = await inbound(gate, {
    kind: 'group', groupOpenid: GID, content: '测试agent 你来看看', senderName: '某丙',
    mentions: [{ is_you: true, user_openid: 'SELF' }],
  });
  ok('@ 她 → 唤醒', r.passed === true);
  const content = String(r.message.content ?? '');
  ok('唤醒消息里补上旁听', content.includes('第一句没叫她') && content.includes('第二句也没叫她'), content.slice(0, 200));
  ok('旁听块说明「不是要你回」', content.includes('不是要你回'), content.slice(0, 80));
  ok('旁听补进消息后游标推进', heard.pendingHeard({ gid: GID, limit: 5 }).length === 0);
}

// ── 补过的不再重复：下一次唤醒不带旧旁听 ─────────────────
{
  const r = await inbound(gate, {
    kind: 'group', groupOpenid: GID, content: '测试agent 第二次', senderName: '某丙',
    mentions: [{ is_you: true, user_openid: 'SELF' }],
  });
  ok('补过的不再重复倒给她', !String(r.message.content ?? '').includes('第一句没叫她'));
}

// ── 跨群不串：另一个群的旁听不会被这个群带走 ──────────────
{
  const G2 = 'EEFF0011EEFF0011EEFF0011EEFF0011';
  await inbound(gate, { kind: 'group', groupOpenid: G2, content: 'G2 的旁听', senderName: '某丁', senderId: 'DDD' });
  const r = await inbound(gate, {
    kind: 'group', groupOpenid: GID, content: '测试agent 第三次', senderName: '某丙',
    mentions: [{ is_you: true, user_openid: 'SELF' }],
  });
  ok('跨群不串', !String(r.message.content ?? '').includes('G2 的旁听'));
  ok('G2 的旁听还在缓冲里', heard.pendingHeard({ gid: G2, limit: 5 }).some((x) => x.text === 'G2 的旁听'));
}

// ── 同句不同人：不能被去重吞掉 ────────────────────────────
{
  const G3 = '11223344556677881122334455667788';
  await inbound(gate, { kind: 'group', groupOpenid: G3, content: '我也是', senderName: '同名', senderId: 'ID-A' });
  await inbound(gate, { kind: 'group', groupOpenid: G3, content: '我也是', senderName: '同名', senderId: 'ID-B' });
  ok('同名不同人同句都保留', heard.pendingHeard({ gid: G3, limit: 5 }).length === 2);
}

// ── 出站目标用 targetId（真实 SDK 形状）也能开延续窗口 ────
{
  const gate2 = createGate({ use: () => {} }, ctx, {});
  const OUT = 'out-target-id-group';
  const fakeBot = { send: async () => 'ok' };
  const { installSendLog } = await import('./lib/index.js');
  installSendLog(fakeBot, () => {});
  await fakeBot.send({ target: { targetId: OUT }, content: '她刚说了一句' });
  const { lastOutgoingAt } = await import('./lib/selftalk-gate.mjs');
  ok('出站用 targetId 也能记到群键', lastOutgoingAt(OUT) > 0, String(lastOutgoingAt(OUT)));
  const r = await inbound(gate2, { kind: 'group', groupOpenid: OUT, content: '接着聊', senderName: '某人' });
  ok('发完之后 10 分钟内的普通消息 → 唤醒', r.passed === true);
}

// ── 同毫秒多条：游标按序号，不会互相吞 ────────────────────
{
  const G = '99887766998877669988776699887766';
  // 直接写两条同 t 的记录
  const heardMod = await import('./lib/heard.mjs');
  const t0 = Date.now();
  heardMod.recordHeard({ t: t0, gid: G, name: '甲', oid: 'A', text: '同毫秒一' });
  heardMod.recordHeard({ t: t0, gid: G, name: '乙', oid: 'B', text: '同毫秒二' });
  const all = heardMod.pendingHeard({ gid: G, limit: 5 });
  ok('同毫秒两条都在', all.length === 2, JSON.stringify(all));
  heardMod.markHeardConsumed(G, all);
  ok('消费后同毫秒两条都不再出现（按序号推进，不靠毫秒）', heardMod.pendingHeard({ gid: G, limit: 5 }).length === 0);
}

// ── next() 抛错：旁听不推进，下次还能补 ───────────────────
{
  const G = '77665544776655447766554477665544';
  const gate3 = createGate({ use: () => {} }, ctx, {});
  await inbound(gate3, { kind: 'group', groupOpenid: G, content: '失败前的旁听', senderName: '某甲', senderId: 'X1' });
  const msg = {
    kind: 'group', groupOpenid: G, content: '测试agent 你来看', senderName: '某乙',
    mentions: [{ is_you: true, user_openid: 'SELF' }],
  };
  let threw = false;
  try {
    await gate3({ message: msg, state: {}, stop: () => {} }, async () => { throw new Error('下游拒绝'); });
  } catch { threw = true; /* 下游抛错在此接住并记标志，供下方断言 */ }
  ok('下游失败时抛出', threw === true);
  ok('下游失败时旁听没被消费', heard.pendingHeard({ gid: G, limit: 5 }).some((x) => x.text === '失败前的旁听'));
}

// ── 漏了多少：标题行给计数，不补全文 ─────────────────────
{
  const G = 'MISSCOUNT0000000000000000000000AA';
  const gate4 = createGate({ use: () => {} }, ctx, {});
  // 先塞 5 条不叫醒的（第 5 条把最旧的挤掉，缓冲只留 3 条）
  for (let i = 1; i <= 5; i += 1) {
    await inbound(gate4, { kind: 'group', groupOpenid: G, content: `第 ${i} 条背景`, senderName: '某甲', senderId: 'A' });
  }
  const r = await inbound(gate4, {
    kind: 'group', groupOpenid: G, content: '测试agent 你来看', senderName: '某乙',
    mentions: [{ is_you: true, user_openid: 'SELF' }],
  });
  const content = String(r.message.content ?? '');
  ok('标题行报出丢掉的条数', content.includes('还有 5 条没叫醒你'), content.slice(0, 240));
  ok('明说其余不会补', content.includes('不会补'), content.slice(0, 240));
  ok('只给最近 3 条正文', content.includes('第 3 条背景') && content.includes('第 5 条背景') && !content.includes('第 1 条背景'), content.slice(0, 240));
  ok('补完计数清零', heard.heardMissedCount(G) === 0);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
