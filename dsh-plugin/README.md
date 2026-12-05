# nexusmemory-dsh —— NexusMemory × DeepSeek Harness 插件

把 NexusMemory 的全部 MCP 工具以原生 DSH 工具注册进 `ctx.tools`
（无 `mcp__` 前缀），复用编译产物 `dist/src/server/tools.js`，
**不启动子进程**，与 MCP 模式共享同一套 `storage/`。

## 前置

- Node.js **22.15+**（会话日志与 zstd 能力）
- 先构建：

```bash
cd ~/Documents/onMymemory
npm run build     # 生成 dist/src/server/tools.js 与 dist/src/server/panel-auth.js（插件依赖它们）
```

## 开发模式启用（无需 pnpm）

```bash
dsh web --patch ~/Documents/onMymemory/dsh-plugin/cordis.patch.dev.yml
```

启动日志应出现：

```
[nexusmemory] 6 tools (facade) · inject=600tok · capture=light · memory=~/Documents/onMymemory
```

然后让模型调用，如 *"用 search_nodes 搜索 yellow light"*。

## 安装为 bundle（需要 pnpm）

```bash
dsh plugin --profile web add ~/Documents/onMymemory/dsh-plugin
```

bundle 的 `cordis.patch.yml` 按包名 `nexusmemory-dsh` 引用插件；`--patch`
开发模式按绝对路径引用。

## Web 下的可见性（重要背景）

DSH 的 Web profile 把内建工具行（`tool-bash`/`tool-fs`/`tool-skill` 等）从
host 组合 disable 掉，改由 **agent preset**（`config/agent-presets/standard/
agent.cordis.yml`，或 `$DSH_HOME/.agent-presets/<id>/agent.cordis.yml`）每个
会话挂载。这**不影响**本插件：

- 官方教程（develop/basic/tool.md）就是 `--patch` 加载插件 → Web UI 模型可调用，
  与本插件同构；
- 通过 `--patch`/bundle 挂进 host 组合的行注册到 tools registry 的 global layer，
  agent 的 scope chain 会读到（preset 只 disable 它自己那批行）。

**万一**工具在 GUI 里不可见（如自定义 preset 未继承 global layer），备选：
把插件行插进 preset，例如在 `$DSH_HOME/.agent-presets/standard/agent.cordis.yml`
（自建目录与 preset 名）中追加：

```yaml
- id: nexusmemory
  name: ~/Documents/onMymemory/dsh-plugin/index.js
  config:
    storageRoot: ~/Documents/onMymemory
```

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `storageRoot` | `NEXUS_ROOT` 或 dsh 工作目录 | NexusMemory 存储根（含 `storage/`） |
| `toolTimeoutMs` | 60000 | 单工具执行超时（毫秒） |
| `project` | 无 | 当前项目 id（如 `nexusmemory`）。声明后引导模型用 `scope: "project:<pid>"` 检索、用 `projects/<pid>/` 前缀沉淀项目知识 |
| `mode` | `facade` | 工具注册模式。`facade`（默认）只注册 6 个精简门面工具（`nexus_query`/`nexus_remember`/`nexus_write`/`nexus_review`/`nexus_ingest`/`nexus_maintain`）；`full` 注册全部 22 个 |
| `projectFromWorkspace` | `true` | 从会话 cwd 推导项目 id（只采用已存在的项目平面） |
| `projectMap` | 无 | 目录名 → 项目 id 的显式映射，如 `{ onMymemory: nexusmemory }` |
| `injectMemory` | `true` | 每轮注入相关记忆块；只控制“读”，不影响 `capture` 的“写”。记忆块按 agent/session 隔离 |
| `injectBudget` | 600 | 单会话注入块 token 预算（100..4000） |
| `injectMaxNodes` | 6 | 注入块最多展开的节点数 |
| `injectStableIndex` | `true` | 在注入块里加一段确定性的“常驻索引”（最多约 160 token） |
| `injectGraph` | `true` | 从命中节点沿边扩展一跳，把相关节点带进注入（只读，不写激活反馈） |
| `injectRelations` | `true` | 为入选节点渲染 `contradict` / `supersedes` / `distinct_from` 关系行 |
| `recallDecayHalfLifeDays` | 30 | 检索时效半衰期（天）；`0` 关闭，老记忆最多损失一半排序分 |
| `capture` | `light` | 自动捕获：`off` / `light`（只认显式指令）/ `eager`（额外认槽位事实） |
| `report` | `true` | 通过宿主 web 服务器提供面板与快照页 |
| `reportPath` | `/nexus/report` | **快照页**路径；API 固定为 `/nexus/api/*` 与 `/nexus/stats`，不随它变化 |
| `reportToken` | 无 | 面板令牌。设置后所有读写都必须带 `x-nexus-token`（或快照页 `?token=`） |
| `reportAllowLocalWrites` | `true` | 未设置 token 时是否允许本机写；远程/反代请求始终要求 token |
| `log` | `true` | 插件日志 |

### 面板安全边界

- **本机**（回环地址且无 `X-Forwarded-For` / `Forwarded` / `CF-Connecting-IP`）：默认允许读和写，本地侧边栏开箱可用。
- **远程/反代/隧道**：没有 `reportToken` 时读写都返回 403；设置 token 后，读写在请求头 `x-nexus-token` 中携带它。
- 写接口额外校验 `Origin` 与 `Host` 一致、`Sec-Fetch-Site` 不是 `cross-site`、`Content-Type: application/json`，挡掉跨站 CSRF。
- `reportPath` 只改快照页；面板 API 固定 `/nexus/api/proposals`、`/nexus/api/decide`、`/nexus/stats`。
- 公网部署请**同时**设置 `reportToken` 与宿主自己的访问密码；token 只保护面板路由，不保护 DSH 主界面。

## 作用域（用户级 / 项目级）

知识按节点 id 前缀分层，检索用 `scope` 参数限定：

| 平面 | id 前缀 | 用途 |
|---|---|---|
| 用户级 | `user/` | 跨项目个人知识（偏好、习惯） |
| 项目级 | `projects/<pid>/` | 单项目知识；`projects/<pid>` 是该项目锚点 |
| 全局（旧） | 无前缀 | 分层前的节点，所有作用域可见（可逐步迁移） |

- `search_nodes` / `activate_context` 接受可选 `scope`（`"user"` 或 `"project:<pid>"`），缺省全量。
- 跨层关联用普通边：项目节点连 `user/` 节点后，项目作用域的激活会沿边把用户级记忆带出。
- 同一 DSH 实例想挂多个项目：在 patch 里注册多个插件实例（不同 `id` + 不同 `project`）。

## 与 MCP 模式的关系

- MCP（`npm run dev`）：每个客户端一个 stdio 子进程，各自打开 SQLite。
- DSH 插件：工具在 dsh 进程内直接调用 `dispatchTool`，同一进程、同一 DB。
- 两者读写同一份 `storage/`，数据互通；注意**同一时间只跑一个写者**更稳妥
  （SQLite WAL 支持多进程，但 NexusMemory 的 mutation 锁是进程内的）。
