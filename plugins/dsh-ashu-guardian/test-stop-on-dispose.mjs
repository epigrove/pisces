#!/usr/bin/env node
/**
 * 「停我 = 停她」（2026-11-29 主人定）
 *
 * 守护插件正常卸载时跑一次 `script --stop`，让对端跟着停。
 * 这里用假脚本验证：默认不跑；打开 stopOnDispose 才跑；脚本缺配置时不跑也不报错。
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const D = mkdtempSync(join(tmpdir(), 'koi-guardian-dispose-'));
process.env.KOI_HOME = D;
process.env.KOI_WORKDIR = D;
process.on('exit', () => { try { rmSync(D, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ } });

const MARKER = join(D, 'stopped.txt');
// 2026-12-03 Windows 支持：guardian 在 win32 走 Node 启动器（.mjs），POSIX 走 bash（.sh）。
const IS_WIN = process.platform === 'win32';
const SCRIPT = join(D, IS_WIN ? 'start-fake.mjs' : 'start-fake.sh');
if (IS_WIN) {
  writeFileSync(SCRIPT, `import { writeFileSync } from 'node:fs';\nif (process.argv[2] === '--stop') { writeFileSync(${JSON.stringify(MARKER)}, 'stopped'); console.log('已停止'); }\n`, 'utf8');
} else {
  writeFileSync(SCRIPT, `#!/usr/bin/env bash\nif [ "\${1:-}" = "--stop" ]; then echo stopped > "${MARKER}"; echo "已停止"; fi\n`, 'utf8');
  chmodSync(SCRIPT, 0o755);
}

const { apply } = await import('./lib/index.js');

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`✅ ${name}`); }
  else { fail += 1; console.log(`❌ ${name}${detail ? ` — ${detail}` : ''}`); }
};

/** 造一个最小 ctx：捕获 effect 清理函数 */
const boot = (cfg) => {
  const disposers = [];
  const ctx = {
    effect: (fn) => { disposers.push(fn()); return () => {}; },
    on: () => () => {},
    get: () => undefined,
    tools: { register() {} },
  };
  apply(ctx, cfg);
  const dispose = () => disposers.forEach((d) => { try { d(); } catch { /* 清理失败不测 */ } });
  return { dispose };
};

// ① 默认不跑
{
  const { dispose } = boot({ enabled: true, adopt: false, script: SCRIPT, intervalMs: 60000 });
  dispose();
  ok('默认（stopOnDispose 未开）不跑 --stop', !existsSync(MARKER));
}

// ② 打开后跑，且带上 --stop
{
  rmSync(MARKER, { force: true });
  const { dispose } = boot({ enabled: true, adopt: false, script: SCRIPT, intervalMs: 60000, stopOnDispose: true });
  dispose();
  ok('打开后卸载时跑了 --stop', existsSync(MARKER));
  ok('脚本收到的确实是 --stop', existsSync(MARKER) && readFileSync(MARKER, 'utf8').trim() === 'stopped');
}

// ③ script 留空时（开源模板默认）：不跑、不抛
{
  rmSync(MARKER, { force: true });
  let threw = false;
  try {
    const { dispose } = boot({ enabled: true, adopt: false, script: '', intervalMs: 60000, stopOnDispose: true });
    dispose();
  } catch { threw = true; /* 空脚本配置时清理也不该抛错 */ }
  ok('script 留空时不抛错', !threw);
  ok('script 留空时不产生副作用', !existsSync(MARKER));
}

// ④ 脚本路径不存在时：不跑、不抛
{
  rmSync(MARKER, { force: true });
  let threw = false;
  try {
    const { dispose } = boot({ enabled: true, adopt: false, script: join(D, IS_WIN ? 'nope.mjs' : 'nope.sh'), intervalMs: 60000, stopOnDispose: true });
    dispose();
  } catch { threw = true; /* 脚本不存在时清理也不该抛错 */ }
  ok('脚本不存在时不抛错', !threw);
  ok('脚本不存在时不产生副作用', !existsSync(MARKER));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
