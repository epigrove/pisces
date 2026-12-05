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
 *   - .env / 共享模型 env 用内置解析器加载：支持 export、引号、简单 $VAR 展开；
 *     遇到 ${VAR:-}、$()、$$ 等无法正确解析的 shell 语法会显式报错，不会静默给错值。
 *
 * 环境变量与 start.sh 一致：KOI_HOME / KOI_DSH_HOME / KOI_PROFILE_NAME / KOI_WORKDIR /
 *   PISCES_SHARED_MODEL_ENV / DSH_BIN / KOI_LOG / KOI_START_TIMEOUT_SECS。
 */
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, writeFileSync, writeSync, mkdirSync, openSync, statSync, rmSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';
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

/** 同步写 stdout：管道捕获时 console.log 可能在退出前未落盘（CI 实测）。 */
const say = (msg) => { try { writeSync(1, `${msg}\n`); } catch { /* 管道写失败忽略 */ } };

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
    const ESC_D = '\u0000ESC_DOLLAR\u0000';
    // 2026-12-04 四轮复审 P2：双引号内处理转义（\$→$ 不展开、\"→"、\\→\），引号后非注释尾随内容报错。
    if (v.startsWith('"')) {
      let inner = ''; let j = 1; let closed = false;
      for (; j < v.length; j += 1) {
        const c = v[j];
        if (c === '\\' && j + 1 < v.length) {
          const n = v[j + 1];
          if (n === '"' || n === '\\' || n === '`') { inner += n; j += 1; continue; }
          if (n === '$') { inner += ESC_D; j += 1; continue; }
          inner += c; continue;
        }
        if (c === '"') { closed = true; j += 1; break; }
        inner += c;
      }
      if (!closed) throw new Error(`parseEnv: ${k} 双引号不闭合`);
      const restRaw = v.slice(j); const rest = restRaw.trim();
      // 五轮复审 P2：shell 仅在 # 前有空白时才算注释；"foo"#bar 应报错而非截断。
      if (rest && !(/^\s/.test(restRaw) && rest.startsWith('#'))) throw new Error(`parseEnv: ${k} 引号后有非注释尾随内容：${rest}`);
      q = '"'; v = inner;
    } else if (v.startsWith("'")) {
      const e = v.indexOf("'", 1); if (e < 0) throw new Error(`parseEnv: ${k} 单引号不闭合`);
      const restRaw = v.slice(e + 1); const rest = restRaw.trim();
      if (rest && !(/^\s/.test(restRaw) && rest.startsWith('#'))) throw new Error(`parseEnv: ${k} 引号后有非注释尾随内容：${rest}`);
      q = "'"; v = v.slice(1, e);
    } else { v = v.replace(/\s+#.*$/, ''); }
    if (q !== "'") {
      // 不能正确解析的写法显式报错，绝不静默截断/给错值（四轮复审 P2）。
      if (/\$\{[^}]*[:+-]/.test(v) || /\$\(/.test(v) || /\$\$/.test(v) || /\\\$/.test(v)) {
        throw new Error(`parseEnv 不支持的 shell 语法：${k}=${v}（仅支持简单 $VAR 或 \${VAR} 展开；复杂语法请用 start.sh）`);
      }
      v = v.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => { const name = a || b; return (name in out) ? out[name] : (env[name] ?? ''); });
      v = v.split(ESC_D).join('$'); // 还原被保护的转义 $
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

/** 把子进程超时钳制在 deadline 内；预算耗尽返回 0（调用方应跳过子进程）。 */
function budgetTimeout(ms, deadline) {
  const remain = deadline - Date.now();
  if (remain <= 0) return 0;
  return Math.max(200, Math.min(ms, remain));
}

/** 僵尸进程视为已死（kill(0) 对僵尸仍真，但命令行已空，不能当 uncertain）。 */
function isZombie(pid, deadline = Infinity) {
  if (process.platform === 'linux') {
    try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2] === 'Z'; } catch { return false; }
  }
  const timeout = budgetTimeout(5000, deadline);
  if (timeout === 0) return false; // 无预算：不当僵尸，交给 pidStatus 落 uncertain
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'state='], { encoding: 'utf8', timeout });
  return String(r.stdout ?? '').trim().startsWith('Z');
}

/**
 * 三态判定：区分「确认无实例」与「PID 在但身份无法确认」。
 * 后者绝不能当成「没有实例」（否则会起第二个实例）。
 */
function inspectInstance(deadline = Infinity) {
  const meta = readMeta();
  const filePid = readPid();
  const metaPid = (meta && Number.isFinite(Number(meta.pid)) && Number(meta.pid) > 0) ? Number(meta.pid) : null;
  const fileAlive = !!filePid && isAlive(filePid) && !isZombie(filePid, deadline);
  const metaAlive = !!metaPid && isAlive(metaPid) && !isZombie(metaPid, deadline);
  // 2026-12-04 六轮复审 P1：两来源都活着却指向不同 PID → 冲突，无法可靠判定 → uncertain。
  if (fileAlive && metaAlive && filePid !== metaPid) return { state: 'uncertain', pids: [] };
  // 文件 PID 缺失/无效/**不存活**时回看 meta（数值型陈旧 PID 不再绕过）。
  const pid = fileAlive ? filePid : (metaAlive ? metaPid : null);
  if (!pid) return { state: 'none', pids: [] };
  const st = pidStatus(pid, deadline);
  if (st === 'uncertain') return { state: 'uncertain', pids: [] };
  if (st === 'not-ours') return { state: 'none', pids: [] }; // PID 被无关进程复用，本实例不在
  return { state: 'running', pids: [pid] };
}

/** 收集运行实例：PID 文件三态 + POSIX pgrep 兜底（按 cmdline 指纹筛）。 */
function collectInstance(deadline = Infinity) {
  const ins = inspectInstance(deadline);
  if (ins.state === 'uncertain') return { pids: [], uncertain: true };
  const set = new Set(ins.pids);
  if (process.platform !== 'win32') {
    const timeout = budgetTimeout(5000, deadline);
    const r = timeout === 0 ? { error: new Error('no budget') } : spawnSync('pgrep', ['-f', `dsh --profile ${PROFILE}`], { encoding: 'utf8', timeout });
    if (!r.error && r.status !== null) {
      for (const line of String(r.stdout ?? '').split('\n')) {
        const n = Number(line.trim());
        if (!Number.isFinite(n) || n <= 0 || !isAlive(n)) continue;
        const cmd = cmdlineOf(n, deadline);
        // 九轮复审 P1：与 decideIdentity 共用 token 边界判据——`--profile koi` 不得命中 `koi2`。
        if (isProfileInCmdline(cmd, PROFILE) && /\b(node|dsh)\b/.test(cmd)) set.add(n);
      }
    }
  }
  return { pids: [...set], uncertain: false };
}

/**
 * 跨平台杀进程。
 * Windows 上 .cmd 经 shell spawn 时，PID 是 cmd.exe 壳进程，真实 dsh 是孙进程；
 * taskkill /F /T 杀整棵树（Windows 上 force 参数不区分两段式）。
 * POSIX 两段式：先 SIGTERM 留出清理钩子，超时再 SIGKILL。
 */
function killPid(p, force, deadline = Infinity) {
  const remain = deadline - Date.now();
  if (remain <= 0) return false; // 预算耗尽：不再发新的杀进程请求
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/F', '/T', '/PID', String(p)], { timeout: Math.max(500, Math.min(8000, remain)) });
    return r.status === 0; // 2026-12-03 二轮复审 P2：传播 taskkill 失败
  }
  // POSIX 两段式：先 SIGTERM（优雅退出/清理钩子），超时再 SIGKILL。
  try { process.kill(p, force ? 'SIGKILL' : 'SIGTERM'); return true; }
  catch { return false; }
}

const PIDMETA = `${PIDFILE}.meta`;
function writePid(pid, bin) {
  writeFileSync(PIDFILE, String(pid)); // 纯 PID，guardian 兼容
  try { writeFileSync(PIDMETA, JSON.stringify({ pid, startedAt: Date.now(), bin, profile: PROFILE })); }
  catch (e) { if (process.platform === 'win32') throw new Error(`meta 写失败（Windows 身份校验依赖它）：${e.message}`); }
}
function readMeta() { try { return JSON.parse(readFileSync(PIDMETA, 'utf8')); } catch { return null; } }
function removePidFiles() { try { rmSync(PIDFILE, { force: true }); } catch { /* 忽略 */ } try { rmSync(PIDMETA, { force: true }); } catch { /* 忽略 */ } }
/** 跨平台取进程命令行：Linux /proc，macOS ps（无 /proc）。 */
function cmdlineOf(pid, deadline = Infinity) {
  if (process.platform === 'linux') {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { return ''; }
  }
  const timeout = budgetTimeout(5000, deadline);
  if (timeout === 0) return '';
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout });
  return String(r.stdout ?? '');
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 按目标平台取路径末段：POSIX 上反斜杠是合法文件名字符，不能当分隔符。 */
const baseNameOf = (p, platform = process.platform) =>
  (platform === 'win32' ? win32.basename(String(p ?? '')) : posix.basename(String(p ?? '')));

/** `--profile <name>` 的 token 边界匹配（koi 不匹配 koi2）。collectInstance 与 decideIdentity 共用。 */
const isProfileInCmdline = (cmdline, profile) =>
  new RegExp(`--profile[ =]${escapeRe(profile)}(?:\\s|$)`).test(String(cmdline ?? ''));

/**
 * 纯函数：由信号判定 PID 归属（2026-12-05 八轮复审后的收口设计）。
 *
 * 返回 'ours' | 'not-ours' | 'uncertain'。
 * 两个方向都要成立：
 *   - 该放行的：POSIX 自定义 bin/profile 的旧实例仍能认出来（meta.pid 过期不影响 bin/profile 指纹）。
 *   - 该拒绝的：Windows 上 meta 无法绑定本 PID 时绝不判 ours（映像名不足以证明身份，防 taskkill 误杀）。
 *
 * @param {object} s
 * @param {'win32'|'posix'} s.platform
 * @param {number} s.pid
 * @param {object|null} s.meta 本次读到的 meta（可能缺失/损坏/过期）
 * @param {number} [s.pidMtimeMs] PID 文件的 mtime（Windows 上作为辅助证据）
 * @param {string|null} [s.imageName] Windows tasklist 映像名
 * @param {number} [s.creationMs] Windows 进程创建时间（CIM），取不到为 NaN
 * @param {string|null} [s.cmdline] POSIX 完整命令行
 * @param {string} [s.defaultProfile]
 * @param {string} [s.defaultBinBase]
 */
export function decideIdentity({
  platform, pid, meta, pidMtimeMs = NaN, imageName = null, creationMs = NaN, cmdline = null,
  defaultProfile = PROFILE, defaultBinBase = 'dsh',
}) {
  const metaPid = meta ? Number(meta.pid) : NaN;
  const metaMatches = Number.isFinite(metaPid) && metaPid === pid;
  // 2026-12-05 八轮复审 P1-2：meta.pid 过期只意味着 PID/创建时间不可信，
  // bin/profile 仍是有效指纹，不能随 metaMatches 一起丢弃。
  const metaProfile = meta && typeof meta.profile === 'string' && meta.profile.trim() !== '' ? meta.profile.trim() : '';
  const metaBin = meta && typeof meta.bin === 'string' && meta.bin.trim() !== '' ? meta.bin.trim() : '';
  const profile = metaProfile || defaultProfile;
  const binBase = (metaBin ? baseNameOf(metaBin, platform) : defaultBinBase).toLowerCase();

  if (platform === 'win32') {
    if (!imageName) return 'uncertain'; // tasklist 失败/取不到 → 不猜
    const img = String(imageName).toLowerCase();
    // 2026-12-05 八轮复审 P1-1：映像名只是必要条件，不是充分证据。
    // 只有 meta 能把本 PID 绑定到启动时间时，才允许判 ours（后续才可能 taskkill）。
    const startedOk = metaMatches && typeof meta.startedAt === 'number' && Number.isFinite(meta.startedAt) && meta.startedAt > 0;
    if (startedOk) {
      const knownImage = img === 'node.exe' || img === 'cmd.exe' || img === 'dsh.exe' || img === binBase;
      if (!knownImage) return 'not-ours';
      if (!Number.isFinite(creationMs)) return 'uncertain';
      return Math.abs(creationMs - meta.startedAt) <= 5000 ? 'ours' : 'not-ours';
    }
    // meta 无法绑定本 PID：绝不给 ours。映像名白名单也不能单独判 not-ours——
    // 十轮复审 P1：binBase 来自 meta，meta 一丢，自定义 runner.exe 就过不了白名单；
    // 若在此短路，真实例会被判「没有」而起第二个。未知映像同样交给 mtime 证据。
    // 九轮复审 P1：mtime 只会「变晚」（touch/备份/同步/时钟偏差），只有「文件明显早于进程创建」
    // 才是 PID 复用的证据；mtime 晚于创建时间或位于未来一律 uncertain，不能 fail-open 起双实例。
    if (Number.isFinite(pidMtimeMs) && pidMtimeMs > 0 && Number.isFinite(creationMs)) {
      return creationMs - pidMtimeMs > 10000 ? 'not-ours' : 'uncertain';
    }
    return 'uncertain';
  }

  /**
   * 读不到命令行 → uncertain，**空白也算读不到**（2026-12-05 复核实测的 P1）。
   *
   * `/proc/<pid>/cmdline` 在进程清空 argv 后返回的是 NUL 字节；`cmdlineOf` 把 NUL 换成空格，
   * 于是拿到 `'   '` ——  `if (!cmdline)` 判不出这种「读到了但什么都没读到」，
   * 一路走到下面的 token 匹配失败 → `not-ours` → 被当成「没有实例」→ 起第二个。
   * 必须在这里拦住：内容为空或全是空白，一律 uncertain，不去猜它是不是我们的。
   */
  const trimmed = String(cmdline ?? '').trim();
  if (trimmed === '') return 'uncertain'; // 读不到命令行不猜测（含 argv 被清空）
  // 用 token 边界匹配，避免 profile "koi" 误匹配 "koi2"。
  const binRe = new RegExp(`(^|[\\\\/\\s])${escapeRe(binBase)}(?:\\s|$)`);
  const dshRe = /(^|[\\/\s])dsh(?:\.cmd|\.exe)?(?:\s|$)/;
  if (isProfileInCmdline(cmdline, profile) && (binRe.test(cmdline) || dshRe.test(cmdline))) return 'ours';
  /**
   * 匹配失败**不等于**「不是我们的」（2026-12-05 复核实测的 P1）。
   *
   * POSIX 下命令行可能被进程自己改掉：只清空参数保留 argv[0]、或把 `--profile koi` 抹掉。
   * 此时指纹必然匹配失败，但那个进程**就是**我们的实例。判 not-ours 的代价是
   * 「当成没有实例」→ 删 PID 文件 → --daemon 起第二个 → 两个实例抢同一通道。
   *
   * 所以只认「确认是自己的」，无法确认一律 uncertain —— 这是唯一既不会误杀也不会起双实例的方向。
   * 真正的「不是我们的」由 pidStatus() 的 meta 冲突 / Windows 映像名 / mtime 复用证据判定。
   */
  return 'uncertain';
}

/** 采集运行时信号并做身份判定。采集失败一律落入 uncertain，绝不猜测。 */
function pidStatus(pid, deadline = Infinity) {
  if (deadline - Date.now() <= 0) return 'uncertain'; // 预算耗尽：不再启动新的采集
  const meta = readMeta();
  const metaPid = meta ? Number(meta.pid) : NaN;
  // meta 指向另一个**仍活着**的 PID 才是真冲突；已死/类型不符交给 decideIdentity 用指纹兜底。
  if (Number.isFinite(metaPid) && metaPid !== pid && isAlive(metaPid) && !isZombie(metaPid, deadline)) return 'uncertain';
  let pidMtimeMs = NaN;
  try { pidMtimeMs = statSync(PIDFILE).mtimeMs; } catch { /* 无 PID 文件：mtime 缺失 */ }
  if (process.platform === 'win32') {
    let imageName = null;
    let creationMs = NaN;
    // 十一轮复审 P1：不做按 PID 的缓存——每次采集都重新读映像名与创建时间，
    // PID 在轮询间被复用时创建时间会立刻对不上，避免用陈旧身份授权 taskkill。
    const tasklistTimeout = budgetTimeout(3000, deadline);
    if (tasklistTimeout === 0) return 'uncertain';
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: tasklistTimeout });
    if (!r.error && r.status === 0) {
      imageName = String(r.stdout ?? '').split(',')[0].replace(/"/g, '').trim() || null;
    }
    // 十轮复审 P1：meta 丢失时自定义映像名（runner.exe）也要有创建时间做 mtime 证据，
    // 所以只要取到了映像名就查创建时间（stop 轮询的总时限兜底）。
    if (imageName) {
      // Get-Process 比 Get-CimInstance 轻得多；CI 上后者曾超过 6s 导致身份误判 uncertain。
      const psTimeout = budgetTimeout(10000, deadline);
      if (psTimeout === 0) return 'uncertain';
      const ct = spawnSync('powershell', ['-NoProfile', '-Command', `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($p){([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()}`], { encoding: 'utf8', timeout: psTimeout });
      const out = String(ct.stdout ?? '').trim();
      // 九轮复审 P2：空输出是采集失败，必须是 NaN——Number('') 会得到 0，反而走成 not-ours。
      if (!ct.error && ct.status === 0 && out !== '') {
        const n = Number(out);
        if (Number.isFinite(n) && n > 0) creationMs = n;
      }
    }
    return decideIdentity({ platform: 'win32', pid, meta, pidMtimeMs, imageName, creationMs });
  }
  return decideIdentity({ platform: 'posix', pid, meta, cmdline: cmdlineOf(pid, deadline) });
}

const STOP_BUDGET_MS = 30_000;
const STOP_GRACE_MS = 5_000;   // SIGTERM 后留给清理钩子的时间
/**
 * 阶段 2 的保留预算，拆成两段**各自不可挪用**：
 *   确认段：重新采集一次身份（慢机器上 tasklist/ps 可能要好几秒）
 *   强制段：发 SIGKILL / taskkill —— 这一段必须永远能执行，哪怕确认段已经吃满
 * 2026-12-05 合入后复核 P1：只留一个 10s 总预留不够——c2 采集本身能吃到 deadline，
 * 之后 killPid 因预算耗尽直接返回 false，SIGKILL 被跳过 → 旧实例已下线、新实例又起不来。
 */
const STOP_CONFIRM_MS = 6_000;  // 阶段 2 重新确认身份的上限
const STOP_KILL_MS = 4_000;     // 阶段 2 强制结束的上限（不可被确认段挪用）
const STOP_RESERVE_MS = STOP_CONFIRM_MS + STOP_KILL_MS;

function stopAll() {
  // 十一轮复审 P1-2：同一绝对 deadline 贯穿首次采集、每轮采集与每次 kill（子进程 timeout 逐次钳制）。
  // 阶段 2 的确认 + 强制停止有独立保留预算，不会因阶段 1 的耗时被整段跳过。
  const start = Date.now();
  const stopDeadline = start + STOP_BUDGET_MS;
  // 阶段 2 的保留预算必须对**所有**前面的采集都不可挪用，包括首次采集。
  // 2026-12-05 合入后复核 P1：原来首次采集吃的是完整 stopDeadline，慢采集可以把 30s
  // 全部吃掉，阶段 2 只剩 100ms 甚至负预算 → 无法确认身份 → --daemon 中止，
  // 而 SIGTERM 已发出、旧实例已退出 → 服务下线。
  const graceBudgetEnd = stopDeadline - STOP_RESERVE_MS; // = 阶段 1 + 首次采集的总上限
  const graceDeadline = Math.min(start + STOP_GRACE_MS, graceBudgetEnd);
  const first = collectInstance(graceBudgetEnd);
  if (first.uncertain) { say('⚠️ PID 文件存在但身份无法确认，请人工确认（拒绝盲目停止/启动，避免双实例）'); return false; }
  const pids = first.pids;
  if (pids.length === 0) { say('没有在运行的实例'); removePidFiles(); return true; }
  say(`停止旧实例: ${pids.join(' ')}`);
  // 首次 SIGTERM / taskkill 只给 kill 段预算：不能让它吞掉阶段 2 的确认/强制预算。
  // 用**相对时间**而不是 start+N：首次采集本身可能就花掉十几秒，绝对基准会让这里直接过期、
  // 把 SIGTERM 整个跳掉（2026-12-05 复核实测）。
  const firstKillDeadline = Math.min(Date.now() + STOP_KILL_MS, stopDeadline - STOP_CONFIRM_MS);
  for (const p of pids) killPid(p, false, firstKillDeadline); // POSIX SIGTERM；Windows taskkill /F /T

  // 阶段 1：优雅退出窗口。中间容忍瞬态 uncertain（进程正在退出），采集钳制在 graceDeadline 内。
  while (Date.now() < graceDeadline) {
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},300)'], { timeout: 1000 });
    const c = collectInstance(graceDeadline);
    if (!c.uncertain && c.pids.length === 0) { say('已停止'); removePidFiles(); return true; }
  }

  // 阶段 2a：确认段——重新采集身份，deadline 钳在 CONFIRM 段内，不许吃到强制段。
  const confirmDeadline = stopDeadline - STOP_KILL_MS;
  const c2 = collectInstance(confirmDeadline);
  /**
   * 瞬态 uncertain 不能判死：SIGTERM 之后进程正在退出，`isAlive()` 与读 cmdline 之间可能落空，
   * 这时「身份无法确认」其实多半是「已经退了」。判死的代价是「旧实例已停、新实例没起」= 服务下线。
   * 所以：uncertain 就不发强制信号（安全），但继续往下交给阶段 3 复核存活。
   */
  /**
   * ⚠️ `collectInstance()` 在 uncertain 时返回的是 `pids: []`——**空数组不等于已停止**。
   * 这里绝不能只凭 `c2.pids.length === 0` 就 removePidFiles + 返回成功：
   * 实测「进程忽略 SIGTERM 且清空命令行」时会持续 uncertain，旧 PID 还活着却被当成已停，
   * --daemon 随即起第二个实例（2026-12-05 复核实测的起双实例 P1）。
   * 所以 uncertain 必须**带着这个不确定性**往下走，由阶段 3 用「确认为空的采集」来判定。
   */
  let stillUnknown = c2.uncertain;
  if (c2.uncertain) say('（确认段身份暂不确定，跳过强制信号，交由复核阶段判定）');
  // 阶段 2b：强制段——确认段吃满也不影响这里：发信号本身毫秒级，给足 STOP_KILL_MS 即可。
  // ⚠️ kill 的返回值**不能**直接判失败：进程可能在 c2 快照之后自己退了，
  // POSIX 的 process.kill 会抛 ESRCH、killPid 返回 false —— 此时实例其实已停。
  // 所以这里只发信号，成败一律交给阶段 3 复核存活状态（2026-12-05 复核实测的 P1）。
  const killDeadline = Date.now() + STOP_KILL_MS;
  for (const p of c2.pids) killPid(p, true, killDeadline);
  if (!stillUnknown && c2.pids.length === 0) { say('已停止'); removePidFiles(); return true; }

  // 阶段 3：等强制结束生效，在「killDeadline 之后」再给一段确认窗口。
  // 原来这里用 stopDeadline，阶段 2b 一旦吃满，循环一次都不跑就直接报失败——
  // 强制结束明明成功了却误报（同一轮复核实测）。
  const verifyDeadline = Math.max(stopDeadline, Date.now() + STOP_KILL_MS);
  while (Date.now() < verifyDeadline) {
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},300)'], { timeout: 1000 });
    const c3 = collectInstance(verifyDeadline);
    // 瞬态不确定继续等（一次读不到就判死会把成功的停止报成失败）；
    // 但只有**确认无实例**的空采集才算停干净，uncertain 的空数组不算。
    if (!c3.uncertain && c3.pids.length === 0) { say('已停止'); removePidFiles(); return true; }
    if (!c3.uncertain) stillUnknown = false;
  }
  // 兜底：循环可能一次都没跑（verifyDeadline 已被耗尽）。再确认一次存活——进程其实已经退出就判成功，
  // 不要因为「没轮到确认」就把一次成功的停止报成失败（会让 --daemon 中止、PID 文件残留）。
  const last = collectInstance(verifyDeadline + STOP_CONFIRM_MS);
  if (!last.uncertain && last.pids.length === 0) { say('已停止'); removePidFiles(); return true; }
  if (last.uncertain || stillUnknown) say('⚠️ 停止后身份持续无法确认（进程可能已退出但读不到），请人工确认后再删 PID 文件');
  say('⚠️ 超过停止时限或仍有进程未能停止（kill 失败或身份无法确认），请手动检查');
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
  let bin;
  if (configured) {
    if (!existsSync(configured)) die(`找不到 DSH_BIN：${configured}`);
    bin = configured;
  } else {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(cmd, ['dsh'], { encoding: 'utf8', timeout: 5000 });
    bin = String(r.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (!bin) die('找不到可执行的 DSH_BIN（PATH 里没有 dsh，也未配置）');
  }
  // 2026-12-04 七轮复审 P1：存在≠可启动。在产生任何副作用（stopAll）前证明它能跑。
  // POSIX 直接 spawn 需可执行；Windows 按可启动扩展名（.cmd/.bat 经 shell）。
  if (process.platform === 'win32') {
    if (!/\.(cmd|bat|exe|com)$/i.test(bin)) die(`DSH_BIN 不是可启动类型：${bin}`);
  } else {
    try { accessSync(bin, constants.X_OK); } catch { die(`DSH_BIN 存在但不可执行：${bin}`); }
  }
  return bin;
}

function main() {
  const mode = process.argv[2] || '';
  validate();
  // 与 start.sh 对齐：配了共享 model env 却不存在要 fail-fast，不静默忽略。
  if (process.env.PISCES_SHARED_MODEL_ENV && !existsSync(process.env.PISCES_SHARED_MODEL_ENV)) {
    die(`PISCES_SHARED_MODEL_ENV 不存在：${process.env.PISCES_SHARED_MODEL_ENV}`);
  }
  loadEnvFile(process.env.PISCES_SHARED_MODEL_ENV);
  loadEnvFile(join(ROOT, '.env'));
  process.env.HOME = ROOT;
  process.env.DSH_HOME = DSH_HOME;
  process.env.KOI_HOME = ROOT;

  // 原则：会 spawn 的东西先证明它能跑，再产生副作用（停旧实例）。
  // --status/--stop 不依赖 dsh 可执行文件；--daemon/前台在 stopAll 之前解析并验证 DSH_BIN。
  if (mode === '--stop') {
    process.exitCode = stopAll() ? 0 : 1; // 用 exitCode 保证 stdout flush
  } else if (mode === '--status') {
    const c = collectInstance();
    // 未知≠未运行。所有分支都用 writeSync：管道捕获时 console.log 可能在退出前未落盘（CI 实测）。
    if (c.uncertain) {
      writeSync(1, `状态无法确认（PID 文件可疑），请人工检查；确认无实例后删除 ${PIDFILE} / ${PIDMETA} 可重置\n`);
      process.exitCode = 2;
    } else {
      writeSync(1, `${c.pids.length ? `运行中，PID: ${c.pids.join(' ')}` : '未运行'}\n日志: ${LOG}\n`);
    }
  } else if (mode === '--daemon') {
    const DSH_BIN = resolveDshBin();
    const USE_SHELL = /\.(cmd|bat)$/i.test(DSH_BIN); // Windows dsh.cmd 需经 shell
    if (!stopAll()) die('停止旧实例失败，中止启动（避免双实例）');
    mkdirSync(dirname(LOG), { recursive: true });
    const out = openSync(LOG, 'a');
    const child = spawn(DSH_BIN, ['--profile', PROFILE], {
      cwd: WORKDIR, detached: true, stdio: ['ignore', out, out], env: process.env, shell: USE_SHELL,
    });
    child.unref();
    if (!child.pid) die('后台进程未能创建');
    // meta 是 Windows 身份校验的依据：写失败必须中止，不留孤儿进程。
    try { writePid(child.pid, DSH_BIN); } catch (e) { killPid(child.pid, true); die(e.message); }
    const deadline = Date.now() + START_TIMEOUT * 1000;
    let healthySince = 0;
    while (Date.now() < deadline) {
      if (isAlive(child.pid)) {
        if (!healthySince) healthySince = Date.now();
        else if (Date.now() - healthySince >= 1000) {
          say(`已后台启动，PID: ${child.pid}；日志: ${LOG}`);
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
    const DSH_BIN = resolveDshBin();
    const USE_SHELL = /\.(cmd|bat)$/i.test(DSH_BIN);
    if (!stopAll()) die('停止旧实例失败，中止启动（避免双实例）');
    const child = spawn(DSH_BIN, ['--profile', PROFILE], { cwd: WORKDIR, stdio: 'inherit', env: process.env, shell: USE_SHELL });
    child.on('exit', (code) => process.exit(code ?? 0));
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
