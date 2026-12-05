/**
 * 会话级记忆状态（纯数据，不依赖 DSH / SQLite）。
 *
 * 目的：把“每个会话记住什么、看过哪些消息、当前作用域是什么”从插件闭包里
 * 拆出来，避免再次出现“一个全局 memory 变量所有会话共用”的串记忆问题。
 *
 * 这里的 key 统一使用会话 id（DSH 的 agent.id 与 session.id 同源）。测试可以
 * 直接构造字符串 key，不需要宿主。
 */

export const DEFAULT_MAX_HISTORY_MESSAGES = 8;
export const DEFAULT_MAX_QUERY_CHARS = 2000;
export const DEFAULT_MAX_SESSIONS = 256;

/**
 * @typedef {{ role: "user" | "assistant", text: string, at: number }} SessionMessage
 * @typedef {{ text: string, hash: string, tokens: number, nodeIds?: string[], omitted?: number }} MemoryBlock
 * @typedef {{ scope?: string, projectId?: string }} SessionScope
 * @typedef {{
 *   history: SessionMessage[],
 *   block: MemoryBlock,
 *   scope?: SessionScope,
 *   busy: boolean,
 *   queued: string | null
 * }} SessionEntry
 */

const EMPTY_BLOCK = { text: "", hash: "", tokens: 0, nodeIds: [], omitted: 0 };

function cleanText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/**
 * 同一会话内的记忆块、作用域、最近消息和刷新队列。
 *
 * 全部是内存态：真正的记忆在 storage/ 里；这里只是“本轮怎么组装”的缓存。
 */
export class SessionState {
  /** @param {{ maxSessions?: number, maxHistoryMessages?: number, maxQueryChars?: number }} [options] */
  constructor(options = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxHistoryMessages = options.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;
    this.maxQueryChars = options.maxQueryChars ?? DEFAULT_MAX_QUERY_CHARS;
    /** @type {Map<string, SessionEntry>} */
    this.entries = new Map();
  }

  /**
   * 取会话条目；不存在时创建并按 LRU 淘汰最旧条目。
   * @param {string} key
   * @returns {SessionEntry}
   */
  ensure(key) {
    const id = String(key || "default");
    const existing = this.entries.get(id);
    if (existing) {
      // Map 的插入序即 LRU 序；命中后移到队尾。
      this.entries.delete(id);
      this.entries.set(id, existing);
      return existing;
    }
    /** @type {SessionEntry} */
    const entry = {
      history: [],
      block: EMPTY_BLOCK,
      scope: undefined,
      busy: false,
      queued: null
    };
    this.entries.set(id, entry);
    this.prune();
    return entry;
  }

  /** 会话是否已经建过状态（不产生空条目）。 */
  has(key) {
    return this.entries.has(String(key || "default"));
  }

  /** 最近消息只保留尾部 maxHistoryMessages 条。 */
  appendMessage(key, role, text) {
    const value = cleanText(text);
    // 插件自己的注入消息不是用户语境，不能反过来进入下一轮 query（防回声）。
    if (!value || value.includes("<nexus_memory_context")) return;
    const entry = this.ensure(key);
    entry.history.push({ role, text: value, at: Date.now() });
    while (entry.history.length > this.maxHistoryMessages) entry.history.shift();
  }

  /**
   * 构造本轮检索 query：最近 N-1 条历史 + 当前消息，总长不超过 maxQueryChars。
   * 超长时保留末尾（最新语境权重最高）。
   */
  buildQuery(key, currentText) {
    const entry = this.ensure(key);
    const current = cleanText(currentText);
    const history = entry.history.slice(-Math.max(1, this.maxHistoryMessages - 1));
    const parts = [...history.map((message) => message.text), current].filter(Boolean);
    const joined = parts.join("\n").trim();
    if (joined.length <= this.maxQueryChars) return joined;
    return joined.slice(-this.maxQueryChars);
  }

  getScope(key) {
    return this.entries.get(String(key || "default"))?.scope;
  }

  setScope(key, scope) {
    this.ensure(key).scope = scope;
  }

  getBlock(key) {
    return this.entries.get(String(key || "default"))?.block ?? EMPTY_BLOCK;
  }

  getText(key) {
    return this.getBlock(key).text;
  }

  setBlock(key, block) {
    this.ensure(key).block = block ?? EMPTY_BLOCK;
  }

  /** 清空最近消息（压缩/清空会话后使用）；记忆块不动，下一轮会重新检索。 */
  clearHistory(key) {
    const entry = this.entries.get(String(key || "default"));
    if (entry) entry.history.length = 0;
  }

  /** 删除整个会话状态（agent 销毁时调用）。 */
  remove(key) {
    this.entries.delete(String(key || "default"));
  }

  /** 插件卸载时清空全部内存态。 */
  clear() {
    this.entries.clear();
  }

  /** 当前活跃会话数（测试/诊断用）。 */
  size() {
    return this.entries.size;
  }

  prune() {
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }
}

/**
 * 在 agent 自己的作用域注册动态记忆 section。
 *
 * 这是“不要全局单槽”的关键：agent.ctx 的 section 只服务该 agent；
 * 其他会话的组装不会读到它。返回 null 表示宿主没有可用接口。
 */
export function attachAgentMemorySection(agent, getText, options = {}) {
  const systemPrompt = agent?.ctx?.systemPrompt;
  if (typeof systemPrompt?.section !== "function") return null;
  const id = String(agent.id ?? "");
  if (!id) return null;
  const dispose = systemPrompt.section({
    name: options.name ?? "nexusmemory-memory",
    order: options.order ?? 950,
    // 记忆正文可能含 {{ }}，绝对不能参与变量插值。
    interpolate: false,
    text: () => getText(id)
  });
  return typeof dispose === "function" ? dispose : null;
}

/** 从 DSH 的 session 形状里取一个稳定 key。 */
export function sessionIdOf(session) {
  return String(session?.id ?? session?.header?.id ?? session?.meta?.id ?? "default");
}
