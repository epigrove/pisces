#!/usr/bin/env node
/**
 * 面板插件开关的换行/重复条目回归：逐行保留 EOL，同 id 的所有块都要一致。
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from './index.js';

const dir = mkdtempSync(join(tmpdir(), 'pisces-panel-crlf-'));
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理 */ } });

const profileDir = join(dir, '.dsh-home', 'profiles', 'koi');
const patchFile = join(profileDir, 'cordis.patch.yml');
mkdirSync(profileDir, { recursive: true });

for (const [name, id] of [['chat', 'koi-chat'], ['other', 'other-chat']]) {
  const pluginDir = join(dir, 'plugins', name);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
    name: `dsh-${name}`,
    dsh: { pisces: { label: name, category: 'test' } },
  }), 'utf8');
  writeFileSync(join(pluginDir, 'cordis.patch.yml'), `- id: ${id}\n`, 'utf8');
}

const routes = new Map();
apply({
  get: () => undefined,
  inject(_deps, fn) {
    fn({
      webServer: {
        register(route) {
          routes.set(route.path, route);
          return () => {};
        },
      },
    });
  },
}, { koiHome: dir });

async function responseOf(path, req = {}) {
  const res = {
    statusCode: 0,
    body: '',
    setHeader() {},
    writeHead(code) { this.statusCode = code; },
    end(body = '') { this.body = String(body); },
  };
  await routes.get(path).handler(req, res);
  return { ...res, json: res.body ? JSON.parse(res.body) : null };
}

function postReq(body) {
  const req = new EventEmitter();
  req.method = 'POST';
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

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

const idCount = (text, id) => text.split(/\r?\n/).filter((line) => line === `- id: ${id}`).length;
const disabledValues = (text, id) => {
  const lines = text.split(/\r?\n/);
  const values = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] !== `- id: ${id}`) continue;
    for (let j = i + 1; j < lines.length && !/^- /.test(lines[j]); j += 1) {
      const match = /^  disabled:\s*(true|false)\s*$/.exec(lines[j]);
      if (match) { values.push(match[1]); break; }
    }
  }
  return values;
};
const rowsWithEol = (text) => [...text.matchAll(/([^\r\n]*)(\r\n|\n|$)/g)]
  .map((match) => ({ text: match[1], eol: match[2], raw: match[0] }))
  .filter((row) => row.raw !== '');

const crlfBefore = [
  '- id: koi-chat',
  '  label: keep-this',
  '  disabled: true',
  '',
  '- id: other-chat',
  '  disabled: false',
  '',
].join('\r\n');
writeFileSync(patchFile, crlfBefore, 'utf8');

const crlfList = await responseOf('/pisces/plugins');
const crlfTarget = crlfList.json.find((plugin) => plugin.id === 'koi-chat');
ok('CRLF 文件中 disabled: true 读成关闭', crlfTarget?.enabled === false, JSON.stringify(crlfTarget));

const crlfToggled = await responseOf(
  '/pisces/plugins/toggle',
  postReq({ id: 'koi-chat', enabled: true, revision: crlfTarget?.revision }),
);
const crlfAfter = readFileSync(patchFile, 'utf8');
const crlfExpected = crlfBefore.replace('  disabled: true\r\n', '  disabled: false\r\n');
ok('CRLF 切换只改目标 disabled 行，其它字节不变',
  crlfToggled.statusCode === 200 && crlfAfter === crlfExpected,
  crlfAfter);
ok('CRLF 写回保持 CRLF', !crlfAfter.replaceAll('\r\n', '').includes('\n'));
ok('CRLF 写后目标 id 只出现一次', idCount(crlfAfter, 'koi-chat') === 1, crlfAfter);

const lfBefore = [
  '- id: koi-chat',
  '  label: keep-this',
  '  disabled: false',
  '',
  '- id: other-chat',
  '  disabled: true',
  '',
].join('\n');
writeFileSync(patchFile, lfBefore, 'utf8');

const lfList = await responseOf('/pisces/plugins');
const lfTarget = lfList.json.find((plugin) => plugin.id === 'koi-chat');
const lfToggled = await responseOf(
  '/pisces/plugins/toggle',
  postReq({ id: 'koi-chat', enabled: false, revision: lfTarget?.revision }),
);
const lfAfter = readFileSync(patchFile, 'utf8');
const lfExpected = lfBefore.replace('  disabled: false\n', '  disabled: true\n');
ok('LF 文件行为不变且只改目标行',
  lfTarget?.enabled === true && lfToggled.statusCode === 200 && lfAfter === lfExpected,
  lfAfter);
ok('LF 写回保持 LF', !lfAfter.includes('\r'));
ok('LF 写后目标 id 只出现一次', idCount(lfAfter, 'koi-chat') === 1, lfAfter);

const duplicateBefore = [
  '- id: koi-chat',
  '  label: first-kept',
  '  disabled: true',
  '',
  '- id: other-chat',
  '  label: untouched',
  '  disabled: false',
  '',
  '- id: koi-chat',
  '  label: second-kept',
  '  disabled: false',
  '',
].join('\n');
writeFileSync(patchFile, duplicateBefore, 'utf8');

const duplicateList = await responseOf('/pisces/plugins');
const duplicateTarget = duplicateList.json.find((plugin) => plugin.id === 'koi-chat');
ok('重复 id 初始读取遵循宿主最后的显式 disabled',
  duplicateTarget?.enabled === true,
  JSON.stringify(duplicateTarget));

const duplicateToggled = await responseOf(
  '/pisces/plugins/toggle',
  postReq({ id: 'koi-chat', enabled: false, revision: duplicateTarget?.revision }),
);
const duplicateAfter = readFileSync(patchFile, 'utf8');
const duplicateValues = disabledValues(duplicateAfter, 'koi-chat');
ok('重复 id 切换后所有块都改为 disabled: true 且不删除块',
  duplicateToggled.statusCode === 200
    && idCount(duplicateAfter, 'koi-chat') === 2
    && duplicateValues.length === 2
    && duplicateValues.every((value) => value === 'true')
    && duplicateAfter.includes('label: first-kept')
    && duplicateAfter.includes('label: second-kept'),
  duplicateAfter);

const duplicateAfterList = await responseOf('/pisces/plugins');
const duplicateAfterTarget = duplicateAfterList.json.find((plugin) => plugin.id === 'koi-chat');
ok('重复 id 写入后读出的状态与宿主生效值一致',
  duplicateAfterTarget?.enabled === false
    && duplicateToggled.json?.plugins?.find((plugin) => plugin.id === 'koi-chat')?.enabled === false,
  JSON.stringify(duplicateAfterList.json));

const mixedBefore = [
  '- id: koi-chat\r\n',
  '  label: first\n',
  '\r\n',
  '- id: other-chat\n',
  '  label: untouched\r\n',
  '  disabled: true\n',
  '\r\n',
].join('');
writeFileSync(patchFile, mixedBefore, 'utf8');

const mixedList = await responseOf('/pisces/plugins');
const mixedTarget = mixedList.json.find((plugin) => plugin.id === 'koi-chat');
const mixedToggled = await responseOf(
  '/pisces/plugins/toggle',
  postReq({ id: 'koi-chat', enabled: false, revision: mixedTarget?.revision }),
);
const mixedAfter = readFileSync(patchFile, 'utf8');
const mixedBeforeRows = rowsWithEol(mixedBefore);
const mixedAfterRows = rowsWithEol(mixedAfter);
const mixedInsertedIndex = mixedAfterRows.findIndex((row) => row.text === '  disabled: true');
ok('混合换行切换后每个非目标原有行内容及换行符逐行不变',
  mixedToggled.statusCode === 200
    && mixedInsertedIndex === 1
    && mixedAfterRows.length === mixedBeforeRows.length + 1
    && mixedBeforeRows.every((row, i) => (
      row.raw === mixedAfterRows[i < mixedInsertedIndex ? i : i + 1]?.raw
    )),
  `${JSON.stringify(mixedBeforeRows)}\n=>\n${JSON.stringify(mixedAfterRows)}`);
ok('混合换行新增 disabled 行沿用文件主风格 CRLF',
  mixedAfterRows[mixedInsertedIndex]?.eol === '\r\n',
  JSON.stringify(mixedAfterRows[mixedInsertedIndex]));

const mixedAfterList = await responseOf('/pisces/plugins');
const mixedAfterTarget = mixedAfterList.json.find((plugin) => plugin.id === 'koi-chat');
ok('混合换行写入后读出的状态与写入一致',
  mixedTarget?.enabled === true && mixedAfterTarget?.enabled === false,
  JSON.stringify(mixedAfterList.json));

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
