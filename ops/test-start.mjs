#!/usr/bin/env node
// 2026-12-03 Windows 支持：跨平台启动器 ops/start.mjs 的核心机制测试。
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAlive, parseEnv } from './start.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));

/** 统计命令行含 needle 的存活进程数（POSIX 专用；Windows 看不了命令行，返回 NaN 跳过断言）。 */
function instanceCount(needle) {
  if (process.platform === 'win32') return NaN;
  const r = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 5000 });
  return String(r.stdout ?? '').split('\n').filter((l) => l.includes(needle) && !l.includes('ps -axo')).length;
}

/**
 * 造一个假 dsh：POSIX 用 node shebang，Windows 用 .cmd 包 node（覆盖 shell 启动路径）。
 * writeChildPid=true 时把真实子进程 PID 写进 CHILD_PID_FILE，供"孙进程是否被杀"断言。
 */
function makeFakeDsh(dir, { writeChildPid = false } = {}) {
  const isWin = process.platform === 'win32';
  const bin = join(dir, isWin ? 'fake-dsh.cmd' : 'fake-dsh');
  const body = writeChildPid
    ? "require('fs').writeFileSync(process.env.CHILD_PID_FILE,String(process.pid));setTimeout(()=>{},30000)"
    : 'setTimeout(()=>{},30000)';
  if (isWin) writeFileSync(bin, `@echo off\r\nnode -e "${body}"\r\n`);
  else { writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`); chmodSync(bin, 0o755); }
  return bin;
}

let pass = 0;
let fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };

ok('isAlive(本进程) = true', isAlive(process.pid) === true);
ok('isAlive(极大 pid) = false', isAlive(999999999999999999999) === false);
ok('isAlive(0/负/NaN) = false', isAlive(0) === false && isAlive(-1) === false && isAlive(NaN) === false);

const env = parseEnv('A=1\n# 注释\n\nB="two"\nC=\'three\'\nD=has=equals\n');
ok('parseEnv 基本键值', env.A === '1');
ok('parseEnv 忽略注释与空行', !('# 注释' in env) && Object.keys(env).length === 4);
ok('parseEnv 去引号', env.B === 'two' && env.C === 'three');
ok('parseEnv 保留值里的等号', env.D === 'has=equals');
// 2026-12-04 三轮复审 P2：.env 契约（引号后注释、变量展开、不支持语法报错）。
ok('parseEnv 引号后行尾注释', parseEnv('A="foo" # c', {}).A === 'foo');
ok('parseEnv 双引号变量展开', parseEnv('B=/x\nA="$B/y"', {}).A === '/x/y');
ok('parseEnv 单引号不展开', parseEnv("A='$B'", { B: '/x' }).A === '$B');
let threwUnsupported = false;
try { parseEnv('A=${B:-fallback}', {}); } catch { threwUnsupported = true; }
ok('parseEnv 不支持的 ${VAR:-} 显式报错', threwUnsupported);
let threwEscape = false;
try { parseEnv('A=\\$B', {}); } catch { threwEscape = true; }
ok('parseEnv 转义 $ 显式报错', threwEscape);
// 2026-12-04 四轮复审 P2：引号内转义与尾随内容。
ok('parseEnv 双引号 \$ 转义为字面 $', parseEnv('A="pa\\$word"', {}).A === 'pa$word');
ok('parseEnv 双引号 \" 转义', parseEnv('A="foo\\"bar"', {}).A === 'foo"bar');
ok('parseEnv 引号内 # 保留', parseEnv('A="x # y" # z', {}).A === 'x # y');
let threwTrail = false; try { parseEnv('A="foo"bar', {}); } catch { threwTrail = true; }
ok('parseEnv 引号后非注释尾随报错', threwTrail);
let threwDD = false; try { parseEnv('A=pa$$word', {}); } catch { threwDD = true; }
ok('parseEnv $$ 显式报错', threwDD);

// 真起一个 detached 子进程，验证跨平台存活探测（Windows 运维层的核心）。
const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { detached: true, stdio: 'ignore' });
child.unref();
ok('detached 子进程可探活', isAlive(child.pid) === true);
try { process.kill(child.pid, 'SIGTERM'); } catch { /* 已退出 */ }
await new Promise((r) => setTimeout(r, 300));
ok('杀掉后探活为 false', isAlive(child.pid) === false);

// 2026-12-03 二轮评审 P1：真跑启动主路径（--daemon 写 PID + 探活 + --stop），不只测 helper。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-start-integ-'));
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fakeBin = makeFakeDsh(T, { writeChildPid: true });
    const childPidFile = join(T, 'real-child.pid');
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fakeBin, KOI_START_TIMEOUT_SECS: '8', CHILD_PID_FILE: childPidFile };
    const startScript = join(here, 'start.mjs');
    const up = spawnSync(process.execPath, [startScript, '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('launcher --daemon 退出 0', up.status === 0);
    const pidFile = join(T, 'koi.pid');
    ok('PID 文件写在数据根（KOI_HOME）', existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    ok('PID 可探活', isAlive(pid));
    for (let i = 0; i < 40 && !existsSync(childPidFile); i += 1) await new Promise((r) => setTimeout(r, 50)); // 等子进程异步写出真实 PID，避免竞态
    const realPid = Number(readFileSync(childPidFile, 'utf8').trim());
    ok('真实子进程 PID 已记录且可探活', Number.isFinite(realPid) && realPid > 0 && isAlive(realPid));
    const down = spawnSync(process.execPath, [startScript, '--stop'], { env, encoding: 'utf8', timeout: 20000 });
    ok('launcher --stop 退出 0', down.status === 0);
    await new Promise((r) => setTimeout(r, 400));
    ok('停止后壳 PID 不再存活', !isAlive(pid));
    ok('停止后真实子进程也退出（Windows /T 杀树生效）', !isAlive(realPid));
    ok('停止后 PID 文件已清理', !existsSync(pidFile));
  } finally {
    try { rmSync(T, { recursive: true, force: true }); } catch { /* Windows 句柄释放延迟，清理失败不影响结论 */ }
  }
}

// 2026-12-04 四轮复审 P1：PID 活着但身份无法确认（meta 错配）→ --stop 非零、--daemon 中止，不起第二实例。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-start-uncertain-'));
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { detached: true, stdio: 'ignore' });
  sleeper.unref();
  const sleeper2 = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { detached: true, stdio: 'ignore' });
  sleeper2.unref();
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    writeFileSync(join(T, 'koi.pid'), String(sleeper.pid));
    writeFileSync(join(T, 'koi.pid.meta'), JSON.stringify({ pid: sleeper2.pid, startedAt: Date.now(), bin: 'dsh', profile: 'koi' }));
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: process.execPath, KOI_START_TIMEOUT_SECS: '3' };
    const st = spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 15000 });
    ok('meta 错配：--stop 非零（身份无法确认不当无实例）', st.status !== 0);
    const dm = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 15000 });
    ok('meta 错配：--daemon 中止（不起第二实例）', dm.status !== 0);
    // 「应拒绝」路径必须连存活集合都不变：两个探测进程都不能被误杀。
    ok('meta 错配：两个现有进程都未被杀（存活集合不变）', isAlive(sleeper.pid) && isAlive(sleeper2.pid));
  } finally {
    try { process.kill(sleeper.pid, 'SIGKILL'); } catch { /* 已退出 */ }
    try { process.kill(sleeper2.pid, 'SIGKILL'); } catch { /* 已退出 */ }
    try { rmSync(T, { recursive: true, force: true }); } catch { /* 清理失败忽略 */ }
  }
}

// 2026-12-04 五轮复审 P2/P3：--status 遇 uncertain 报「无法确认」并非零，不当未运行。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-status-uncertain-'));
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { detached: true, stdio: 'ignore' });
  sleeper.unref();
  const sleeper2 = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { detached: true, stdio: 'ignore' });
  sleeper2.unref();
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    writeFileSync(join(T, 'koi.pid'), String(sleeper.pid));
    writeFileSync(join(T, 'koi.pid.meta'), JSON.stringify({ pid: sleeper2.pid, startedAt: Date.now(), bin: 'dsh', profile: 'koi' }));
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T };
    const st = spawnSync(process.execPath, [join(here, 'start.mjs'), '--status'], { env, encoding: 'utf8', timeout: 15000 });
    ok('--status uncertain 非零退出', st.status !== 0);
    ok('--status uncertain 输出「无法确认」', String(st.stdout).includes('无法确认'));
  } finally {
    try { process.kill(sleeper.pid, 'SIGKILL'); } catch { /* 已退出 */ }
    try { process.kill(sleeper2.pid, 'SIGKILL'); } catch { /* 已退出 */ }
    try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// 2026-12-04 五轮复审 P1/P3：koi.pid 损坏但 meta 有效且实例活着 → 回看 meta，不判无实例。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-corrupt-pid-'));
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fake = makeFakeDsh(T);
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fake, KOI_START_TIMEOUT_SECS: '8' };
    const up = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('损坏PID用例：daemon 启动成功', up.status === 0);
    writeFileSync(join(T, 'koi.pid'), 'garbage-not-a-number'); // 损坏 PID 文件，meta 仍有效
    const st = spawnSync(process.execPath, [join(here, 'start.mjs'), '--status'], { env, encoding: 'utf8', timeout: 15000 });
    ok('损坏PID+有效meta：--status 仍认出运行中（回看meta）', String(st.stdout).includes('运行中'));
    const down = spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 20000 });
    ok('损坏PID+有效meta：--stop 成功停止', down.status === 0);
  } finally {
    try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// 2026-12-04 六轮复审 P1/P3：数值型陈旧 PID（koi.pid=MAX_SAFE_INTEGER 死、meta 指向活实例）→ 回看 meta 停旧实例，断言旧 PID 已死（无双实例）。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-stale-num-'));
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fake = makeFakeDsh(T);
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fake, KOI_START_TIMEOUT_SECS: '8' };
    const up1 = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('数值陈旧PID用例：首个实例启动', up1.status === 0);
    const firstPid = Number(readFileSync(join(T, 'koi.pid'), 'utf8').trim());
    writeFileSync(join(T, 'koi.pid'), String(Number.MAX_SAFE_INTEGER)); // 数值型陈旧 PID（语义常量），meta 仍指向 firstPid
    const up2 = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('数值陈旧PID：第二次 daemon 成功', up2.status === 0);
    await new Promise((r) => setTimeout(r, 500));
    ok('数值陈旧PID：旧实例已停（PID 数量不增，无双实例）', !isAlive(firstPid));
    if (process.platform !== 'win32') {
      // 直接数实例：重启后命令行含该启动器的存活进程恰好 1 个。
      ok('数值陈旧PID：重启后存活实例数恰好为 1', instanceCount(fake) === 1);
    }
    spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 20000 });
  } finally { try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ } }
}

// 2026-12-04 六轮复审 P1/P3：DSH_BIN 无效时 --daemon 先验证再停旧实例 → 健康实例不被下线。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-nodsh-'));
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fake = makeFakeDsh(T);
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fake, KOI_START_TIMEOUT_SECS: '8' };
    const up1 = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('无dsh用例：健康实例启动', up1.status === 0);
    const firstPid = Number(readFileSync(join(T, 'koi.pid'), 'utf8').trim());
    const badEnv = { ...env, DSH_BIN: join(T, 'nonexistent-dsh') }; // 无效 DSH_BIN
    const up2 = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env: badEnv, encoding: 'utf8', timeout: 20000 });
    ok('无dsh：第二次 daemon 失败（非零）', up2.status !== 0);
    ok('无dsh：健康实例仍活着（失败请求未把服务弄下线）', isAlive(firstPid));
    if (process.platform !== 'win32') ok('无dsh：实例数仍为 1（未起第二个）', instanceCount(fake) === 1);
    spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 20000 });
  } finally { try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ } }
}

// 2026-12-04 七轮复审 P1/P3：DSH_BIN 存在但不可执行（0644）→ 先验证失败，健康实例不被下线。
{
  const T = mkdtempSync(join(tmpdir(), 'koi-noexec-'));
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fake = makeFakeDsh(T);
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fake, KOI_START_TIMEOUT_SECS: '8' };
    const up1 = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('不可执行用例：健康实例启动', up1.status === 0);
    const firstPid = Number(readFileSync(join(T, 'koi.pid'), 'utf8').trim());
    const noexec = join(T, 'noexec-dsh'); writeFileSync(noexec, '#!/bin/sh\ntrue\n'); chmodSync(noexec, 0o644); // 存在但不可执行
    const up2 = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env: { ...env, DSH_BIN: noexec }, encoding: 'utf8', timeout: 20000 });
    ok('不可执行 DSH_BIN：daemon 失败（非零）', up2.status !== 0);
    ok('不可执行 DSH_BIN：健康实例仍活着（验证先于副作用）', isAlive(firstPid));
    if (process.platform !== 'win32') ok('不可执行 DSH_BIN：实例数仍为 1（副作用未发生）', instanceCount(fake) === 1);
    spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 20000 });
  } finally { try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ } }
}

// 2026-12-05 九轮复审 P1：pgrep 兜底不得把 `--profile koi2` 当成 `--profile koi`（误杀别的 agent）。
if (process.platform !== 'win32') {
  const T = mkdtempSync(join(tmpdir(), 'koi-profile-iso-'));
  let decoy = null;
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fake = makeFakeDsh(T);
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fake, KOI_START_TIMEOUT_SECS: '8' };
    const up = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('profile隔离：真实例启动', up.status === 0);
    const realPid = Number(readFileSync(join(T, 'koi.pid'), 'utf8').trim());
    // 诱饵命令行含 "dsh --profile koi2"：pgrep -f 的子串会命中它，但 token 判据必须排除。
    decoy = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)', 'dsh', '--profile', 'koi2'], { detached: true, stdio: 'ignore' });
    decoy.unref();
    await new Promise((r) => setTimeout(r, 300));
    const down = spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 30000 });
    ok('profile隔离：--stop 成功', down.status === 0);
    await new Promise((r) => setTimeout(r, 300));
    ok('profile隔离：真实例已停', !isAlive(realPid));
    ok('profile隔离：koi2 诱饵未被误杀', isAlive(decoy.pid));
  } finally {
    if (decoy) { try { process.kill(decoy.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// 2026-12-05 十一轮复审 P1-2：SIGTERM 被忽略时，--stop 必须走到阶段 2 的强制停止（不能被预算跳过）。
if (process.platform !== 'win32') {
  const T = mkdtempSync(join(tmpdir(), 'koi-ignore-term-'));
  try {
    mkdirSync(join(T, '.dsh-home'), { recursive: true });
    const fake = join(T, 'fake-dsh');
    writeFileSync(fake, '#!/usr/bin/env node\nprocess.on("SIGTERM", () => {});\nsetTimeout(()=>{},30000)\n');
    chmodSync(fake, 0o755);
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fake, KOI_START_TIMEOUT_SECS: '8' };
    const up = spawnSync(process.execPath, [join(here, 'start.mjs'), '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('忽略SIGTERM用例：实例启动', up.status === 0);
    const pid = Number(readFileSync(join(T, 'koi.pid'), 'utf8').trim());
    const down = spawnSync(process.execPath, [join(here, 'start.mjs'), '--stop'], { env, encoding: 'utf8', timeout: 35000 });
    ok('忽略SIGTERM：--stop 仍成功（升级到 SIGKILL）', down.status === 0);
    await new Promise((r) => setTimeout(r, 300));
    ok('忽略SIGTERM：进程最终退出', !isAlive(pid));
  } finally {
    try { rmSync(T, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// ── 阶段 2 的保留预算不可被首次采集挪用（合入后复核 P1，2026-12-05）──
{
  // 静态判据：首次采集必须用「留出 STOP_RESERVE_MS 之后」的 deadline，
  // 否则慢采集能把 30s 全吃掉，阶段 2 只剩几毫秒 → --daemon 中止但旧实例已停 → 服务下线。
  const src = readFileSync(new URL('./start.mjs', import.meta.url), 'utf8');
  ok('首次采集留出阶段 2 的保留预算',
    /const\s+graceBudgetEnd\s*=\s*stopDeadline\s*-\s*STOP_RESERVE_MS/.test(src)
      && /collectInstance\(graceBudgetEnd\)/.test(src),
    '首次采集应使用 graceBudgetEnd，不是 stopDeadline');
  // 阶段 2 拆成两段：确认段不许吃强制段，强制段独立计时（2026-12-05 复核 P1 第二次修正）。
  ok('阶段 2 确认段钳在强制段之前',
    /const\s+confirmDeadline\s*=\s*stopDeadline\s*-\s*STOP_KILL_MS/.test(src)
      && /collectInstance\(confirmDeadline\)/.test(src),
    '确认段应使用 stopDeadline - STOP_KILL_MS');
  ok('强制段独立于前面所有预算',
    /const\s+killDeadline\s*=\s*Date\.now\(\)\s*\+\s*STOP_KILL_MS/.test(src),
    '强制段不能被确认段吃满后跳过');
  ok('保留预算拆成确认段 + 强制段',
    /STOP_RESERVE_MS\s*=\s*STOP_CONFIRM_MS\s*\+\s*STOP_KILL_MS/.test(src));
  ok('阶段 1 与首次采集共用同一上限',
    /Math\.min\(start \+ STOP_GRACE_MS, graceBudgetEnd\)/.test(src));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);

