# nexusmemory-dsh —— NexusMemory × DeepSeek Harness 插件

把 NexusMemory 的全部 MCP 工具以原生 DSH 工具注册进 `ctx.tools`
（无 `mcp__` 前缀），复用编译产物 `dist/src/server/tools.js`，
**不启动子进程**，与 MCP 模式共享同一套 `storage/`。

## 前置

```bash
cd /Users/oziaslyz/Documents/onMymemory
npm run build     # 生成 dist/src/server/tools.js（插件依赖它）
```

## 开发模式启用（无需 pnpm）

```bash
dsh web --patch /Users/oziaslyz/Documents/onMymemory/dsh-plugin/cordis.patch.dev.yml
```

启动日志应出现：

```
[nexusmemory] registered 20 tools (storage: /Users/oziaslyz/Documents/onMymemory)
```

然后让模型调用，如 *"用 search_nodes 搜索 yellow light"*。

## 安装为 bundle（需要 pnpm）

```bash
dsh plugin --profile web add /Users/oziaslyz/Documents/onMymemory/dsh-plugin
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
  name: /Users/oziaslyz/Documents/onMymemory/dsh-plugin/index.js
  config:
    storageRoot: /Users/oziaslyz/Documents/onMymemory
```

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `storageRoot` | `NEXUS_ROOT` 或 dsh 工作目录 | NexusMemory 存储根（含 `storage/`） |
| `toolTimeoutMs` | 60000 | 单工具执行超时（毫秒） |

## 与 MCP 模式的关系

- MCP（`npm run dev`）：每个客户端一个 stdio 子进程，各自打开 SQLite。
- DSH 插件：工具在 dsh 进程内直接调用 `dispatchTool`，同一进程、同一 DB。
- 两者读写同一份 `storage/`，数据互通；注意**同一时间只跑一个写者**更稳妥
  （SQLite WAL 支持多进程，但 NexusMemory 的 mutation 锁是进程内的）。
