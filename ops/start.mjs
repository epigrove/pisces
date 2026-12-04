#!/usr/bin/env node
/**
 * 跨平台 agent 启动器（2026-12-03 Windows 支持）。
 *
 * 与 ops/start.sh 等价，但用 Node 实现，Windows/POSIX 都能跑：
 *   后台：node ops/start.mjs --daemon
 *   前台：node ops/start.mjs
 *   停止：node ops/start.mjs --stop
 *   状态：node ops/start.mjs --status
 *
 * 关键差异（相对 start.sh）：
 *   - 用 spawn(detached) 起后台进程，child.pid 就是真实进程 PID（不像 setsid 会 fork），
 *     写进 PID 文件；存活探测用 process.kill(pid, 0)，跨平台、不依赖 pgrep/proc。
 *   - .env / 共享模型 env 用简单的 KEY=VALUE 解析加载（不 source shell）。
 *
 * 环境变量与 start.sh 一致：KOI_HOME / KOI_DSH_HOME / KOI_PROFILE_NAME / KOI_WORKDIR /
 *   PISCES_SHARED_MODEL_ENV / DSH_BIN / KOI_LOG / KOI_START_TIMEOUT_SECS。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, statSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
// 2026-12-03 二轮评审 P1：数据根默认 homedir()，与 guardian/插件的 KOI_HOME||homedir() 一致。
// 原来默认代码根，会把子进程 KOI_HOME 改成代码根 → 与 relay 读取目录分叉，PID 根也对不上。
const ROOT = resolve(process.env.KOI_HOME || homedir());
const DSH_HOME = process.env.KOI_DSH_HOME || join(ROOT, '.dsh-home');
const WORKDIR = process.env.KOI_WORKDIR || ROOT;
const PROFILE = process.env.KOI_PROFILE_NAME || 'koi';
const LOG = process.env.KOI_LOG || join(ROOT, 'koi.log');
const PIDFILE = process.env.KOI_PIDFILE || join(ROOT, 'koi.pid');
const START_TIMEOUT = Number(process.env.KOI_START_TIMEOUT_SECS || 20);

function die(msg) { console.error(`❌ ${msg}`); process.exit(1); }

/** 跨平台存活：kill(pid,0) 不发送信号，只探测存在/权限。ESRCH=不存在；EPERM=存在但无权限。 */
export function isAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

/** dotenv，对齐 start.sh 的 shell source 契约（2026-12-03 二轮复审 P2）：
 *  兼容 `export KEY=VALUE`；剥未引号值的行尾注释；双引号/无引号做 $VAR/${VAR} 展开，单引号不展开。 */
export function parseEnv(text, base = process.env) {
  const out = {};
  const env = { ...base };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim().replace(/^export\s+/, '');
    if (t === '' || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    let q = null;
    // 2026-12-04 三轮复审 P2：带引号值取引号内内容，引号后的行尾注释忽略（A="foo" # c → foo）。
    if (v.startsWith('"')) { const e = v.indexOf('"', 1); if (e < 0) throw new Error(`parseEnv: ${k} 双引号不闭合`); q = '"'; v = v.slice(1, e); }
    else if (v.startsWith("'")) { const e = v.indexOf("'", 1); if (e < 0) throw new Error(`parseEnv: ${k} 单引号不闭合`); q = "'"; v = v.slice(1, e); }
    else { v = v.replace(/\s+#.*$/, ''); }
    if (q !== "'") {
      // 未实现的 shell 语法显式报错，绝不静默按字面加载（错值会让模型名/路径/密钥错）。
      if (/\$\{[^}]*[:+-]/.test(v) || /\$\(/.test(v) || /\\\$/.test(v)) {
        throw new Error(`parseEnv 不支持的 shell 语法：${k}=${v}（仅支持简单 $VAR 或 \${VAR} 展开；复杂语法请用 start.sh）`);
      }
      v = v.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => { const name = a || b; return (name in out) ? out[name] : (env[name] ?? ''); });
    }
    out[k] = v;
    env[k] = v;
  }
  return out;
}

function loadEnvFile(p) {
  if (p && existsSync(p)) Object.assign(process.env, parseEnv(readFileSync(p, 'utf8')));
}

function readPid() {
  try { const n = Number(readFileSync(PIDFILE, 'utf8').trim()); return Number.isFinite(n) && n > 0 ? n : null; }
  catch { return null; }
}

/** 找运行中的实例：优先 PID 文件；POSIX 再用 pgrep 兜底扫 stray。 */
function pidsOf() {
  const set = new Set();
  const p = readPid();
  if (p && pidIdentityOk(p)) set.add(p);
  if (process.platform !== 'win32') {
    const r = spawnSync('pgrep', ['-f', `dsh --profile ${PROFILE}`], { encoding: 'utf8', timeout: 5000 });
    if (!r.error && r.status !== null) {
      for (const line of String(r.stdout ?? '').split('\n')) {
        const n = Number(line.trim());
        if (!Number.isFinite(n) || n <= 0 || !isAlive(n)) continue;
        // 2026-12-04 三轮复审 P2：pgrep -f 会命中命令行含该串的无关进程，按 cmdline 指纹再筛。
        const cmd = cmdlineOf(n);
        if (cmd.includes(`--profile ${PROFILE}`) && /\b(node|dsh)\b/.test(cmd)) set.add(n);
      }
    }
  }
  return [...set];
}

/**
 * 2026-12-03 二轮评审 P1：跨平台杀进程。
 * Windows 上 .cmd 经 shell spawn 时，PID 是 cmd.exe 壳进程，真实 dsh 是孙进程；
 * process.kill 只杀壳、孙进程存活。用 taskkill /F /T 杀整棵进程树。
 */
function killPid(p, force) {
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/F', '/T', '/PID', String(p)], { timeout: 8000 });
    return r.status === 0; // 2026-12-03 二轮复审 P2：传播 taskkill 失败
  }
  // POSIX 两段式：先 SIGTERM（优雅退出/清理钩子），超时再 SIGKILL。
  try { process.kill(p, force ? 'SIGKILL' : 'SIGTERM'); return true; }
  catch { return false; }
}

const PIDMETA = `${PIDFILE}.meta`;
function writePid(pid, bin) {
  writeFileSync(PIDFILE, String(pid)); // 纯 PID，guardian 兼容
  try { writeFileSync(PIDMETA, JSON.stringify({ pid, startedAt: Date.now(), bin, profile: PROFILE })); } catch { /* meta 写失败不影响启动 */ }
}
function readMeta() { try { return JSON.parse(readFileSync(PIDMETA, 'utf8')); } catch { return null; } }
function removePidFiles() { try { rmSync(PIDFILE, { force: true }); } catch { /* 忽略 */ } try { rmSync(PIDMETA, { force: true }); } catch { /* 忽略 */ } }
/** PID 身份校验：防 PID 复用后 taskkill 误杀无关进程树（2026-12-03 二轮复审 P2）。 */
/** 跨平台取进程命令行：Linux /proc，macOS ps（无 /proc）。 */
function cmdlineOf(pid) {
  if (process.platform === 'linux') {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { return ''; }
  }
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 });
  return String(r.stdout ?? '');
}

function pidIdentityOk(pid) {
  if (!isAlive(pid)) return false;
  const meta = readMeta();
  // 2026-12-04 三轮复审 P2：meta 与 PID 对不上 → 拒绝（防 PID 复用误杀）。
  if (meta && meta.pid !== pid) { console.log(`[start] PID 文件可疑（meta.pid=${meta.pid} ≠ ${pid}），拒绝当作本实例`); return false; }
  const profile = (meta && meta.profile) || PROFILE;
  const binBase = basename((meta && meta.bin) || 'dsh').toLowerCase();
  if (process.platform === 'win32') {
    if (!meta) return false; // 无 meta 无法可靠校验身份，不信任 stale PID
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5000 });
    const img = String(r.stdout ?? '').split(',')[0].replace(/"/g, '').trim().toLowerCase();
    return img === 'node.exe' || img === 'cmd.exe' || img === 'dsh.exe' || img === binBase;
  }
  const cmd = cmdlineOf(pid);
  if (!cmd) return false;
  // 完整命令行指纹：profile 与 bin 都要在，避免宽泛子串误认无关进程。
  return cmd.includes(profile) && (cmd.includes(binBase) || cmd.includes('dsh'));
}

function stopAll() {
  const pids = pidsOf();
  if (pids.length === 0) { console.log('没有在运行的实例'); removePidFiles(); return true; }
  console.log(`停止旧实例: ${pids.join(' ')}`);
  for (const p of pids) killPid(p, false); // POSIX SIGTERM；Windows taskkill /F /T
  for (let i = 0; i < 20; i += 1) {
    if (pidsOf().length === 0) { console.log('已停止'); removePidFiles(); return true; }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},300)'], { timeout: 1000 });
  }
  for (const p of pidsOf()) killPid(p, true); // 超时 → SIGKILL
  if (pidsOf().length === 0) { console.log('已停止'); removePidFiles(); return true; }
  console.log('⚠️ 仍有进程未能停止（kill 失败），请手动检查');
  return false;
}

function validate() {
  for (const [name, dir] of [['KOI_HOME', ROOT], ['KOI_DSH_HOME', DSH_HOME], ['KOI_WORKDIR', WORKDIR]]) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) die(`${name} 不存在：${dir}`);
  }
  if (!Number.isInteger(START_TIMEOUT) || START_TIMEOUT <= 0) die('KOI_START_TIMEOUT_SECS 要正整数');
}

function resolveDshBin() {
  const configured = process.env.DSH_BIN || '';
  if (configured) {
    if (!existsSync(configured)) die(`找不到 DSH_BIN：${configured}`);
    return configured;
  }
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(cmd, ['dsh'], { encoding: 'utf8', timeout: 5000 });
  const found = String(r.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  if (!found) die('找不到可执行的 DSH_BIN（PATH 里没有 dsh，也未配置）');
  return found;
}

function main() {
const mode = process.argv[2] || '';
validate();
// 2026-12-03 二轮评审 P2：与 start.sh 对齐——配了共享 model env 却不存在要 fail-fast，不静默忽略。
if (process.env.PISCES_SHARED_MODEL_ENV && !existsSync(process.env.PISCES_SHARED_MODEL_ENV)) {
  die(`PISCES_SHARED_MODEL_ENV 不存在：${process.env.PISCES_SHARED_MODEL_ENV}`);
}
loadEnvFile(process.env.PISCES_SHARED_MODEL_ENV);
loadEnvFile(join(ROOT, '.env'));
process.env.HOME = ROOT;
process.env.DSH_HOME = DSH_HOME;
process.env.KOI_HOME = ROOT;
const DSH_BIN = resolveDshBin();
// 2026-12-03 二轮评审 P1：Windows 上 where dsh 常命中 npm 的 dsh.cmd，不经 shell 直接 spawn 会 EINVAL。
const USE_SHELL = /\.(cmd|bat)$/i.test(DSH_BIN);

if (mode === '--stop') {
  process.exit(stopAll() ? 0 : 1); // 2026-12-04 三轮复审 P2：停止失败要非零
} else if (mode === '--status') {
  const pids = pidsOf();
  console.log(pids.length ? `运行中，PID: ${pids.join(' ')}` : '未运行');
  console.log(`日志: ${LOG}`);
} else if (mode === '--daemon') {
  if (!stopAll()) die('停止旧实例失败，中止启动（避免双实例）');
  mkdirSync(dirname(LOG), { recursive: true });
  const out = openSync(LOG, 'a');
  const child = spawn(DSH_BIN, ['--profile', PROFILE], {
    cwd: WORKDIR, detached: true, stdio: ['ignore', out, out], env: process.env, shell: USE_SHELL,
  });
  child.unref();
  if (!child.pid) die('后台进程未能创建');
  writePid(child.pid, DSH_BIN);
  const deadline = Date.now() + START_TIMEOUT * 1000;
  let healthySince = 0;
  while (Date.now() < deadline) {
    if (isAlive(child.pid)) {
      if (!healthySince) healthySince = Date.now();
      else if (Date.now() - healthySince >= 1000) {
        console.log(`已后台启动，PID: ${child.pid}；日志: ${LOG}`);
        process.exit(0);
      }
    } else {
      healthySince = 0;
      if (Date.now() - (deadline - START_TIMEOUT * 1000) >= 1000) {
        console.error(`❌ 后台进程启动后立即退出（PID ${child.pid}）`);
        if (existsSync(LOG)) console.error(readFileSync(LOG, 'utf8').split('\n').slice(-80).join('\n'));
        process.exit(1);
      }
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},250)'], { timeout: 1000 });
  }
  console.error(`❌ 等待 ${START_TIMEOUT} 秒仍未检测到健康的 DSH 进程`);
  process.exit(1);
} else {
  if (!stopAll()) die('停止旧实例失败，中止启动（避免双实例）');
  const child = spawn(DSH_BIN, ['--profile', PROFILE], { cwd: WORKDIR, stdio: 'inherit', env: process.env, shell: USE_SHELL });
  child.on('exit', (code) => process.exit(code ?? 0));
}
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
