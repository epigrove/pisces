/**
 * 入口门控 v2（2026-12-01 重写）
 *
 * 旧版三个毛病（阿鲤自己也认）：
 *   1. 它替她做了**两个**判断：丢不丢（消息进不进她视野）、叫不叫。第一条是错的——
 *      「@ 了别人」的消息直接丢，别人接一句「搞上瘾了说是」，她只看到半句话。
 *   2. 「攒够三条交模型判」逻辑绕、日志难读；一天触发几百次判定。
 *   3. 延续对话的窗口只有 2 分钟，群里一人一句岔开十分钟就断了。
 *
 * 新版只剩一个判断：**叫不叫醒她**。没叫醒的消息不丢，进旁听缓冲（heard.mjs），
 * 她下次醒来时作为背景补上。
 *
 * 叫醒，只认这五条（便宜、确定，不问模型）：
 *   1. @ 到她（is_you / 她的 openid / 正文 @你 / 名字）
 *   2. 对手别名
 *   3. 带图
 *   4. 有人引用/回复她的话
 *   5. 她刚说过话（默认 10 分钟内，按**她自己最后一条出站时间**算），
 *      且这条不是在 @ 别人、也不是在回别人——那是别人的对话
 *
 * 其余一律不叫醒，进缓冲。删掉了 LLM 判官和「攒够三条」。
 * 保留了：bot 回声过滤、同一人复读去重（在缓冲层做）。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { markImage, markNamed } from './turn-state.mjs';
import { personKeyOf } from 'dsh-koi-decay';
import { recordHeard } from './heard.mjs';

/** 用户配置的名字是字面量，不是正则源码。 */
export function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 每个群她最后一次**出站**的时间（毫秒）。出站日志里回调填；重启后从磁盘恢复。 */
const lastOutAt = new Map();
/** 每群本波已延续的条数；出站时清零 */
const threadBurst = new Map();
const LAST_OUT_FILE = join(process.env.KOI_HOME ?? homedir(), '.koi', 'gate-last-out.json');
try {
  const raw = JSON.parse(readFileSync(LAST_OUT_FILE, 'utf8'));
  for (const [k, v] of Object.entries(raw ?? {})) {
    const t = Number(v);
    if (String(k) !== '' && Number.isFinite(t) && t > 0) lastOutAt.set(String(k), t);
  }
} catch { /* 没有历史就空着 */ }
function persistLastOut() {
  try {
    try { mkdirSync(join(process.env.KOI_HOME ?? homedir(), '.koi'), { recursive: true }); } catch { /* 目录在就行 */ }
    const obj = {};
    for (const [k, v] of lastOutAt) obj[k] = v;
    const tmp = `${LAST_OUT_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    renameSync(tmp, LAST_OUT_FILE);
  } catch { /* 落盘失败只影响重启恢复，不影响本次 */ }
}
/**
 * 供通道侧出站钩子调用：她真的发出去一条，延续窗口从这时开始算。
 * gid 可能是 groupOpenid / targetId 等不同字段，调用方负责归一。
 */
export function markOutgoing(gid, at = Date.now()) {
  const key = String(gid ?? '');
  if (key === '') return;
  lastOutAt.set(key, Number(at));
  // 她自己发话了，本波重新计数
  for (const k of threadBurst.keys()) if (k === key) threadBurst.set(k, 0);
  persistLastOut();
}
export function lastOutgoingAt(gid) {
  return lastOutAt.get(String(gid ?? '')) ?? 0;
}

/** 唤醒时把旁听缓冲拼进这条消息（由 index.js 注入实现，避免跨轮/跨群串） */
export let heardAppender = null;
export function setHeardAppender(fn) {
  heardAppender = typeof fn === 'function' ? fn : null;
}

export function installSelftalk(bot, ctx, config) {
  const OFF = process.env.QQBOT_SELFTALK_OFF === '1';
  const GATE_LOG = process.env.QQBOT_SELFTALK_LOG !== '0';
  /** 延续窗口：阿鲤要 10 分钟（旧版 2 分钟太短，群里一人一句能岔开十分钟） */
  const CONTINUE_MS = Number(process.env.QQBOT_CONTINUE_MS ?? String(10 * 60_000));
  /** 同一波里最多延续几条（刷屏保护）；超出的进旁听缓冲 */
  const burstRaw = Number(process.env.QQBOT_THREAD_BURST ?? '3');
  const THREAD_BURST = Number.isFinite(burstRaw) && burstRaw >= 0 ? Math.floor(burstRaw) : 3;

  const naming = (() => {
    try {
      const raw = JSON.parse(readFileSync(join(process.env.KOI_HOME ?? homedir(), '.koi', 'ashu-config.json'), 'utf8'));
      return raw?.naming ?? {};
    } catch {
      return {};
    }
  })();
  const AGENT_NAME = naming.agentName || process.env.KOI_AGENT_NAME || 'agent';
  /**
   * 别名必须先过滤空值：`QQBOT_ALIASES=''` 用 ?? 不会回退，随后 `new RegExp('', 'i')`
   * 恒真——所有群消息都会「唤醒」。别名支持 `,`/`|`/空格分隔。
   */
  const aliasRaw = String(process.env.QQBOT_ALIASES ?? naming.aliases ?? AGENT_NAME);
  const ALIASES = aliasRaw.split(/[,，|\s]+/).map((x) => x.trim()).filter((x) => x !== '');
  if (ALIASES.length === 0) ALIASES.push(AGENT_NAME);
  const KEYWORD = new RegExp(ALIASES.map((x) => escapeRegExp(x)).join('|'), 'i');
  const RIVAL_ALIASES = Array.isArray(config?.rivalAliases)
    ? config.rivalAliases.filter((value) => typeof value === 'string' && value.trim() !== '')
    : [];
  const RIVAL = RIVAL_ALIASES.length > 0 ? new RegExp(RIVAL_ALIASES.map((v) => escapeRegExp(v.trim())).join('|'), 'i') : null;

  /** 身份卡：openid 前 8 位 → 名字，10 分钟缓存一次（读不到就空，不影响判定） */
  const LEXICON = `${process.env.KOI_HOME ?? homedir()}/.koi/lexicon.json`;
  let peopleCache = {};
  let peopleAt = 0;
  function peopleOf() {
    if (Date.now() - peopleAt < 10 * 60_000) return peopleCache;
    peopleAt = Date.now();
    try {
      const raw = JSON.parse(readFileSync(LEXICON, 'utf8'));
      const people = raw?.people ?? raw?.v3?.people ?? {};
      const out = {};
      for (const [k, v] of Object.entries(people)) {
        const key = personKeyOf(k);
        if (key === null) continue;
        out[key] = String(v?.name ?? v?.nick ?? v ?? key);
      }
      peopleCache = out;
    } catch { /* 读不到就沿用上次的 */ }
    return peopleCache;
  }

  /** 她自己的 openid：从 `mentions[].is_you` 学，学到一次就记住 */
  let selfOpenid = process.env.QQBOT_SELF_OPENID ?? '';
  function learnSelf(m) {
    if (selfOpenid !== '') return selfOpenid;
    try {
      const me = (Array.isArray(m?.mentions) ? m.mentions : []).find((x) => x?.is_you === true);
      const id = me?.member_openid ?? me?.user_openid ?? me?.openid ?? me?.id;
      if (typeof id === 'string' && /^[0-9A-Fa-f]{32}$/.test(id)) selfOpenid = id;
    } catch { /* 学不到就算了 */ }
    return selfOpenid;
  }

  /** 这条是不是 @ 到她本人。硬判据：SDK is_you / 自己的 openid / 正文 @你 / 名字。 */
  function atSelf(m, text) {
    if (Array.isArray(m?.mentions) && m.mentions.some((x) => x?.is_you === true)) return true;
    const self = String(selfOpenid ?? '').toLowerCase();
    const ids = [...String(text).matchAll(/<@([0-9A-Fa-f]{32})>/g)].map((x) => x[1].toLowerCase());
    if (self !== '' && ids.includes(self)) return true;
    return /@(?:你|agent)/.test(text) || KEYWORD.test(text);
  }

  /**
   * 这条 @ 的是别人（不是她）。三态：确定是自己 / 确定是别人 / 未知。
   * **未知时不判成「别人」**——selfOpenid 还没学到时，把它当成 @别人 会漏掉第一次 @。
   */
  function atOther(m) {
    const list = Array.isArray(m?.mentions) ? m.mentions : [];
    if (list.length > 0) {
      if (list.some((x) => x?.is_you === true)) return false;
      return true;
    }
    const ids = [...String(m?.content ?? '').matchAll(/<@([0-9A-Fa-f]{32})>/g)].map((x) => x[1].toLowerCase());
    if (ids.length === 0) return false;
    const self = String(selfOpenid ?? '').toLowerCase();
    if (self === '') return false; // 未知
    return !ids.includes(self);
  }

  /** 这条是不是在回别人的话（引用/回复的不是她）。 */
  function quotesOther(c) {
    const entry = c?.state?.quote?.entry ?? null;
    if (entry === null) return false; // 只从 msg_elements 拿到内容、没有作者：不算「回别人」
    const question = quoteIdentity(entry);
    return question === 'other';
  }

  /** 这条是不是在回她的话（引用/回复她）。 */
  function quotesHer(c) {
    const entry = c?.state?.quote?.entry ?? null;
    if (entry === null) return false;
    return quoteIdentity(entry) === 'self';
  }

  /**
   * 引用作者的身份：'self' / 'other' / 'unknown'。
   * 只认 senderId===selfOpenid；`isBot` 不足以采信（双机器人群里引用别的 bot 会误唤醒）。
   * self 未知时退化为「isBot 就当是她」——这是近似，注释写清，别当硬判据。
   */
  function quoteIdentity(entry) {
    const self = String(selfOpenid ?? '').toLowerCase();
    const sid = String(entry.senderId ?? '').toLowerCase();
    if (self !== '' && sid !== '') return sid === self ? 'self' : 'other';
    if (self === '' && (entry.isBot === true || entry.senderIsBot === true)) return 'self';
    return 'unknown';
  }

  /** 决定这条要不要叫醒她。 */
  function decide(m, c, text) {
    // 机器人/自己（或别的 bot）发的回声一律不进：本部署没开 skipSelfEcho
    if (m?.senderIsBot === true) return { verdict: 'heard', why: 'bot', silent: true };
    if (atSelf(m, text)) return { verdict: 'pass', why: 'at' };
    if (RIVAL && RIVAL.test(text)) return { verdict: 'pass', why: 'rival' };
    if (Array.isArray(m?.attachments) && m.attachments.some((a) => /^image(?:\/|$)/i.test(String(a?.content_type ?? a?.contentType ?? '')))) {
      return { verdict: 'pass', why: 'image' };
    }
    if (quotesHer(c)) return { verdict: 'pass', why: 'reply-me' };
    const gid = m.groupOpenid ?? m.senderId ?? '';
    const lastOut = lastOutAt.get(String(gid)) ?? 0;
    if (lastOut > 0 && Date.now() - lastOut < CONTINUE_MS && !atOther(m) && !quotesOther(c)) {
      // 刷屏保护：她说完一句后，同一波普通闲聊最多延续 THREAD_BURST 条，其余进旁听。
      // 不加这条，10 分钟窗口里 20 个人普通闲聊会产生 20 个 turn。
      const k = String(gid);
      const n = threadBurst.get(k) ?? 0;
      if (n >= THREAD_BURST) return { verdict: 'heard', why: 'thread-cap' };
      threadBurst.set(k, n + 1);
      return { verdict: 'pass', why: 'thread' };
    }
    return { verdict: 'heard', why: atOther(m) ? 'at-other' : 'quiet' };
  }

  bot.use(async (c, next) => {
    const m = c.message;
    if (m.kind !== 'group') return next();
    const gid = m.groupOpenid ?? m.senderId ?? '';
    const text = String(m.content ?? '').trim();
    learnSelf(m);

    // 出口退场守卫的入站标记：带图/点名了她就不许用退场语敷衍。
    // 开关放在打标记之后：关 OFF 不能顺带把标记也关掉。
    try {
      const hasImage = (Array.isArray(m?.attachments) && m.attachments.length > 0) || /图片|表情/.test(text);
      markImage(gid, hasImage);
      markNamed(gid, atSelf(m, text));
    } catch { /* 标记失败不影响主流程 */ }

    if (OFF) return next();

    const d = decide(m, c, text);
    if (GATE_LOG) console.log(`[gate] ${d.verdict === 'pass' ? 'wake' : 'heard'} why=${d.why} from=${m.senderName ?? '?'}`);
    if (d.verdict === 'pass') {
      /**
       * 2026-12-01：旁听块**直接拼进这条入站消息**，不再挂全局 wake 槽。
       *
       * 之前用「assemble 时读全局最近一次 wake」：心跳轮/别的群可能先 assemble 把它吃掉，
       * 两个群连续唤醒时只剩最后一个。拼进消息就没有跨轮、跨群、跨会话的归属问题了。
       */
      let injection = null;
      try {
        if (heardAppender !== null) {
          injection = heardAppender(gid);
          if (injection && typeof injection.block === 'string' && injection.block !== '') {
            m.content = `${String(m.content ?? '')}\n\n${injection.block}`;
          }
        }
      } catch (err) {
        console.log(`[gate] 旁听注入失败（不影响唤醒）：${err instanceof Error ? err.message : String(err)}`);
        injection = null;
      }
      // 消息真的交给下游了才推进旁听游标；next() 抛错就留着下次补
      if (typeof next === 'function') {
        try {
          const result = await next();
          try { injection?.commit?.(); } catch { /* 提交失败下次重补，不致命 */ }
          return result;
        } catch (err) {
          throw err;
        }
      }
      try { injection?.commit?.(); } catch { /* 同上 */ }
      return undefined;
    }

    // 不叫醒，但**不丢**：进旁听缓冲，下次醒来补给她
    if (d.silent !== true) {
      recordHeard({ t: Date.now(), gid, name: m.senderName ?? '群友', oid: m.senderId ?? '', text });
    }
    c.stop('gate-heard');
  });

  console.log(`[gate] 已启用 v2｜唤醒规则：@ / 名字 / 带图 / 引用她 / ${Math.round(CONTINUE_MS / 60000)} 分钟内延续对话`
    + '｜没叫醒的消息进旁听缓冲（不丢）');
}
