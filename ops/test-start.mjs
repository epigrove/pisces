#!/usr/bin/env node
// 2026-12-03 Windows 支持：跨平台启动器 ops/start.mjs 的核心机制测试。
import { spawn } from 'node:child_process';
import { isAlive, parseEnv } from './start.mjs';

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

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
