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

let pass = 0;
let fail = 0;
const ok = (n, c) => { c ? pass += 1 : fail += 1; console.log(`${c ? '✅' : '❌'} ${n}`); };

ok('isAlive(本进程) = true', isAlive(process.pid) === true);
ok('isAlive(极大 pid) = false', isAlive(999999999999999) === false);
ok('isAlive(0/负/NaN) = false', isAlive(0) === false && isAlive(-1) === false && isAlive(NaN) === false);

const env = parseEnv('A=1\n# 注释\n\nB="two"\nC=\'three\'\nD=has=equals\n');
ok('parseEnv 基本键值', env.A === '1');
ok('parseEnv 忽略注释与空行', !('# 注释' in env) && Object.keys(env).length === 4);
ok('parseEnv 去引号', env.B === 'two' && env.C === 'three');
ok('parseEnv 保留值里的等号', env.D === 'has=equals');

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
    const IS_WIN = process.platform === 'win32';
    const fakeBin = join(T, IS_WIN ? 'fake-dsh.cmd' : 'fake-dsh');
    if (IS_WIN) writeFileSync(fakeBin, '@echo off\r\nnode -e "setTimeout(()=>{},30000)"\r\n');
    else { writeFileSync(fakeBin, '#!/bin/sh\nexec node -e "setTimeout(()=>{},30000)"\n'); chmodSync(fakeBin, 0o755); }
    const env = { ...process.env, KOI_HOME: T, KOI_DSH_HOME: join(T, '.dsh-home'), KOI_WORKDIR: T, DSH_BIN: fakeBin, KOI_START_TIMEOUT_SECS: '8' };
    const startScript = join(here, 'start.mjs');
    const up = spawnSync(process.execPath, [startScript, '--daemon'], { env, encoding: 'utf8', timeout: 20000 });
    ok('launcher --daemon 退出 0', up.status === 0);
    const pidFile = join(T, 'koi.pid');
    ok('PID 文件写在数据根（KOI_HOME）', existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    ok('PID 可探活', isAlive(pid));
    const down = spawnSync(process.execPath, [startScript, '--stop'], { env, encoding: 'utf8', timeout: 20000 });
    ok('launcher --stop 退出 0', down.status === 0);
    await new Promise((r) => setTimeout(r, 300));
    ok('停止后 PID 不再存活', !isAlive(pid));
  } finally {
    try { rmSync(T, { recursive: true, force: true }); } catch { /* Windows 句柄释放延迟，清理失败不影响结论 */ }
  }
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
