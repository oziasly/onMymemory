# NexusMemory

> 本地优先的长期记忆：**Markdown 是真源，SQLite 只是可删可重建的缓存，每次写入留下一个 Git commit。**

让 AI 记得住、查得回、改得动——而且你能用 `git diff` 看见它到底记住了什么。

---

## 它长什么样（可复现，非示意）

在空库上跑这四条，你会得到完全一样的输出：

```console
$ npm run --silent search-nodes -- "黄灯" 3
[]

$ npm run --silent remember -- "黄灯是红灯前的过渡信号，车辆应减速准备停止。" claim
{
  "id": "claim/黄灯是红灯前的过渡信号车辆应减速准备停止_7d7ad2b2",
  "path": "…/storage/index/claim/黄灯是红灯前的过渡信号车辆应减速准备停止_7d7ad2b2.md",
  "similar_proposals": 0,
  "conflict_proposals": 0,
  "superseded_edges": 0
}

$ git -C storage/index log --oneline -1
10e5518 feat(index): create claim/黄灯是红灯前的过渡信号车辆应减速准备停止_7d7ad2b2 from cli_session

$ npm run --silent activate-context -- "黄灯" 1200
{"query":"黄灯","token_budget":1200,"estimated_tokens":70,
 "nodes":[{"id":"claim/黄灯是红灯前的过渡信号车辆应减速准备停止_7d7ad2b2",
           "name":"黄灯是红灯前的过渡信号，车辆应减速准备停止","type":"claim",
           "reason":"like","confidence":0.5,"source_type":"conversation"}]}
```

三步之内你能看到：**一次写入 → 一个 Git commit → 一次召回**。`reason` 告诉你这条是怎么被找到的（`like` = 子串命中，另有 `exact` / `alias` / `fts` / `graph`），`confidence` 与 `source_type` 告诉你有多可信。

在真实库（192 节点）上，同样的调用会返回 6 条节点、62 条边，并把 18 条因预算不足的候选剪掉并如实报数（`pruned_nodes`）；检索延迟实测 **0.58 ms**。

---

## 它解决什么问题

| 你担心的事 | 常见做法 | NexusMemory |
|---|---|---|
| 记忆存在哪？我打不开 | 向量库 / 云服务 / 私有格式 | `storage/index/` 下的 `.md` 文件，任何编辑器可读 |
| 记错了、说法变了怎么办 | 覆盖写，或静默合并 | 写 `supersedes` / `contradict` 边，旧版本留作历史，人裁决 |
| 谁在什么时候改的？ | 应用日志，过期即丢 | 每次写入 = 一个 Git commit，`git log` / `git diff` 可查 |
| 会不会被模型幻觉污染？ | LLM 抽取 + LLM 判断 | **写入默认不调 LLM**（零 token），抽取只在摄入原始文件时发生 |
| 索引坏了是不是记忆就没了？ | 数据即数据库 | 索引可 `rm` 掉，`npm run rebuild-index` 从 Markdown 原样重建 |
| 删掉了是真删吗？ | 通常不说清 | 明确写清：工作区删了，**Git 历史仍保留**（见[数据与信任](#数据与信任)） |

---

## 60 秒上手

要求：Node.js 22.15+（会话日志读取依赖 zlib zstd）、Git 在 `PATH` 上。

```bash
npm install
npm run --silent init-storage                        # 建 storage/index 的 Git 仓库
npm run --silent search-nodes -- "黄灯" 3            # ← 立刻有输出（新库为空，返回 []）
npm run --silent remember -- "黄灯是红灯前的过渡信号，车辆应减速准备停止。" claim
npm run --silent activate-context -- "黄灯" 1200
```

最后一条会打印一段可直接塞进提示词的记忆包（干净 JSON，可被 `jq` 处理——命令都带 `--silent` 就是为了去掉 npm 的横幅行）。

实测：空库跑完这四步会依次输出 `[]`、一条 `claim/黄灯…` 的提交结果、一个 `nodes: 1` 的记忆包。

**注意**：`npm run dev` 是 stdio MCP 服务，它不打印任何东西、等你用客户端连上来——所以它不在上手路径里。

跑到这里你已经有了：一条可 `cat` 的记忆、一次可复现的召回、一个 `git log` 里能翻到的提交。

---

## 为什么是它：我们主动放弃的四种能力

选型即取舍。下面每条都是**故意不做**，附原因——如果你需要它们，本仓库可能不是最优解。

| 我们不做 | 原因 | 后果（诚实说） |
|---|---|---|
| **不接向量检索**（当前） | 关键词 + 图扩展在本机规模（~192 节点）已够用，且零模型下载、零依赖 | 开放域的模糊同义召回弱；中文靠 CJK bigram 覆盖，只到 name/alias |
| **不让 LLM 自动裁决冲突** | 谁对谁错属于人的判断，系统只记录关系 | 需要人偶尔裁决（且我们当前的冲突检测器曾产生大量误报，见[当前局限](#当前局限)） |
| **不做静默遗忘/自动归档** | 删除必须显式，且留痕 | 库会一直变大，需要定期 `lint-retrieval` 出提议 |
| **不做记忆内容自动注入**（现状，正在补） | 现状只注入一段使用规范，由模型主动调工具 | **这是当前最大的短板**：模型不想起调工具，记忆就等于不存在 |

反过来，我们**坚持**的四件事：Markdown 真源、Git 逐写审计、零 LLM 写入、6 个门面工具（内部 22 个）。

---

## 一次写入发生了什么

非 LLM 路径，实测 **23.28 ms/节点**（含下面全部 6 步，2026-11-03，隔离临时库）：

```text
remember(statement)
  → ① 突变入队 mutation_queue（可恢复）
  → ② 文件锁 withLock
  → ③ 相似检测 → 命中则出 merge_nodes 提议（不自动合并）
  → ④ 写 OKF Markdown（真源）
  → ⑤ 一个 SQLite 事务同步 nodes / aliases / node_fts / edges
  → ⑥ 一次 Git commit（审计）
```

任何一步失败都会在 `mutation_queue` 里留下 `failed` 与原因，**不会假装成功**。

## 一次召回发生了什么

```text
activate_context(query, budget)
  → 4 路候选：exact · alias · like · fts（CJK 2-gram 覆盖 name/alias/摘要）
  → 每路先截断（max(2×limit, 20)），再用 RRF 融合：score = Σ 1/(60 + rank)
  → 质量惩罚：低置信 & 无来源的记忆降权（×0.5 / 0.75 / 0.9），只乘一次
  → 图扩展：从种子沿边扩 2 跳，优先 part_of > contradict > supersedes > supports
  → 装包：正文装不下 → 降级为索引行（- [type] 名称 (id)），索引行也装不下才剪掉
  → 写回激活反馈：SQLite 每次更新 last_activated_at；OKF+Git 回写按 60 秒窗口合并
```

每条候选都带 `per_path`（哪几路命中、各自名次与贡献），排序因此可审计。

召回稳态实测 **4.2 ms**（含激活反馈；首次含回写约 69 ms），检索本身 0.58 ms（192 节点，无 scope）/ **0.63 ms**（带 `project:` scope）；当前库 192 节点。

## 模型看到什么

| 项 | 现状 |
|---|---|
| 每轮常驻 | ① 使用规范（静态，稳定前缀）；② **`<nexus_memory_context>` 记忆块**（动态，默认 600 token 预算，`injectMemory: false` 可关） |
| 记忆块内容 | 项目行（条目数）+ 命中的相关记忆（含类型、摘要、置信度、命中路径、id）；预算装不下的降级为索引行并报数 |
| 调用工具后 | `activate_context` / `nexus_query action=activate` 返回完整上下文包（默认预算 5000 token） |
| Token 影响 | 静态规范恒定；记忆块按 `injectBudget` 封顶；工具召回由调用方按 `budget` 控制 |
| KV Cache 影响 | 规范段不动；记忆块走 `systemPrompt.context` 且**关闭变量插值**（记忆正文可能出现 `{{ }}`），内容变化只影响其后的片段 |

> 记忆块在 `session/event` 回调里异步算好并缓存，prompt 组装期只读缓存——不让检索或写库进入渲染路径。

---

## 数据与信任

- **本地明文**：`storage/index/**.md` 不经加密，任何编辑器可读；`storage/raw/` 是只读原文层。环境里若有敏感信息，请自行评估。
- **Git 审计**：`storage/index` 是独立 Git 仓库，每次写入一个 commit。`delete_node` 会删除工作区文件与索引行，**但历史 commit 中的原文仍在**——这是"可审计"与"可遗忘"的直接冲突，我们不假装它不存在。
- **索引可丢弃**：`storage/nexus.db` 是缓存，可删除后用 `npm run rebuild-index` 重建；`npm run validate-index` 校验引用完整性。
- **无遥测、无网络**：内核不联网；只有显式配置了摄入 provider 时才会读本地文件。

---

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm run init-storage` | 初始化存储与索引 Git 仓库 |
| `npm run search-nodes -- "<q>" [limit] [scope]` | 四路检索，返回候选与命中理由 |
| `npm run activate-context -- "<q>" [budget] [scope]` | 组装可注入提示词的记忆包 |
| `npm run remember -- "<fact>" [type] [name] [--source <ref>] [--observed-at <ISO>] [--kind config\|state]` | 对话式沉淀一条事实；`config` 需来源，`state` 默认记录观察时间 |
| `npm run rebuild-index` / `validate-index` | 从 Markdown 重建 / 校验索引 |
| `npm run enqueue-ingest -- <file>` + `run-ingest-job -- <job>` | 原始文件摄入（两步） |
| `npm run list-proposals` / `decide-proposal -- <id> <action>` | 人工裁决队列 |
| `npm run lint-retrieval -- decay\|anchors\|events` | 衰减/锚点提议、激活流水 |
| `npm run lint-sources` | 源文件已变/丢失时生成 `review_source` 提议（可标 stale / 接受新来源 / 忽略） |
| `npm run memory-index -- project:<pid> [budget] [--sources]` | 生成小型常驻索引（最近决策/枢纽/待复核），不调 LLM、不写库 |
| `npm run repair-index [-- --apply]` | 修复历史坏数据（空边、未知类型、悬空锚点），默认干跑 |
| `nexus_review action=lint_observations` | 把攒够 3 条证据的主体提成"观察"提议（人工批准后落图） |
| `nexus_review action=lint_procedures` | 从历史会话的**成功命令序列**提炼"过程"提议 |
| `npm run report` | 生成 `storage/report.html`：全库快照 + 搜索/类型过滤/排序（离线单文件） |
| `npm run procedure -- <id> --ok\|--fail` | 记录一次过程记忆的执行结果（`--list` 查看成功率） |
| `npm run backfill-history [-- --apply]` | 把 DSH 历史会话回填进记忆（默认干跑，只统计） |
| `npm run bench [-- --quick]` | 跑写入/召回/token 基准并对照预算（临时库，不碰真实 storage） |

MCP 客户端接入（Cursor / Claude Code / Windsurf）与 DSH 插件加载方式见 [README.md](README.md) 的对应章节；工具面默认 6 个门面工具，`NEXUS_TOOL_MODE=full` 时暴露全部 22 个。

---

## 当前局限

按影响排序，不修饰：

1. **工作区推导可能撞出平行平面**：插件按会话 `cwd` 的目录名推导项目 id。目录名和既有 id 不一致时（本仓库目录叫 `onMymemory`，平面却是 `nexusmemory`），会多出一个 `projects/onmymemory`——这种情况要配 `projectMap` 或直接写死 `project`。
2. **自动捕获只有规则版**：`capture: light`（默认）只认显式记忆指令（记住/以后/约定/必须/不要…），`eager` 才额外认槽位事实；疑问句、代码块、Markdown 结构行、工具回声一律丢弃。覆盖窄是有意的——宁可漏记，也不灌库。捕获结果现在附带建议性 `salience`（`durable` / `ephemeral` / `pointer`），但**不会据此丢弃**，先收集真实分布再收紧。`backfill-history` 默认落 `user/` 平面（历史会话的 cwd 与项目 id 不是同一套命名）。
3. **自动注入是首版**：记忆块已接 `systemPrompt.context`，但检索仍是关键词 + 图扩展（无向量），同一轮内的 query 只取用户消息前 200 字。
4. **没有向量轨**：检索已是 RRF 融合（多路命中互相加强，`per_path` 可审计），但同义改写（例如「作用域」↔「scope」）仍可能漏召。
5. **冲突可见但覆盖有限**：`contradict`/`supersedes` 能在召回里渲染成一行，人裁定"这两条不是一回事"会写入 `distinct_from` 边（删库重建后仍在）；但只有图里已连边的节点会被讲到。
6. **观察层是摘取式的**：`observation` 取"该主体下最新的一条断言"作为信念文本，不做 LLM 归纳；`refute` 只能由人发起。
7. **过程提炼只认命令序列**：`lint_procedures` 从会话日志的"连续成功命令"提炼步骤，覆盖不到没有 shell 证据的流程。
8. **面板写操作走 DSH 侧边栏**：DSH 插件的「记忆」侧边栏可直接裁决提案；`npm run report` 生成的自包含 HTML 仍只读（搜索/过滤/排序）。
9. **库内是明文**：注入出口会脱敏常见凭据/PII，但**写入/捕获侧尚未统一脱敏**（已知 P0，方案待定）；`storage/index/**.md` 本身不加密、无密级；Git 历史让"真删除"不成立。密级/加密按当前取舍**不做**。
10. **CI 只做基础校验**：typecheck、单测、`bench:quick` 预算、`repair-index` 幂等；没有覆盖率门槛与多平台矩阵。**仍无 LICENSE 文件**（`package.json` 为 `private`）。
11. **DSH 版本兼容未声明**：插件在进程内 `import` 编译产物，`npm run build` 后**必须重启宿主**才会生效。
12. **写入成本有下限**：1k 节点实测 49.8 ms/次，其中约 10 ms 是"每次写入都留一个 Git commit"（ADR-1）的固定代价。
13. **来源校验只覆盖 `storage/raw` 且 ≤64 MiB**：召回时按 sha256 校验并缓存；源变了只降权 + 提示 + 生成复核提议，不会自动重新摄入。超过 64 MiB 的文件标为 `unverified`，避免热路径读大文件。

## 文档地图

| 文档 | 内容 |
|---|---|
| [PRD.md](PRD.md) | 产品需求与七阶段设计（含 OKF 规范、SQLite schema、衰减策略） |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | 实现计划与分层 |
| [TODO.md](TODO.md) | 已完成项与 P1/P2 待办 |
| [README.md](README.md) | 英文版 + 客户端接入 + 插件加载（**部分数字已过期，见本文件**） |
| [docs/学习与优化总纲.md](docs/学习与优化总纲.md) | **主线文档**：方案设计（ADR）、功能设计（F1–F9）、代码优化（含实测热点）、产品哲学 |
| [docs/记忆写入准则.md](docs/记忆写入准则.md) | **写入侧判断标准**：该记/不该记、条目形状、当前落地边界（读侧已做，写侧待补） |
| [docs/行业记忆系统深度调研-2026-11-27.md](docs/行业记忆系统深度调研-2026-11-27.md) | 腾讯/Anthropic/OpenAI/微软/AWS/阿里/华为与 Coding Agent 的记忆系统调研 |
| [docs/竞品深度分析-2026-11-03.md](docs/竞品深度分析-2026-11-03.md) | 四家同类系统的源码级对比、反诘与借鉴落地对照 |
| [docs/设计借鉴-冲突与交互.md](docs/设计借鉴-冲突与交互.md) | 冲突的生命周期设计、五个可借鉴机制、四个交互界面 |
| [docs/DSH接入方式对比.md](docs/DSH接入方式对比.md) | 四家插件的接入形态（进程/打包/工具面/注入面/采集面/UI）与我们该抄什么 |
| [bench/README.md](bench/README.md) | 基准口径、预算阈值与已知的成本下限 |

---

**License：尚未声明**（仓库根目录无 `LICENSE`，`package.json` 为 `private`）——复用前请先确认授权，补上许可证之前不提供任何明示或默示许可。
