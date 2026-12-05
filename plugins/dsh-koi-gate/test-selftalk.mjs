#!/usr/bin/env node
/**
 * dsh-koi-gate（原 dsh-koi-selftalk）的回归测试。
 *
 * 门控的两级里，第一级是纯信号判断（不调模型），可以直接测。
 * 第二级要模型，这里用假 ctx 模拟「要 / 不要」两种回答。
 */
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const D = mkdtempSync(join(tmpdir(), 'koi-selftalk-'));
process.env.KOI_HOME = D;
process.env.KOI_AGENT_NAME = '测试agent';
process.env.QQBOT_ALIASES = '测试(agent[1';
mkdirSync(join(D, '.koi'), { recursive: true });
process.on('exit', () => { try { rmSync(D, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });

const { createGate } = await import("./lib/index.js");

let pass = 0, fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`✅ ${name}`); }
  else { fail += 1; console.log(`❌ ${name}${detail ? ' — ' + detail : ''}`); }
}

/** createGate 直接返回中间件；bot 参数只是给 installSelftalk 用的壳。 */
function makeGate(ctx = {}, config = {}) {
  return createGate({ use: () => {} }, ctx, config);
}

/**
 * 跑一条消息，返回有没有被放行到下一步。
 * c 需要 stop()——门控用它无声地"掐断"这条消息。
 */
async function run(mw, message, state = {}) {
  return (await runDetailed(mw, message, state)).passed;
}

async function runDetailed(mw, message, state = {}) {
  let passed = false;
  let stopped = false;
  let stoppedBy = '';
  await mw({
    message,
    state,
    stop: (reason) => { stopped = true; stoppedBy = String(reason ?? ''); },
  }, async () => { passed = true; });
  return { passed, stopped, stoppedBy };
}

// ── 非群聊：直接放行 ──────────────────────────────────────
{
  const mw = makeGate({});
  ok('私聊 → 放行', await run(mw, { kind: 'c2c', content: '你好' }) === true);
}

// ── @ 别人：不接 ──────────────────────────────────────────
{
  const mw = makeGate({});
  // mentions 全是别人的 openid
  const msg = {
    kind: 'group',
    groupOpenid: 'g-at-other',
    content: '<@other-openid> 你看这个',
    mentions: [{ user_openid: 'other-openid', is_you: false }],
  };
  ok('@ 别人 → 不接', await run(mw, msg) === false);
}

// ── 机器人发的：不接 ──────────────────────────────────────
{
  const mw = makeGate({});
  const msg = {
    kind: 'group', groupOpenid: 'g-bot', content: '定时提醒', senderIsBot: true,
  };
  ok('机器人消息 → 不接', await run(mw, msg) === false);
}

// ── 消息太碎：攒不够不叫 ──────────────────────────────────
{
  const mw = makeGate({});
  const g = 'g-thin';
  // 单条、没 @、没提名字
  const first = await run(mw, { kind: 'group', groupOpenid: g, content: '今天好累' });
  ok('单条无关消息 → 不叫（攒不够）', first === false);
}

// ── 门控 v2（2026-12-01）：删掉 LLM 判官，只认确定信号 ──────────
const { markOutgoing } = await import('./lib/selftalk-gate.mjs');
const heard = await import('./lib/heard.mjs');

/** quote 挂在 ctx.state（middleware 的 state），不是 message 上 */
function quoteState({ isBot = false, senderId = 'someone' } = {}) {
  return { quote: { entry: { senderId, isBot } } };
}

// 延续对话：她刚发过一条 → 普通消息也唤醒
{
  const mw = makeGate({});
  const g = 'g-thread';
  markOutgoing(g, Date.now());
  const passed = await run(mw, { kind: 'group', groupOpenid: g, content: '接着刚才那个说', senderName: '某人' });
  ok('10 分钟内她说过话 → 延续对话唤醒', passed === true);
}

// 延续窗口过期 → 只进旁听
{
  const mw = makeGate({});
  const g = 'g-thread-old';
  markOutgoing(g, Date.now() - 11 * 60_000);
  const passed = await run(mw, { kind: 'group', groupOpenid: g, content: '过了十一分钟的普通消息', senderName: '某人' });
  ok('超出 10 分钟 → 不叫醒', passed === false);
}

// 窗口内但在 @ 别人 → 不叫，只旁听
{
  const mw = makeGate({});
  const g = 'g-thread-atother';
  markOutgoing(g, Date.now());
  const passed = await run(mw, {
    kind: 'group', groupOpenid: g, content: '<@other> 你说', senderName: '某人',
    mentions: [{ user_openid: 'other', is_you: false }],
  });
  ok('窗口内 @ 别人 → 不叫醒', passed === false);
}

// 引用她 → 叫醒（旧版没这条，被引用反而不醒）
{
  const mw = makeGate({});
  const msg = { kind: 'group', groupOpenid: 'g-quote-me', content: '这句不对', senderName: '某人' };
  ok('引用她的话 → 唤醒', await run(mw, msg, quoteState({ isBot: true })) === true);
}

// 引用别人 → 不叫醒（那是别人的对话）
{
  const mw = makeGate({});
  const msg = { kind: 'group', groupOpenid: 'g-quote-other', content: '同意他说的', senderName: '某人' };
  ok('引用别人的话 → 不叫醒', await run(mw, msg, quoteState({ isBot: false })) === false);
}

// 带图 → 叫醒
{
  const mw = makeGate({});
  const passed = await run(mw, {
    kind: 'group', groupOpenid: 'g-img', content: '', senderName: '某人',
    attachments: [{ content_type: 'image/png' }],
  });
  ok('带图 → 唤醒', passed === true);
}

// 没叫醒的消息进旁听缓冲（不丢）
{
  const g = 'g-heard-write';
  const mw = makeGate({});
  await run(mw, { kind: 'group', groupOpenid: g, content: '这句没人叫她', senderName: '某甲' });
  const pending = heard.pendingHeard({ gid: g, limit: 10 });
  ok('没叫醒的消息写进旁听缓冲', pending.some((x) => x.text === '这句没人叫她'), JSON.stringify(pending.slice(-2)));
}

// 旁听注入格式 + 补完不重复
{
  const list = heard.pendingHeard({ gid: 'g-heard-write', limit: 3 });
  const block = heard.renderHeard(list.slice(-1));
  ok('旁听块带「不是要你回」的说明', block.includes('不是要你回'), block.slice(0, 80));
  ok('旁听块行首是时间+名字+正文', /^- \d{2}:\d{2} [^：]+：/m.test(block), block.slice(0, 120));
  heard.markHeardConsumed('g-heard-write', list);
  const again = heard.pendingHeard({ gid: 'g-heard-write', limit: 3 });
  ok('补过一次后不再重复倒给她', again.length === 0, JSON.stringify(again));
  ok('别的群的缓冲不会串进来', heard.pendingHeard({ gid: 'g-other-group', limit: 3 }).length === 0);
}

// ── 名字被点名：硬放行，不问模型 ───────────────────────────
{
  let asked = false;
  const llm = {
    listProviders: () => [{ id: 'test' }],
    stream: async function* () { asked = true; yield { type: 'text-delta', text: '不要' }; },
  };
  const mw = makeGate({ get: (k) => (k === 'llm' ? llm : undefined), config: {} });
  const passed = await run(mw, {
    kind: 'group',
    groupOpenid: 'g-named',
    content: '测试(agent[1 你来说说',
    senderName: '某人',
  });
  ok('正文点名 → 直接放行', passed === true);
  ok('正文点名 → 没问模型', asked === false);
}

// ── 别名含正则元字符：按字面量初始化并匹配 ─────────────────
{
  const mw = makeGate({});
  const passed = await run(mw, {
    kind: 'group',
    groupOpenid: 'g-regex-alias',
    content: '测试(agent[1 在吗',
    senderName: '某人',
  });
ok('别名含未闭合 ()[ → 初始化不抛错且按字面量命中', passed === true);
}

// ── 对端别名由配置提供，开源默认不包含任何具体昵称 ─────────
{
  const mw = makeGate({}, { rivalAliases: ['甲鱼', '乙鱼'] });
  const first = await run(mw, {
    kind: 'group', groupOpenid: 'g-rival-a', content: '甲鱼 在吗', senderName: '某人',
  });
  const second = await run(mw, {
    kind: 'group', groupOpenid: 'g-rival-b', content: '乙鱼 在吗', senderName: '某人',
  });
  ok('rivalAliases 配置项命中每个配置别名', first === true && second === true, `${first}/${second}`);
}
{
  const mw = makeGate({});
  const passed = await run(mw, {
    kind: 'group',
    groupOpenid: 'g-rival-empty',
    content: '甲鱼 乙鱼 丙鱼 在吗',
    senderName: '某人',
  });
  ok('rivalAliases 默认为空数组，不命中任何词', passed === false);
}

// ── 旁听缓冲的连发去重（v2：不再有「批窗口 stop」）────────────
{
  const mw = makeGate({});
  const g = 'g-same-sender';
  const first = await runDetailed(mw, {
    kind: 'group', groupOpenid: g, senderId: 'alice', senderName: 'alice', content: '第一句',
  });
  const second = await runDetailed(mw, {
    kind: 'group', groupOpenid: g, senderId: 'alice', senderName: 'alice', content: '第一句',
  });
  ok('同一人连发：两句都不叫醒', first.passed === false && second.passed === false,
    `${first.stoppedBy}/${second.stoppedBy}`);
  ok('同一人同句 15 秒内只记一条', heard.pendingHeard({ gid: g, limit: 10 }).filter((x) => x.text === '第一句').length === 1);
}
{
  const mw = makeGate({});
  const g = 'g-cross-sender';
  await runDetailed(mw, { kind: 'group', groupOpenid: g, senderId: 'alice', senderName: 'alice', content: '甲先说' });
  const bob = await runDetailed(mw, { kind: 'group', groupOpenid: g, senderId: 'bob', senderName: 'bob', content: '乙接着说' });
  ok('另一个人接着说也进缓冲、不叫醒', bob.passed === false && heard.pendingHeard({ gid: g, limit: 10 }).some((x) => x.text === '乙接着说'));
}

{
  const source = readFileSync(new URL('./lib/selftalk-gate.mjs', import.meta.url), 'utf8');
  ok('gate 死变量与重复批窗口默认值已删除',
    !/\b(CONSEC|MERGE_MS|lastBotText|batchAtByGroup|BATCH_MS|MASTER)\b/.test(source));
}

// ── 说话人事件的顺序边界写清楚；状态归 lexicon，不归 gate ──
{
  const source = readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');
  ok('gate 注释说明 assemble 先于 user/message，修复点在 lexicon 的 agent/inbox/claimed',
    source.includes('system-prompt/assemble') && source.includes('user/message')
      && source.includes('agent/inbox/claimed'));
}

// ── 别名配置为空串：不能变成「全部唤醒」 ───────────────────
{
  process.env.QQBOT_ALIASES = '';
  const mw = makeGate({});
  const passed = await run(mw, { kind: 'group', groupOpenid: 'g-empty-alias', content: '完全无关的闲聊内容' });
  ok('QQBOT_ALIASES 为空串 → 不误唤醒', passed === false);
  delete process.env.QQBOT_ALIASES;
}

// ── 续窗口刷屏保护：同一波最多放行 3 条，其余进旁听 ─────────
{
  const mw = makeGate({});
  const g = 'g-burst';
  markOutgoing(g, Date.now());
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    results.push(await run(mw, { kind: 'group', groupOpenid: g, content: `普通闲聊第 ${i} 句`, senderName: '某人' }));
  }
  ok('同一波延续最多 3 条', results.filter(Boolean).length === 3, JSON.stringify(results));
  ok('超出上限的进旁听缓冲', heard.pendingHeard({ gid: g, limit: 10 }).length === 2);
}

// ── 关掉开关：全部放行 ────────────────────────────────────
{
  process.env.QQBOT_SELFTALK_OFF = '1';
  const mw = makeGate({});
  const passed = await run(mw, { kind: 'group', groupOpenid: 'g-off', content: '随便说说' });
  ok('SELFTALK_OFF=1 → 全部放行', passed === true);
  delete process.env.QQBOT_SELFTALK_OFF;
}


// ── 出站投递日志（B3，2026-11-24）──────────────────────────
{
  const { installSendLog, onSendResult } = await import('./lib/index.js');
  const logs = [];
  const results = [];
  // 按真实 SDK 的形状造：sendMarkdown(target, content) 内部走 this.send({target, markdown:{content}})
  const bot = {
    sent: [],
    async send(opts) {
      if (String(opts?.markdown?.content ?? '').includes('FAIL')) throw new Error('platform blocked');
      this.sent.push(opts);
      return { ok: true };
    },
    sendMarkdown(target, content) {
      return this.send({ target, markdown: { content } });
    },
  };
  const off = onSendResult((r) => results.push(r));
  const first = installSendLog(bot, (m) => logs.push(m), () => ({ session: 's1', turn: 4, step: 2 }));
  const second = installSendLog(bot, (m) => logs.push(m));
  await bot.sendMarkdown({ targetId: 'g1' }, 'hi');
  let threw = false;
  try { await bot.sendMarkdown({ targetId: 'g1' }, 'FAIL'); } catch { threw = true; /* 接住下游抛错并记标志，供断言 */ }
  off();
  ok('投递日志：第一次装上返回 true', first === true);
  ok('投递日志：重复安装幂等', second === false);
  ok('投递日志：sendMarkdown 只记一行（不重复）', logs.filter((l) => l.includes('via=send ')).length === 2);
  ok('投递日志：记到真实 target 和长度', logs.some((l) => l.startsWith('[send] ok') && l.includes('target=g1') && l.includes('len=2')));
  ok('投递日志：带可关联的 session/turn/step/ok/len',
    logs.some((l) => l.startsWith('[send] ok') && /session=s1 turn=4 step=2 target=g1 ok=true len=2/.test(l)),
    logs.join('\n'));
  ok('投递日志：失败记错误信息并原样抛出', threw && logs.some((l) => l.startsWith('[send] failed') && l.includes('platform blocked')));
  ok('发送结果回调：成功和失败都消费同一份真实回执',
    results.length === 2
      && results[0]?.ok === true
      && results[1]?.ok === false
      && results[0]?.session === 's1'
      && results[0]?.turn === '4'
      && results[0]?.step === '2'
      && results.every((r) => 'target' in r && 'len' in r),
    JSON.stringify(results));
}

// ── 日志不能把成功变成失败（codex review P3，2026-11-24）────
{
  const { installSendLog } = await import('./lib/index.js');
  const bot = { async send() { return 'sent'; } };
  // 让 log sink 每次都抛：包装层必须吞掉，不能影响返回值
  installSendLog(bot, () => { throw new Error('log sink down'); });
  let threw = false;
  let value;
  try { value = await bot.send({ target: { targetId: 'g' }, content: 'hi' }); } catch { threw = true; /* 接住下游抛错并记标志，供断言 */ }
  ok('日志 sink 抛错时：发送依然成功', threw === false && value === 'sent');
}
// ── 流式路径也要有记录 ─────────────────────────────────────
{
  const { installSendLog } = await import('./lib/index.js');
  const logs = [];
  const session = { async update(t) { this.text = t; }, async complete() { return 'done'; } };
  const bot = { openStream() { return session; } };  // openStream(opts) → session
  installSendLog(bot, (m) => logs.push(m));
  const s = bot.openStream({ target: { targetId: 'g2' } });
  await s.update('hello');
  await s.complete();
  ok('流式：openStream 打开的 session 上 update/complete 都记了',
    logs.some((l) => l.includes('via=stream.update') && l.startsWith('[send] ok')) &&
    logs.some((l) => l.includes('via=stream.complete') && l.startsWith('[send] ok')));
}


// ── 附件发送也要有记录（review P2，2026-11-24）──────────────
{
  const { installSendLog } = await import('./lib/index.js');
  const logs = [];
  const bot = { async sendMedia() { return 'media-sent'; } };
  installSendLog(bot, (m) => logs.push(m));
  const r = await bot.sendMedia({ target: { targetId: 'g3' } });
  ok('附件：sendMedia 记一行且带 kind=media',
    r === 'media-sent' && logs.some((l) => l.startsWith('[send] ok') && l.includes('via=sendMedia') && l.includes('target=g3')));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
