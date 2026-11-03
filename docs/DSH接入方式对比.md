# DSH 接入方式对比：四家怎么做，我们怎么做

> 2026-11-04 · 基于四家源码（灵枢 `@furongjun1999/dsh-memory` 0.9.22、engram `@kenz1117/dsh-engram` 0.11.5、mnemon 文档级）与本仓库 `dsh-plugin/`

---

## 0. 结论摘要

| 维度 | 灵枢 | engram | mnemon | **我们** |
|---|---|---|---|---|
| 进程模型 | Node 插件 + **常驻 Python 子进程** | 纯 in-process | in-process（18 包组合） | **纯 in-process** |
| 打包 | `dsh.bundle.patch` + `dsh.client` | 同左 | 同左 + **bundle group 管 children** | `dsh.bundle.patch`，无 client |
| 工具面 | 定义在 Python，Node 桥接 | 23 个 TS 静态定义 | **工具来自每轮 View 的 actions** | 6/22 静态定义 |
| 注入面 | `system-prompt/assemble` waterfall | `agent/pre-step` + **user message** | Host 组合**不可变 View** + plugin message | **`systemPrompt.section` 静态文本** |
| 采集面 | `session/event` | `session/disposed` + `pre-step` | Host 生命周期 + idle review | **无** |
| UI | 侧栏面板（client 注入 3 个 UI 包） | 侧栏双槽 + `/api/engram/*` | Source 自带页 + slot + settings region | **无** |
| 配置 | schemastery，30+ 项 | zod，20+ 项，显式报错 | YAML + 组件级 settings | 4 个字段 |
| 版本声明 | 0.2.1-rc.2 已验证 | 明确 + CI | compatibility.md | **无** |

一句话：**四家都把"接入"当成产品的一部分（注入面、采集面、UI、配置、版本），我们只做了"注册工具"这一层。**

---

## 1. 进程模型：三种形态

**灵枢：Node 桥 + Python 子进程（MCP）**

```text
DSH (cordis)
 └─ @furongjun1999/dsh-memory (Node)
      ├─ ctx.tools ← 工具定义从 md_cg.mcp_server 的 tools/list 拉取后 defineTool 注册
      └─ spawn: python -m md_cg.mcp_server （唯一大脑子进程，stdio JSON-RPC）
```

- 工具签名、参数 schema、op 枚举**全部在 Python 侧声明**，Node 只做转发（`src/tools.ts:205-286`）。
- 好处：多宿主（Claude Code/Codex/ZCode/CodeBuddy）共用同一套工具定义。
- 代价：用户必须装 Python（+ 可选 zstandard），启动多一个进程，出错面变大。

**engram：纯 in-process**

```text
DSH → @kenz1117/dsh-engram (lib/index.js)
       ├─ ctx.tools.register × 23（TS 里静态定义）
       ├─ ctx.on('agent/pre-step') → 每轮注入
       ├─ ctx.on('session/disposed') → 末轮摄取/摘要/巩固
       └─ ctx.inject(['webServer']) → /api/engram/*（可选子 fiber）
```

**mnemon：in-process + 组合**

`installMemory(ctx, ...)` 让每个 Source/Strategy 用同一 SDK 挂载；`ctx.mnemonMemory` 是**受限服务对象**而不是引擎本身；每个 Provider 是私有子 Fiber。架构文档里明确"像 Spring Boot starter"。

**我们：in-process，复用编译产物**

```js
// dsh-plugin/index.js
export const name = "nexusmemory";
export const inject = ["tools", "systemPrompt"];
export function apply(ctx, config) {
  for (const def of defs) ctx.tools.register({...});
  ctx.systemPrompt.section({ name: "nexusmemory-guidance", order: 150, text: buildGuidance(...) });
}
```

结论：进程模型我们和 engram 最像，比灵枢轻。**这不是需要改的地方。**

---

## 2. 打包与分发：差在 client 与 group

三家都用 `package.json` 的 `dsh.bundle.patch` 指向一个 cordis patch 文件，安装后由宿主自动插入：

```yaml
# 灵枢 dsh/cordis.patch.yml（全文就这 3 行）
- insert:
    - id: furongjun1999-dsh-memory
      name: '@furongjun1999/dsh-memory'
```

差异在两处声明：

| 字段 | 灵枢 | engram | mnemon | 我们 |
|---|---|---|---|---|
| `dsh.bundle.patch` | ✅ | ✅ | ✅（**group: true** 的门控 bundle） | ✅ |
| `dsh.client` | ✅ inject `ui-renderer`/`ui-layout`/`sidebar`，`immediately: true` | ✅ inject `dsh-client-locale`，`exports["./client"]` | ✅ 各 Source 自带 `./client` | ❌ |
| `exports` | 仅 main | `./client` / `./icon` / `./src/*` | 多入口 | 仅 main |

**mnemon 的 group 形态值得记一笔**：它用一个 `group: true` 的 `dsh-mnemon/bundle` 条目门控 18 个子包，`disabled` 用 `!!js` 表达式读取父行自身状态（避免递归）。我们只有一条平的 insert，够用，不需要 group。

### 我们这里有一个真实 bug

`dsh-plugin/cordis.patch.yml` 里硬编码了 **macOS 路径**：

```yaml
name: nexusmemory-dsh
config:
  storageRoot: /Users/oziaslyz/Documents/onMymemory   # ← 本机是 /home/oziasly/...
```

三家竞品的 patch 文件**都不带绝对路径**（只用包名 + 可选 config）。我们的 bundle 安装路径在本机是坏的，目前实际靠 `~/.dsh/profiles/web/cordis.patch.yml` 里的绝对路径行加载（dev 形态）。

---

## 3. 工具面：三种注册策略

| | 定义在哪 | 数量 | 可配置 | 版本兼容手法 |
|---|---|---|---|---|
| 灵枢 | **Python**（`md_cg.mcp_server`） | `core` 2、`brain` 或 `all` 30，按 `config.tools` 选择表筛 | `MDCG_MCP_SURFACE`、`config.tools` | 改名后**同时注册 `lingshu_*` 别名**，描述标"已弃用" |
| engram | TS 静态 | 23 | 无（固定） | 无 |
| mnemon | **运行时生成**：View 的 routes/actions | 每轮可变 | Strategy 决定 | — |
| 我们 | TS 静态（复用 dist） | 6 facade / 22 full | `mode` | 无 |

**灵枢的别名策略值得抄**：0.9.9 把 `lingshu_cg` 改成 `cg`，属于 BREAKING；它的做法是"默认同时注册新旧两个名字，旧名标弃用，一个 minor 后移除"，并在 README 顶部单独写升级须知。如果我们以后改 `nexus_query` 的 `action` 枚举，应照此办理。

**mnemon 的"工具即 View 动作"** 是最激进的：工具列表不是固定的，而是每轮由 Strategy 组合、Core 校验预算与授权后生成。好处是上下文成本可控；代价是模型看到的工具在变，可预测性差、排障难。**我们不学**。

---

## 4. 注入面：四种做法，三个坑（本节最关键）

### 4.1 四种做法

| 系统 | 注入点 | 形态 | 动态 |
|---|---|---|---|
| 灵枢 | **`system-prompt/assemble` waterfall** | 独立块：「本会话近期对话」+ 自动召回 + 身份锚点 | ✅ 每次请求组装时 |
| engram | **`agent/pre-step` waterfall** | **一条 user message**，`source.kind = plugin:<包名>`、`form: 'snapshot'` | ✅ 每轮第一步 |
| mnemon | Host 组合 | **不可变 View** 渲染成 `dsh-mnemon` plugin message，追加在共享上下文后 | ✅ 每轮 |
| 我们 | `ctx.systemPrompt.section` | **静态文本**（783 字符使用规范） | ❌ 一次注册，永不变化 |

engram 的实现（这是我们要照抄的形态）：

```ts
ctx.on('agent/pre-step', async ({ agent, step, turn }, next) => {
  const decision = await next();
  if (decision.kind === 'reject') return decision;
  return {
    ...decision,
    messages: [...decision.messages, createUserMessage({
      content: [{ type: 'text', text: packet }],
      source: { kind: `plugin:${name}`, form: 'snapshot',
                sections: [{ name, text: packet }] },
    })],
  };
}, { prepend: true });
```

灵枢的实现（能力更强，但也更"深"）：

```ts
ctx.on('system-prompt/assemble', async (assembly, _ctx, next) => {
  // 注入前必须先 escapePromptBraces(...)，见下文坑 1
});
```

### 4.2 三个坑（都会直接导致事故）

**坑 1：system prompt 做 `{{变量}}` 插值，未定义即抛错**

DSH 的 `renderPrompt` 明确："Malformed, unknown, or undefined references in other sections **throw**"。也就是说，一条记忆正文里若出现 `{{`，整个 prompt 组装会失败——**一条用户记忆可以打挂整个会话**。
灵枢为此专门写了 `escapePromptBraces()`（`src/lib/prompt_safety.ts`，对应 issue #16）。
我们的 `systemPrompt.section` 目前只放静态规范（我们自己写的，安全）；**一旦把记忆正文塞进去，就必须转义或 `interpolate: false`**。

**坑 2：动态内容放进 system prompt 会破坏 KV cache 前缀**

engram 的 README 专门有一节 "Model Experience → KV Cache effect"：画像文本随库变化，但"变化只体现在新会话或记忆更新后的轮次边界，同一会话内注入内容不变时前缀保持稳定"。
我们若把每轮召回结果写进 `section`，等于**每轮让系统提示词前缀失效一次**——长会话的缓存收益全没了。

**坑 3：会话压缩（compaction）会吃掉注入内容，且 `step` 不再回到 1**

engram 有个非常好的注释（#32）：画像若只在 `step === 1` 注入，一旦发生压缩，注入的快照被摘要掉，而 `step` 永远不再等于 1，画像就**永久缺席**直到重开对话。它的解法是：监听 compaction/end 事件，在任意轮重注，且压缩后哈希去重失效（必须重注）。

**结论**：我们的 F1 应该走 **`agent/pre-step` + user message**（engram 路线），而不是往 system prompt 里塞记忆。理由：绕开坑 1、保住 KV cache（坑 2）、天然贴合坑 3 的重注机制。

---

## 5. 采集面：他们挂在哪，我们现在挂着什么

| 系统 | 钩子 | 用途 |
|---|---|---|
| 灵枢 | `ctx.on('session/event')` | 消息沉淀、外部桥接的控制提示（`kind="user"`） |
| engram | `ctx.on('session/disposed')` | 末轮摄取、生成一句话会话摘要、信念巩固 |
| engram | `agent/pre-step` 内 fire-and-forget | 摄取**上一轮**（不阻塞当前请求）、重放 pending |
| mnemon | Host 生命周期 + `idleReviewMs: 30000` | 空闲复盘、子执行各自 turn identity |
| **我们** | **无** | 只有模型主动调 `remember` |

engram 的两个细节值得抄：**"摄取上一轮而不是本轮"**（避免自己吃自己的输出）、**pending 键重放**（失败下次会话补做，幂等）。

---

## 6. UI 与回环 API

| 系统 | 做法 |
|---|---|
| 灵枢 | `dsh.client` 注入 `ui-renderer`/`ui-layout`/`sidebar`，另有可选 `ui/minimal` 增量包（`/lingshu` 页面） |
| engram | `dsh.client` 注入 locale；侧栏 `sidebar.panellist` + `main` 双槽；`ctx.inject(['webServer'])` 注册 `/api/engram/*`，**写操作校验回环 Origin** |
| mnemon | Source 自带 `./client` 页 → 注册进 `mnemon.source.page` slot；settings 注册进 `mnemon.component.settings` region；`remoteAccess: read-only` 等三档 |
| **我们** | **无**（只有 CLI 与工具返回值） |

三家共同点：**UI 是可选子 fiber，headless 下不阻塞主装载**（engram 注释："注入子 fiber 在无 webServer 的组合（headless）下保持等待，不阻塞主装载"）。这点很重要——我们以后加面板也必须这样，不能因为没 webServer 就启动失败。

---

## 7. 配置与凭据

| 系统 | 校验 | 凭据 | 权限默认 |
|---|---|---|---|
| 灵枢 | schemastery `z`，30+ 项 | 签发 token 传环境变量（明文不进配置） | **默认只读 guest**，写要显式开 |
| engram | zod + 显式错误（如 `reflect must be one of off/suggest/auto, got "x"`） | 凭据上收宿主，插件不存 | 可写，开关默认保守 |
| mnemon | YAML + 组件级 settings（revision-fenced 写入） | 只在 Host，不导出、不落 UI | `writeEnabled` / `remoteAccess` 分档 |
| 我们 | 无校验 | 无 | 全写 |

我们的配置只有 4 个字段（`storageRoot`/`toolTimeoutMs`/`project`/`mode`），够用；但**没有校验**——传错类型会在运行时才炸。

---

## 8. 生命周期与热更新（我们踩过坑）

- **灵枢**：`apply` 失败写独立日志 `~/.dsh/logs/dsh-memory-apply-error.log`（"绕过 DSH 日志系统"）。这个细节很实用。
- **engram**：面板与后端版本不一致时顶部弹"需重启"横幅。
- **mnemon**：generation / lease / drain，退役代际等在飞操作结束后才回收。
- **我们**：无任何机制。本机实测过后果——宿主 `11-01 22:54` 启动、`dist` `23:03` 重建，**旧检测器一直在跑**，持续产生误报提案（详见竞品分析 §7.2）。

**P0 补丁**：`apply()` 里比对 `dist/` mtime 与 `process.uptime()` 起点，若 dist 比进程新，在工具返回值/日志里提示"需重启宿主"；`apply` 失败写独立日志文件。

---

## 9. 版本兼容声明

| 系统 | 声明 |
|---|---|
| 灵枢 | README 徽章：`DSH 0.2.1-rc.2 已验证`；工具名变更写"升级须知"置顶 |
| engram | README 明确支持版本；CI 跑 `check-messages`/`check-patterns`；`.npmrc` 说明 peer 是私有的 |
| mnemon | `compatibility.md` + 兼容旧拼写（`buildin` → `builtin`）；支持 0.2.1-rc.2 / 0.2.0-rc.2 |
| **我们** | **无**（当前宿主 0.2.1-rc.5） |

---

## 10. 我们该抄什么

### P0（接入层修复，1–2 天）

1. **注入改 `agent/pre-step` + user message**（抄 engram）：绕开 `{{}}` 插值与 KV cache 两个坑，天然支持压缩后重注。
2. **采集挂 `session/event`**（`user/message`）：这是 F2 的唯一入口；`session/disposed` 做收尾。
3. **`apply()` 加 dist 陈旧检测 + 失败日志**（抄灵枢的 apply 错误日志）。
4. **修 bundle patch 的硬编码路径**：改成不写 `storageRoot`，让它回落到 `NEXUS_ROOT` / cwd。

### P1（1 周）

5. **配置校验**（抄 engram 的显式报错）：至少校验 `mode ∈ {facade, full}`、`project` 格式。
6. **`dsh.client` + 侧栏只读面板**（抄 engram 的"可选子 fiber"）：节点列表 + 待裁决队列 + 每轮读写了什么。
7. **版本兼容声明**：README 写清支持区间，加一条冒烟脚本。

### 明确不抄

| 不抄 | 原因 |
|---|---|
| Python 子进程 + 工具定义在 Python | 我们要零外部依赖；且工具 schema 与实现同仓更好维护 |
| 23/30 个固定工具 | 我们的 6 个 facade 是优势 |
| 工具即 View 动作（mnemon） | 工具每轮变化，可预测性差、排障难 |
| `group: true` 的 bundle 门控 + 18 包 | 单包足够，抽象税 |
| 工具改名保留别名 | 暂时没有改名压力，等真需要再说 |

---

## 11. 接入图：现在 vs 目标

```text
现在
  ~/.dsh/profiles/web/cordis.patch.yml（绝对路径，dev 形态）
        → dsh-plugin/index.js
             ├─ ctx.tools.register × 6（复用 dist/src/server/tools.js）
             └─ ctx.systemPrompt.section（静态规范，783 字符）
  ✗ 无 client   ✗ 无 session 钩子   ✗ 无 webServer 路由   ✗ 无陈旧检测

目标
  dsh.bundle.patch（包名，无绝对路径）
        → plugin/index.js
             ├─ ctx.tools.register × 6
             ├─ ctx.on('agent/pre-step')   → 每轮注入记忆块（user message）
             ├─ ctx.on('session/event')    → 捕获 user/message
             ├─ ctx.on('session/disposed') → 收尾（巩固/摘要）
             ├─ ctx.systemPrompt.section   → 只放静态规范（稳定前缀）
             └─ ctx.inject(['webServer'])  → /api/nexus/*（可选，只读）
```

---

## 12. 一句话

> 接入方式的差别，本质是**"在宿主的哪个缝里说话"**。
> 灵枢在系统提示词组装时说、engram 在每轮第一步以用户消息说、mnemon 让宿主替它说。
> 我们目前只是在**加载时说一次**——所以记忆不会被用。
