/**
 * 旁听缓冲（2026-12-01 重写门控）
 *
 * 为什么有它：旧门控把「@ 了别人」和「太薄」的消息**直接丢掉**，她根本看不见。
 * 于是别人接一句「搞上瘾了说是」，她只收到半句话，只能回「你这话说一半」。
 *
 * 新原则（和阿鲤定的）：**门控只决定叫不叫醒她，不决定她看不看得见。**
 * 没叫醒的消息照常进这个缓冲；她下次被叫醒时，把最近几条作为【你没接的话】补给她，
 * 不带任何「这句在问你」的暗示。
 *
 * 缓冲落盘在 `.koi/heard.jsonl`，游标在 `.koi/heard.cursor.json`：
 * 补出去就推进游标，不会下一轮又倒一遍。旧内容超过上限时从头部裁剪。
 */
import { existsSync, readFileSync, renameSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = process.env.KOI_HOME ?? homedir();
const DIR = join(HOME, '.koi');
const FILE = join(DIR, 'heard.jsonl');
const CURSOR = join(DIR, 'heard.cursor.json');
const COUNT_FILE = join(DIR, 'heard.count.json');
const MAX_LINES = 400;
/** 每个群只保留最近 3 条——阿鲤定的（她只要最近 3 条背景，不要几百 token）。 */
const KEEP_PER_GROUP = 3;
/** 注入块的固定标记。memory/lexicon 用同一个标记剥掉它；改这里要同步两处。 */
export const HEARD_MARKER = '【你没接的话·仅本轮】';
/** 同一个人同一句在 15 秒内只记一次：连发刷屏不该把缓冲塞满 */
const DEDUPE_MS = 15_000;

function readCounts() {
  try { return JSON.parse(readFileSync(COUNT_FILE, 'utf8')) ?? {}; } catch { return {}; }
}
function writeCounts(counts) {
  try {
    ensureDir();
    const tmp = `${COUNT_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(counts), 'utf8');
    renameSync(tmp, COUNT_FILE);
  } catch { /* 计数写不进只影响那一行提示，不影响门控 */ }
}
/** 这一批（自上次注入以来）进了多少条没叫醒的消息。 */
export function heardMissedCount(gid) {
  return Number(readCounts()[String(gid ?? '')] ?? 0);
}

function ensureDir() {
  try { mkdirSync(DIR, { recursive: true }); } catch { /* 目录在就行 */ }
}

/** 写入一条「没叫醒她」的消息。永不抛错：门控不能因为缓冲坏了叫醒她。 */
export function recordHeard(entry) {
  try {
    const t = Number(entry?.t ?? Date.now());
    const gid = String(entry?.gid ?? '');
    const text = String(entry?.text ?? '').replace(/\s+/g, ' ').trim();
    if (text === '') return;
    ensureDir();
    let lines = [];
    let nextSeq = 1;
    if (existsSync(FILE)) {
      lines = readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
      // 序号在裁剪**之前**算：裁剪不能把「上一条最大序号」算丢，否则重启/裁剪后游标会回退
      for (const line of lines) {
        try { nextSeq = Math.max(nextSeq, Number(JSON.parse(line).n ?? 0) + 1); } catch { /* 坏行跳过 */ }
      }
      // 去重看**整个文件**（每群只留 3 条，文件很小）：只看最后 10 行时，
      // 中间插进来 10 条别的群消息，同一人复读还是会重复写
      for (const line of lines) {
        try {
          const p = JSON.parse(line);
          // 按 oid 判同一个人：同名不同 id 是两个人，不能互相吞
          if (p.gid === gid && String(p.oid ?? '') === String(entry?.oid ?? '') && p.text === text
            && Math.abs(t - Number(p.t ?? 0)) < DEDUPE_MS) return;
        } catch { /* 坏行跳过 */ }
      }
      // 每群只留最近 KEEP_PER_GROUP 条：注入有上限，旧的自然淘汰；
      // 注意要给马上 append 的这条留位置（否则落盘会变成 KEEP+1 条）。
      const byGid = new Map();
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const p = JSON.parse(lines[i]);
          const g = String(p.gid ?? '');
          const kept = byGid.get(g) ?? 0;
          if (kept < KEEP_PER_GROUP - 1) byGid.set(g, kept + 1);
          else lines[i] = null;
        } catch { /* 坏行保留，下面写入时修复 */ }
      }
      lines = lines.filter(Boolean);
      if (lines.length >= MAX_LINES) lines = lines.slice(-Math.floor(MAX_LINES / 2));
    }
    // 重写时一律以换行结尾：上一行如果是无换行的半截 JSON，append 会拼成坏行
    const tmp = `${FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'utf8');
    renameSync(tmp, FILE);
    // 稳定序号：同毫秒的两条也能区分，游标不会把「同一毫秒里没轮到的」一起吞掉
    const counts = readCounts();
    counts[String(gid)] = Number(counts[String(gid)] ?? 0) + 1;
    writeCounts(counts);
    appendFileSync(FILE, `${JSON.stringify({ n: nextSeq, t, gid, name: String(entry?.name ?? ''), oid: String(entry?.oid ?? ''), text: text.slice(0, 200) })}\n`, 'utf8');
  } catch (err) {
    console.log(`[gate/heard] 缓冲写入失败（不影响门控）：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 游标按群存：{ [gid]: 最后补出去那条的时间 } */
function readCursor() {
  try {
    const raw = JSON.parse(readFileSync(CURSOR, 'utf8'));
    return (raw && typeof raw === 'object') ? raw : {};
  } catch {
    return {};
  }
}

function writeCursor(map) {
  try {
    ensureDir();
    const tmp = `${CURSOR}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(map), 'utf8');
    renameSync(tmp, CURSOR);
  } catch { /* 游标写不进就下次重补一遍，不致命 */ }
}

/**
 * 取还没补过、且时间不超过 `before` 的最近 `limit` 条（按时间正序返回）。
 * 不推进游标——补出去之后再由 markHeardConsumed 推进。
 */
export function pendingHeard({ gid = '', limit = 3, before = Date.now() } = {}) {
  try {
    if (!existsSync(FILE)) return [];
    // heardLimit 配 0 / NaN 时不能退化成「全量」——按 0 条处理
    const n = Number(limit);
    const cap = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    if (cap === 0) return [];
    const cursors = readCursor();
    const cursor = Number(cursors[String(gid)] ?? 0); // 这里存的是条目序号 n
    const rows = readFileSync(FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((x) => x && String(x.gid ?? '') === String(gid) && Number(x.n ?? 0) > cursor
        && Number(x.t) <= before && String(x.text ?? '') !== '');
    rows.sort((a, b) => Number(a.t) - Number(b.t));
    return rows.slice(-cap);
  } catch {
    return [];
  }
}

/** 这批已经补给她了：游标推进到这批最晚一条。 */
export function markHeardConsumed(gid, entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return;
  const at = Math.max(...list.map((x) => Number(x.n) || 0));
  if (at <= 0) return;
  const cursors = readCursor();
  cursors[String(gid)] = at;
  writeCursor(cursors);
  const counts = readCounts();
  counts[String(gid)] = 0;
  writeCounts(counts);
}

/** 渲染成注入块。空列表返回空串。格式：时间 谁：正文（阿鲤要的，别加 @谁 标注）。 */
export function renderHeard(entries, { missed = 0 } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return '';
  const p2 = (n) => String(n).padStart(2, '0');
  const lines = list.map((x) => {
    const d = new Date(Number(x.t));
    const hh = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    return `- ${hh} ${String(x.name ?? '群友')}：${String(x.text ?? '')}`;
  });
  /**
   * 2026-12-03（阿鲤提的）：她要知道自己漏了多少，但不要全文。
   * 计数必须放在**标题行**里：正文行格式 `- HH:MM 谁：正文` 是 memory 剥离器的判据，
   * 多插一行会破坏「严格尾部结构」的识别。
   */
  const n = Number.isFinite(Number(missed)) ? Math.max(0, Math.floor(Number(missed))) : 0;
  const gap = n > list.length
    ? `；上一批之后群里还有 ${n} 条没叫醒你，这里只补最近 ${list.length} 条，其余 ${n - list.length} 条不会补（@ 你的消息都会单独叫醒你）`
    : n === list.length && n > 0 ? `；上一批之后新增 ${n} 条，都在这里了` : '';
  return [
    `${HEARD_MARKER}（这几条没叫醒你；只是背景，不是要你回，回不回你自己看${gap}）`,
    ...lines,
  ].join('\n');
}

export const HEARD_FILE = FILE;
