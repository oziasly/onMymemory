# DSH 插件系统调研报告 —— 面向开发者的插件开发指南

> 调研对象：DeepSeek Harness（DSH）`@deepseek-ai/dsh@0.1.0-rc.6` 的已发布 npm 实现
> checkout 路径：`/Users/oziaslyz/.npm/_npx/1e7f6d9597241db0/`（包本体位于 `node_modules/@deepseek-ai/*`）
> 官方文档：<https://deepseek-harness.github.io/deepseek-harness/develop/basic/>（及 `config`/`tool`/`publish`/`framework/`/`practice/`/`cordis-tutorial/` 兄弟页面）；GitHub 源：<https://github.com/deepseek-ai/deepseek-harness/tree/master/docs/user/develop>
> 调研日期：本次会话；所有行号均来自上述 checkout 中的文件；官方文档核实详见第 0.1 节

---

## 0. 结论速览（TL;DR）

1. **插件系统真实存在且完整**，但它不是一个"用户自己写 JS 的开放插件市场"，而是 **Cordis 插件框架 + Loader 配置树 + 补丁（patch）组合层** 的体系。
2. 插件分两种形态：
   - **普通 Cordis 插件**（最常见）：一个 npm 包，默认导出一个 Cordis 插件（函数/类/`{apply}`），在配置树里用一行 `- id: xxx / name: '<包名>' / config: {...}` 挂载。`@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/dsh-tool-*` 都是这种。
   - **bundle（补丁层包）**：在 `package.json` 里声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，把自己的补丁文件注入 profile 的组合栈。`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-headless` 是仅有的三个官方 bundle。
3. **插件可以扩展什么**：后端（工具 `ctx.tools.register` + `defineTool`、Cordis Service、事件总线、命令参数）、Web GUI（**client-plugin**，`dsh.client` 元数据 + `exports["./client"]` 的浏览器端包）、**MCP**（官方 `dsh-mcp-client` 桥接插件）。
4. **外部工具/服务接入**：两条路 —— (a) 直接用官方 `@deepseek-ai/dsh-mcp-client` 包装任意 stdio / streamable-http MCP server（零代码，改配置即可）；(b) 自己写工具插件调用 `ctx.tools.register()` 暴露自定义 tool 给 agent 调用。注册接口签名见第 6 节。
5. **一个重要架构事实**：在 Web profile 下，多数模型可见的工具行不在 host 组合里，而在 **agent preset**（`agent.cordis.yml`）里。给 Web GUI 加工具时，要把行插进 preset（或 `$DSH_HOME/.agent-presets/` 下自建 preset），而不是只插 host 的 `cordis.patch.yml`。

> 本报告的源码结论已与官方插件开发文档逐条核实（见 0.1 节），核心 API、bundle/profile 机制、MCP 接入方式两者一致。

---

## 0.1 官方文档核实（本次抓取）

**官方文档站**：<https://deepseek-harness.github.io/deepseek-harness/>（VitePress，中文为主），插件开发专区即 **<https://deepseek-harness.github.io/deepseek-harness/develop/basic/>**（"第一个插件"），同目录及兄弟目录页面全部可用（均已实测 HTTP 200）：

| 站点页面（均已验证） | 对应 GitHub 源（master 分支） | 内容 |
|---|---|---|
| `develop/basic/`（第一个插件） | `docs/user/develop/basic/index.zh.md` | 最小插件、三种形态、inject、ctx.effect |
| `develop/basic/config.html` | `.../basic/config.zh.md` | 插件 Config（Schemastery）、配合 HMR |
| `develop/basic/tool.html` | `.../basic/tool.zh.md` | `greet` 工具教程（defineTool） |
| `develop/basic/publish.html` | `.../basic/publish.zh.md` | bundle/profile 两概念、`dsh plugin add`、加载顺序、git 安装 |
| `develop/framework/`（插件与生命周期） | `.../framework/index.zh.md` | Fiber 状态机、自动清理、dispose、HMR |
| `develop/framework/events.html` | `.../framework/events.zh.md` | 事件模式（emit/bail/serial/waterfall）、类型安全事件 |
| `develop/framework/service.html` | `.../framework/service.zh.md` | Service / inject / 可选依赖 / 服务隔离 |
| `develop/practice/`（能力三角色） | `.../practice/index.zh.md` | Service Definition / Provider / Consumer |
| `develop/practice/llm-adapter.html` | `.../practice/llm-adapter.zh.md` | LlmAdapter + StreamChunk 协议 |
| `develop/cordis-tutorial/`（01-first-plugin … 07-into-the-harness） | `docs/cordis-tutorial/*.zh.md` | 底层 Cordis 框架动手教程 |

**仓库里存在但文档站未发布**（需看 GitHub 源）：
- `docs/cookbook/adding-a-tool.zh.md` —— 工具编写参考（execute 约定、策略钩子、UI 卡片、后台任务）
- `docs/cookbook/extension-cookbook.zh.md` —— 扩展形态手册（权限门禁钩子、UI 插件、外部协议驱动、功能→机制映射表；其中 **MCP 行：`每个服务器一个插件：发现工具 → ctx.tools.register()`**）
- `docs/subsystems/extensions.zh.md` —— 动态双半插件子系统（agent 在应用内定义带版本的 Cordis 包并运行 host/浏览器两半）
- `packages/mcp/mcp-client/README.md` —— MCP 桥接插件官方用法（与已发布 rc.6 包内 README **逐字一致**）

**版本提示（如实说明）**：文档站与 GitHub `master` 分支是仓库最新状态，可能领先于已发布的 `0.1.0-rc.6` npm 包。经逐条比对：develop/* 的核心 API（`apply`/`inject`/`defineTool`/`ctx.effect`、bundle/profile、Fiber 生命周期、`--patch` overlay）与 rc.6 源码完全吻合；`dsh-mcp-client` README 逐字一致。`docs/subsystems/extensions.md` 描述的动态插件子系统在 rc.6 发布包中已有部分实现（`dsh-cordis-host-runner`、`dsh-cordis-client-runner`、`dsh-client-ui-cordis`、`dsh-tool-cordis`，对应仓库 `packages/extensions/*`），但不在 base/web 默认组合中挂载，且该页未发布到文档站——引用时注意区分"文档站内容"与"仓库 master 内容"。

### 官方文档 × 源码 互证要点

| 官方文档说法 | 本 checkout 中的源码证据 |
|---|---|
| 插件 = 导出 `apply(ctx)` 的模块（basic/index） | `cordis/lib/types/registry.d.ts:71-81`；`dsh-tool-todo/lib/index.js:195`（`export { Config, apply, inject, name }`） |
| `inject` 等依赖就绪才加载，否则挂起 | `cordis/lib/types/registry.d.ts:99-121`；Fiber `PENDING` 状态（`fiber.d.ts:67-74`） |
| `ctx` 注册自动清理；`ctx.effect()` 管理自定义资源 | `cordis/lib/types/fiber.d.ts:157-159`；`dsh-mcp-client/lib/types/index.d.ts:7-11`（effect-scoped 生命周期） |
| 插件三种形态：函数 / 对象 / 类 | `cordis/lib/types/registry.d.ts:48-81`（`Plugin.Function/Constructor/Object`） |
| bundle = `package.json` 里 `dsh.bundle.patch` | `dsh-base/package.json`；`dsh-app-boot/lib/index.js:539-557`（`loadProfile` 校验） |
| 层顺序：bundles → profile 层 → home 层 → `--patch` | `profile-boot-DG5t9aNs.js:147-154`；`basic/publish.zh.md`「加载顺序」节 |
| patch 整段替换目标行 config（非深合并） | `dsh-app-boot/README.md:43`；`basic/publish.zh.md` 同款说明 |
| MCP：每服务器一个插件，发现工具 → `ctx.tools.register()` | `docs/cookbook/extension-cookbook.zh.md:123`；`dsh-mcp-client/lib/types/tools.d.ts:70`（`syncTools`） |
| 配置变更触发插件热替换（HMR） | `cordis-plugin-hmr/lib/types/index.d.ts:24-86`；`basic/config.zh.md`「配合 HMR」节 |

---

## 1. 插件系统整体架构

### 1.1 三层结构

```
┌────────────────────────────────────────────────────────────────┐
│ dsh CLI（@deepseek-ai/dsh/lib/bin.js）                          │
│   --profile <name>  → runProfile（profile-boot）                │
│   plugin            → runPlugin（pnpm 转发 + reconcile）        │
│   web               → --profile web 的别名                      │
└───────────────┬────────────────────────────────────────────────┘
                ▼
┌────────────────────────────────────────────────────────────────┐
│ Profile（$DSH_HOME/profiles/<name>/）                           │
│   package.json      dsh.profile.bundles 有序 bundle 列表        │
│   cordis.patch.yml  用户自己的补丁层（热重载）                  │
│   pnpm-workspace.yaml  pnpm 安装出树外插件                      │
│   cordis.yml        空根（仅作 include 锚点）                   │
└───────┬────────────────────────────────────────────────────────┘
        ▼  组合（composeProfile，profile-boot-DG5t9aNs.js:166-198）
┌────────────────────────────────────────────────────────────────┐
│ 补丁栈（按序 applyEntryPatches）                                │
│   1. 每个 bundle 的 cordis.patch.yml（按 bundles 顺序）         │
│   2. profile 的 cordis.patch.yml                                │
│   3. $DSH_HOME/cordis.patch.yml（home 层，优先级更高）          │
│   4. --patch 覆盖层、telemetry 开关                             │
└───────┬────────────────────────────────────────────────────────┘
        ▼
┌────────────────────────────────────────────────────────────────┐
│ Cordis Loader（@deepseek-ai/cordis-plugin-loader）              │
│   EntryTree：每行 = 一个插件 Entry（id/name/config/inject…）    │
│   按包名 import → ctx.plugin() → Fiber 生命周期                │
└────────────────────────────────────────────────────────────────┘
```

### 1.2 什么是"插件"

- 运行单元是 **Cordis 插件**：函数 `(ctx, config) => any`、类 `new (ctx, config)`、或 `{ apply(ctx, config) }` 对象（`cordis/lib/types/registry.d.ts:48-81`）。配置经 `Config`（standard-schema）校验，`inject` 声明依赖服务（服务未就绪则挂起等待），effect 注册的清理在 fiber 卸载时逆序执行。
- **bundle**（补丁层）：`package.json` 里 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`（`dsh-app-boot` README:38；`loadProfile` 校验 `dsh-app-boot/lib/index.js:546-557`）。bundle 的 patch 文件是一个顶层 YAML 数组，以 `- insert: [...]` 或 `- id: xxx / config: {...}` 的形式向组合树注入/覆盖行。
- **client-plugin**：Web GUI 的浏览器端插件，`package.json` 声明 `"dsh": { "client": { platform: "web", inject: [...] } }` 并提供 `exports["./client"]`（例：`dsh-client-ui-tool/package.json`）。`dsh-client-modules` 的 Node 半边扫描已启用的 Loader 行，找到 `dsh.client` 包，把 `exports["./client"]` 构建产物哈希进 `window.__DSH_BOOT__`，并通过 `/plugins/<id>/client.js` 提供给浏览器（`dsh-client-modules/README.md:11`）。

### 1.3 注册机制与目录约定

| 项目 | 位置/来源 |
|---|---|
| Harness home | `$DSH_HOME`，默认 `~/.dsh`（`resolveDshHome`） |
| 所有 profile 目录 | `$DSH_HOME/profiles/`（`dsh-app-boot/lib/index.js:309`，`PROFILES_DIR`） |
| 单 profile | `$DSH_HOME/profiles/<name>/`（`resolveProfileDir`，同文件:318） |
| profile manifest | `<profile>/package.json`，`dsh.profile.bundles` 有序列表（`initProfile` 生成，同文件:353-364） |
| 用户补丁层 | `<profile>/cordis.patch.yml`（`PROFILE_PATCH_FILENAME`，同文件:311） |
| home 级补丁层 | `$DSH_HOME/cordis.patch.yml`（`profile-boot-DG5t9aNs.js:94-96`） |
| pnpm 工作区 | `<profile>/pnpm-workspace.yaml`（`nodeLinker: hoisted`，`initProfile` 同文件:367-368） |
| 安装内包回退 | `$DSH_HOME/profiles/node_modules/` —— 把 dsh 安装依赖闭包里的每个包 symlink 进来，使任意 profile 都能裸名解析到 `@deepseek-ai/dsh-*`（`healProfilesModuleFallback`，同文件:409-438） |

- **内置模板**：`web = [dsh-base, dsh-web-app]`、`headless = [dsh-base, dsh-headless]`（`PROFILE_TEMPLATES`，`dsh-app-boot/lib/index.js:323-326`）。其他 profile 名必须先 `dsh plugin --profile <name> add ...` 创建（`loadProfile` 对无模板名直接抛错，同文件:541-544）。
- **bundle 解析顺序**：先 dsh 安装本体，再 profile 目录（`resolveBundleDir`，同文件:518-524）。列出的包若没有 `dsh.bundle` 声明则启动失败（同文件:549）。
- **插件（非 bundle）安装**：`dsh plugin --profile <name> <pnpm 参数...>` 在 profile 目录里跑 `pnpm`，之后按"已安装状态"把声明了 `dsh.bundle` 的依赖 reconcile 进 `dsh.profile.bundles`（`dsh/lib/plugin-9h8shc4d.js:46-78`、:101-127）。没有 `dsh.bundle` 的包（如 `dsh-mcp-client`）会被当作普通依赖装进来，并打一行提示（同文件:57）；随后在 `cordis.patch.yml` 里用行引用它即可。
- **依赖 pnpm**：`dsh plugin` 要求 PATH 上有 `pnpm`，否则退出码 127 并提示安装（`plugin-9h8shc4d.js:114-117`）。git 源插件需在 `pnpm-workspace.yaml` 的 `allowBuilds` 里放行 prepare 脚本（同文件:124）。

### 1.4 生命周期

- Cordis **Fiber** 状态机：`PENDING → LOADING → ACTIVE → FAILED / UNLOADING → DISPOSED`（`cordis/lib/types/fiber.d.ts:67-74`）。
- `inject` 服务未就绪时插件保持 PENDING；所有依赖可用才激活（`registry.d.ts:99-121`）。
- `ctx.effect()` / 插件返回值注册清理，fiber 卸载逆序执行（`fiber.d.ts:41-51`、:157-159）。
- 加载由 **Loader** 驱动：`ctx.loader.create({ name, config })` 动态创建行（`profile-boot-DG5t9aNs.js:258-262` 用它装 timer + hmr）。行级 `refresh()` / `update()` 支持配置热替换。
- **HMR**：`cordis-plugin-hmr` 提供 `ctx.hmr` 服务；profile boot 用 `watchUserPatches` 把 `cordis.patch.yml`（profile + home 两级）注册给 HMR，改动后事务性重组整棵组合树（`dsh-app-boot/lib/index.js:760`；`cordis-plugin-hmr/lib/types/index.d.ts:58`）。失败的刷新保留最后的好树并广播 `hmr/config-update-failed`。

---

## 2. 插件可以扩展什么

### 2.1 后端能力（最重要的扩展面）

1. **自定义工具（tool）** —— 核心。`ctx.tools.register(ToolDefinition)`（`dsh-tools/lib/types/index.d.ts:603`）+ `defineTool(...)`（`schema.d.ts:239`）。签名见第 6 节。
2. **事件总线**：`ctx.on('tools/pre-execute' | 'tools/execute' | 'tools/post-execute' | 'tools/result' | 'tools/change')`（`dsh-tools/lib/types/index.d.ts:24-94`）—— 可做权限、超时、指标、结果改写。
3. **Cordis Service**：`class X extends Service { constructor(ctx){ super(ctx,'name') } }` 或 `ctx.provide(name, impl)`（`cordis/lib/types/service.d.ts`；`context.d.ts:70-99` 的 `extend/isolate/intercept`）。
4. **命令/参数**：`ctx.cmdlineArgs`（不可变快照，由 `dsh-cmdline` 提供）——app 插件自行解析参数与 `--help`（`dsh` README:20-28；`profile-boot-DG5t9aNs.js:250-253`）。
5. **配置补丁层**：任何插件/用户都能用 patch 行 `insert` 新行、`id` 定向覆盖某行 config、`disabled` 禁用行（`cordis-plugin-include/lib/types/index.d.ts:28-39` PatchOptions）。

### 2.2 Web GUI（client-plugin / 浏览器端）

- 浏览器端插件包：`package.json` 声明 `"dsh": { "client": { "platform": "web", "inject": [...] } }` + `exports["./client"]`（`dsh-client-ui-tool/package.json`）。入口 `apply(ctx: ClientContext)`（`dsh-client-ui-tool/lib/types/client/apply.d.ts`）。
- 在 web profile 组合里挂 `- id: xxx / name: '@deepseek-ai/dsh-client-xxx'` 行（`dsh-web-app/cordis.patch.yml:145-274` 的 roster）。
- Node 半边由 `dsh-client-modules` 扫描 `dsh.client` 包并服务 `/plugins/<id>/client.js`；浏览器半边是 `window.__DSH_BOOT__` 模块表（`dsh-client-modules/README.md:5-11`）。
- **注意**：发布包不包含 `apps/web` 外壳源码；"client-plugin 变更无需刷新即热更新，仅当同一 checkout 里 `pnpm run dev:web` 的 watcher 在重写客户端 bundle 时"（`dsh-web-app/lib/index.js:56` 的 web-surface prompt 原文；`dsh-client-hmr/README.md:5`）。其余变更需重建 Web 产物并刷新页面。

### 2.3 MCP

- 官方桥接插件 `@deepseek-ai/dsh-mcp-client`：连一个外部 MCP server（stdio 子进程或 streamable-http），把其工具注册到 `ctx.tools`，模型侧名称为 `mcp__<serverName>__<rawName>`（`dsh-mcp-client/lib/types/index.d.ts:1-14`；`tools.d.ts:45` publicToolName）。详见第 7 节。

### 2.4 Agent preset（agent 平面，Web 场景的关键）

- **preset** = 一个目录，内含 `agent.cordis.yml`（顶层插件行列表）+ 可选 `preset.yml`（显示名）。`dsh-agent-presets` 服务按"每进程挂载一次、会话按作用域链加入"的方式组合（`dsh-agent-presets/README.md:5`）。
- Web profile 里 host 组合把几乎全部模型可见工具行 `disabled`（`dsh-web-app/cordis.patch.yml:293-408`），工具实际由 preset 提供（`dsh/config/agent-presets/standard/agent.cordis.yml` 挂 `dsh-tool-bash`、`dsh-tool-fs`、`dsh-tool-todo`、`dsh-tool-web` 等）。
- 行内如需发布 Service，必须放在带 `isolate` realm 的 group 里（`dsh/config/agent-presets/standard/agent.cordis.yml:106-107` 起；`dsh-agent-presets/README.md:123`）。
- 用户可在 `$DSH_HOME/.agent-presets/` 自建/复制 preset（`dsh-agent-presets/README.md:53-61`）。

---

## 3. 一个最小可运行插件（完整示例）

### 方案 0：官方教程的源码开发闭环（仓库内，最快上手）

官方"第一个插件"教程（`docs/user/develop/basic/index.zh.md`，站点 `develop/basic/`）推荐的开发路径：在**仓库 checkout** 里建临时项目，用 `--patch` overlay 把本地插件挂进 Web UI，不打包、不装 profile。插件就是一个导出 `apply` 的模块：

**`scratch-plugin/src/my-plugin.ts`**

```ts
import type { Context } from '@deepseek-ai/cordis'

export const name = 'hello-plugin'

export function apply(ctx: Context) {
  // 必需的依赖（若有 inject）在 apply 之前已就绪。
  console.log('[hello-plugin] plugin loaded!')
}
```

**`scratch-plugin/cordis.yml`**（覆盖层；`name` 必须是**绝对路径**——patch 只贡献配置，不改变 loader 解析模块路径所用的 profile 目录）

```yaml
- insert:
    - id: hello
      name: '/absolute/path/to/deepseek-harness/scratch-plugin/src/my-plugin.ts'
```

启动并验证：

```sh
pnpm dsh web --patch ./scratch-plugin/cordis.yml
# 打开 http://127.0.0.1:3080 —— 终端会打印 [hello-plugin] plugin loaded!
```

官方工具的完整形态（`basic/tool.zh.md`）与本报告方案 A 完全一致：`name` + `inject: ['tools']` + `apply` 里 `ctx.tools.register(defineTool({...}))`。配置文件（`basic/config.zh.md`）用 Schemastery 导出 `Config`，改 `cordis.yml` 的 `config` 即触发 HMR 热替换。

### 方案 A：工具插件（打包成 npm 包，最常用）

给 profile 增加一个自定义 tool（例如返回当前时间）。参考官方 `dsh-tool-todo` 的结构（`dsh-tool-todo/lib/index.js:11-12,20,78-195`）。

**`my-time-tool/package.json`**

```json
{
  "name": "my-time-tool",
  "version": "0.1.0",
  "type": "module",
  "main": "lib/index.js",
  "types": "lib/types/index.d.ts",
  "exports": {
    ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" },
    "./package.json": "./package.json"
  },
  "peerDependencies": {
    "@deepseek-ai/dsh-tools": "^0.1.0-rc.6",
    "@deepseek-ai/cordis": "^4.0.1"
  }
}
```

**`my-time-tool/lib/index.js`**（Cordis 插件：named exports 保留 loader 注入元数据）

```js
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "my-time-tool";
export const inject = ["tools"];          // 等 ctx.tools 就绪才激活

export function apply(ctx) {
  // 注册即返回卸载 disposer；fiber 卸载/HMR 时会自动注销
  ctx.tools.register(defineTool({
    name: "get_utc_time",
    description: "返回当前 UTC 时间（ISO 8601 字符串）。",
    parameters: {},
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: value }]
    },
    async execute() {
      return new Date().toISOString();
    }
  }));
}
```

**挂载（两选一）**

- 直接进 profile 用户补丁层 `$DSH_HOME/profiles/<name>/cordis.patch.yml`（热重载生效）：
  ```yaml
  - insert:
      - id: my-time-tool
        name: 'my-time-tool'
  ```
- 或做成 **bundle**（希望别人 `dsh plugin --profile x add my-time-tool` 后自动成为补丁层）：package.json 增加
  ```json
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
  ```
  并把上面的 insert 写进包内 `cordis.patch.yml`。之后 `dsh plugin --profile web add my-time-tool`（本地路径需 `add .` 或 `file:`/`link:` 相对路径，见 `plugin-9h8shc4d.js:90-94`）。

> Web 场景注意：host 层的 `tools` 注册是进程级全局可见（preset 之外的 `ctx.tools.register` 仍会进全局层），但 Web 组合把很多行 disable 了；如果你想让工具进入**模型可见**的每个会话，更稳妥的做法是把它挂进 agent preset（见 2.4）或 `$DSH_HOME/.agent-presets/<id>/agent.cordis.yml`。TUI/headless profile 直接插 host 层即可。

### 方案 B：官方开箱即用的"外部服务"插件

见第 7 节的 `dsh-mcp-client` —— 不需要写任何代码。

---

## 4. 安装 / 启用 / 验证

```bash
# 0) 前置：需要 pnpm（dsh plugin 依赖，plugin-9h8shc4d.js:114-117）；Node 22+
pnpm --version

# 1) 把插件装进某个 profile（没有的 profile 名会被初始化，bundles 默认 [dsh-base]）
dsh plugin --profile web add my-time-tool          # npm 包名 / git 源 / file: 路径
dsh plugin --profile web remove my-time-tool       # 卸载

# 2) 启用：编辑 $DSH_HOME/profiles/web/cordis.patch.yml 插入行（见上）；保存即 HMR

# 3) 查看组合结果（不启动）
dsh web --dump-config          # 含用户层 + --patch 覆盖层
dsh web --dump-default-config  # 仅 bundle 层（恢复诊断用；不会解析 cordis.patch.yml）
```

验证途径：

1. `dsh web --dump-config` 输出里能看到你 insert 的行（patch 是按 `applyEntryPatches` 离线的，与启动结果一致，`dump-config-D-jtgwY3.js:23-49`）；官方 publish 教程也用它验证 bundle 层（`dsh --profile demo --dump-config` 应显示 `# == dsh-hello-plugin` 层）。
2. 启动 GUI 后，直接让 agent 调用该工具名；或看 `/plugins/<id>/client.js`（client 插件）是否被 `/plugins` 服务。
3. 插件启动失败会以标红行 + `exit(1)` 的形式出现（fail-loud，`dsh-app-boot/lib/index.js` 的 `installFailLoud`）。
4. 行级 `disabled`、注入等待、启动错误会体现在 Loader 状态投影（Web 的 plugin inventory 页）。

**仓库内源码开发（与官方教程一致）**：在 deepseek-harness 仓库 checkout 里用 `pnpm dsh web --patch ./scratch-plugin/cordis.yml` 直接跑 TS 源码入口（`basic/index.zh.md`）；无需 pnpm 也可以，但 `dsh plugin` 的安装命令仍依赖 pnpm。git 安装的插件需要 `prepare` 脚本预构建，并在 profile 的 `pnpm-workspace.yaml` 里加 `allowBuilds` 授权（`basic/publish.zh.md`「从 GitHub 安装」节；`plugin-9h8shc4d.js:124`）。

**本机环境事实（调研时实测）**：`dsh` 0.1.0-rc.6 位于 npx checkout 的 `node_modules/.bin/dsh`；`DSH_HOME=/Users/oziaslyz/.dsh`，`profiles/web` 已初始化（bundles = `["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]`，`cordis.patch.yml` 为 `[]`）；node v22.23.2；**pnpm 未安装**（`dsh plugin` 目前在本机不可用，需先装 pnpm）。

---

## 5. 开发与调试

### 5.1 HMR 三条链

| 链 | 触发 | 条件 |
|---|---|---|
| **配置热重载**（`cordis-plugin-hmr` + `watchUserPatches`） | 修改 profile/home 的 `cordis.patch.yml` | 常开；事务性重组，失败保留旧树并广播 `hmr/config-update-failed` |
| **服务端插件代码** | 官方框架文档描述：加载 hmr 插件后，改插件源文件会卸载旧插件 → 重载新代码 → 执行新 `apply`（`docs/user/develop/framework/index.zh.md`「HMR」节） | 源码启动（`pnpm dsh`）开发闭环下有效；已发布二进制稳妥做法是重启 `dsh` |
| **client-plugin（浏览器端）热更新** | `dsh-client-hmr` 轮询 `/plugins/events` SSE 的 `rebuilt` 帧 | 仅当同一 checkout 里 `pnpm run dev:web` 的 tsdown watch 在重写 client bundle 时（`dsh-client-hmr/README.md:5`）；否则 idle |

client-plugin 热更新是**整行替换**（invalidate → prefetch → 卸旧 fiber → refresh 重挂），React 组件内 state 会丢（`dsh-client-hmr/README.md:19`）。

### 5.2 构建

- 发布包内的客户端产物由 **tsdown** 构建：官方 client 包的 scripts 为 `"bundle": "tsdown"`、`"watch": "tsdown --watch"`（`dsh-client-ui-tool/package.json`）。
- 仓库内完整构建：`pnpm run build`（`dsh` README:47）；源码直跑用 `pnpm dsh <args>`（仓库根的 TypeScript 入口）。
- **Web 外壳（apps/web）不在发布包里**：本 checkout 只有已构建产物；改外壳/普通包需要从 deepseek-harness 仓库重建相关 Web 产物后刷新现有 URL（`dsh-web-app/lib/index.js:56`）。

### 5.3 本地验证流程（建议）

1. `dsh web --dump-config > composed.yml` 确认组合行。
2. 起 GUI，看启动日志是否 fail-loud。
3. 用一个会触发你插件的 prompt 实测；工具调用走 `tools/*` 事件与 session 日志，可用 `dsh --profile headless "..."` 无头验证工具（headless 也挂 `dsh-base`，工具插件同样适用）。
4. 改 `cordis.patch.yml` 验证配置 HMR；改 client 插件需 `pnpm run dev:web`（在完整仓库 checkout 里）观察 `rebuilt` 帧。

---

## 6. 外部工具/服务接入：注册接口签名

### 6.1 `ctx.tools.register`

```ts
// dsh-tools/lib/types/index.d.ts:106-172, 603
interface ToolDefinition extends ToolSchema {   // ToolSchema = {name, description, parameters}
  readonly output: ToolOutputDefinition;        // { schema, render(args, value): ContentBlock[], presentationMeta? }
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>;  // 返回 output.schema 声明的规范 JSON 值
  finalizeContent?(exec, result): ContentBlock[] | undefined;
  timeoutMs?: number;                            // 协作式超时预算（模型不可见）
  isConcurrencySafe?(args): boolean;             // 允许并行调度
  presentCall?(args): ToolCallView | undefined;  // UI 待执行态
  presentResult?(args, result): ToolResultView | undefined; // UI 完成态
}
class ToolRuntime extends Service {
  register(definition: ToolDefinition): () => void;   // 返回精确卸载 disposer
  restrict(filter: ToolRestriction): () => void;
  guard(guard: ToolGuard): () => void;
  execute(exec: ToolExecutionInput): Promise<ToolExecutionResult>;
  schemas(scope?): ToolSchema[];
}
```

### 6.2 `defineTool`（类型安全的便捷入口）

```ts
// dsh-tools/lib/types/schema.d.ts:178-239
defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(options: {
  name: string;
  description: string;
  parameters: S;                       // per-property schema，implicit open object root
  output: { schema: O; render(args: InferArgs<S>, value: InferValue<O>): ContentBlock[]; presentationMeta? };
  timeoutMs?: number;
  isConcurrencySafe?(args): boolean;
  execute(args: InferArgs<S>, exec: ToolRunContext): Promise<InferValue<O>>;
  finalizeContent?(...): ContentBlock[] | undefined;
  presentCall?/presentResult?;
}): ToolDefinition;
```

### 6.3 事件钩子（`tools/*`，`dsh-tools/lib/types/index.d.ts:24-94`）

- `tools/pre-execute(exec, next)`：允许/拒绝/询问（权限）
- `tools/execute(exec, next)`：around-dispatch（超时/重试/指标）
- `tools/post-execute(exec, result, next)`：接受/替换/阻断结果
- `tools/result(exec, result)`：只读观察最终结果
- `tools/change()`：工具集合变化（模型侧工具列表需重取）

### 6.4 服务（Service）与依赖

插件可用 `ctx.inject([...])` / `inject: [...]` 声明依赖，等 `tools`、`session`、`agent`、`systemPrompt`、`approval` 等服务就绪再激活（`cordis/lib/types/registry.d.ts:99-121`）。

---

## 7. 包装一个外部 Node.js MCP 服务（如 stdio MCP server）

### 7.1 零代码方案（官方推荐）：`@deepseek-ai/dsh-mcp-client`

已发布的官方桥接插件（`dsh-mcp-client/lib/types/index.d.ts:1-14`）：

- 每个实例连一个 MCP server；支持 **stdio 子进程**（`command`/`args`/`env`/`cwd`，env 会先清洗再合并）与 **streamable-http**（`url`/`headers`）。
- 连接后 `listTools()` 并逐个 `ctx.tools.register()`，模型可见名为 `mcp__<serverName>__<rawName>`（`tools.d.ts:45`；命名规范化到 64 字符 `[A-Za-z0-9_-]`，必要时追加 12 位哈希）。
- 断线自动重连（指数退避 `reconnect.*`），`notifications/tools/list_changed` 触发工具列表重同步（`README.md:62-71`）；HMR 修改行时 disconnect + reconnect，`serverName` 不变则工具名不变（`README.md:32`）。
- 生命周期 effect-scoped：dispose 断开连接、注销全部工具、释放命名空间（`index.d.ts:7-11`）。

**启用示例**（官方 README，`dsh-mcp-client/README.md:9-30`），把下面内容 insert 进 `$DSH_HOME/profiles/web/cordis.patch.yml`（或任意 profile 的用户层）：

```yaml
- insert:
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: github
        transport: stdio
        command: npx
        args: ['-y', '@modelcontextprotocol/server-github']
        env:
          GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN

    - id: mcp-my-node-service
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: mynode
        transport: stdio
        command: node
        args: ['/abs/path/to/my-mcp-server.mjs']   # 你自己的 stdio MCP server 入口
        cwd: /abs/path/to/project
        toolCallTimeoutMs: 60000
```

先 `dsh plugin --profile web add @deepseek-ai/dsh-mcp-client`（装进 profile 依赖；它会提示"无 dsh.bundle，作为普通依赖安装"，这是预期行为，`plugin-9h8shc4d.js:57`），保存配置后由 HMR 生效或重启。模型即可调用 `mcp__mynode__<tool名>`。

**官方文档确认**：`docs/cookbook/extension-cookbook.zh.md:123` 的功能→机制映射表明确写着 **「MCP | 每个服务器一个插件：发现工具 → `ctx.tools.register()`」**；同页 :9 说明 **`ctx.tools.register()` 直接接受原始 JSON Schema `ToolDefinition`（MCP 来源的工具就是这样到达的）**，`defineTool` 只是第一方工具的类型化辅助函数。`packages/mcp/mcp-client/README.md`（GitHub master）与已发布 rc.6 包内 README 逐字一致，无版本漂移。

证据：`dsh-mcp-client/lib/types/index.d.ts:25-48`（StdioConfig：`transport:'stdio'`、`serverName`、`command`、`args`、`env`、`cwd`、`toolCallTimeoutMs`、`failOnStartupError`、`reconnect?`）；`transport.d.ts:16`（`createTransport(config): Transport`，stdio 用 `@modelcontextprotocol/sdk` 的 `StdioClientTransport` 式实现）；`tools.d.ts:70`（`syncTools(client, ctx, opts, previous): Promise<ToolDisposers>`）；`connection.d.ts:74`（`startConnection`，断线监督 + 退避重连）。

### 7.2 自研桥接插件（把 MCP server 做成自己的 tool 面）

如果你需要定制（改名、合并工具、加策略），就写一个工具插件，内部用 `@modelcontextprotocol/sdk` 的 `Client`：

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'my-mcp-bridge';
export const inject = ['tools'];

export function apply(ctx, config) {
  const transport = new StdioClientTransport({
    command: config.command, args: config.args, env: config.env, cwd: config.cwd,
  });
  const client = new Client({ name: 'my-bridge', version: '0.1.0' });
  let disposers = [];

  ctx.effect(async () => {                       // fiber 卸载时自动断开 + 注销
    await client.connect(transport);
    const { tools } = await client.listTools();
    disposers = tools.map((t) => ctx.tools.register(defineTool({
      name: `mcp__${config.serverName}__${t.name}`,
      description: t.description ?? '',
      parameters: t.inputSchema ?? {},
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        const r = await client.callTool({ name: t.name, arguments: args }, { timeout: config.toolCallTimeoutMs });
        return { content: r.content ?? [] };
      },
    })));
    return () => {
      disposers.forEach((d) => d());
      client.close();
    };
  });
}
```

> 注意：官方 `dsh-mcp-client` 已实现命名规范化、重连监督、list_changed 重同步、命名空间冲突回滚等；自研前先确认这些需求，避免重复造轮子。

---

## 8. 关键文件路径清单（checkout 内，含行号）

### dsh CLI 壳（`node_modules/@deepseek-ai/dsh/`）

| 文件 | 行号 | 内容 |
|---|---|---|
| `lib/bin.js` | 29-37 | CLI help 示例（`dsh plugin --profile tui add <package>`） |
| `lib/bin.js` | 96-105 | `plugin` 子命令（`--profile` 必填，其余转发 pnpm） |
| `lib/bin.js` | 130-152 | 按 mode 动态分发（profile/plugin/dump-config） |
| `lib/plugin-9h8shc4d.js` | 7-17 | `dsh plugin` 模块文档（thin pnpm forwarder + reconcile） |
| `lib/plugin-9h8shc4d.js` | 25-33 | `exportsPatch`：按 `dsh.bundle.patch` 判定 bundle |
| `lib/plugin-9h8shc4d.js` | 46-78 | `reconcilePlugins`：依赖 ↔ `dsh.profile.bundles` 对齐 |
| `lib/plugin-9h8shc4d.js` | 101-127 | `runPlugin`：init profile → pnpm（cwd=profile）→ reconcile；pnpm 缺失 127 |
| `lib/profile-boot-DG5t9aNs.js` | 102-106 | 空根配置 `[]`（每 profile 一个 `cordis.yml`） |
| `lib/profile-boot-DG5t9aNs.js` | 147-154 | `allPatches`：bundlePatches → profile.patches → homePatches → overlays |
| `lib/profile-boot-DG5t9aNs.js` | 166-198 | `composeProfile`：组装补丁栈 + agent-presets 根 + telemetry 开关 |
| `lib/profile-boot-DG5t9aNs.js` | 220-281 | `runProfile`：boot + 常开 HMR（timer + hmr 行）+ watchUserPatches ×2 |
| `lib/dump-config-D-jtgwY3.js` | 23-49 | 离线组合 dump（不 boot、不 eval `!!js`） |
| `package.json` | 14-16 | bin: `dsh` → `lib/bin.js` |
| `package.json` | 22-84 | 依赖：`@deepseek-ai/cordis`、`cordis-plugin-{loader,include,hmr,timer}`、全部 `dsh-*` 包、`dsh-mcp-client` |

### Profile / 组合内核（`node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`）

| 行号 | 内容 |
|---|---|
| 309 | `PROFILES_DIR = "profiles"` |
| 311 | `PROFILE_PATCH_FILENAME = "cordis.patch.yml"` |
| 318 | `resolveProfileDir(name)` |
| 323-326 | `PROFILE_TEMPLATES`（web/headless 内置模板） |
| 334 | `DEFAULT_PROFILE_BUNDLES = ["@deepseek-ai/dsh-base"]` |
| 353-368 | `initProfile`：manifest（`dsh.profile.bundles`）+ patch 模板 + pnpm-workspace.yaml |
| 409-438 | `healProfilesModuleFallback`：`$DSH_HOME/profiles/node_modules` symlink 回退 |
| 445-464 | `readProfileManifest` / `writeProfileManifest` |
| 518-524 | `resolveBundleDir`（安装优先 → profile 次之） |
| 539-566 | `loadProfile`：bundle 补丁加载 + `dsh.bundle` 校验 |
| 575-580 | `composeEntries`（与启动共用 `applyEntryPatches`） |
| 760 | `watchUserPatches`（profile/home 两级配置热重载） |
| 792 / 811 | `loadOptionalPatches` / `loadOverlayPatches` |
| 963 | `mountRootInclude`（注册 `cordis:include`/`cordis:group` 内置） |
| 1166 | `boot()`（建根 ctx、装 Loader、挂 include 树、审计条目） |

### Cordis 框架（`node_modules/@deepseek-ai/cordis/lib/types/`）

| 文件 | 行号 | 内容 |
|---|---|---|
| `registry.d.ts` | 48-93 | `Plugin` 三种形态（function/class/`{apply}`）+ 元数据（name/Config/inject/provide） |
| `registry.d.ts` | 99-121 | `ctx.plugin()` / `ctx.inject()`（服务就绪回调） |
| `fiber.d.ts` | 67-74 | FiberState 状态机 |
| `fiber.d.ts` | 157-159 | `ctx.effect()`（生命周期清理） |
| `context.d.ts` | 70-99 | `extend/isolate/intercept`（作用域、隔离、拦截配置） |

### Loader / Include / HMR（`node_modules/@deepseek-ai/cordis-plugin-*`）

| 文件 | 行号 | 内容 |
|---|---|---|
| `cordis-plugin-loader/lib/types/config/entry.d.ts` | 6-19 | `EntryOptions`（id/name/config/group/disabled/inject） |
| `cordis-plugin-loader/lib/types/index.d.ts` | 18-35 | `ctx.loader` + `loader/*` 事件 |
| `cordis-plugin-include/lib/types/index.d.ts` | 26 / 28-39 | `applyEntryPatches` / `PatchOptions`（insert、id 定向覆盖） |
| `cordis-plugin-hmr/lib/types/index.d.ts` | 24-86 | `ctx.hmr` + `hmr/change|reload|config-update-failed` |

### 工具注册（`node_modules/@deepseek-ai/dsh-tools/lib/types/`）

| 文件 | 行号 | 内容 |
|---|---|---|
| `index.d.ts` | 106-172 | `ToolDefinition`（schema + output + execute + 可选钩子） |
| `index.d.ts` | 493-817 | `ToolRuntime`（register/restrict/guard/execute/schemas） |
| `index.d.ts` | 24-94 | `tools/*` 事件瀑布 |
| `schema.d.ts` | 178-239 | `DefineToolOptions` / `defineTool` |

### 真实插件范例（照抄结构）

| 文件 | 行号 | 内容 |
|---|---|---|
| `dsh-tool-todo/lib/index.js` | 11-12,20,78-195 | `name`/`inject`/`Config`/`apply` + `ctx.tools.register(defineTool(...))`，末行 `export { Config, apply, inject, name }` |
| `dsh-base/cordis.patch.yml` | 15-17,19-22,424-425 | 一个 bundle patch：`insert` 行（timer/hmr/tools…） |
| `dsh-web-app/cordis.patch.yml` | 47,138-152,293-408,420-424 | web 组合：insert 浏览器 roster、client-hmr 链、disable 行、agent-presets 行 |
| `dsh-client-ui-tool/package.json` | — | `dsh.client{platform,inject}` + `exports["./client"]`（client-plugin 声明） |
| `dsh/config/agent-presets/standard/agent.cordis.yml` | 45,57,74,238-248 | preset 平面里挂 `dsh-tool-*` 的方式 |
| `dsh-mcp-client/lib/types/index.d.ts` | 25-48,50-69,81 | `StdioConfig`/`StreamableHttpConfig`/`apply` |

---

## 9. 限制与注意事项（如实说明）

1. **官方文档的位置**：正式的插件开发文档在 <https://deepseek-harness.github.io/deepseek-harness/develop/basic/> 及其兄弟页面（`config`/`tool`/`publish`/`framework/`/`practice/`/`cordis-tutorial/`，均已验证可访问；GitHub 源在 `docs/user/develop/**`）。发布包内**不含**这些文档（也没有 `PLUGINS.md`），且 `docs/cookbook/*`、`docs/subsystems/extensions.md`、`packages/mcp/mcp-client/README.md` 未发布到文档站，需看 GitHub 源。文档站（master 分支）可能领先于已发布 rc.6 包，引用时以 0.1 节的互证表为准。
2. **源码（TypeScript 源文件）不在本 checkout**：只有构建产物（`lib/*.js` + `lib/types/*.d.ts` + README）。`dsh/lib/*.js` 里保留了 `#region lib/types/*.js` 注释，可见原始 `src/` 文件布局。
3. **`apps/web` 外壳源码不在发布包**：client-plugin HMR 的 `pnpm run dev:web` watcher 是仓库级脚本，需 deepseek-harness 仓库；发布包里只能确认其契约文本（`dsh-web-app/lib/index.js:56`）。
4. **`dsh plugin` 依赖 pnpm**：本机未安装 pnpm（实测 exit 127），无法在本会话实际跑 `dsh plugin add`；但 profile 组合、HMR、配置路径均已通过已有 `$DSH_HOME/profiles/web` 与源码核实。
5. **行配置是"整段替换"而非深合并**：`id` 定向 patch 会整体替换该行 config，覆盖时必须写全保留的字段（`dsh-app-boot` README:43、:60；官方 `basic/publish.zh.md`「加载顺序」节同款说明）。
6. **bundle 校验严格**：`dsh.profile.bundles` 里列出的包若无 `dsh.bundle` 声明，启动直接失败（`dsh-app-boot/lib/index.js:549`）；普通插件请走 `cordis.patch.yml` insert 而非 bundles 列表。
7. **文档站未覆盖的内容**：动态双半插件子系统（`docs/subsystems/extensions.md`）在 rc.6 包中已有部分实现（`dsh-cordis-host-runner` 等，web profile 挂了 `cordis-host-runner` 行），但不在 base/web 默认组合中挂载，且无站点页面——属进阶扩展面，本报告未展开。
