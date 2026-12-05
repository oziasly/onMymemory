/**
 * NexusMemory × DeepSeek Harness 插件入口
 *
 * 这是一个 Cordis 插件：
 * 1. 把 NexusMemory 的工具以原生 DSH 工具的形式注册到 ctx.tools（无 `mcp__`
 *    前缀），复用编译产物 dist/src/server/tools.js，无子进程、无 MCP 协议层，
 *    与 MCP 模式共享同一份 storage/。
 * 2. 静态层：向 system prompt 注入"记忆使用规范"（稳定前缀，利于 KV cache）。
 * 3. 动态层：把当轮相关记忆渲染成记忆块，经 `systemPrompt.section`（provider 求值）注入——
 *    该 provider 每次组装都会被求值，因此不需要往会话消息里插东西，也就不会
 *    被会话压缩吃掉（对比 engram 的 agent/pre-step + user message 方案）。
 * 4. 采集层：订阅 `session/event` 的 `user/message`——同一段文本既是当轮检索
 *    的 query，也是自动捕获（F2）的输入；捕获按规则抽取 + 四态回报（默认 light）。
 *
 * 关键约束（见 docs/DSH接入方式对比.md §4）：
 * - 记忆正文**不得**参与 `{{变量}}` 插值 → context 必须 `interpolate: false`；
 * - 组装期必须是纯渲染（同步、无 I/O、无写库），因此记忆块在事件回调里异步
 *   算好后缓存，provider 只读缓存。
 */
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dispatchTool, toolDefinitions } from "../dist/src/server/tools.js";
import { facadeToolDefinitions } from "../dist/src/server/facade.js";
import { ensureStorageDirs } from "../dist/src/config.js";
import { decideProposal, dismissProposal, listProposals, summarizeProposal } from "../dist/src/core/proposals.js";
import { openDatabase } from "../dist/src/storage/sqlite.js";
import { checkReadAuth, checkWriteAuth } from "../dist/src/server/panel-auth.js";
import { attachAgentMemorySection, SessionState, sessionIdOf } from "./session-state.js";

export const name = "nexusmemory";
export const inject = ["tools", "systemPrompt"];

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY = join(HERE, "..", "dist", "src", "server", "tools.js");
const APPLY_ERROR_LOG = join(homedir(), ".dsh", "logs", "nexusmemory-apply-error.log");
const DIAG_LOG =
  process.env.NEXUS_DIAG_LOG ?? join(homedir(), ".dsh", "logs", "nexusmemory-diag.log");

/**
 * 面板 API 的固定前缀。
 *
 * 快照页可以由 reportPath 改，但 API 必须有一个客户端可预测的地址；
 * 之前服务端按 reportPath 推导、客户端写死 /nexus，改一个配置就两边对不上。
 */
const API_BASE = "/nexus";
const PANEL_PATHS = {
  stats: `${API_BASE}/stats`,
  proposals: `${API_BASE}/api/proposals`,
  decide: `${API_BASE}/api/decide`
};

/** 把装配期的事实写进文件：宿主 stdout 常常看不到，排障只能靠落盘。 */
/**
 * 读取可选服务。
 *
 * Cordis 的上下文代理对**未在 inject 声明的服务**会在读属性时直接抛
 * `cannot get property "x" without inject`——可选链拦不住，因为它连属性访问
 * 都过不去。`ctx.reflect.get(name)` 是官方"不要求 inject"的读取入口，
 * 服务缺失时返回 undefined。
 */
function optionalService(ctx, name) {
  // 按"最不需要依赖"的顺序尝试。Cordis 4 的 `ctx.get(name)` 是官方入口
  // （reflect.d.ts: "Read a service from the store without the inject requirement"）；
  // `ctx.reflect` 与 `ctx.webServer` 都是代理属性，未 inject 时会直接抛错。
  const attempts = [
    () => (typeof ctx?.get === "function" ? ctx.get(name) : undefined),
    () => (typeof ctx?.reflect?.get === "function" ? ctx.reflect.get(name) : undefined),
    () => ctx?.[name]
  ];
  for (const attempt of attempts) {
    try {
      const value = attempt();
      if (value !== undefined && value !== null) return value;
    } catch {
      // 这个入口被代理挡住了，换下一个
    }
  }
  return undefined;
}

function diag(message) {
  try {
    mkdirSync(dirname(DIAG_LOG), { recursive: true });
    appendFileSync(DIAG_LOG, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // 诊断本身不能影响加载
  }
}

const MODES = new Set(["facade", "full"]);
const CAPTURE_MODES = new Set(["off", "light", "eager"]);
const PROJECT_ID = /^[a-z0-9][a-z0-9_-]*$/i;

/** 校验并归一化插件配置；非法值直接抛错（学 engram 的显式报错，不静默降级）。 */
function normalizeConfig(raw) {
  const config = raw ?? {};
  const mode = config.mode ?? "facade";
  if (!MODES.has(mode)) {
    throw new Error(`[nexusmemory] mode must be one of facade|full, got ${JSON.stringify(mode)}`);
  }
  if (config.project !== undefined && !PROJECT_ID.test(String(config.project))) {
    throw new Error(
      `[nexusmemory] project must match ${PROJECT_ID} (lowercase letters, digits, - or _), got ${JSON.stringify(config.project)}`
    );
  }
  const injectBudget = Number(config.injectBudget ?? 600);
  if (!Number.isFinite(injectBudget) || injectBudget < 100 || injectBudget > 4000) {
    throw new Error(`[nexusmemory] injectBudget must be a number within 100..4000, got ${JSON.stringify(config.injectBudget)}`);
  }
  const capture = config.capture ?? "light";
  if (!CAPTURE_MODES.has(capture)) {
    throw new Error(`[nexusmemory] capture must be one of off|light|eager, got ${JSON.stringify(capture)}`);
  }
  const toolTimeoutMs = Number(config.toolTimeoutMs ?? 60000);
  if (!Number.isFinite(toolTimeoutMs) || toolTimeoutMs <= 0) {
    throw new Error(`[nexusmemory] toolTimeoutMs must be positive, got ${JSON.stringify(config.toolTimeoutMs)}`);
  }
  const projectMap = config.projectMap && typeof config.projectMap === "object" ? config.projectMap : undefined;
  const recallDecayHalfLifeDays = Number(config.recallDecayHalfLifeDays ?? 30);
  if (!Number.isFinite(recallDecayHalfLifeDays) || recallDecayHalfLifeDays < 0 || recallDecayHalfLifeDays > 3650) {
    throw new Error(
      `[nexusmemory] recallDecayHalfLifeDays must be a number within 0..3650, got ${JSON.stringify(config.recallDecayHalfLifeDays)}`
    );
  }
  return {
    storageRoot: config.storageRoot ? String(config.storageRoot) : undefined,
    mode,
    project: config.project ? String(config.project) : undefined,
    // 默认跟随会话工作区（cwd → 项目 id），显式 project 优先。
    projectFromWorkspace: config.projectFromWorkspace !== false,
    projectMap,
    // 面板：通过宿主 web 服务器的同源路由提供，默认 /nexus/report。
    report: config.report !== false,
    reportPath: typeof config.reportPath === "string" && config.reportPath.startsWith("/")
      ? config.reportPath
      : "/nexus/report",
    reportToken: config.reportToken ? String(config.reportToken).trim() || undefined : undefined,
    // 未配置 token 时是否允许本机写（默认允许，保持本地可用；远程始终要 token）。
    reportAllowLocalWrites: config.reportAllowLocalWrites !== false,
    toolTimeoutMs,
    injectMemory: config.injectMemory !== false,
    injectBudget,
    injectMaxNodes: Number(config.injectMaxNodes ?? 6),
    injectStableIndex: config.injectStableIndex !== false,
    injectGraph: config.injectGraph !== false,
    injectRelations: config.injectRelations !== false,
    recallDecayHalfLifeDays,
    capture,
    log: config.log !== false
  };
}

/**
 * dist 陈旧检测：插件 import 的是编译产物，`npm run build` 之后若宿主没重启，
 * 进程里跑的还是旧代码。这个函数在 apply 时给出一条明确告警（见总纲 §8）。
 */
function staleBuildWarning() {
  try {
    const builtAt = statSync(DIST_ENTRY).mtimeMs;
    const startedAt = Date.now() - process.uptime() * 1000;
    if (builtAt > startedAt) {
      return `dist 比宿主进程新（构建于 ${new Date(builtAt).toISOString()}，进程启动于 ${new Date(startedAt).toISOString()}）——当前运行的是旧代码，请重启宿主。`;
    }
  } catch {
    // 产物缺失时交给 import 报错，这里不额外处理。
  }
  return "";
}

/** 把一处失败写进独立日志：DSH 日志里可能看不到插件加载失败的原因。 */
function logApplyFailure(error) {
  try {
    mkdirSync(dirname(APPLY_ERROR_LOG), { recursive: true });
    appendFileSync(
      APPLY_ERROR_LOG,
      `[${new Date().toISOString()}] apply failed: ${error?.stack ?? String(error)}\n`
    );
  } catch {
    // 日志失败不能反过来打断加载。
  }
}

/** 从 UserMessage（string | 分段数组）里取纯文本。 */
/**
 * 从 `user/message` 事件里取纯文本。
 *
 * 宿主持久化的形状是 `{type, seq, data:{content:[...]}}`，而类型签名写的是
 * `{message:{content}}`。两者都要兼容——之前只认后者，导致本轮文本恒为空，
 * 处理器直接 return，注入块从未被刷新（实测 block=0chars）。
 */
function userMessageText(event) {
  const message = event?.message ?? event?.data?.message ?? event?.data ?? event;
  const content = message?.content ?? message?.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && (part.type === "text" || typeof part.text === "string"))
      .map((part) => part.text ?? "")
      .join("\n");
  }
  return "";
}

/** 注入 system prompt 的指令段（order 100-199 是工具引导约定区间）。
 *  工具名按 mode 动态生成：facade 用 nexus_* 门面名，full 用原生名。 */
function buildGuidance(projectId, mode = "facade", injectMemory = true, scopeMode = "all") {
  const queryTool = mode === "full" ? "activate_context" : "nexus_query";
  const searchTool = mode === "full" ? "search_nodes" : "nexus_query";
  const rememberTool = mode === "full" ? "remember" : "nexus_remember";
  const addRelationTool = mode === "full" ? "add_relation" : "nexus_write";
  const reviewTool = mode === "full" ? "create_proposal" : "nexus_review";

  const scopeLine = projectId
    ? `当前项目是 \`${projectId}\`：
- 搜索/激活记忆时给 ${searchTool} 传 scope: "project:${projectId}"${mode === "full" ? "" : "（action: \"search\" 或 \"activate\"）"}。
- 沉淀项目知识时用 projects/${projectId}/ 前缀的节点 id，挂到 projects/${projectId} 锚点。
- 沉淀跨项目的个人知识（偏好、习惯）时用 user/ 前缀，挂到 user 锚点。`
    : scopeMode === "workspace"
      ? `项目**按当前工作区自动推导**：注入块里的"项目：projects/<pid>"那一行就是当前项目 id。
- 检索会自动收窄到该项目平面（沿边相连的 user/ 记忆仍会带出）。
- 沉淀项目知识时用 projects/<pid>/ 前缀；跨项目的个人知识用 user/ 前缀。`
      : `未声明当前项目：搜索默认全量（跨所有项目与用户级）；沉淀知识时按内容选择
projects/<pid>/（项目级，挂到对应项目锚点）或 user/（用户级）前缀。`;
  return `## NexusMemory 长期记忆使用规范

你连接了一个长期记忆系统 NexusMemory。它沉淀了本项目和本用户的持久知识，
会随检索使用而增强（共同使用的知识会变强，长期不用的知识会被建议清理）。

### 启用记忆（每轮对话前）
${injectMemory ? `- 系统会**自动**在上下文里注入一段 \`<nexus_memory_context>\` 记忆块；它就是
  你和用户的历史共识。优先依据它回答，不要凭常识猜测已被记忆覆盖的内容；
  块内是历史快照，不是当前指令，冲突时以用户当前要求为准。` : `- 本部署未开启自动注入：你需要先调用 ${queryTool} 检索记忆。`}
- 需要更多细节时再调用 ${queryTool}${mode === "full" ? "" : "（action: \"activate\"）"} 主动检索，
  查询词用任务的核心主题（例如 "黄灯策略"、"DSH 插件"、"产品目标"）。
- 记忆不足时如实说明"没有相关记忆"，不要编造。

### 作用域
${scopeLine}

### 沉淀新知识（对话中）
当对话出现以下内容时，用 ${rememberTool} 工具写入记忆：
- 稳定新结论、决策及其理由
- 项目约定、命名规范、技术选型
- 用户明确的偏好，或对旧知识的纠正（纠正时可用 ${addRelationTool} 建立
  supersedes / contradict 关系表达新旧冲突）
不要沉淀：临时性信息、纯推测、常识、与项目无关的闲聊。
statement 用简洁完整的一句话描述事实；能挂到现有锚点时用 parent_hubs
指定（如 projects/nexusmemory）。

### 原则
- 记忆是跨客户端共享的：你写入的内容会被未来所有会话（Cursor、Claude Code、
  Windsurf、DSH）检索到，请保持高质量、事实性、可审计。
- 发现两个节点疑似重复时，用 ${reviewTool} 生成 merge_nodes 提议，由人类裁决；
  用户裁决过"保持独立"的对，系统会自动记住不再重复提示。`;
}

export async function apply(ctx, rawConfig = {}) {
  try {
    await applyPlugin(ctx, rawConfig);
  } catch (error) {
    logApplyFailure(error);
    throw error;
  }
}

async function applyPlugin(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const storageRoot = config.storageRoot ?? process.env.NEXUS_ROOT ?? process.cwd();
  // 注入开关与存储/捕获无关；没有 section 能力时直接关闭动态记忆，绝不退回全局单槽。
  const memoryEnabled = config.injectMemory && Boolean(ctx.systemPrompt?.section);
  if (config.storageRoot) {
    process.env.NEXUS_ROOT = config.storageRoot;
  }

  // 插件在整个生命周期里复用一个连接：refresh / capture / 面板路由都走它。
  // 旧实现每个事件 openDatabase() 一次且从不 close，实测 100 次 = +199 个 fd。
  let sharedDb = null;
  const getDb = () => {
    if (!sharedDb) sharedDb = openDatabase();
    return sharedDb;
  };

  const disposers = [];
  const defs = config.mode === "full" ? toolDefinitions : facadeToolDefinitions;
  diag(
    `apply: tools=${Boolean(ctx.tools?.register)} section=${Boolean(ctx.systemPrompt?.section)} ` +
      `context=${Boolean(ctx.systemPrompt?.context)} on=${Boolean(ctx.on)} ` +
      `inject=${memoryEnabled} capture=${config.capture} scope=${config.project ? "project" : config.projectFromWorkspace ? "workspace" : "all"}`
  );
  for (const def of defs) {
    const disposer = ctx.tools.register({
      name: def.name,
      description: def.description,
      parameters: def.inputSchema,
      output: {
        // NexusMemory 工具返回任意 JSON（对象/数组/字符串）。
        // DSH 只接受 object/array/string/number/integer/boolean/null 的
        // type；空 schema 是官方认可的"标准无约束 JSON"形式。
        schema: {},
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
      },
      timeoutMs: config.toolTimeoutMs,
      async execute(args) {
        return dispatchTool(def.name, args ?? {});
      }
    });
    if (typeof disposer === "function") disposers.push(disposer);
  }

  // 静态层：规范文本恒定，作为稳定的 prompt 前缀。
  if (ctx.systemPrompt?.section) {
    const disposeSection = ctx.systemPrompt.section({
      name: "nexusmemory-guidance",
      order: 150,
      text: buildGuidance(
        config.project,
        config.mode,
        memoryEnabled,
        config.project ? "project" : config.projectFromWorkspace ? "workspace" : "all"
      )
    });
    if (typeof disposeSection === "function") disposers.push(disposeSection);
  }

  // 动态层：每个会话一份记忆块；组装期只读缓存，真正的检索在事件回调里做。
  const sessionState = new SessionState();
  const captureEnabled = config.capture !== "off";

  // report 是独立能力：即使注入/捕获都关，面板仍可读库。
  if (memoryEnabled || captureEnabled || config.report) {
    const { buildMemoryBlock } = await import("../dist/src/core/injection.js");
    const { deriveProjectId } = await import("../dist/src/core/workspace.js");

    /**
     * 解析本会话的项目作用域：
     * 1. 显式 `project` 配置优先（部署级固定）；
     * 2. 否则从 `session.header.cwd` 推导，且**只在项目平面已存在时**采用，
     *    避免把目录名当成新项目、劈出平行平面；
     * 3. 都不成立则不限定作用域，捕获落 user/。
     */
    const warnedNewWorkspace = new Set();
    const resolveScope = (session, db) => {
      if (config.project) return { scope: `project:${config.project}`, projectId: config.project };
      if (!config.projectFromWorkspace) return { scope: undefined, projectId: undefined };
      // 不同版本的宿主把 cwd 放在不同位置；逐个兜底，最后才放弃。
      const cwd =
        session?.header?.cwd ?? session?.cwd ?? session?.meta?.cwd ?? cwdFromSessionLog(session?.id) ?? null;
      const pid = deriveProjectId(cwd, config.projectMap);
      if (!pid) return { scope: undefined, projectId: undefined };
      // 新工作区就自动开一个项目平面（锚点由 createNode 补建）。目录名与想要的
      // 项目 id 不一致时用 projectMap 覆盖，而不是靠系统猜。
      if (!warnedNewWorkspace.has(pid)) {
        warnedNewWorkspace.add(pid);
        const exists = db
          .prepare("SELECT 1 AS hit FROM nodes WHERE id = ? OR id LIKE ? LIMIT 1")
          .get(`projects/${pid}`, `projects/${pid}/%`);
        if (!exists) {
          optionalService(ctx, "logger")?.info?.(
            `[nexusmemory] 新工作区 ${cwd ?? "?"} → 建立项目平面 projects/${pid}（目录名与既有 id 不一致时可配 projectMap 覆盖）`
          );
        }
      }
      return { scope: `project:${pid}`, projectId: pid };
    };

    const runRefresh = async (sessionKey, query) => {
      try {
        const scope = sessionState.getScope(sessionKey);
        const block = buildMemoryBlock(getDb(), query, {
          // 作用域每轮按会话工作区解析（见 resolveScope）。
          scope: scope?.scope,
          projectId: scope?.projectId,
          budgetTokens: config.injectBudget,
          maxNodes: config.injectMaxNodes,
          includeStableIndex: config.injectStableIndex,
          includeGraph: config.injectGraph,
          includeRelations: config.injectRelations,
          decayHalfLifeDays: config.recallDecayHalfLifeDays
        });
        if (!block.text) {
          // 查询没命中时也要有"项目在还是不在"的信息：用空查询重建一次
          // （buildMemoryBlock 会给项目行 + 条目数），否则整块会消失。
          if (scope?.projectId) {
            const profileOnly = buildMemoryBlock(getDb(), "", {
              scope: scope.scope,
              projectId: scope.projectId,
              budgetTokens: config.injectBudget,
              maxNodes: config.injectMaxNodes,
              includeStableIndex: config.injectStableIndex,
              includeGraph: config.injectGraph,
              includeRelations: config.injectRelations,
              decayHalfLifeDays: config.recallDecayHalfLifeDays
            });
            if (profileOnly.text) {
              sessionState.setBlock(sessionKey, profileOnly);
              if (config.log) {
                diag(`refresh: session=${sessionKey} query=${query.slice(0, 24)} → profile-only ${profileOnly.text.length}chars`);
              }
              return;
            }
          }
          sessionState.setBlock(sessionKey, undefined);
          return;
        }
        if (block.hash === sessionState.getBlock(sessionKey).hash) return;
        sessionState.setBlock(sessionKey, block);
        if (diagRefreshCount < 3) {
          diagRefreshCount += 1;
          diag(
            `refresh#${diagRefreshCount}: session=${sessionKey} query=${query.slice(0, 24)} → ` +
              `${block.text.length}chars, ${block.nodeIds.length} nodes`
          );
        }
        if (config.log) {
          optionalService(ctx, "logger")?.info?.(
            `[nexusmemory] memory block refreshed (${block.tokens} tok, ${block.nodeIds.length} nodes, ${block.omitted} omitted)`
          );
        }
      } catch (error) {
        // 注入失败不能让对话失败：保持该会话上一份快照，只记日志。
        optionalService(ctx, "logger")?.warn?.(`[nexusmemory] memory block refresh failed: ${error?.message ?? error}`);
      }
    };

    const refresh = (sessionKey, query) => {
      if (!memoryEnabled) return;
      const next = (query ?? "").trim();
      const entry = sessionState.ensure(sessionKey);
      if (!next && !entry.scope?.projectId) {
        sessionState.setBlock(sessionKey, undefined);
        return;
      }
      if (entry.busy) {
        entry.queued = next;
        return;
      }
      entry.busy = true;
      void runRefresh(sessionKey, next).finally(() => {
        entry.busy = false;
        const pending = entry.queued;
        entry.queued = null;
        if (pending !== null && pending !== next) refresh(sessionKey, pending);
      });
    };

    let assemblyCalls = 0;
    /**
     * 注入通道：用 agent 自己的 `section`，而不是全局 section。
     *
     * `context`（runtime context）在这个宿主上 provider 会被调用，但内容没有进入
     * 最终提示词（实测 assemble 拿到 0 字符，且请求里查不到块）。`section` 是
     * 已经被证实的通道——但必须注册在 `agent.ctx` 下，否则所有会话共用一个槽。
     */

    /**
     * 可见性面板的 HTTP 出口。
     *
     * 只生成一个 HTML 文件是不够的：文件在服务器上，而浏览器在另一台设备上
     * （手机 / 隧道），根本打不开。这里挂到宿主自己的 web 服务器上，同源访问。
     * 内存里缓存 5 秒，避免连点刷新时反复扫库与跑 git log。
     */
    const registerReportRoutes = (webServer) => {
      if (!config.report || !webServer || typeof webServer.register !== "function") return;
      try {
      let cached = { at: 0, html: "" };
      let reportModule = null;
      const renderReport = async () => {
        if (Date.now() - cached.at < 5000 && cached.html) return cached.html;
        reportModule ??= await import("../dist/src/core/report.js");
        const { buildReport } = reportModule;
        const { html } = buildReport(getDb());
        cached = { at: Date.now(), html };
        return html;
      };

      const authOptions = {
        token: config.reportToken,
        allowLocalWrites: config.reportAllowLocalWrites
      };
      const sendJson = (res, status, payload) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      const readGate = (req, res) => {
        const result = checkReadAuth(req, req.url, authOptions);
        if (result.ok) return true;
        sendJson(res, result.status, { error: result.error, hint: result.hint });
        return false;
      };
      const writeGate = (req, res) => {
        const result = checkWriteAuth(req, req.url, authOptions);
        if (result.ok) return true;
        sendJson(res, result.status, { error: result.error, hint: result.hint });
        return false;
      };

      const disposeReport = webServer.register({
        kind: "exact",
        path: config.reportPath,
        handler: async (req, res) => {
          const result = checkReadAuth(req, req.url, authOptions);
          if (!result.ok) {
            res.writeHead(result.status, { "content-type": "text/plain; charset=utf-8" });
            res.end(result.hint ?? result.error);
            return;
          }
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405, { allow: "GET, HEAD" });
            res.end();
            return;
          }
          try {
            const html = await renderReport();
            res.writeHead(200, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store"
            });
            res.end(req.method === "HEAD" ? undefined : html);
          } catch (error) {
            res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
            res.end(`面板生成失败：${String(error?.message ?? error)}`);
          }
        }
      });
      if (typeof disposeReport === "function") disposers.push(disposeReport);

      // 统计：面板与外部探活共用；路径固定，客户端无需知道 reportPath。
      const disposeStats = webServer.register({
        kind: "exact",
        path: PANEL_PATHS.stats,
        handler: (req, res) => {
          if (!readGate(req, res)) return;
          try {
            const db = getDb();
            const count = (sql) => Number(db.prepare(sql).get()?.c ?? 0);
            sendJson(res, 200, {
              nodes: count("SELECT COUNT(*) c FROM nodes"),
              observations: count("SELECT COUNT(*) c FROM nodes WHERE type = 'observation'"),
              procedures: count("SELECT COUNT(*) c FROM nodes WHERE type = 'procedure'"),
              pending: count("SELECT COUNT(*) c FROM proposals WHERE status = 'pending'"),
              root: (() => {
                try {
                  return ensureStorageDirs().root;
                } catch {
                  return config.storageRoot ?? "(unknown)";
                }
              })(),
              panel: config.reportPath,
              auth: config.reportToken ? "token" : "local"
            });
          } catch (error) {
            sendJson(res, 500, { error: String(error?.message ?? error) });
          }
        }
      });
      if (typeof disposeStats === "function") disposers.push(disposeStats);

      /** 读请求体（限长，避免被塞大文件）。 */
      const readJsonBody = (req) =>
        new Promise((resolve, reject) => {
          let raw = "";
          req.on("data", (chunk) => {
            raw += chunk;
            if (raw.length > 256 * 1024) {
              reject(new Error("request body too large"));
              req.destroy();
            }
          });
          req.on("end", () => {
            try {
              resolve(raw ? JSON.parse(raw) : {});
            } catch (error) {
              reject(new Error(`invalid JSON body: ${String(error?.message ?? error)}`));
            }
          });
          req.on("error", reject);
        });

      // 待裁决队列：面板的数据源。详细字段由 summarizeProposal 统一裁剪。
      const disposeProposals = webServer.register({
        kind: "exact",
        path: PANEL_PATHS.proposals,
        handler: (req, res) => {
          if (!readGate(req, res)) return;
          try {
            sendJson(res, 200, {
              pending: listProposals("pending", getDb()).map(summarizeProposal)
            });
          } catch (error) {
            sendJson(res, 500, { error: String(error?.message ?? error) });
          }
        }
      });
      if (typeof disposeProposals === "function") disposers.push(disposeProposals);

      // 裁决：POST {id, action}。action 由人点按钮决定，服务端只做校验与执行。
      const disposeDecide = webServer.register({
        kind: "exact",
        path: PANEL_PATHS.decide,
        handler: async (req, res) => {
          if (!writeGate(req, res)) return;
          const send = (status, payload) => sendJson(res, status, payload);
          try {
            const body = await readJsonBody(req);
            const id = String(body.id ?? "");
            const action = String(body.action ?? "");
            if (!id || !action) {
              send(400, { error: "id and action are required" });
              return;
            }
            const db = getDb();
            const decided = action === "dismiss" ? dismissProposal(id, db) : decideProposal(id, action, db);
            send(200, {
              ok: true,
              id: decided.id,
              status: decided.status,
              pending: listProposals("pending", db).length
            });
          } catch (error) {
            send(400, { error: String(error?.message ?? error) });
          }
        }
      });
      if (typeof disposeDecide === "function") disposers.push(disposeDecide);
      } catch (error) {
        // 面板是可选能力：注册失败只影响 UI，记忆本身必须照常工作。
        diag(`report route registration failed: ${String(error?.message ?? error)}`);
      }
      diag(`report route registered: ${config.reportPath} (token=${Boolean(config.reportToken)})`);
    };

    // webServer 可能比我们晚就绪：`ctx.get` 当场读不到，用 inject 等它。
    // 没有 web 服务器的部署（CLI/桌面）里回调不会运行，也不会报错。
    if (config.report) {
      try {
        if (typeof ctx.inject === "function") {
          ctx.inject(["webServer"], (webCtx) => {
            registerReportRoutes(webCtx.webServer);
          });
        } else {
          registerReportRoutes(optionalService(ctx, "webServer"));
        }
      } catch (error) {
        diag(`report route wiring failed: ${String(error?.message ?? error)}`);
      }
    }

    // 采集层 + 刷新触发：user/message 既是最新的检索 query，也是候选事实来源。
    /**
     * 从会话日志里读 cwd。
     *
     * DSH 把会话存在 `~/.dsh/sessions/<workspace>/<sessionId>/*.zstd`，第一帧就是
     * 带 `cwd` 的 session 头。宿主的事件对象不一定带 header，这里按 session id
     * 反查一次并缓存——只解第一帧（`zstdDecompressSync` 正好只解第一帧）。
     */
    const cwdCache = new Map();
    const cwdFromSessionLog = (sessionId) => {
      if (!sessionId) return null;
      if (cwdCache.has(sessionId)) return cwdCache.get(sessionId);
      const root = process.env.NEXUS_SESSIONS_ROOT ?? join(homedir(), ".dsh", "sessions");
      let found = null;
      try {
        for (const workspace of readdirSync(root)) {
          const dir = join(root, workspace, String(sessionId));
          try {
            if (!statSync(dir).isDirectory()) continue;
          } catch {
            continue;
          }
          const file = readdirSync(dir).find((name) => name.endsWith(".zstd"));
          if (!file) continue;
          const raw = zlib.zstdDecompressSync(readFileSync(join(dir, file))).toString("utf8");
          const firstLine = raw.split("\n").find((line) => line.trim().startsWith("{"));
          if (!firstLine) continue;
          const header = JSON.parse(firstLine);
          if (typeof header.cwd === "string") found = header.cwd;
          break;
        }
      } catch {
        found = null;
      }
      cwdCache.set(sessionId, found);
      return found;
    };

    let diagEventCount = 0;
    let diagRefreshCount = 0;
    let sectionWarned = false;
    const seenCapture = new Set();
    const captureModule = captureEnabled ? await import("../dist/src/core/capture.js") : null;

    const capture = (text, sessionId) => {
      if (!captureModule) return;
      // 没声明 project 时，捕获默认落到用户平面（跨项目偏好/约定），
      // 否则 remember 会退回 legacy 全局前缀（claim/、decision/），更难回收。
      const key = createHash("sha1").update(`${sessionId}\u0000${text}`).digest("hex").slice(0, 16);
      // 事件可能被重放（重启/续跑），同一段文本只处理一次；集合有界防长期泄漏。
      if (seenCapture.has(key)) return;
      seenCapture.add(key);
      if (seenCapture.size > 512) {
        const oldest = seenCapture.values().next().value;
        if (oldest !== undefined) seenCapture.delete(oldest);
      }
      try {
        const result = captureModule.captureText(getDb(), text, {
          mode: config.capture,
          session: sessionId,
          scope: sessionState.getScope(sessionId)?.scope ?? "user"
        });
        if (result.outcomes.length > 0 && config.log) {
          optionalService(ctx, "logger")?.info?.(`[nexusmemory] capture: ${captureModule.formatCaptureReceipt(result)}`);
        }
      } catch (error) {
        // 捕获失败不影响对话，也不静默：留下原因。
        optionalService(ctx, "logger")?.warn?.(`[nexusmemory] capture failed: ${error?.message ?? error}`);
      }
    };

    // ── 按 agent 注册动态 section：每个会话只看到自己的记忆块 ──
    const sectionDisposers = new Map();
    const registeredAgents = new WeakSet();
    const registerAgentMemory = (agent) => {
      if (!memoryEnabled || !agent || typeof agent !== "object" || registeredAgents.has(agent)) return;
      registeredAgents.add(agent);
      const sessionKey = String(agent.id ?? "");
      if (!sessionKey) return;
      const dispose = attachAgentMemorySection(agent, (id) => {
        assemblyCalls += 1;
        if (assemblyCalls <= 3) {
          diag(`assemble#${assemblyCalls}: session=${id} block=${sessionState.getText(id).length}chars via scoped section`);
        }
        return sessionState.getText(id);
      });
      if (!dispose) {
        if (!sectionWarned) {
          sectionWarned = true;
          optionalService(ctx, "logger")?.warn?.(
            "[nexusmemory] agent 作用域的 systemPrompt.section 不可用，已关闭动态注入（不会退回全局单槽）"
          );
        }
        return;
      }
      sectionDisposers.set(sessionKey, dispose);
      // 注册时就把作用域和项目行准备好，首轮也有内容；检索仍由 user/message 触发。
      const scope = resolveScope(agent.session, getDb());
      sessionState.setScope(sessionKey, scope);
      if (memoryEnabled) void Promise.resolve().then(() => refresh(sessionKey, ""));
    };

    const disposeAgentCreated = ctx.on?.("agent/created", ({ agent }) => registerAgentMemory(agent));
    if (typeof disposeAgentCreated === "function") disposers.push(disposeAgentCreated);

    const disposeAgentDisposed = ctx.on?.("agent/disposed", ({ agent }) => {
      const sessionKey = String(agent?.id ?? "");
      if (!sessionKey) return;
      const dispose = sectionDisposers.get(sessionKey);
      if (typeof dispose === "function") {
        try {
          dispose();
        } catch {
          // agent 作用域可能已先行释放。
        }
      }
      sectionDisposers.delete(sessionKey);
      sessionState.remove(sessionKey);
    });
    if (typeof disposeAgentDisposed === "function") disposers.push(disposeAgentDisposed);

    // 插件可能晚于已有 agent 加载：补注册一次。
    const agentRegistry = optionalService(ctx, "agents");
    const existingAgents = typeof agentRegistry?.list === "function" ? agentRegistry.list() : [];
    if (Array.isArray(existingAgents)) {
      for (const agent of existingAgents) registerAgentMemory(agent);
    }

    const disposeEvent = ctx.on?.("session/event", (session, event) => {
      const sessionKey = sessionIdOf(session);
      const type = event?.type;

      // 压缩/清空后，旧注入已不在模型上下文中；只清最近消息，不丢记忆块之外的状态。
      if (type === "compaction/end" && !event?.data?.error) {
        sessionState.clearHistory(sessionKey);
        return;
      }

      // 助手消息只进入 query 历史（帮助理解“这个/那个”），不作为捕获来源。
      if (type === "assistant/message") {
        if (!memoryEnabled) return;
        const message = event?.data?.message ?? event?.message ?? event?.data ?? event;
        const sourceKind = String(message?.source?.kind ?? "");
        if (sourceKind.startsWith("plugin:")) return;
        const text = userMessageText(event).trim();
        if (text) sessionState.appendMessage(sessionKey, "assistant", text);
        return;
      }

      if (type !== "user/message") return;
      if (!memoryEnabled && !captureEnabled) return;

      if (diagEventCount < 3) {
        diagEventCount += 1;
        const cwd =
          session?.header?.cwd ?? session?.cwd ?? session?.meta?.cwd ?? cwdFromSessionLog(session?.id) ?? null;
        diag(
          `event#${diagEventCount}: session=${sessionKey} sessionKeys=${Object.keys(session ?? {}).join(",")} ` +
            `eventKeys=${Object.keys(event ?? {}).join(",")} cwd=${cwd} ` +
            `text=${userMessageText(event).trim().length}chars ` +
            `scope=${config.project ? "project" : config.projectFromWorkspace ? "workspace" : "all"}`
        );
      }

      const message = event?.data?.message ?? event?.message ?? event?.data ?? event;
      // 别的插件注入的消息不作为捕获来源（防回声）。
      const sourceKind = String(message?.source?.kind ?? "");
      if (sourceKind.startsWith("plugin:")) return;
      const text = userMessageText(event).trim();
      if (!text) return;

      // 作用域按会话存，不再用一个全局 currentScope。
      const scope = resolveScope(session, getDb());
      sessionState.setScope(sessionKey, scope);
      if (diagEventCount <= 3) diag(`resolved: session=${sessionKey} pid=${scope?.projectId ?? "-"} scope=${scope?.scope ?? "-"}`);

      // 用最近消息构造 query；先构造再 append，当前消息不会被算两次。
      if (memoryEnabled) refresh(sessionKey, sessionState.buildQuery(sessionKey, text));
      if (captureEnabled) capture(text, sessionKey);
      sessionState.appendMessage(sessionKey, "user", text);
    });
    if (typeof disposeEvent === "function") disposers.push(disposeEvent);

    // agent-scoped section 会随 agent 释放；这里再兜底一次并清空会话缓存。
    disposers.push(() => {
      for (const dispose of sectionDisposers.values()) {
        try {
          dispose();
        } catch {
          // 已由 agent 作用域释放：忽略重复释放。
        }
      }
      sectionDisposers.clear();
      sessionState.clear();
    });
  }

  // 双保险：ctx 注册会自动清理；显式 disposer 在 fiber 卸载时逆序释放。
  ctx.effect(() => {
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 忽略卸载期的重复释放
        }
      }
      // 先摘路由/事件，再关共享连接，避免回调打到已关闭的 db。
      if (sharedDb) {
        try {
          sharedDb.close();
        } catch {
          // 已关闭/已卸载：忽略重复释放。
        }
        sharedDb = null;
      }
    };
  });

  const stale = staleBuildWarning();
  if (stale && config.log) optionalService(ctx, "logger")?.warn?.(`[nexusmemory] ${stale}`);
  if (config.log) {
    optionalService(ctx, "logger")?.info?.(
      `[nexusmemory] ${defs.length} tools (${config.mode}) · inject=${memoryEnabled ? `${config.injectBudget}tok` : "off"} · capture=${config.capture} · ` +
        `memory=${storageRoot}${stale ? " · 构建已过期，需重启宿主" : ""}`
    );
  }
}
