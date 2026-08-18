/**
 * NexusMemory × DeepSeek Harness 插件入口
 *
 * 这是一个 Cordis 插件：
 * 1. 把 NexusMemory 的全部 MCP 工具以原生 DSH 工具的形式注册到 ctx.tools
 *    （无 `mcp__` 前缀），复用编译产物 dist/src/server/tools.js，无子进程，
 *    与 MCP 模式共享同一份 storage/。
 * 2. 向 system prompt 注入 NexusMemory 记忆使用规范（PRD §3.3 对话即演进），
 *    让模型在对话中自动"启用已有记忆"（activate_context）与"沉淀新知识"
 *    （remember）——半自动的记忆闭环。
 */
import { dispatchTool, toolDefinitions } from "../dist/src/server/tools.js";
import { facadeToolDefinitions } from "../dist/src/server/facade.js";

export const name = "nexusmemory";
export const inject = ["tools", "systemPrompt"];

/** 注入 system prompt 的指令段（order 100-199 是工具引导约定区间）。
 *  工具名按 mode 动态生成：facade 用 nexus_* 门面名，full 用原生名。 */
function buildGuidance(projectId, mode = "facade") {
  const queryTool = mode === "full" ? "activate_context" : "nexus_query";
  const searchTool = mode === "full" ? "search_nodes" : "nexus_query";
  const rememberTool = mode === "full" ? "remember" : "nexus_remember";
  const addRelationTool = mode === "full" ? "add_relation" : "nexus_write";
  const reviewTool = mode === "full" ? "create_proposal" : "nexus_review";

  const scopeLine = projectId
    ? `当前工作项目是 \`${projectId}\`：
- 搜索/激活记忆时给 ${searchTool} 传 scope: "project:${projectId}"${mode === "full" ? "" : "（action: \"search\" 或 \"activate\"）"}。
- 沉淀项目知识时用 projects/${projectId}/ 前缀的节点 id，挂到 projects/${projectId} 锚点。
- 沉淀跨项目的个人知识（偏好、习惯）时用 user/ 前缀，挂到 user 锚点。`
    : `未声明当前项目：搜索默认全量（跨所有项目与用户级）；沉淀知识时按内容选择
projects/<pid>/（项目级，挂到对应项目锚点）或 user/（用户级）前缀。`;
  return `## NexusMemory 长期记忆使用规范

你连接了一个长期记忆系统 NexusMemory。它沉淀了本项目和本用户的持久知识，
会随检索使用而增强（共同使用的知识会变强，长期不用的知识会被建议清理）。

### 启用记忆（每轮对话前）
- 先调用 ${queryTool} 激活与当前任务/问题相关的记忆，查询词用任务的
  核心主题（例如 "黄灯策略"、"DSH 插件"、"产品目标"）${mode === "full" ? "" : "（action: \"activate\"）"}。
- 激活结果中的节点与关系就是你的记忆背景：优先依据其中的事实回答，
  不要凭常识猜测已被记忆覆盖的内容；记忆不足时如实说明。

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

export function apply(ctx, config = {}) {
  const storageRoot = config.storageRoot ?? process.env.NEXUS_ROOT ?? process.cwd();
  if (config.storageRoot) {
    process.env.NEXUS_ROOT = config.storageRoot;
  }

  const disposers = [];
  // mode: "facade" (default) registers 6 slim tools to keep the context window
  // small; "full" registers all 21.
  const defs = config.mode === "full"
    ? toolDefinitions
    : facadeToolDefinitions;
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
      timeoutMs: config.toolTimeoutMs ?? 60000,
      async execute(args) {
        return dispatchTool(def.name, args ?? {});
      }
    });
    if (typeof disposer === "function") disposers.push(disposer);
  }

  if (ctx.systemPrompt?.section) {
    const disposeSection = ctx.systemPrompt.section({
      name: "nexusmemory-guidance",
      order: 150,
      text: buildGuidance(config.project, config.mode)
    });
    if (typeof disposeSection === "function") disposers.push(disposeSection);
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
    };
  });

  ctx.logger?.info?.(`[nexusmemory] registered ${defs.length} tools (${config.mode === "full" ? "full" : "facade"}) + memory guidance (storage: ${storageRoot})`);
}
