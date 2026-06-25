# NexusMemory 具体实施计划

## 0. 执行原则

本计划严格以 PRD 为边界，目标是把 NexusMemory 落成一个本地优先、对话驱动、可审计、可被 MCP 客户端共享的语义上下文引擎。

核心约束：

- 原始数据层只读：`storage/raw/` 只允许读取和哈希校验，不允许 AI 工具写入、切片覆盖或修改。
- 语义索引层可写：`storage/index/` 使用 OKF Markdown + YAML Front Matter 作为唯一事实源。
- SQLite 只做拓扑加速：`storage/nexus.db` 不存全文知识正文，只存节点、边和 YAML 备份。
- Git 审计必须内建：所有索引变更都必须落入 Git commit。
- 上下文必须局部激活：默认只加载命中的局部子图和必要 Raw 文件片段，目标控制在 2k-5k tokens。
- 人类拥有最终主权：疑似重复、合并、别名吞噬、保持独立等操作必须进入非阻塞提议队列，由用户确认。

## 1. 推荐技术栈

首版建议使用 TypeScript + Node.js 实现 MCP Server，原因是 MCP 生态、文件系统操作、SQLite、YAML、Git 调用和本地 CLI 集成较直接。

基础依赖：

- Runtime：Node.js 20+
- 语言：TypeScript
- MCP：`@modelcontextprotocol/sdk`
- SQLite：`better-sqlite3`
- YAML Front Matter：`gray-matter`
- Markdown：普通 Markdown 文件，正文不进入 SQLite 全文表
- Git：调用本机 `git` CLI
- 测试：Vitest
- CLI：`commander` 或 `tsx` 直接执行脚本

可选依赖：

- PDF 文本读取：`pdf-parse`
- 网页剪藏读取：`@mozilla/readability` + `jsdom`
- 代码文件扫描：按后缀白名单读取，不做向量切片
- 相似度检测：首版使用文本归一化 + trigram/Jaro-Winkler；后续可接入用户自备 embedding API

## 2. 目标目录结构

```text
.
├── IMPLEMENTATION_PLAN.md
├── package.json
├── tsconfig.json
├── src/
│   ├── server/
│   │   ├── mcp-server.ts
│   │   └── tools.ts
│   ├── core/
│   │   ├── okf.ts
│   │   ├── graph.ts
│   │   ├── context-activation.ts
│   │   ├── bootstrap.ts
│   │   ├── evolution.ts
│   │   ├── proposals.ts
│   │   └── audit.ts
│   ├── storage/
│   │   ├── raw-store.ts
│   │   ├── index-store.ts
│   │   └── sqlite.ts
│   ├── cli/
│   │   ├── bootstrap.ts
│   │   ├── rebuild-index.ts
│   │   └── inspect.ts
│   └── types/
│       └── schema.ts
├── storage/
│   ├── raw/
│   │   └── .gitkeep
│   ├── index/
│   │   └── .gitkeep
│   ├── proposals/
│   │   └── .gitkeep
│   └── nexus.db
├── tests/
│   ├── okf.test.ts
│   ├── graph.test.ts
│   ├── context-activation.test.ts
│   ├── rebuild-index.test.ts
│   └── mcp-tools.test.ts
└── scripts/
    ├── init-storage.ts
    └── rebuild-index.ts
```

说明：

- `storage/raw/`：用户放入原始 PDF、网页、代码、手稿。系统只读。
- `storage/index/`：OKF Markdown 节点目录。必须单独初始化为 Git 仓库，便于只审计索引层。
- `storage/proposals/`：人类审计提议队列，使用 JSON 或 Markdown 存储待处理提议。
- `storage/nexus.db`：SQLite 拓扑缓存，可随时从 `storage/index/` 重建。

## 3. 数据模型

### 3.1 OKF Markdown Front Matter

每个节点文件是唯一事实源，路径即 ID。例如：

```markdown
---
type: "concept"
id: "traffic/yellow_light"
name: "黄灯运行策略"
aliases:
  - "黄灯过渡期"
  - "Yellow Light Logic"
parent_hubs:
  - "traffic/light_project_v1"
connections:
  - target: "traffic/green_light"
    relation: "succeeds"
  - target: "legal/penalty_rules"
    relation: "triggers_fine_if_violated"
raw_sources:
  - path: "storage/raw/specs/traffic_rule.pdf"
    sha256: "..."
    excerpt_hint: "chapter:3,page:12"
created_at: "2026-06-26T00:00:00+08:00"
updated_at: "2026-06-26T00:00:00+08:00"
---

# 黄灯运行策略

高纯度知识摘要。
```

字段要求：

- `id` 必须等于相对路径去掉 `.md` 后的值。
- `type` 首版支持 `concept`、`claim`、`project`、`hub`、`file`、`decision`。
- `raw_sources` 只保存原始文件路径、哈希和定位提示，不复制全文。
- `connections` 表示从当前节点指向目标节点的语义边。
- `parent_hubs` 是快捷字段，重建 SQLite 时会转为 `part_of` 边。
- `aliases` 用于别名吞噬，不能创建重复实体。

### 3.2 SQLite Schema

首版表结构：

```sql
CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    raw_file_path TEXT,
    yaml_metadata TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(source, target, relation_type),
    FOREIGN KEY(source) REFERENCES nodes(id),
    FOREIGN KEY(target) REFERENCES nodes(id)
);

CREATE TABLE IF NOT EXISTS aliases (
    alias TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    normalized_alias TEXT NOT NULL,
    FOREIGN KEY(node_id) REFERENCES nodes(id)
);

CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    decided_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target);
CREATE INDEX IF NOT EXISTS idx_edges_relation ON edges(relation_type);
CREATE INDEX IF NOT EXISTS idx_aliases_normalized ON aliases(normalized_alias);
```

说明：

- `nodes.yaml_metadata` 是恢复用备份，不作为全文检索库。
- `aliases` 只为快速命中别名，不改变 OKF 事实源地位。
- `proposals` 记录人类审计状态，实际提议正文同时落盘到 `storage/proposals/`。

## 4. MCP 工具定义

NexusMemory Server 首版暴露以下 MCP tools。

### 4.1 查询类工具

`search_nodes(query, limit?)`

- 输入：关键词、别名、节点名或 ID 片段。
- 输出：候选节点列表、命中原因、简化关系。
- 约束：只查 SQLite，不触发 LLM。

`activate_context(query, token_budget?)`

- 输入：用户问题和 token 预算，默认 5000。
- 流程：SQLite 命中叶子节点 -> 扩展父级锚点 -> 加载相关 OKF 摘要 -> 选择必要 Raw 文件片段。
- 输出：局部子图、OKF 摘要、Raw 引用片段、被剪枝的节点数量。

`get_node(id)`

- 输入：OKF 节点 ID。
- 输出：Front Matter、Markdown 正文和邻接边。

### 4.2 写入类工具

`create_node(type, id, name, summary, raw_sources?, parent_hubs?)`

- 创建新的 OKF Markdown。
- 写入 SQLite。
- 触发相似节点检测。
- 如有高相似候选，写入 proposal，不阻塞对话。
- 成功后触发 Git commit。

`update_node(id, patch)`

- 修改 YAML 或正文摘要。
- 不允许修改 `id` 与文件路径，除非走合并流程。
- 成功后重建该节点相关 SQLite 记录。
- 成功后触发 Git commit。

`add_relation(source, target, relation_type)`

- 修改源 OKF 文件的 `connections`。
- 同步 SQLite `edges`。
- 支持 `part_of`、`contradict`、`extends`、`supports`、`succeeds` 等关系。
- 成功后触发 Git commit。

`create_anchor(name, reason, child_node_ids, type?)`

- 自动创建 `hub` 或 `project` 节点。
- 将多个叶子节点挂载到新父级锚点。
- 若疑似重复，生成审计提议。

### 4.3 人类审计工具

`list_proposals(status?)`

- 列出待处理、已通过、已拒绝、已别名吞噬的提议。

`decide_proposal(id, action)`

- `approve_merge`：批量重写关联 OKF YAML，将新概念合并入旧概念。
- `keep_independent`：记录独立决策，未来不再重复提示。
- `alias_absorb`：将新名称加入旧节点 `aliases`。
- 每个动作都必须 Git commit。

### 4.4 维护类工具

`rebuild_index()`

- 扫描所有 OKF Markdown 的 YAML Front Matter。
- 清空并重建 SQLite 的 `nodes`、`edges`、`aliases`。
- 目标：中小规模索引在两秒内完成。

`validate_index()`

- 校验 ID 与路径一致。
- 校验 YAML 必填字段。
- 校验边的目标节点存在。
- 校验 Raw 文件路径存在且 hash 匹配。
- 输出 lint 报告，不自动修复。

## 5. 核心流程设计

### 5.1 冷启动 Bootstrap

输入：`storage/raw/` 下一个或多个文件。

流程：

1. 读取文件元信息和 SHA-256。
2. 根据文件类型抽取可读文本预览。
3. 让 LLM 做高层扫描，只提炼一级实体、核心 claims、全局大纲。
4. 生成初始 OKF 节点。
5. 建立 `raw_sources` 绑定关系。
6. 写入 SQLite 拓扑。
7. Git commit：`feat(index): bootstrap raw source <file>`

不做：

- 不进行固定 chunking。
- 不写回 Raw 文件。
- 不把全文写进 SQLite。
- 不追求一次性穷尽所有细节。

验收：

- 每个 Raw 文件至少产生一个 `file` 或 `hub` 节点。
- 核心实体和 claims 有独立 OKF 节点。
- `rebuild_index()` 后 SQLite 内容与 OKF 一致。

### 5.2 对话驱动演进

输入：用户与 MCP 客户端的日常对话。

流程：

1. 客户端调用 `activate_context()` 获取局部上下文。
2. LLM 基于局部上下文回答问题。
3. 当对话产生新结论、新冲突、新连接时，LLM 调用：
   - `update_node()`
   - `add_relation()`
   - `create_node()`
   - `create_anchor()`
4. 工具层写入 OKF 与 SQLite。
5. 工具层执行 Git commit。
6. 若检测到疑似重复，写入 proposal，等待用户后续处理。

验收：

- 对话后 OKF 节点可被精确更新。
- `contradict` 关系能被显式保留。
- 写入失败时必须回滚文件与 SQLite 状态。

### 5.3 隐式父级锚点推导

触发条件：

- 多个叶子节点在对话中反复共现。
- 多个节点共享项目背景、技术规范、业务目标或同一 Raw 文件。
- LLM 明确识别出上位概念。

流程：

1. LLM 调用 `create_anchor()`。
2. 工具层先执行相似节点检测。
3. 无冲突则创建 `hub/project` 节点。
4. 将叶子节点写入新锚点的 `connections` 或叶子节点的 `parent_hubs`。
5. 同步 SQLite。
6. Git commit。

验收：

- 单个叶子节点可挂载多个父级锚点。
- `activate_context()` 命中叶子节点时能自动带出父级锚点。
- 锚点创建不依赖物理文件夹结构。

### 5.4 局部图谱激活

输入：用户问题。

流程：

1. SQLite 对 `nodes.name`、`aliases`、`id` 和边关系进行本地命中。
2. 得到候选叶子节点。
3. 以候选节点为中心做有限深度拓扑扩展：
   - 向上：优先父级锚点 `part_of`。
   - 横向：保留 `contradict`、`supports`、`extends` 等强相关边。
   - 向下：只取锚点下最相关的少量子节点。
4. 根据 token 预算排序和剪枝。
5. 读取选中 OKF Markdown 摘要。
6. 根据 `raw_sources.excerpt_hint` 读取必要 Raw 片段。
7. 返回 2k-5k tokens 的上下文包。

排序建议：

- 直接命中节点权重最高。
- 父级锚点次高。
- `contradict` 边优先保留，避免抹平冲突。
- 长正文 OKF 摘要优先于 Raw 长片段。
- Raw 文件只加载命中页、章节或附近文本窗口。

验收：

- 默认不会加载全量 `storage/index/`。
- 命中叶子节点时能自动带出父级 Raw 绑定。
- token 预算不足时输出明确的剪枝报告。

### 5.5 人类触发确认机制

提议类型：

- `merge_nodes`：两个节点疑似同义或重复。
- `alias_absorb`：新名称更适合作为旧节点别名。
- `keep_independent`：用户明确判定两个概念独立。
- `relation_review`：高风险关系，例如 `contradict` 或跨项目强连接。

流程：

1. 写入类工具执行前或执行后进行相似度检测。
2. 相似度超过阈值时生成非阻塞 proposal。
3. proposal 同时写入 SQLite 与 `storage/proposals/<id>.json`。
4. 用户后续通过 `decide_proposal()` 表决。
5. 工具层批量修改 OKF。
6. 同步 SQLite。
7. Git commit。

相似度首版策略：

- 规范化中文/英文空格、大小写、符号。
- 完全包含、编辑距离、共同 token、别名命中。
- 阈值先使用规则评分，后续可接入用户自备 embedding API。

验收：

- 疑似 `[[红绿灯项目]]` 与 `[[信号灯改造计划]]` 时能生成提议。
- `[一键准许]` 能合并节点并重写边。
- `[保持独立]` 会记录决策，避免重复提示。
- `[别名吞噬]` 会写入 `aliases` 并支持后续搜索命中。

### 5.6 MCP Server 跨平台共享

流程：

1. 本地启动 NexusMemory MCP Server。
2. Cursor、Claude Code、Windsurf 等 MCP 客户端挂载该 server。
3. 所有客户端共享同一 `storage/index/` 与 `storage/nexus.db`。
4. 每次工具写入都带上 `session_id`、`client_name` 和 `reason`。
5. Git commit message 记录来源。

示例 commit：

```text
feat(index): update traffic/yellow_light from cursor_session_abc
```

验收：

- 多客户端可以读取同一套记忆。
- 任一客户端写入后，其他客户端通过 SQLite 重建或刷新即可读取。
- Git log 能追溯每次修改来源。

## 6. 模块拆分

### 6.1 `okf.ts`

职责：

- 解析 Markdown Front Matter。
- 序列化 OKF Markdown。
- 校验 ID、路径、必填字段。
- 增删改 `aliases`、`parent_hubs`、`connections`。

关键函数：

- `readOkfNode(filePath)`
- `writeOkfNode(node)`
- `validateOkfNode(node)`
- `nodeIdToPath(id)`
- `pathToNodeId(path)`

### 6.2 `sqlite.ts`

职责：

- 初始化 SQLite schema。
- 节点、边、别名、提议的 CRUD。
- 事务封装。

关键函数：

- `initDb()`
- `upsertNode(node)`
- `upsertEdge(edge)`
- `replaceNodeEdges(nodeId, edges)`
- `transaction(fn)`

### 6.3 `graph.ts`

职责：

- 从 SQLite 读取拓扑。
- 执行有限深度图扩展。
- 提供父级锚点、冲突边、多归属查询。

关键函数：

- `findCandidates(query)`
- `getParents(nodeId)`
- `getNeighbors(nodeId, relationTypes?)`
- `expandSubgraph(seedIds, options)`

### 6.4 `context-activation.ts`

职责：

- 将用户问题转为局部上下文包。
- 控制 token 预算。
- 读取 OKF 摘要与 Raw 片段。
- 输出剪枝报告。

关键函数：

- `activateContext(query, budget)`
- `rankNodes(nodes, query)`
- `buildContextPackage(subgraph, budget)`
- `estimateTokens(text)`

### 6.5 `bootstrap.ts`

职责：

- 扫描 Raw 文件。
- 抽取文本预览。
- 调用 LLM 生成骨架节点。
- 写入 OKF、SQLite 和 Git。

关键函数：

- `scanRawSources()`
- `extractPreview(rawFile)`
- `generateSkeleton(rawFile, preview)`
- `persistSkeleton(nodes)`

### 6.6 `evolution.ts`

职责：

- 写入类 MCP 工具的业务编排。
- 保证 OKF、SQLite、Git 三者一致。
- 写失败时回滚。

关键函数：

- `createNode(input, sourceSession)`
- `updateNode(id, patch, sourceSession)`
- `addRelation(input, sourceSession)`
- `createAnchor(input, sourceSession)`

### 6.7 `proposals.ts`

职责：

- 检测相似节点。
- 生成、读取、执行人类审计提议。
- 记录 `keep_independent` 决策。

关键函数：

- `detectSimilarNodes(candidate)`
- `createProposal(type, payload)`
- `decideProposal(id, action)`
- `applyMerge(payload)`
- `applyAliasAbsorb(payload)`

### 6.8 `audit.ts`

职责：

- 初始化 `storage/index/.git`。
- 执行 git add/commit。
- 写入来源信息。
- 读取审计历史。

关键函数：

- `ensureIndexGitRepo()`
- `commitIndexChange(message, metadata)`
- `getAuditLog(limit)`

## 7. 迭代计划

### Milestone 1：仓库与存储骨架

目标：建立可运行的本地工程骨架。

任务：

- 初始化 Node.js + TypeScript 项目。
- 创建 `storage/raw/`、`storage/index/`、`storage/proposals/`。
- 将 `storage/index/` 初始化为独立 Git 仓库。
- 实现 SQLite schema 初始化。
- 实现 OKF 读写和基础校验。

验收：

- `npm test` 可运行。
- `scripts/init-storage.ts` 可重复执行且幂等。
- `storage/index/.git` 存在。

### Milestone 2：OKF 与 SQLite 重建闭环

目标：让 Markdown 成为事实源，SQLite 可随时重建。

任务：

- 实现 `readOkfNode()`、`writeOkfNode()`。
- 实现 `rebuild_index()`。
- 实现 `validate_index()`。
- 覆盖节点、边、别名、父级锚点的重建逻辑。

验收：

- 删除 `storage/nexus.db` 后可 100% 重建。
- 边关系与 YAML `connections` 一致。
- `parent_hubs` 能被转换为 `part_of` 边。

### Milestone 3：MCP 查询工具

目标：客户端可以查询并激活局部上下文。

任务：

- 接入 MCP SDK。
- 实现 `search_nodes()`。
- 实现 `get_node()`。
- 实现 `activate_context()` 初版。
- 实现 token 估算和剪枝报告。

验收：

- MCP 客户端能挂载 server。
- 用户问题命中叶子节点时返回父级锚点。
- 默认上下文控制在 2k-5k tokens。

### Milestone 4：MCP 写入工具与 Git 审计

目标：对话可以推动索引演进。

任务：

- 实现 `create_node()`。
- 实现 `update_node()`。
- 实现 `add_relation()`。
- 实现 `create_anchor()`。
- 每次写入后自动 commit。
- 写入失败时回滚。

验收：

- OKF 文件、SQLite、Git commit 三者一致。
- `contradict` 关系可写入并被查询保留。
- Commit message 包含客户端和 session 来源。

### Milestone 5：Bootstrap 冷启动

目标：新 Raw 文件可生成初始语义骨架。

任务：

- 实现 Raw 文件扫描和 SHA-256。
- 实现 PDF、Markdown、文本、代码文件预览抽取。
- 定义 LLM skeleton prompt。
- 生成 `file/hub/concept/claim` 节点。
- 绑定 `raw_sources`。

验收：

- 导入一个 Raw 文件后可生成初始 OKF 节点。
- 不产生固定切片文件。
- 不修改 Raw 文件。

### Milestone 6：人类审计提议

目标：防止同义词泛滥和静默污染。

任务：

- 实现相似节点检测。
- 实现 proposal 存储。
- 实现 `list_proposals()`。
- 实现 `decide_proposal()` 三种动作：
  - `approve_merge`
  - `keep_independent`
  - `alias_absorb`
- 实现批量重写边与 alias 更新。

验收：

- 疑似重复节点会产生非阻塞提议。
- 用户表决后 OKF、SQLite、Git 都更新。
- `keep_independent` 决策能抑制重复提示。

### Milestone 7：稳定性、性能与发布

目标：首个可长期使用的本地版本。

任务：

- 增加文件锁，避免多客户端同时写坏索引。
- 增加备份和恢复流程。
- 增加更完整的 lint。
- 增加性能测试：1k、10k OKF 节点重建和查询。
- 编写 MCP 客户端接入文档。

验收：

- `rebuild_index()` 在中小规模数据下接近两秒目标。
- 并发写入不会破坏 OKF。
- README 提供 Cursor、Claude Code、Windsurf 挂载示例。

## 8. LLM Prompt 契约

### 8.1 Bootstrap Prompt 输出契约

LLM 必须输出结构化 JSON，不能直接写文件：

```json
{
  "nodes": [
    {
      "type": "concept",
      "id": "traffic/yellow_light",
      "name": "黄灯运行策略",
      "summary": "高层摘要",
      "aliases": [],
      "parent_hubs": [],
      "connections": [],
      "raw_sources": []
    }
  ]
}
```

工具层负责校验和落盘。

### 8.2 Dialogue Evolution Prompt 契约

系统提示应明确要求：

- 如果对话产生稳定新结论，调用 `update_node()` 或 `create_node()`。
- 如果发现新旧观点冲突，调用 `add_relation(..., relation_type="contradict")`。
- 如果多个知识点共享上位概念，调用 `create_anchor()`。
- 如果不确定，优先生成 proposal，不直接合并。
- 不允许修改 Raw 文件。

## 9. 测试计划

单元测试：

- OKF YAML 解析和序列化。
- ID 与路径映射。
- SQLite schema 初始化。
- 边去重。
- alias 命中。
- token 预算剪枝。

集成测试：

- 创建节点 -> 写 OKF -> 写 SQLite -> Git commit。
- 修改节点 -> rebuild -> 数据一致。
- 添加 `contradict` 边 -> activate_context 保留冲突关系。
- 创建锚点 -> 叶子节点被父级激活。
- proposal 表决 -> 批量重写 OKF。

回归测试：

- SQLite 删除后重建。
- YAML 字段缺失时 lint 报错。
- Raw 文件 hash 不匹配时 lint 报错。
- 多客户端连续写入不会丢数据。

性能测试：

- 1k 节点 rebuild。
- 10k 节点 search。
- 10k 节点局部图谱激活。
- 大 Raw 文件只读取必要片段。

## 10. 安全与一致性策略

写入事务顺序：

1. 获取文件锁。
2. 读取当前 OKF。
3. 生成新 OKF 内容。
4. 写临时文件。
5. 原子替换目标 OKF。
6. SQLite transaction 更新节点和边。
7. `git add` + `git commit`。
8. 释放文件锁。

失败处理：

- OKF 写入失败：不更新 SQLite。
- SQLite 更新失败：回滚 OKF 临时替换，或立即执行 `rebuild_index()` 恢复一致性。
- Git commit 失败：保留文件变更，但标记 audit warning，下一次写入前必须修复。

权限策略：

- MCP 写入工具只允许访问 `storage/index/` 和 `storage/proposals/`。
- Raw Store 只暴露读取 API。
- 所有 Raw 写入需求都应被拒绝并返回明确错误。

## 11. 首版 MVP 范围

必须包含：

- OKF Markdown 事实源。
- SQLite 拓扑缓存。
- `rebuild_index()`。
- MCP 查询工具：`search_nodes()`、`get_node()`、`activate_context()`。
- MCP 写入工具：`create_node()`、`update_node()`、`add_relation()`。
- Git 自动审计。
- 基础 proposal：重复节点检测、别名吞噬、保持独立。

可以延后：

- 高质量 PDF 页码级定位。
- embedding API 相似度。
- 图形化审计面板。
- 多用户权限系统。
- 高级网页剪藏格式保真。

明确不做：

- 向量数据库作为首要索引。
- 全文灌入 SQLite。
- 自动修改 Raw 文件。
- 静默合并相似概念。
- 无 Git 审计的索引写入。

## 12. 关键验收清单

项目可进入日常试用前，必须满足：

- Raw 文件只读策略可通过测试证明。
- 任意 OKF 变更都有 Git commit。
- SQLite 可从 OKF 完整重建。
- 对话写入能创建、更新、连接节点。
- `contradict` 关系被保留并能进入上下文。
- 命中叶子节点时能自动激活父级锚点。
- 默认上下文包不会加载全量索引。
- 疑似重复概念进入 proposal，而不是静默污染索引。
- MCP Server 可被至少一个客户端成功调用。

## 13. 推荐开发顺序

1. 初始化工程、目录、SQLite schema。
2. 实现 OKF 读写与 `rebuild_index()`。
3. 实现 MCP 查询工具。
4. 实现局部图谱激活。
5. 实现写入工具和 Git 审计。
6. 实现 Bootstrap。
7. 实现人类审计 proposal。
8. 做性能、并发、恢复能力加固。

这个顺序的关键是先保证“Markdown 事实源 + SQLite 可重建”闭环成立，再接入 MCP 和 LLM。只要这个闭环稳定，后续的对话演进、锚点推导和人类审计都可以逐步增强，而不会破坏数据主权和可恢复性。
