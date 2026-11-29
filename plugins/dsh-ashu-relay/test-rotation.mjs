#!/usr/bin/env node
/**
 * relay 轮换回归：新文件里的未读必须重放，旧 id 不能重复投递。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from './lib/index.js';
import { idOf } from '../dsh-koi-chat/lib/chat-store.js';

const dirs = [];
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`✅ ${name}`);
  } else {
    fail += 1;
    console.log(`❌ ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ashu-relay-rotation-'));
  dirs.push(dir);
  return dir;
}

function fakeContext(list = []) {
  let effect = null;
  return {
    ctx: {
      get: () => ({ list: () => list }),
      effect(fn) { effect = fn; },
    },
    runEffect() { return effect?.(); },
  };
}

function line(fields) {
  return JSON.stringify(fields);
}

function writeChat(chatFile, lines) {
  writeFileSync(chatFile, `${lines.join('\n')}\n`, 'utf8');
}

function writeState(stateFile, fields) {
  writeFileSync(stateFile, JSON.stringify(fields, null, 2), 'utf8');
}

function queueAgent() {
  const got = [];
  return {
    got,
    agent: {
      session: {
        id: 'main-session',
        header: { delegationDepth: 0 },
        snapshotEvents: () => [],
      },
      followup(event) { got.push(event); },
    },
  };
}

function eventText(events) {
  return events
    .flatMap((event) => event?.content ?? [])
    .map((part) => part?.text ?? '')
    .join('\n');
}

async function runRound({ chatFile, stateFile, agents = [] }) {
  const logs = [];
  const env = fakeContext(agents);
  const originalLog = console.log;
  let cleanup;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    apply(env.ctx, {
      chatFile,
      stateFile,
      legacyStateFile: join(stateFile, '..', 'legacy.json'),
      minutes: 60,
    });
    cleanup = env.runEffect();
    await new Promise((resolve) => setTimeout(resolve, 40));
  } finally {
    console.log = originalLog;
    cleanup?.();
  }
  return {
    logs,
    state: JSON.parse(readFileSync(stateFile, 'utf8')),
  };
}

// 轮换到更短的新文件：新文件里已经出现的未读不能当成新基线。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldFirst = line({ from: 'ashu', text: '旧文件首条' });
  const oldMiddle = line({ from: 'koi', to: 'ashu', text: '旧文件已投递消息' });
  const oldLast = line({ from: 'ashu', text: '旧文件尾条' });
  writeChat(chatFile, [oldFirst, oldMiddle, oldLast]);
  writeState(stateFile, {
    version: 3,
    lastLine: 2,
    lastId: idOf(oldLast),
    firstId: idOf(oldFirst),
    deliveredIds: [idOf(oldMiddle)],
  });

  const newFirst = line({ from: 'ashu', text: '新文件首条' });
  const newUnread = line({ from: 'koi', to: 'ashu', text: '短文件里的未读' });
  writeChat(chatFile, [newFirst, newUnread]);
  const queue = queueAgent();
  const { logs, state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('短文件轮换会投递新文件中的未读', text.includes('短文件里的未读'), text);
  ok('短文件轮换后水位指向新文件尾部', state.lastLine === 1 && state.lastId === idOf(newUnread),
    JSON.stringify(state));
  ok('短文件轮换日志含旧水位、新行数和原因',
    logs.some((entry) => entry.includes('检测到轮换恢复')
      && entry.includes('旧水位 2')
      && entry.includes('新文件 2 条（尾行 1）')
      && entry.includes('行尾回退')),
    logs.join('\n'));
}

// 新文件不短、但首条已经变化：前段同样必须重放。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldFirst = line({ from: 'ashu', text: '旧文件开头' });
  const oldLast = line({ from: 'ashu', text: '旧文件结尾' });
  writeChat(chatFile, [oldFirst, oldLast]);
  writeState(stateFile, {
    version: 3,
    lastLine: 1,
    lastId: idOf(oldLast),
    firstId: idOf(oldFirst),
    deliveredIds: [],
  });

  const newFirst = line({ from: 'ashu', text: '更长新文件开头' });
  const newUnread = line({ from: 'koi', to: 'ashu', text: '更长新文件前段消息' });
  const newLast = line({ from: 'ashu', text: '更长新文件结尾' });
  writeChat(chatFile, [newFirst, newUnread, newLast]);
  const queue = queueAgent();
  const { logs } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('行数不短的新文件仍会投递前段未读', text.includes('更长新文件前段消息'), text);
  ok('行数不短但首条变化的轮换会被识别',
    logs.some((entry) => entry.includes('检测到轮换恢复') && entry.includes('首条 id')),
    logs.join('\n'));
}

// 首条变化确认轮换后，旧 lastId 移到文件后方也不能成为扫描下界。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldAnchor = line({ from: 'ashu', text: '轮换前唯一旧锚点' });
  writeChat(chatFile, [oldAnchor]);
  writeState(stateFile, {
    version: 3,
    lastLine: 0,
    lastId: idOf(oldAnchor),
    firstId: idOf(oldAnchor),
    deliveredIds: [],
  });

  const newUnread = line({ from: 'koi', to: 'ashu', text: '旧锚点前的新未读 U' });
  writeChat(chatFile, [newUnread, oldAnchor]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('轮换后旧锚点之前的新未读仍会投递',
    text.includes('旧锚点前的新未读 U'), text);
  ok('旧锚点后移时水位仍指向新文件尾部',
    state.lastLine === 1 && state.lastId === idOf(oldAnchor), JSON.stringify(state));
}

// 轮换重放只按同批 _id 去重，不能用 deliveredIds 吞掉字节相同的新物理行。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const sameBytes = line({ from: 'koi', to: 'ashu', text: '近期投递过的相同字节' });
  const oldFirst = line({ from: 'ashu', text: '字节去重前首条' });
  const oldLast = line({ from: 'ashu', text: '字节去重前尾条' });
  writeChat(chatFile, [oldFirst, sameBytes, oldLast]);
  writeState(stateFile, {
    version: 3,
    lastLine: 2,
    lastId: idOf(oldLast),
    firstId: idOf(oldFirst),
    deliveredIds: [idOf(sameBytes)],
  });

  const changedHead = line({ from: 'ashu', text: '字节去重后新文件头' });
  writeChat(chatFile, [changedHead, sameBytes]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const occurrences = (eventText(queue.got).match(/近期投递过的相同字节/g) ?? []).length;

  ok('轮换后字节相同的新物理行不会被 deliveredIds 吞掉',
    occurrences === 1, `count=${occurrences}\n${eventText(queue.got)}`);
  ok('字节相同的轮换重放后水位指向新文件尾部',
    state.lastLine === 1 && state.lastId === idOf(sameBytes), JSON.stringify(state));
}

// 轮换窗口里文件短暂缺失：先原样保留，下一次可读时再按轮换恢复。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldFirst = line({ from: 'ashu', text: '缺失前首条' });
  const oldDelivered = line({ from: 'koi', to: 'ashu', text: '缺失前已投递' });
  const oldLast = line({ from: 'ashu', text: '缺失前尾条' });
  writeChat(chatFile, [oldFirst, oldDelivered, oldLast]);
  const before = {
    version: 3,
    lastLine: 2,
    lastId: idOf(oldLast),
    firstId: idOf(oldFirst),
    deliveredIds: [idOf(oldDelivered)],
  };
  writeState(stateFile, before);
  rmSync(chatFile);

  const emptyQueue = queueAgent();
  const missingRound = await runRound({
    chatFile,
    stateFile,
    agents: [emptyQueue.agent],
  });
  ok('轮换短暂缺失时不投递', emptyQueue.got.length === 0, `followups=${emptyQueue.got.length}`);
  ok('轮换短暂缺失时状态原样保留',
    JSON.stringify(missingRound.state) === JSON.stringify(before),
    JSON.stringify(missingRound.state));
  ok('轮换短暂缺失日志明确是 ENOENT',
    missingRound.logs.some((entry) => entry.includes('会话记录暂不可用')
      && entry.includes('游标保持 2')
      && entry.includes('ENOENT')),
    missingRound.logs.join('\n'));

  const sameFirst = line({ from: 'ashu', text: '缺失前首条' });
  const recoveredUnread = line({ from: 'koi', to: 'ashu', text: '文件回来后补投' });
  writeChat(chatFile, [sameFirst, recoveredUnread]);
  const recoveredQueue = queueAgent();
  const recoveredRound = await runRound({
    chatFile,
    stateFile,
    agents: [recoveredQueue.agent],
  });
  ok('缺失恢复后正常投递新文件未读',
    eventText(recoveredQueue.got).includes('文件回来后补投'),
    eventText(recoveredQueue.got));
  ok('缺失恢复后按轮换重放并提交新水位',
    recoveredRound.state.lastLine === 1
      && recoveredRound.logs.some((entry) => entry.includes('检测到轮换恢复')),
    JSON.stringify(recoveredRound.state));
}

// 正常追加只投旧水位之后的消息，连续两轮也不能重复。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldFirst = line({ from: 'ashu', text: '正常追加首条' });
  const oldDelivered = line({ from: 'koi', to: 'ashu', text: '正常追加旧消息' });
  writeChat(chatFile, [oldFirst, oldDelivered]);
  writeState(stateFile, {
    version: 3,
    lastLine: 1,
    lastId: idOf(oldDelivered),
    firstId: idOf(oldFirst),
    deliveredIds: [idOf(oldDelivered)],
  });

  const newUnread = line({ from: 'koi', to: 'ashu', text: '正常追加新消息' });
  const newTail = line({ from: 'ashu', text: '正常追加尾条' });
  writeChat(chatFile, [oldFirst, oldDelivered, newUnread, newTail]);
  const queue = queueAgent();
  const firstRound = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const secondRound = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('正常追加只投新消息', text.includes('正常追加新消息')
    && !text.includes('正常追加旧消息'),
  text);
  ok('正常追加连续检查不重复投递',
    queue.got.length === 1 && !text.includes('正常追加新消息', text.indexOf('正常追加新消息') + 1),
    `followups=${queue.got.length}\n${text}`);
  ok('正常追加路径不打印轮换恢复',
    !firstRound.logs.some((entry) => entry.includes('检测到轮换恢复'))
      && !secondRound.logs.some((entry) => entry.includes('检测到轮换恢复')));
}

// 正常追加只信物理行水位：水位后的相同字节行仍是一条新消息。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldFirst = line({ from: 'ashu', text: '相同字节首条' });
  const repeatedBytes = line({ from: 'koi', to: 'ashu', text: '字节完全相同但物理行不同' });
  writeChat(chatFile, [oldFirst, repeatedBytes]);
  writeState(stateFile, {
    version: 3,
    lastLine: 1,
    lastId: idOf(repeatedBytes),
    firstId: idOf(oldFirst),
    deliveredIds: [idOf(repeatedBytes)],
  });

  writeChat(chatFile, [oldFirst, repeatedBytes, repeatedBytes]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const occurrences = (eventText(queue.got).match(/字节完全相同但物理行不同/g) ?? []).length;

  ok('正常追加不按 deliveredIds 吞掉相同字节的新物理行', occurrences === 1, `count=${occurrences}`);
  ok('相同字节的新物理行投递后推进到新水位', state.lastLine === 2, JSON.stringify(state));
}

// 旧 seen-only state 的锚点已随轮换消失：按 legacySeen 从文件头重放新未读。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const disappeared = line({ from: 'koi', to: 'ashu', text: '旧文件中已读但已消失' });
  writeState(stateFile, {
    version: 2,
    seen: [idOf(disappeared)],
  });

  const newFirst = line({ from: 'ashu', text: '轮换后的新文件首条' });
  const newUnread = line({ from: 'koi', to: 'ashu', text: '旧 seen 锚点消失后的新未读' });
  writeChat(chatFile, [newFirst, newUnread]);
  const queue = queueAgent();
  const { logs, state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('旧 seen-only state 锚点消失后重放新未读',
    text.includes('旧 seen 锚点消失后的新未读'), text);
  ok('旧 seen-only state 重放后写入 v3 水位',
    state.version === 3 && state.lastLine === 1 && state.lastId === idOf(newUnread),
    JSON.stringify(state));
  ok('旧 seen-only state 走从文件头重放而不是尾部基线',
    logs.some((entry) => entry.includes('按 legacySeen 重放'))
      && !logs.some((entry) => entry.includes('以当前尾部为新基线')),
    logs.join('\n'));
}

// 轮换重放只按本批 id 去重；近期投递 id 不能抑制新文件内容。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldFirst = line({ from: 'ashu', text: '去重前首条' });
  const oldLast = line({ from: 'ashu', text: '去重前尾条' });
  const alreadyDelivered = line({ from: 'koi', to: 'ashu', text: '已经投递过的旧消息' });
  writeChat(chatFile, [oldFirst, oldLast]);
  writeState(stateFile, {
    version: 3,
    lastLine: 5,
    lastId: idOf(oldLast),
    firstId: idOf(oldFirst),
    deliveredIds: [idOf(alreadyDelivered)],
  });

  const repeated = line({ from: 'koi', to: 'ashu', text: '重放中重复的同一行' });
  const newUnread = line({ from: 'koi', to: 'ashu', text: '重放中的另一条' });
  writeChat(chatFile, [alreadyDelivered, repeated, repeated, newUnread]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);
  const repeatedCount = (text.match(/重放中重复的同一行/g) ?? []).length;

  ok('轮换重放不再按已保存的投递 id 过滤',
    text.includes('已经投递过的旧消息'), text);
  ok('同一 id 在轮换重放中只投一次', repeatedCount === 1, `count=${repeatedCount}\n${text}`);
  ok('轮换重放仍投递同批中的其他新 id', text.includes('重放中的另一条'), text);
  ok('已投递 id 在状态中保持唯一',
    new Set(state.deliveredIds).size === state.deliveredIds.length,
    JSON.stringify(state.deliveredIds));
}

// 已投递 52 条后轮换：旧 lastId 仍在文件里也不能作为扫描下界。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const delivered = Array.from(
    { length: 52 },
    (_, i) => line({ from: 'koi', to: 'ashu', text: `轮换前历史-${i}` }),
  );
  writeChat(chatFile, delivered);
  writeState(stateFile, {
    version: 3,
    lastLine: 51,
    lastId: idOf(delivered[51]),
    firstId: idOf(delivered[0]),
    deliveredIds: delivered.slice(2).map(idOf),
  });

  const changedHead = line({ from: 'ashu', text: '轮换后新文件头' });
  const newUnread = line({ from: 'koi', to: 'ashu', text: '52 条历史之后的新未读' });
  writeChat(chatFile, [changedHead, ...delivered.slice(1), newUnread]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('51+ 条已投递后轮换仍从文件头保守重放历史',
    text.includes('轮换前历史-'), text);
  ok('51+ 条已投递后轮换仍投递锚点后的新未读',
    text.includes('52 条历史之后的新未读'), text);
  ok('51+ 条历史轮换后水位指向新文件尾部',
    state.lastLine === 52 && state.lastId === idOf(newUnread),
    JSON.stringify(state));
}

// v2 升级时旧锚点行号未变：用锚点 at 补投轮换后排在它前面的新消息。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldRead = line({ from: 'koi', to: 'ashu', at: 100, text: 'v2 轮换前的已读消息' });
  const anchor = line({ from: 'ashu', at: 200, text: 'v2 轮换锚点' });
  writeChat(chatFile, [oldRead, anchor]);
  writeState(stateFile, {
    version: 2,
    lastLine: 1,
    lastId: idOf(anchor),
  });

  const newUnread = line({ from: 'koi', to: 'ashu', at: 300, text: 'v2 轮换后锚点前的新未读' });
  writeChat(chatFile, [newUnread, anchor]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('v2 锚点行号不变时仍投递锚点前的新未读',
    text.includes('v2 轮换后锚点前的新未读') && !text.includes('v2 轮换前的已读消息'),
    text);
  ok('v2 锚点时间补投后提交 v3 水位',
    state.version === 3
      && state.lastLine === 1
      && state.lastId === idOf(anchor)
      && state.firstId === idOf(newUnread),
    JSON.stringify(state));
  ok('v2 锚点时间补投会把新未读记入已投递 id',
    state.deliveredIds.includes(idOf(newUnread)),
    JSON.stringify(state.deliveredIds));
}

// v2 正常追加：时间补投不能重放水位前的历史。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const oldRead = line({ from: 'koi', to: 'ashu', at: 100, text: 'v2 正常追加前已读' });
  const anchor = line({ from: 'ashu', at: 200, text: 'v2 正常追加锚点' });
  const newUnread = line({ from: 'koi', to: 'ashu', at: 300, text: 'v2 正常追加新消息' });
  writeChat(chatFile, [oldRead, anchor, newUnread]);
  writeState(stateFile, {
    version: 2,
    lastLine: 1,
    lastId: idOf(anchor),
  });

  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('v2 正常追加只投递新消息',
    text.includes('v2 正常追加新消息')
      && !text.includes('v2 正常追加前已读')
      && !text.includes('v2 正常追加锚点'),
    text);
  ok('v2 正常追加后升级 v3 并写对首条 id',
    state.version === 3
      && state.lastLine === 2
      && state.firstId === idOf(oldRead),
    JSON.stringify(state));
}

// v2 锚点已消失：放弃行号下界，从文件头保守重放。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const disappearedAnchor = line({ from: 'ashu', at: 200, text: 'v2 已消失锚点' });
  writeState(stateFile, {
    version: 2,
    lastLine: 0,
    lastId: idOf(disappearedAnchor),
  });

  const headUnread = line({ from: 'koi', to: 'ashu', at: 100, text: 'v2 锚点消失后的文件头未读' });
  const newTail = line({ from: 'ashu', at: 300, text: 'v2 锚点消失后的新尾条' });
  writeChat(chatFile, [headUnread, newTail]);
  const queue = queueAgent();
  const { logs, state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);

  ok('v2 锚点消失时从文件头重放未读',
    text.includes('v2 锚点消失后的文件头未读'), text);
  ok('v2 锚点消失重放后升级 v3',
    state.version === 3
      && state.lastLine === 1
      && state.firstId === idOf(headUnread),
    JSON.stringify(state));
  ok('v2 锚点不可用日志明确从文件头重放',
    logs.some((entry) => entry.includes('找不到带数字 at 的锚点')
      && entry.includes('从文件头保守重放')),
    logs.join('\n'));
}

// v2 锚点存在但 at 不是数字：同样从头重放，避免时间条件不可用时漏消息。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const anchor = line({ from: 'ashu', at: '200', text: 'v2 非数字时间锚点' });
  writeState(stateFile, {
    version: 2,
    lastLine: 1,
    lastId: idOf(anchor),
  });

  const headUnread = line({ from: 'koi', to: 'ashu', at: 300, text: 'v2 非数字时间时的文件头未读' });
  writeChat(chatFile, [headUnread, anchor]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });

  ok('v2 锚点 at 非数字时从文件头重放未读',
    eventText(queue.got).includes('v2 非数字时间时的文件头未读'),
    eventText(queue.got));
  ok('v2 锚点 at 非数字时仍升级 v3',
    state.version === 3 && state.firstId === idOf(headUnread),
    JSON.stringify(state));
}

// 老 v2 state 没有 firstId/deliveredIds：按已有 lastLine/lastId 继续，不能重放全历史。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  const history = line({ from: 'koi', to: 'ashu', at: 100, text: '老 state 之前的历史' });
  const oldLast = line({ from: 'ashu', at: 200, text: '老 state 的锚点' });
  const newUnread = line({ from: 'koi', to: 'ashu', at: 300, text: '老 state 之后的新消息' });
  writeChat(chatFile, [history, oldLast, newUnread]);
  writeState(stateFile, {
    version: 2,
    lastLine: 1,
    lastId: idOf(oldLast),
  });

  const queue = queueAgent();
  const { logs, state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  const text = eventText(queue.got);
  ok('老 state 不被当成首次启用', state.lastLine === 2 && state.version === 3,
    JSON.stringify(state));
  ok('老 state 不重放水位之前的历史',
    text.includes('老 state 之后的新消息') && !text.includes('老 state 之前的历史'),
    text);
  ok('老 state 正常启动不误报轮换', !logs.some((entry) => entry.includes('检测到轮换恢复')),
    logs.join('\n'));
}

// 无 state 仍是首次启用：当前文件全部作基线，不回放。
{
  const dir = tempDir();
  const chatFile = join(dir, 'chat.jsonl');
  const stateFile = join(dir, 'state.json');
  writeChat(chatFile, [
    line({ from: 'koi', to: 'ashu', text: '首次启用前的历史' }),
    line({ from: 'ashu', text: '首次启用前的尾条' }),
  ]);
  const queue = queueAgent();
  const { state } = await runRound({ chatFile, stateFile, agents: [queue.agent] });
  ok('首次启用仍以当前尾部为基线', queue.got.length === 0 && state.lastLine === 1,
    `followups=${queue.got.length}, state=${JSON.stringify(state)}`);
}

for (const dir of dirs) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 测试清理 */ }
}
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
