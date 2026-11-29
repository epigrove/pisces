#!/usr/bin/env node
/** 短期记忆 WAL、去重和跨午夜归档回归。 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShortTerm } from './lib/index.js';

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

const dirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 测试清理失败不掩盖断言结果。
    }
  }
});

const dayName = (t) => {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const lineOf = (item) => JSON.stringify({
  sid: item.sid ?? '',
  t: item.t,
  w: item.w,
  o: item.oid ?? '',
  x: item.x,
  r: item.r,
  h: item.hits ?? 0,
});

const readJsonLines = (file) => readFileSync(file, 'utf8')
  .split(/\r?\n/)
  .filter((line) => line.trim() !== '');

const walNames = (dir) => readdirSync(dir).filter((name) => /^\.pending-.+\.jsonl$/.test(name));
const shortRecord = (t, text, sid = 's') => ({ sid, t, w: '甲', oid: 'aabbccdd', x: text, r: 'u' });

console.log('=== 同字段同文同时间的两条真实记录都保留 ===');
{
  const dir = tempDir('koi-mem-distinct-records-');
  const t = Date.now();
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000 });
  const first = short.push(shortRecord(t, '完全相同的正文'));
  const second = short.push(shortRecord(t, '完全相同的正文'));

  ok('push 为两条记录生成不同 id', first.id !== second.id, `${first.id} / ${second.id}`);
  ok('新 id 为 16 位十六进制', /^[0-9a-f]{16}$/.test(first.id) && /^[0-9a-f]{16}$/.test(second.id));
  ok('同批两条记录 flush 成功', short.flush() === true);
  const disk = readJsonLines(join(dir, `${dayName(t)}.jsonl`));
  ok('同字段记录两条都落盘', disk.length === 2, `pushed:2 / onDisk:${disk.length}`);
  const diskIds = disk.map((line) => JSON.parse(line).id);
  ok('落盘记录保留各自 id', diskIds[0] === first.id && diskIds[1] === second.id, JSON.stringify(diskIds));
  ok('活跃窗口也保留两条', short.items.length === 2, String(short.items.length));
}

console.log('=== 持续写失败后从 WAL 恢复 ===');
{
  const dir = tempDir('koi-mem-wal-recover-');
  const write = { fail: true, calls: 0 };
  const appendFile = (file, data, encoding) => {
    write.calls += 1;
    if (write.fail) throw new Error('模拟日文件不可写');
    appendFileSync(file, data, encoding);
  };
  const now = Date.now();
  const first = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile });
  for (let i = 0; i < 3; i += 1) first.push(shortRecord(now + i, `待恢复 ${i}`));

  ok('首次 flush 明确失败', first.flush() === false);
  ok('失败批次同时留在内存 pending', first.pendingCount === 3, String(first.pendingCount));
  ok('失败批次已写入 WAL', first.walFiles.length === 1, JSON.stringify(first.walFiles));
  ok('再次失败不会丢掉原批次', first.flush() === false && first.pendingCount === 3);

  const recovered = new ShortTerm({ dir, maxItems: 20, flushMs: 60000 });
  ok('启动重放后 pending 清空', recovered.pendingCount === 0, String(recovered.pendingCount));
  ok('启动重放成功后删除全部 WAL', recovered.walFiles.length === 0, JSON.stringify(recovered.walFiles));
  const disk = existsSync(join(dir, `${dayName(now)}.jsonl`))
    ? readJsonLines(join(dir, `${dayName(now)}.jsonl`))
    : [];
  ok('恢复后三条记录都在日文件', disk.length === 3, String(disk.length));
  ok('恢复内容无丢失', [0, 1, 2].every((i) => disk.some((line) => line.includes(`待恢复 ${i}`))));
}

console.log('\n=== WAL 与日文件同时失败时 pending 不丢 ===');
{
  const dir = tempDir('koi-mem-wal-day-fail-');
  const write = { walFail: true, dayFail: true };
  const writeFile = (file, data, encoding) => {
    if (write.walFail && file.includes('.pending-') && file.includes('.tmp-')) {
      throw new Error('模拟 WAL 空间不足');
    }
    writeFileSync(file, data, encoding);
  };
  const appendFile = (file, data, encoding) => {
    if (write.dayFail) throw new Error('模拟日文件不可写');
    appendFileSync(file, data, encoding);
  };
  const t = Date.now() - 3000;
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile, writeFile });
  const item = short.push(shortRecord(t, 'WAL 和日文件都暂不可写'));

  const warnings = [];
  const originalWarn = console.warn;
  let firstFlush;
  try {
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    firstFlush = short.flush();
  } finally {
    console.warn = originalWarn;
  }

  ok('WAL/日文件均失败时 flush 明确失败', firstFlush === false);
  ok('WAL/日文件均失败时 pending 保留整条记录',
    short.pendingCount === 1 && short.pending[0].id === item.id);
  ok('WAL/日文件均失败时没有可用 WAL', walNames(dir).length === 0);
  ok('WAL/日文件均失败时日文件仍不存在', !existsSync(join(dir, `${dayName(t)}.jsonl`)));
  ok('WAL/日文件均失败日志含条数、最老时间和原因',
    warnings.some((line) => line.includes('pending 保留 1 条')
      && line.includes(`最老时间 ${t}`)
      && line.includes('模拟 WAL 空间不足')
      && line.includes('模拟日文件不可写')),
    warnings.join('\n'));

  write.walFail = false;
  write.dayFail = false;
  ok('两项恢复后下一次 flush 成功', short.flush() === true);
  ok('恢复后 pending 清空', short.pendingCount === 0, String(short.pendingCount));
  ok('恢复后 WAL 清理干净', walNames(dir).length === 0);
  const disk = readJsonLines(join(dir, `${dayName(t)}.jsonl`));
  ok('恢复后待恢复记录完整落盘', disk.length === 1 && JSON.parse(disk[0]).id === item.id);
}

console.log('\n=== WAL 失败但日文件成功时不丢且清空 pending ===');
{
  const dir = tempDir('koi-mem-wal-fail-only-');
  const write = { walFail: true };
  const writeFile = (file, data, encoding) => {
    if (write.walFail && file.includes('.pending-') && file.includes('.tmp-')) {
      throw new Error('模拟 WAL 不可写');
    }
    writeFileSync(file, data, encoding);
  };
  const t = Date.now() - 2000;
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, writeFile });
  const item = short.push(shortRecord(t, '仅 WAL 暂存失败'));

  ok('WAL 失败但日文件成功时 flush 仍成功', short.flush() === true);
  ok('日文件已有记录后 pending 清空', short.pendingCount === 0, String(short.pendingCount));
  ok('日文件已有记录后不保留 WAL', walNames(dir).length === 0);
  const disk = readJsonLines(join(dir, `${dayName(t)}.jsonl`));
  ok('WAL 失败不影响日文件完整落盘', disk.length === 1 && JSON.parse(disk[0]).id === item.id);
}

console.log('\n=== 启动重放失败后同进程恢复并进入活跃窗口 ===');
{
  const dir = tempDir('koi-mem-wal-live-recover-');
  const t = Date.now() - 1000;
  const id = 'fedcba9876543210';
  const record = { id, ...shortRecord(t, '启动时没能重放，后来才成功') };
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `.pending-${Date.now()}-${process.pid}.jsonl`),
    `${JSON.stringify(record)}\n`,
    'utf8',
  );
  const write = { fail: true };
  const appendFile = (file, data, encoding) => {
    if (write.fail) throw new Error('模拟启动时日文件不可写');
    appendFileSync(file, data, encoding);
  };
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile });

  ok('启动重放失败时记录留在 pending', short.pendingCount === 1 && short.pending[0].id === id);
  ok('启动重放失败时活跃窗口为空', short.items.length === 0, String(short.items.length));
  ok('启动重放失败时 latest() 看不到', short.latest({ limit: 10, now: t, sids: new Set(['s']) }).length === 0);

  write.fail = false;
  ok('同进程恢复后 flush 成功', short.flush() === true);
  const activeMatches = short.items.filter((item) => item.id === id);
  const latest = short.latest({ limit: 10, now: t, sids: new Set(['s']) });
  ok('恢复后按 id 合并进 items 且只一条', activeMatches.length === 1, String(activeMatches.length));
  ok('恢复后 latest() 能看到记录', latest.length === 1 && latest[0].id === id);
  ok('恢复后日文件只有一条', readJsonLines(join(dir, `${dayName(t)}.jsonl`)).length === 1);
  ok('恢复后 WAL 清理干净', walNames(dir).length === 0);

  ok('再次 flush 不重复合并', short.flush() === true
    && short.items.filter((item) => item.id === id).length === 1);
}

console.log('\n=== WAL 重放按 id 去重 ===');
{
  const dir = tempDir('koi-mem-wal-same-id-');
  const t = Date.now();
  const record = { id: 'a1b2c3d4e5f60718', ...shortRecord(t, '同一个 id 的重放记录') };
  const firstLine = JSON.stringify(record);
  const secondLine = JSON.stringify({ ...record, replayUnknownField: '允许读取端忽略' });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `.pending-${Date.now()}-a.jsonl`), `${firstLine}\n`, 'utf8');
  writeFileSync(join(dir, `.pending-${Date.now()}-b.jsonl`), `${secondLine}\n`, 'utf8');

  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000 });
  const disk = readJsonLines(join(dir, `${dayName(t)}.jsonl`));
  ok('同 id 跨两个 WAL 只落盘一行', disk.length === 1, String(disk.length));
  ok('落盘的是该 id 的首条记录', JSON.parse(disk[0]).id === record.id);
  ok('同 id 重放后 WAL 已清理', short.walFiles.length === 0);
  ok('同 id 重放后活跃窗口只有一条', short.items.length === 1, String(short.items.length));
}

console.log('\n=== 仅含 WAL 的目录恢复后进入活跃窗口 ===');
{
  const dir = tempDir('koi-mem-wal-active-');
  const t = Date.now();
  const record = { id: '1020304050607080', ...shortRecord(t, '只在 WAL 里等恢复') };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `.pending-${Date.now()}-${process.pid}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');

  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000 });
  const disk = readJsonLines(join(dir, `${dayName(t)}.jsonl`));
  const latest = short.latest({ limit: 10, now: t, sids: new Set(['s']) });
  ok('WAL 恢复后磁盘有一条', disk.length === 1, String(disk.length));
  ok('WAL 恢复后 activeItems 有一条', short.items.length === 1, String(short.items.length));
  ok('WAL 恢复后 latest() 能看到消息', latest.some((item) => item.x === '只在 WAL 里等恢复'));
}

console.log('\n=== 旧格式无 id 行仍可读且按整行去重 ===');
{
  const dir = tempDir('koi-mem-wal-dedupe-');
  const t = Date.now();
  const item = shortRecord(t, '已经写成功的一条');
  const line = JSON.stringify({ ...JSON.parse(lineOf(item)), legacyUnknownField: '旧数据扩展字段' });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${dayName(t)}.jsonl`), `${line}\n`, 'utf8');
  writeFileSync(join(dir, `.pending-${Date.now()}-${process.pid}.jsonl`), `${line}\n`, 'utf8');

  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000 });
  const disk = readJsonLines(join(dir, `${dayName(t)}.jsonl`));
  ok('旧格式行没有 id', !Object.hasOwn(JSON.parse(disk[0]), 'id'));
  ok('旧格式未知字段不阻止读取', short.items.length === 1 && short.items[0].x === '已经写成功的一条');
  ok('目标日文件仍只有一行', disk.length === 1, String(disk.length));
  ok('整行相同的 WAL 重放不会重复追加', disk[0] === line);
  ok('已完整重放的 WAL 被删除', short.walFiles.length === 0 && walNames(dir).length === 0);
  ok('WAL 不会被当成 day 文件载入内存', short.items.length === 1, String(short.items.length));
  ok('去重后 pending 为空', short.pendingCount === 0);
}

console.log('\n=== stop 重试三次后仍失败 ===');
{
  const dir = tempDir('koi-mem-wal-stop-');
  let calls = 0;
  const appendFile = () => {
    calls += 1;
    throw new Error('模拟停机时不可写');
  };
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile });
  const t = Date.now() - 5000;
  short.push(shortRecord(t, '停机时还不能落盘'));
  short.start();

  const warnings = [];
  const originalWarn = console.warn;
  let stopped;
  try {
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    stopped = short.stop();
  } finally {
    console.warn = originalWarn;
  }

  ok('stop 返回仍失败', stopped === false);
  ok('stop 共重试三次', calls === 3, String(calls));
  ok('stop 后 WAL 仍存在', short.walFiles.length === 1, JSON.stringify(short.walFiles));
  ok('stop 后 pendingCount 有值', short.pendingCount === 1, String(short.pendingCount));
  ok('stop 后 oldestPendingAt 有值', short.oldestPendingAt === t, String(short.oldestPendingAt));
  ok('WAL 中包含积压记录', readJsonLines(join(dir, short.walFiles[0])).length === 1);
  ok('stop 日志包含积压条数与最老等待',
    warnings.some((line) => line.includes('仍有 1 条积压') && line.includes('最老等待')),
    warnings.join('\n'));
}

console.log('\n=== 超过 2000 条时准确计数丢弃 ===');
{
  const dir = tempDir('koi-mem-wal-drop-');
  const appendFile = () => {
    throw new Error('模拟日文件不可写');
  };
  const now = Date.now();
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile });
  for (let i = 0; i < 2035; i += 1) short.push(shortRecord(now + i, `积压 ${i}`));

  ok('pending 严格保留 2000 条', short.pendingCount === 2000, String(short.pendingCount));
  ok('dropped 准确累计 35 条', short.dropped === 35, String(short.dropped));
  ok('最老 pending 是第 35 条', short.oldestPendingAt === now + 35, String(short.oldestPendingAt));
  ok('flush 失败后 WAL 保留剩余 2000 条', short.flush() === false && short.walFiles.length === 1);
}

console.log('\n=== 跨午夜按记录时间分组 ===');
{
  const dir = tempDir('koi-mem-wal-midnight-');
  const before = new Date(2026, 0, 1, 23, 59, 58).getTime();
  const after = new Date(2026, 0, 2, 0, 0, 10).getTime();
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000 });
  short.push(shortRecord(before, '午夜前'));
  short.push(shortRecord(after, '午夜后'));

  ok('跨午夜批次 flush 成功', short.flush() === true);
  const day1 = join(dir, `${dayName(before)}.jsonl`);
  const day2 = join(dir, `${dayName(after)}.jsonl`);
  ok('午夜前记录写入自己日期', existsSync(day1) && readJsonLines(day1).length === 1);
  ok('午夜后记录写入自己日期', existsSync(day2) && readJsonLines(day2).length === 1);
  ok('两条记录没有写进同一文件', readJsonLines(day1)[0].includes('午夜前') && readJsonLines(day2)[0].includes('午夜后'));
}

console.log('\n=== 隔天重试仍按记录日期归档 ===');
{
  const dir = tempDir('koi-mem-wal-nextday-');
  const write = { fail: true };
  const appendFile = (file, data, encoding) => {
    if (write.fail) throw new Error('模拟当天写失败');
    appendFileSync(file, data, encoding);
  };
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(12, 0, 0, 0);
  const t = yesterday.getTime();
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile });
  short.push(shortRecord(t, '昨天失败、今天重试'));
  ok('隔天前首次 flush 失败', short.flush() === false);
  write.fail = false;
  ok('隔天恢复后 flush 成功', short.flush() === true);
  const ownDay = join(dir, `${dayName(t)}.jsonl`);
  const today = join(dir, `${dayName(Date.now())}.jsonl`);
  ok('重试写入记录自己的日期文件', existsSync(ownDay) && readJsonLines(ownDay).length === 1);
  ok('不会按重试当天日期误归档', dayName(t) === dayName(Date.now()) || !existsSync(today));
}

console.log('\n=== 单日组失败只保留失败组 ===');
{
  const dir = tempDir('koi-mem-wal-partial-');
  const day1 = new Date(2026, 1, 1, 12, 0, 0).getTime();
  const day2 = new Date(2026, 1, 2, 12, 0, 0).getTime();
  const write = { failDay2: true };
  const appendFile = (file, data, encoding) => {
    if (write.failDay2 && file.endsWith(`${dayName(day2)}.jsonl`)) throw new Error('模拟第二天写入失败');
    appendFileSync(file, data, encoding);
  };
  const short = new ShortTerm({ dir, maxItems: 20, flushMs: 60000, appendFile });
  short.push(shortRecord(day1, '第一天成功'));
  short.push(shortRecord(day2, '第二天失败'));
  ok('部分失败时 flush 返回失败', short.flush() === false);
  ok('成功组已经落盘', readJsonLines(join(dir, `${dayName(day1)}.jsonl`)).length === 1);
  ok('失败组仍在 pending', short.pendingCount === 1 && short.pending[0].x === '第二天失败');
  ok('WAL 只保留失败组', readJsonLines(join(dir, short.walFiles[0])).length === 1);

  write.failDay2 = false;
  ok('恢复后剩余组成功', short.flush() === true);
  ok('两组最终各有一条', readJsonLines(join(dir, `${dayName(day1)}.jsonl`)).length === 1
    && readJsonLines(join(dir, `${dayName(day2)}.jsonl`)).length === 1);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
