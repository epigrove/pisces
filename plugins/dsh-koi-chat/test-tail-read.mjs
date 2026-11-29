#!/usr/bin/env node
/**
 * chat-store 尾窗读取回归，以及 5MB 日志的只读性能采样。
 */
import {
  mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAllSafe, readTailSafe } from './lib/chat-store.js';

const dir = mkdtempSync(join(tmpdir(), 'koi-tail-read-'));
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理 */ } });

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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function writeLines(name, lines, trailingNewline = true) {
  const file = join(dir, name);
  writeFileSync(file, lines.join('\n') + (trailingNewline ? '\n' : ''), 'utf8');
  return file;
}

const small = writeLines('small.jsonl', [
  JSON.stringify({ from: 'master', to: 'koi', text: '一' }),
  '',
  JSON.stringify({ from: 'koi', to: 'master', text: '二' }),
  '{坏行}',
  JSON.stringify({ from: 'master', to: 'koi', text: '三' }),
]);
const smallAll = readAllSafe(small);
const smallTail = readTailSafe(small);
ok('小文件 tail 与全量消息完全一致（含 _line/_id）',
  smallTail.truncated === false && same(smallTail.messages, smallAll.messages),
  `tail=${JSON.stringify(smallTail.messages)} all=${JSON.stringify(smallAll.messages)}`);

const largeLines = [];
for (let i = 0; i < 500; i += 1) {
  largeLines.push(JSON.stringify({
    from: i % 2 === 0 ? 'master' : 'koi',
    to: i % 2 === 0 ? 'koi' : 'master',
    at: i,
    text: `消息-${i}-${'x'.repeat(80)}`,
  }));
}
const large = writeLines('large.jsonl', largeLines);
const maxBytes = 2048;
const largeAll = readAllSafe(large);
const largeTail = readTailSafe(large, { maxBytes });
ok('大文件 tail 标记 truncation', largeTail.truncated === true && statSync(large).size > (2 * maxBytes));
ok('大文件 tail 返回最近若干条', largeTail.messages.length > 0
  && largeTail.messages.length < largeAll.messages.length);
const withoutLine = ({ _line, ...message }) => message;
ok('截断 tail 的 _line 是窗口内相对物理行号，且消息对应全量读尾部',
  largeTail.startLine === null
    && largeTail.messages.every((m, i) => m._line === i)
    && same(
      largeTail.messages.map(withoutLine),
      largeAll.messages.slice(-largeTail.messages.length).map(withoutLine),
    ),
  `startLine=${largeTail.startLine}`);

const giantFirstLine = `${'x'.repeat(300)}${'y'.repeat(300)}`;
const boundary = writeLines('boundary.jsonl', [
  giantFirstLine,
  JSON.stringify({ from: 'koi', to: 'master', at: 2, text: '半行之后' }),
]);
const boundaryTail = readTailSafe(boundary, { maxBytes: 128 });
ok('截断起点的半行被丢弃，首个条目行号与内容正确',
  boundaryTail.truncated === true
    && boundaryTail.startLine === null
    && boundaryTail.badLines === 0
    && boundaryTail.messages.length === 1
    && boundaryTail.messages[0]._line === 0
    && boundaryTail.messages[0].text === '半行之后',
  JSON.stringify(boundaryTail));

const alignedFirst = JSON.stringify({ from: 'master', to: 'koi', text: '窗口前' });
const alignedLast = JSON.stringify({ from: 'koi', to: 'master', text: '恰好落在行首' });
const aligned = writeLines('aligned.jsonl', [alignedFirst, alignedLast]);
const alignedTail = readTailSafe(aligned, {
  maxBytes: Buffer.byteLength(alignedLast) + 1,
});
ok('尾窗起点恰好落在行首时保留首条完整记录',
  alignedTail.truncated === true
    && alignedTail.startLine === null
    && alignedTail.messages.length === 1
    && alignedTail.messages[0]._line === 0
    && alignedTail.messages[0].text === '恰好落在行首',
  JSON.stringify(alignedTail));

const withBad = writeLines('bad.jsonl', [
  JSON.stringify({ from: 'master', to: 'koi', text: '前' }),
  '{not json}',
  '',
  JSON.stringify({ from: 'koi', to: 'master', text: '后' }),
]);
const badTail = readTailSafe(withBad, { maxBytes: 1024 * 1024 });
ok('坏行跳过且 badLines 计数正确',
  badTail.badLines === 1
    && badTail.messages.length === 2
    && badTail.messages[0]._line === 0
    && badTail.messages[1]._line === 3,
  JSON.stringify(badTail));

const missing = readTailSafe(join(dir, 'missing.jsonl'));
ok('文件不存在返回可读的空结果',
  missing.readable === true
    && missing.error === ''
    && missing.messages.length === 0
    && missing.badLines === 0
    && missing.truncated === false
    && missing.startLine === 0,
  JSON.stringify(missing));

const noFinalNewline = writeLines('no-final-newline.jsonl', [
  JSON.stringify({ from: 'koi', to: 'master', text: '无尾换行但完整' }),
], false);
const noFinalTail = readTailSafe(noFinalNewline);
ok('文件末尾无换行时完整 JSON 仍读取',
  noFinalTail.messages.length === 1 && noFinalTail.messages[0]._line === 0,
  JSON.stringify(noFinalTail));

const brokenFinal = writeLines('broken-final.jsonl', [
  JSON.stringify({ from: 'koi', to: 'master', text: '正常' }),
  '{"from":"koi"',
], false);
const brokenFinalTail = readTailSafe(brokenFinal);
ok('文件末尾不完整半行计入坏行且不崩溃',
  brokenFinalTail.readable === true
    && brokenFinalTail.badLines === 1
    && brokenFinalTail.messages.length === 1,
  JSON.stringify(brokenFinalTail));

// 同一 inode 原地截断后增长超过旧大小；不能沿用旧内容的累计行号。
const copyTruncate = writeLines('copy-truncate.jsonl', largeLines.slice(0, 300));
readTailSafe(copyTruncate, { maxBytes: 4096 });
const inodeBefore = statSync(copyTruncate).ino;
const replacement = largeLines.slice(0, 420).map((line, i) => (
  line.replace(`"at":${i},`, `"at":${100000 + i},`)
));
writeFileSync(copyTruncate, replacement.join('\n') + '\n', 'utf8'); // copy-truncate，保留 inode
const inodeAfter = statSync(copyTruncate).ino;
const copyTruncateAll = readAllSafe(copyTruncate);
const copyTruncateTail = readTailSafe(copyTruncate, { maxBytes: 1024 * 1024 });
ok('同 inode 截断后增长超过旧大小，tail 行号不污染且与全量读一致',
  inodeBefore === inodeAfter
    && same(copyTruncateTail.messages, copyTruncateAll.messages),
  `inode=${inodeBefore}/${inodeAfter} tail=${JSON.stringify(copyTruncateTail.messages.map((m) => m._line))}`);

// 5MB+ 性能采样。首读必须有界，不设耗时断言，只打印本机实际数字。
mkdirSync(join(dir, 'perf'), { recursive: true });
const perfFile = join(dir, 'perf', 'chat.jsonl');
const perfLine = `${JSON.stringify({
  from: 'master', to: 'koi', at: 1, text: `性能-${'z'.repeat(180)}`,
})}\n`;
const targetBytes = 5 * 1024 * 1024;
const perfText = perfLine.repeat(Math.ceil(targetBytes / Buffer.byteLength(perfLine)));
writeFileSync(perfFile, perfText, 'utf8');

const firstPerf = readTailSafe(perfFile);
ok('首次读取 5MB+ 文件时 bytesRead 不超过 maxBytes + 1',
  statSync(perfFile).size > 5 * 1024 * 1024
    && firstPerf.bytesRead <= (512 * 1024) + 1,
  `file=${statSync(perfFile).size} bytesRead=${firstPerf.bytesRead}`);
const time = (fn, iterations = 3) => {
  const started = process.hrtime.bigint();
  let result;
  for (let i = 0; i < iterations; i += 1) result = fn();
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  return { result, ms: elapsed / iterations };
};
const perfSize = statSync(perfFile).size;
const fullPerf = time(() => readAllSafe(perfFile));
const tailPerf = time(() => readTailSafe(perfFile));
console.log(`ℹ️ 性能采样（5MB 日志，3 次平均）：`
  + `readAllSafe ${fullPerf.ms.toFixed(2)}ms / ${perfSize} bytes；`
  + `readTailSafe ${tailPerf.ms.toFixed(2)}ms / ${tailPerf.result.bytesRead} bytes；`
  + `尾窗返回 ${tailPerf.result.messages.length} 行；`
  + `首次读取 ${firstPerf.bytesRead} bytes。`);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
