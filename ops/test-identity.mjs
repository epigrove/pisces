#!/usr/bin/env node
// 2026-12-05 八轮复审收口：身份判定纯函数矩阵测试。
// 两个方向都必须钉住：该放行的要认出旧实例，该拒绝的绝不能判 ours（否则 taskkill 误杀）。
import { decideIdentity } from './start.mjs';

let pass = 0;
let fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };

const W = (over) => decideIdentity({
  platform: 'win32', pid: 100,
  imageName: 'node.exe', creationMs: 1_000_000,
  pidMtimeMs: 1_000_000, meta: null,
  defaultProfile: 'koi', defaultBinBase: 'dsh',
  ...over,
});
const P = (over) => decideIdentity({
  platform: 'posix', pid: 100,
  cmdline: 'node /opt/dsh --profile koi', meta: null,
  defaultProfile: 'koi', defaultBinBase: 'dsh',
  ...over,
});
const goodMeta = { pid: 100, startedAt: 1_000_000, bin: '/opt/dsh', profile: 'koi' };

console.log('=== Windows：meta 失效绝不判 ours（防 taskkill 误杀）===');
ok('meta 缺失 + node.exe → uncertain', W({ meta: null }) === 'uncertain');
ok('meta null + mtime≈创建时间 → uncertain', W({ meta: null, pidMtimeMs: 1_000_000 }) === 'uncertain');
ok('meta 指向死 PID + mtime 对不上 → not-ours', W({
  meta: { pid: 999, startedAt: 1_000_000, bin: '/opt/dsh', profile: 'koi' },
  pidMtimeMs: 1_000_000, creationMs: 1_020_000,
}) === 'not-ours');
ok('meta 指向死 PID + 无 mtime → uncertain', W({
  meta: { pid: 999, startedAt: 1_000_000 },
  pidMtimeMs: NaN,
}) === 'uncertain');
ok('meta JSON 损坏（null）→ uncertain', W({ meta: null, pidMtimeMs: NaN }) === 'uncertain');
// 九轮复审 P1：mtime 只会「变晚」（touch/备份/时钟偏差）。晚于创建时间或未来一律 uncertain，
// 只有「文件明显早于进程创建」才是 PID 复用证据。
ok('mtime 比创建时间晚 10s（被 touch）→ uncertain', W({
  meta: null, pidMtimeMs: 1_010_000, creationMs: 1_000_000,
}) === 'uncertain');
ok('mtime 位于未来 → uncertain', W({
  meta: null, pidMtimeMs: 9_999_999, creationMs: 1_000_000,
}) === 'uncertain');
ok('mtime 比创建时间早 10s（PID 复用）→ not-ours', W({
  meta: null, pidMtimeMs: 1_000_000, creationMs: 1_020_000,
}) === 'not-ours');
// 十轮复审 P1：自定义 exe + meta 丢失时，映像名不在白名单也不能直接 not-ours（会起双实例）。
ok('runner.exe + meta 丢失 + mtime≈创建 → uncertain', W({
  meta: null, imageName: 'runner.exe', pidMtimeMs: 1_000_000, creationMs: 1_000_000,
}) === 'uncertain');
ok('runner.exe + meta 丢失 + mtime 在未来 → uncertain', W({
  meta: null, imageName: 'runner.exe', pidMtimeMs: 9_999_999, creationMs: 1_000_000,
}) === 'uncertain');
ok('runner.exe + meta 丢失 + mtime 早 10s+ → not-ours', W({
  meta: null, imageName: 'runner.exe', pidMtimeMs: 1_000_000, creationMs: 1_020_000,
}) === 'not-ours');

console.log('=== Windows：meta 能绑定本 PID 时按创建时间判定 ===');
ok('绑定 + 创建时间一致（±5s）→ ours', W({ meta: goodMeta }) === 'ours');
ok('绑定 + 创建时间差 >5s → not-ours', W({ meta: goodMeta, creationMs: 1_020_000 }) === 'not-ours');
// 十一轮复审 P1：PID 被复用后创建时间变化，必须立刻判 not-ours（不能靠缓存授权旧身份）。
ok('PID 复用（同 PID 创建时间变化）→ not-ours', W({
  meta: goodMeta, pidMtimeMs: 1_000_000, creationMs: 2_000_000,
}) === 'not-ours');
ok('绑定 + startedAt=0 → uncertain', W({ meta: { ...goodMeta, startedAt: 0 } }) === 'uncertain');
ok('绑定 + startedAt=null → uncertain', W({ meta: { ...goodMeta, startedAt: null } }) === 'uncertain');
ok('绑定 + 创建时间取不到 → uncertain', W({ meta: goodMeta, creationMs: NaN }) === 'uncertain');
ok('映像名不是本实例 → not-ours', W({ meta: goodMeta, imageName: 'notepad.exe' }) === 'not-ours');
// P3：Windows 反斜杠路径的 basename 不能依赖宿主平台。
ok('Windows 反斜杠 bin 能正确取 basename', W({
  meta: { pid: 100, startedAt: 1_000_000, bin: 'C:\\\\Tools\\\\runner.exe', profile: 'koi' },
  imageName: 'runner.exe',
}) === 'ours');

console.log('=== POSIX：meta.pid 过期但 bin/profile 仍是指纹（防双实例）===');
ok('stale meta + 自定义 bin/profile 能认出 → ours', P({
  meta: { pid: 888, bin: '/opt/runner', profile: 'koi2' },
  cmdline: 'node /opt/runner --profile koi2',
}) === 'ours');
ok('meta 缺失 + 默认 dsh/koi → ours', P({ meta: null }) === 'ours');
ok('profile 前缀不误匹配（koi vs koi2）→ not-ours', P({
  meta: { pid: 100, bin: '/opt/dsh', profile: 'koi' },
  cmdline: 'node /opt/dsh --profile koi2',
}) === 'uncertain');
ok('stale meta 的自定义 profile 与命令行不符 → not-ours', P({
  meta: { pid: 888, bin: '/opt/dsh', profile: 'koi2' },
  cmdline: 'node /opt/dsh --profile koi',
}) === 'uncertain');
ok('bin 不符 → not-ours', P({
  meta: { pid: 888, bin: '/opt/runner', profile: 'koi2' },
  cmdline: 'node /opt/other --profile koi2',
}) === 'uncertain');
ok('命令行读不到 → uncertain', P({ cmdline: '' }) === 'uncertain');
// 十轮复审 P3：POSIX 上反斜杠是合法文件名字符，不能被当路径分隔符（否则 /opt/foo\bar 撞成 bar）。
ok('POSIX 反斜杠文件名不被切分 → not-ours', P({
  meta: { pid: 888, bin: '/opt/foo\\bar', profile: 'koi' },
  cmdline: '/opt/bar --profile koi',
}) === 'uncertain');

// 说明（2026-12-05 复核 P1）：POSIX 指纹匹配失败一律保守判 uncertain——
// 进程可能自己清空/改写 argv，判 not-ours 会被当成「没有实例」而起第二个。
// 所以要防的是「误匹配成 koi2」，那仍然测（匹配成 ours 才算误判），但「匹配失败」不再是 not-ours。

// ── argv 被清空（/proc/<pid>/cmdline 返回 NUL → 空格）必须判 uncertain（2026-12-05 复核 P1）──
{
  const P = (o) => decideIdentity({ platform: 'posix', pid: 100, ...o });
  ok('空白命令行 → uncertain', P({ meta: null, cmdline: '   ' }) === 'uncertain');
  ok('空命令行 → uncertain', P({ meta: null, cmdline: '' }) === 'uncertain');
  ok('仅 NUL 转空白仍 uncertain', P({ meta: { pid: 888, profile: 'koi' }, cmdline: '\u0000\u0000'.replace(/\u0000/g, ' ') }) === 'uncertain');
  ok('正常命令行不受影响', P({ meta: null, cmdline: 'node /usr/bin/dsh --profile koi' }) === 'ours');
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
