/**
 * chat-store — `chat.jsonl` 的唯一读写层（2026-11-08）
 *
 * 为什么要有这个模块
 * ------------------
 * 有三个地方要碰这份文件：
 *
 *   chat      agent 的进程   读（from=ashu）+ 写（talk_to_sister）
 *   iterate   agent 的进程   读（去重）+ 写（04:00 提案）
 *   relay     运维方的进程   读（from=koi）→ followup 推给运维方
 *
 * 在此之前，**三份各自实现的 JSONL 解析**，而且写法还不一样：
 *
 *   chat     readAll() 函数里
 *   iterate  内联，filter 写法还不同
 *   relay    第三种
 *
 * 文件格式改一次要改三处。抽出来。
 *
 * 设计约束
 * --------
 * 只追加、不重写、不删行、不共享游标文件。任何一方需要"改"某条消息，
 * 就再追加一条引用它的新消息，不要回头改历史。
 *
 * 所以这个模块只提供：读、解析、追加。
 * **不提供改和删**——那是纪律，不是能力缺失。
 *
 * 游标和 seen 集合各自管，不进这个模块。
 */
import {
  appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

const DEFAULT_TAIL_BYTES = 512 * 1024;

/** 一条消息的稳定去重键：按原始行 curl 的 sha1 前 16 位 */
export function idOf(line) {
  return createHash('sha1').update(line).digest('hex').slice(0, 16);
}

function parseJsonLines(raw, startLine = 0) {
  const messages = [];
  let badLines = 0;
  // 行号按原始文本中的物理行计算；空行也占一个行号。
  raw.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    try {
      const o = JSON.parse(line);
      if (o === null || typeof o !== 'object') return;
      o._id = idOf(line);
      o._line = startLine + i;
      messages.push(o);
    } catch {
      // 单行坏了跳过——一行坏了不该让整份文件读不出来
      badLines += 1;
    }
  });
  return { messages, badLines };
}

/** 从指定偏移读至多 length 字节，返回实际读到的数据。 */
function readAt(fd, position, length, bytes) {
  const buffer = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buffer, got, length - got, position + got);
    if (n === 0) break;
    got += n;
    bytes.total += n;
  }
  return buffer.subarray(0, got);
}

/**
 * 读全部消息，并保留“读不到”和“空文件”的区别。坏行跳过，不抛。
 *
 * 文件不存在是可读的空通道；权限错误、I/O 错误、临时不可读则必须返回
 * `readable:false`。调用方不能把后者当成文件被截断。
 *
 * @param {string} chatFile
 * @returns {{
 *   messages:Array<{from?:string, at?:number, kind?:string, text?:string, _id:string, _line:number}>,
 *   readable:boolean,
 *   error:string,
 *   badLines:number
 * }}
 */
export function readAllSafe(chatFile) {
  try {
    let raw;
    try {
      raw = readFileSync(chatFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return { messages: [], readable: true, error: '', badLines: 0 };
      throw err;
    }
    // 2026-11-08 codex review P3：行号必须按真实物理行算，空行也占行号。
    // split 下标是 0-based，和 readAll 的调用方约定一致。
    const parsed = parseJsonLines(raw);
    return { messages: parsed.messages, readable: true, error: '', badLines: parsed.badLines };
  } catch (err) {
    return {
      messages: [],
      readable: false,
      error: err instanceof Error ? err.message : String(err),
      badLines: 0,
    };
  }
}

/**
 * 只解析文件尾部窗口，适合状态面板轮询。
 *
 * 截断时无条件丢弃起点处的半行；如果文件在窗口里完全没有换行，则这条超长
 * 半行也无法完整解析，返回空消息。文件末尾没有换行时仍沿用 readAllSafe：
 * 完整 JSON 正常读取，不完整的坏行只计 badLines，不抛错。
 *
 * 为保持有界同步 I/O，本函数从不扫描尾窗前缀。未截断时 `_line` 与
 * `readAllSafe` 一致；截断时 `_line` 是保留窗口内的 0-based 物理行号，
 * `startLine` 为 null，因为不读取全文就无法廉价地取得全文行偏移。
 * `bytesRead` 是本次实际从磁盘读取的字节数，用于性能观测。
 *
 * @param {string} chatFile
 * @param {{maxBytes?: number}} [options]
 * @returns {{
 *   messages:Array<object>,
 *   readable:boolean,
 *   error:string,
 *   badLines:number,
 *   truncated:boolean,
 *   startLine:number|null,
 *   bytesRead:number
 * }}
 */
export function readTailSafe(chatFile, { maxBytes = DEFAULT_TAIL_BYTES } = {}) {
  const requested = Number(maxBytes);
  const cap = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.floor(requested))
    : DEFAULT_TAIL_BYTES;
  const bytes = { total: 0 };
  let fd;
  try {
    try {
      fd = openSync(chatFile, 'r');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return {
          messages: [], readable: true, error: '', badLines: 0,
          truncated: false, startLine: 0, bytesRead: 0,
        };
      }
      throw err;
    }

    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const truncated = size > cap;
    const startOffset = truncated ? size - cap : 0;
    const tail = readAt(fd, startOffset, size - startOffset, bytes);
    const previous = truncated && startOffset > 0
      ? readAt(fd, startOffset - 1, 1, bytes)
      : Buffer.alloc(0);
    const startsAtLineBoundary = previous.length === 1 && previous[0] === 10;

    const startLine = truncated ? null : 0;
    let body = tail;
    if (truncated && !startsAtLineBoundary) {
      const firstNewline = tail.indexOf(10);
      body = firstNewline < 0 ? Buffer.alloc(0) : tail.subarray(firstNewline + 1);
    }
    const parsed = parseJsonLines(body.toString('utf8'), startLine ?? 0);
    return {
      messages: parsed.messages,
      readable: true,
      error: '',
      badLines: parsed.badLines,
      truncated,
      startLine,
      bytesRead: bytes.total,
    };
  } catch (err) {
    return {
      messages: [],
      readable: false,
      error: err instanceof Error ? err.message : String(err),
      badLines: 0,
      truncated: false,
      startLine: 0,
      bytesRead: bytes.total,
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* fd 已经不可用 */ }
    }
  }
}

/**
 * 兼容旧调用方：只返回消息数组。
 *
 * 新代码必须用 `readAllSafe()`；需要区分“没有消息”和“读失败”时，
 * 这个兼容包装无法提供足够信息。
 *
 * @param {string} chatFile
 * @returns {Array<object>}
 */
export function readAll(chatFile) {
  return readAllSafe(chatFile).messages;
}

/**
 * 追加一条消息。**只追加，永不重写。**
 *
 * @param {string} chatFile
 * @param {{from:string, text:string, kind?:string, at?:number}} msg
 * @returns {{ok:boolean, id?:string, error?:string}}
 */
export function append(chatFile, msg) {
  const from = String(msg?.from ?? '');
  const text = String(msg?.text ?? '');
  if (from === '') return { ok: false, error: 'from 不能为空' };
  if (text === '') return { ok: false, error: 'text 不能为空' };
  const obj = {
    from,
    at: Number(msg?.at ?? Date.now()),
    kind: String(msg?.kind ?? 'chat'),
    text,
  };
  /**
   * 2026-11-16 **修「agent 的回复没有收件人」**：
   * 原来这里**重建**对象，只留上面四个字段——调用方传的 `to` 被静默吃掉。
   * 于是 owner 在面板里永远看不到 agent 的回复（面板靠 `to` 区分两条线）。
   * 现在按白名单保留附加字段。
   */
  if (typeof msg?.to === 'string' && msg.to !== '') obj.to = msg.to;
  if (typeof msg?.sig === 'string' && msg.sig !== '') obj.sig = msg.sig;
  if (typeof msg?.via === 'string' && msg.via !== '') obj.via = msg.via;
  if (msg?.file !== null && typeof msg?.file === 'object' && !Array.isArray(msg.file)) {
    obj.file = {
      name: String(msg.file.name ?? ''),
      path: String(msg.file.path ?? ''),
      rel: String(msg.file.rel ?? ''),
      size: Number(msg.file.size ?? 0),
    };
  }
  const line = JSON.stringify(obj);
  try {
    mkdirSync(dirname(chatFile), { recursive: true });
    appendFileSync(chatFile, `${line}\n`, 'utf8');
    return { ok: true, id: idOf(line) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 按方向取未读。
 *
 * @param {string} chatFile
 * @param {'ashu'|'koi'} from 谁发的
 * @param {Set<string>} seen 已经处理过的 id
 * @returns {Array<object>}
 */
export function unread(chatFile, from, seen) {
  const all = readAll(chatFile);
  return all.filter((m) => m.from === from && !seen.has(m._id));
}

/**
 * 某个人最后一条消息的位置。用来算「从哪开始算新」。
 *
 * @param {string} chatFile
 * @param {'ashu'|'koi'} from
 * @returns {number} 下标，没有返回 -1
 */
export function lastIndexOf(chatFile, from) {
  const all = readAll(chatFile);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i].from === from) return i;
  }
  return -1;
}

/**
 * 默认路径。
 *
 * @param {string} dataDir
 * @returns {string}
 */
export function chatPath(dataDir) {
  return join(dataDir, 'chat.jsonl');
}
