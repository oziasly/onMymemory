/**
 * NexusMemory × DeepSeek Harness 插件入口
 *
 * 这是一个 Cordis 插件：把 NexusMemory 的全部 MCP 工具以原生 DSH 工具的形式
 * 注册到 ctx.tools，供 Harness 内的 agent 直接调用（无 `mcp__` 前缀）。
 *
 * 复用 NexusMemory 的编译产物（dist/src/server/tools.js）而非启动子进程，
 * 因此所有工具与 MCP 模式共享同一套实现与存储。
 */
import { dispatchTool, toolDefinitions } from "../dist/src/server/tools.js";

export const name = "nexusmemory";
export const inject = ["tools"];

export function apply(ctx, config = {}) {
  const storageRoot = config.storageRoot ?? process.env.NEXUS_ROOT ?? process.cwd();
  if (config.storageRoot) {
    process.env.NEXUS_ROOT = config.storageRoot;
  }

  const disposers = [];
  for (const def of toolDefinitions) {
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

  ctx.logger?.info?.(`[nexusmemory] registered ${toolDefinitions.length} tools (storage: ${storageRoot})`);
}
