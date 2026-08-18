# NexusMemory 产品需求文档 PRD

## 项目名称

NexusMemory

## 产品定位

下一代对话驱动型语义上下文引擎。

NexusMemory 是一个本地优先、白盒、可审计、可由多 AI 客户端共享维护的长期记忆底座。它以只读原始数据为冰山底座，以 OKF Markdown 语义索引为动态可写层，通过图拓扑激活、轻量混合检索、多模态降维治理、并发写入队列和人类审计机制，持续把日常对话沉淀为可复用的结构化上下文。

---

## 1. 产品背景与目标

### 1.1 核心痛点

传统“大模型 + 知识库”方案在个人知识管理、敏捷开发、长期项目记忆场景中存在以下问题：

- 无状态：用户与 AI 长期对话后，知识库本身不会随交互变聪明。
- 重资产冷启动：传统 chunking 和 embedding 破坏原始上下文连续性，维护成本高。
- 上下文爆炸：知识规模扩大后，全局召回会浪费 token，并造成 Lost in the Middle。
- 多文件摄入不稳定：批量导入时直接让模型通读大文件，容易超时、遗漏和重复消耗 token。
- 多模态资产失明：架构图、流程图、截图、PDF 内嵌图片等关键资产常被文本管线忽略。
- 关键词断裂：仅靠 SQLite LIKE/FTS 命中，在近义词、错别字、长尾描述下容易脱靶。
- 多客户端写冲突：Cursor、Claude Code、Windsurf 等同时挂载 MCP Server 时可能并发修改同一 OKF 节点。
- 知识熵增：关系边不断追加后，如果没有置信度、时间戳和衰减策略，图谱会逐渐变成低质量乱网。

### 1.2 产品愿景

NexusMemory 要实现“一次轻量扫描、多轮对话复利、人类绝对主权”的长效记忆体系：

- 原始数据永久只读，不被 AI 污染。
- 语义索引持续演进，但每次变更可追溯、可回滚、可审计。
- 对话本身成为知识增长的主路径。
- 图拓扑激活只唤醒局部上下文，避免全库灌入。
- 轻量混合检索兜底语义召回，避免图谱因词不匹配而断裂。
- 多模态资产先转译为事实性描述，再作为 OKF 节点进入语义网络。
- 人类对合并、别名、独立性和知识冲突拥有最终裁决权。

---

## 2. 系统架构

### 2.1 总体架构

```text
                        ┌────────────────────────┐
                        │   人类用户 / AI 客户端   │
                        │ Cursor / Claude / IDE   │
                        └───────────┬────────────┘
                                    │ MCP tools
                                    ▼
                        ┌────────────────────────┐
                        │   NexusMemory Server   │
                        │ Local MCP + Queue       │
                        └─────┬────────────┬─────┘
                              │            │
          ┌───────────────────▼──┐      ┌──▼───────────────────┐
          │ 1. 原始数据层 Raw    │      │ 2. 语义索引层 OKF    │
          │ storage/raw/         │      │ storage/index/       │
          │ 绝对只读             │      │ Markdown + YAML      │
          └──────────┬───────────┘      └──┬───────────────────┘
                     │                     │
                     ▼                     ▼
          ┌───────────────────┐      ┌────────────────────────┐
          │ 3. 资产降维层      │      │ 4. 拓扑与检索加速层     │
          │ image/pdf assets   │      │ SQLite + FTS/BM25      │
          │ Vision captions    │      │ optional embeddings    │
          └───────────────────┘      └──────────┬─────────────┘
                                                │
                                                ▼
                                     ┌────────────────────────┐
                                     │ Git 审计 + 人类提议队列 │
                                     │ branch / merge review  │
                                     └────────────────────────┘
```

### 2.2 双层读写分离

#### 原始数据层

- 路径：`storage/raw/`
- 类型：PDF、网页剪藏、Markdown、代码、图片、截图、历史手稿等。
- 权限：系统级只读。AI 工具不得修改、覆盖、重命名、删除原始文件。
- 职责：提供可信来源、哈希校验和必要片段读取。

#### 语义索引层

- 路径：`storage/index/`
- 类型：OKF Markdown + YAML Front Matter。
- 权限：由 MCP 写入工具受控修改。
- 职责：存储节点、摘要、别名、父级锚点、关系边、原始来源绑定和时效信息。

#### 加速层

- 路径：`storage/nexus.db`
- 类型：SQLite。
- 职责：拓扑查询、别名命中、BM25/FTS 检索、提议队列、摄入状态、锁状态。
- 约束：SQLite 不是事实源；损坏后必须能从 OKF Markdown 重建。

---

## 3. 核心功能需求

## 3.1 阶段一：骨架冷启动

### 3.1.1 功能目标

新数据源导入时，系统不做传统固定切片，而是通过“两步摄入 + 持久化队列 + 增量缓存”生成初始语义骨架。

### 3.1.2 两步摄入流程

本阶段借鉴分阶段摄入的开源实践，但不持久化模型不可审计的隐式推理链。系统只保存结构化分析草稿、写入计划和最终 OKF 节点。

#### 第一步：分析阶段

输入：

- Raw 文件路径。
- 文件 SHA256。
- 抽取出的文本预览。
- 多模态资产的事实性描述。

输出：

- 结构化分析草稿。
- 候选实体。
- 候选 claims。
- 候选父级锚点。
- 候选关系边。
- 需要人工确认的不确定点。

要求：

- 分析阶段不得直接写入 `storage/index/`。
- 分析结果落入 `storage/ingest/<job_id>/analysis.json`。
- 分析结果必须是 JSON，可校验、可重放。
- 单个大文件可拆为多个分析任务，但最终写入阶段必须统一合并。

#### 第二步：写入阶段

输入：

- `analysis.json`
- 当前 OKF 图谱快照。
- 相似节点检测结果。

输出：

- 新建或更新的 OKF Markdown 节点。
- SQLite 拓扑更新。
- Git commit。
- 可能的人类审计 proposal。

要求：

- 写入阶段由专门工具序列执行，不能由 LLM 直接拼接文件。
- 每个节点写入必须是原子操作。
- 批量写入必须经过 mutation queue 顺序执行。
- 写入失败时必须能回滚或通过 `rebuild_index()` 恢复一致性。

### 3.1.3 持久化摄入队列

所有导入任务必须进入摄入队列。

状态机：

```text
pending -> analyzing -> analyzed -> writing -> committed
                         │            │
                         ▼            ▼
                      failed      needs_review
```

任务字段：

- `job_id`
- `raw_file_path`
- `raw_sha256`
- `status`
- `analysis_path`
- `created_at`
- `updated_at`
- `error_message`
- `source_client`

验收标准：

- 批量导入 100 个文件时，单个文件失败不影响其他文件。
- Server 重启后可继续未完成摄入任务。
- 同一 SHA256 文件不会被重复分析。

### 3.1.4 SHA256 增量缓存

系统必须维护 Raw 文件级增量缓存。

规则：

- 如果 `path + sha256` 未变化，跳过分析和写入。
- 如果 `path` 相同但 `sha256` 变化，创建新的摄入任务。
- 如果 `sha256` 相同但 `path` 变化，记录为同源文件别名，不重复消耗 LLM token。
- 缓存状态进入 SQLite `raw_sources` 表。

---

## 3.2 阶段二：多模态与图片资产降维治理

### 3.2.1 功能目标

让 PDF 内嵌图片、Markdown 图片、网页截图、架构图、流程图等非文本资产进入 OKF 语义网络，避免关键视觉知识被忽略。

### 3.2.2 资产抽取范围

必须支持：

- PDF 内嵌图片。
- Markdown 本地图片引用。
- HTML/网页剪藏中的图片。
- 独立图片文件：PNG、JPG、JPEG、WEBP。

可延后支持：

- 视频关键帧。
- Office 文档内嵌图。
- Figma、Draw.io 等专有格式。

### 3.2.3 降维路径

流程：

1. 从 Raw 文件中抽取图片资产，落入受控缓存目录 `storage/assets/`。
2. 为每个资产计算 SHA256。
3. 调用 Vision Model 或本地 OCR/版面分析工具生成事实性描述。
4. 生成 `type: "asset/image"` 的 OKF 节点。
5. 将资产节点挂载到来源文件节点、项目锚点或相关概念节点。

事实性描述要求：

- 只描述图中可见事实。
- 区分确定事实和模型推测。
- 不得把视觉描述写成未经证实的业务结论。
- 必须记录来源文件、页码或 Markdown 引用位置。

### 3.2.4 图片资产 OKF 示例

```markdown
---
type: "asset/image"
id: "assets/traffic_controller_architecture_001"
name: "交通控制器架构图 001"
aliases: []
parent_hubs:
  - "traffic/light_project_v1"
raw_sources:
  - path: "storage/raw/specs/traffic_controller.pdf"
    sha256: "..."
    locator: "page:7,image:2"
asset:
  kind: "image"
  asset_path: "storage/assets/traffic_controller_architecture_001.png"
  asset_sha256: "..."
  description_model: "vision-model-name"
  description_created_at: "2026-06-26T00:00:00+08:00"
connections:
  - target: "traffic/controller_state_machine"
    relation: "illustrates"
    created_at: "2026-06-26T00:00:00+08:00"
    confidence: 0.86
    weight: 0.75
updated_at: "2026-06-26T00:00:00+08:00"
---

# 交通控制器架构图 001

事实性描述：

- 图中包含交通灯控制器、传感器输入、状态机模块、信号输出模块。
- 状态机模块与黄灯、绿灯、红灯输出存在连接关系。
- 图中未出现罚款规则或法律处罚逻辑。
```

验收标准：

- PDF 或 Markdown 中的图片不会被静默忽略。
- 图片节点能通过 `activate_context()` 被召回。
- 图片描述与业务推断分离。
- 同一图片 SHA256 不重复生成节点。

---

## 3.3 阶段三：对话即演进

### 3.3.1 功能目标

知识库的丰富和完善伴随用户日常聊天自然发生。AI 在回答问题的同时，应在工具层受控地更新语义索引。

### 3.3.2 写入工具

常驻 MCP 工具：

- `create_node()`
- `update_node()`
- `add_relation()`
- `create_anchor()`
- `create_proposal()`

触发条件：

- 对话产生稳定新结论。
- 发现新旧文档之间的观点冲突。
- 发现多个零散知识点共享上位概念。
- 用户显式纠正旧知识。
- 视觉资产描述与已有节点存在强关联。

### 3.3.3 显式冲突管理

系统必须允许保留冲突，而不是强行统一。

关系边支持：

- `contradict`
- `supports`
- `extends`
- `part_of`
- `illustrates`
- `derived_from`
- `supersedes`
- `related_to`

要求：

- `contradict` 关系必须在上下文激活中优先保留。
- 冲突边必须包含 `created_at`、`confidence` 和来源。
- 高风险冲突可进入人类审计队列。

---

## 3.4 阶段四：隐式父级锚点推导

### 3.4.1 功能目标

系统不依赖物理文件夹分类，而是由模型和工具共同推导知识的空间局部性。

### 3.4.2 锚点创建规则

当满足以下条件之一时，系统应建议或创建父级锚点：

- 多个节点长期共同出现在同一会话或同一 Raw 文件中。
- 多个节点共享项目背景、技术规范或业务目标。
- 多个节点被同一个图片/架构图资产连接。
- 用户在对话中明确使用上位概念。

### 3.4.3 多归属网络

单个叶子节点可以属于多个父级锚点。

示例：

- `traffic/yellow_light` 属于 `traffic/light_project_v1`。
- 同时属于 `legal/traffic_compliance_review`。
- 也可以与 `assets/traffic_controller_architecture_001` 建立 `illustrated_by` 关系。

验收标准：

- 锚点创建不依赖目录结构。
- 命中叶子节点时能自动激活父级锚点。
- 节点支持多父级。

---

## 3.5 阶段五：运行时上下文控制与双轨混合检索

### 3.5.1 功能目标

在防止上下文爆炸的同时，避免因关键词不匹配导致图谱激活失败。

### 3.5.2 双轨检索架构

#### 第一轨：符号与拓扑检索

由 SQLite 负责：

- 精确 ID 命中。
- name / aliases 命中。
- FTS5 或 BM25 文本命中。
- 边关系扩展。
- 父级锚点激活。

#### 第二轨：轻量语义召回

当第一轨置信度不足时启用：

- 本地轻量 embedding 模型，如 `bge-small`。
- 或 SQLite 向量扩展。
- 或用户自备 embedding API。

语义召回只负责找候选叶子节点，不直接决定最终上下文。最终仍通过 SQLite 图拓扑激活父级锚点和邻接关系。

### 3.5.3 检索流程

```text
用户问题
  │
  ▼
关键词 / alias / FTS 命中
  │
  ├── 命中充分 -> SQLite 图扩展
  │
  └── 命中不足 -> 轻量语义召回 -> 候选叶子节点 -> SQLite 图扩展
                                                        │
                                                        ▼
                                           token 预算排序与剪枝
                                                        │
                                                        ▼
                                            2k-5k token 上下文包
```

### 3.5.4 Token 剪枝规则

优先级：

1. 直接命中节点。
2. 父级锚点。
3. `contradict`、`supersedes`、`supports` 等高信号关系。
4. 图片资产事实性描述。
5. Raw 文件片段。
6. 低置信度、长期未激活关系。

默认预算：

- 常规问答：2k-5k tokens。
- 深度分析：可由客户端显式提高。
- 超预算时必须返回剪枝报告。

验收标准：

- 近义词、错别字或长尾描述仍能召回候选节点。
- 语义召回命中后必须通过图拓扑激活父级锚点。
- 默认不会加载全量索引。

---

## 3.6 阶段六：人类触发确认机制

### 3.6.1 功能目标

通过非阻塞提议和人类审计面板，防止 AI 幻觉、同义词泛滥、错误合并和低质量关系污染知识库。

### 3.6.2 提议类型

- `merge_nodes`：两个节点疑似重复。
- `alias_absorb`：新名称适合作为旧节点别名。
- `keep_independent`：用户确认两个概念应保持独立。
- `relation_review`：高风险关系需要确认。
- `knowledge_merge`：并发写冲突或 Git 分支冲突需要人工合并。
- `decay_review`：长期未激活、低置信度关系建议清理或降权。

### 3.6.3 用户动作

| 动作 | 执行效果 |
| --- | --- |
| 一键准许 | 合并新旧概念，批量重写 OKF YAML 关系链。 |
| 保持独立 | 记录用户裁决，未来不再重复提示。 |
| 别名吞噬 | 将新名称写入旧节点 `aliases`。 |
| 接受关系 | 保留或增强关系边。 |
| 降权关系 | 降低关系边 `confidence` 或 `weight`。 |
| 删除关系 | 从 OKF 和 SQLite 中移除关系边，并 Git commit。 |
| 知识合并 | 对并发分支中的冲突 OKF 节点进行人工合并。 |

验收标准：

- 相似节点不被静默合并。
- 用户裁决会被持久化。
- 所有审计动作都有 Git commit。

---

## 3.7 阶段七：跨平台共享记忆 MCP Server

### 3.7.1 功能目标

NexusMemory 作为标准 MCP Server 运行，允许不同 AI 客户端共享同一套本地记忆。

### 3.7.2 客户端范围

首版目标：

- Cursor
- Claude Code
- Windsurf
- 其他支持 MCP 的本地客户端

### 3.7.3 MCP 工具分组

查询类：

- `search_nodes(query, limit)`
- `get_node(id)`
- `activate_context(query, token_budget)`

摄入类：

- `enqueue_ingest(raw_path)`
- `get_ingest_job(job_id)`
- `run_ingest_job(job_id)`

写入类：

- `create_node(input)`
- `update_node(id, patch)`
- `add_relation(source, target, relation_type, metadata)`
- `create_anchor(input)`

审计类：

- `list_proposals(status)`
- `decide_proposal(id, action)`
- `resolve_knowledge_merge(id, resolution)`

维护类：

- `rebuild_index()`
- `validate_index()`
- `inspect_locks()`
- `retry_failed_jobs()`

---

## 4. 并发写入、锁机制与知识合并

### 4.1 功能目标

解决多客户端、多 Agent 同时写入时的文件冲突、SQLite 冲突和语义冲突。

### 4.2 Mutation Queue

所有写入必须进入统一 mutation queue。

队列约束：

- 同一 OKF 文件的 mutation 严格串行。
- 不同 OKF 文件的 mutation 可并行，但最终 SQLite 写入需事务化。
- 每个 mutation 记录来源客户端、session、工具名、目标节点和原因。

### 4.3 排他锁

锁粒度：

- 文件锁：`storage/index/<node>.md`
- SQLite 行锁语义：`nodes.id`
- 图关系锁：`source + target + relation_type`

锁状态：

```text
free -> acquired -> committing -> released
                 │
                 ▼
              stale
```

要求：

- 锁必须带 TTL，避免 Server 崩溃后永久占用。
- 写入前检查目标文件最新 Git revision。
- 写入后校验 OKF 与 SQLite 一致。

### 4.4 Git 分支冲突处理

当检测到逻辑冲突或同一节点并发修改不可自动合并时：

1. 自动创建临时分支，如 `nexus/conflict/<proposal_id>`。
2. 将冲突变更提交到该分支。
3. 在人类审计队列中生成 `knowledge_merge` 提议。
4. 用户选择保留版本、合并版本或手动编辑。
5. 合并结果进入主索引分支并提交。

验收标准：

- 同一节点并发写入不会直接覆盖。
- 冲突能进入人类审计，而不是静默失败。
- Git log 能追踪每次写入来源。

---

## 5. OKF 数据规范

### 5.1 节点文件规范

路径即 ID：

- 文件路径：`storage/index/traffic/yellow_light.md`
- 节点 ID：`traffic/yellow_light`

### 5.2 YAML Front Matter 完整示例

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
    created_at: "2026-06-25T08:15:00+08:00"
    updated_at: "2026-06-25T08:15:00+08:00"
    last_activated_at: "2026-06-26T09:00:00+08:00"
    confidence: 1.0
    weight: 0.9
    evidence:
      - source: "storage/raw/specs/traffic_rule.pdf"
        sha256: "..."
        locator: "page:12"
  - target: "legal/penalty_rules"
    relation: "triggers_fine_if_violated"
    created_at: "2026-06-25T08:15:00+08:00"
    updated_at: "2026-06-25T08:15:00+08:00"
    last_activated_at: null
    confidence: 0.8
    weight: 0.65
    decay:
      policy: "review_after_days"
      review_after_days: 365
raw_sources:
  - path: "storage/raw/specs/traffic_rule.pdf"
    sha256: "..."
    locator: "page:12,chapter:3"
created_at: "2026-06-25T08:15:00+08:00"
updated_at: "2026-06-26T09:00:00+08:00"
---

# 黄灯运行策略

关于黄灯运行逻辑的高纯度知识摘要。
```

### 5.3 关系边字段

必填：

- `target`
- `relation`
- `created_at`
- `confidence`

推荐：

- `updated_at`
- `last_activated_at`
- `weight`
- `evidence`
- `decay`

字段含义：

- `confidence`：系统或人类对该关系真实性的置信度，范围 0-1。
- `weight`：运行时上下文激活权重，范围 0-1。
- `last_activated_at`：最近一次进入上下文包的时间。
- `decay`：关系衰减策略，用于 lint 和人类审计。

### 5.4 节点类型

首版支持：

- `concept`
- `claim`
- `project`
- `hub`
- `file`
- `decision`
- `asset/image`

后续可扩展：

- `asset/table`
- `asset/video_keyframe`
- `person`
- `organization`
- `api`
- `code/module`

---

## 6. SQLite Schema

SQLite 是拓扑与检索加速层，不是事实源。

```sql
CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    raw_file_path TEXT,
    yaml_metadata TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    confidence REAL DEFAULT 1.0,
    weight REAL DEFAULT 1.0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_activated_at TIMESTAMP,
    evidence_json TEXT,
    decay_json TEXT,
    UNIQUE(source, target, relation_type),
    FOREIGN KEY(source) REFERENCES nodes(id),
    FOREIGN KEY(target) REFERENCES nodes(id)
);

CREATE TABLE aliases (
    alias TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    normalized_alias TEXT NOT NULL,
    FOREIGN KEY(node_id) REFERENCES nodes(id)
);

CREATE TABLE raw_sources (
    path TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    file_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_ingested_at TIMESTAMP,
    ingest_status TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE ingest_jobs (
    job_id TEXT PRIMARY KEY,
    raw_file_path TEXT NOT NULL,
    raw_sha256 TEXT NOT NULL,
    status TEXT NOT NULL,
    analysis_path TEXT,
    source_client TEXT,
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE assets (
    asset_id TEXT PRIMARY KEY,
    asset_path TEXT NOT NULL,
    asset_sha256 TEXT NOT NULL,
    source_raw_path TEXT NOT NULL,
    locator TEXT,
    okf_node_id TEXT,
    description_model TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    decided_at TIMESTAMP
);

CREATE TABLE mutation_queue (
    mutation_id TEXT PRIMARY KEY,
    target_node_id TEXT,
    target_path TEXT,
    operation TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    source_client TEXT,
    source_session TEXT,
    status TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMP,
    finished_at TIMESTAMP,
    error_message TEXT
);

CREATE TABLE locks (
    lock_key TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE VIRTUAL TABLE node_fts USING fts5(
    id UNINDEXED,
    name,
    aliases,
    summary
);
```

可选向量表：

```sql
CREATE TABLE embeddings (
    node_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    vector BLOB NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(node_id) REFERENCES nodes(id)
);
```

---

## 7. Lint、TTL 与知识衰减

### 7.1 功能目标

控制知识图谱熵增，发现低置信、长期未激活、缺乏证据或疑似过期的关系。

### 7.2 Lint 规则

必须检查：

- OKF `id` 与路径是否一致。
- YAML 必填字段是否完整。
- `connections.target` 是否存在。
- `confidence` 是否在 0-1。
- `weight` 是否在 0-1。
- Raw 文件 hash 是否匹配。
- 图片资产 hash 是否匹配。
- 关系是否长期未激活且低置信度。
- 是否存在重复 alias。
- 是否存在孤岛节点。

### 7.3 衰减策略

系统不应自动删除知识，但可以生成审计提议。

建议规则：

- `confidence < 0.4` 且 365 天未激活：生成 `decay_review`。
- `confidence < 0.2` 且无 evidence：建议删除关系。
- 被用户确认过的 `keep_independent` 不参与同义合并提示。
- `contradict` 边不自动衰减，但可提示复核。

验收标准：

- Lint 能输出可操作报告。
- 低质量关系进入 proposal，而不是静默删除。
- 人类操作后 Git commit 可追溯。

---

## 8. 安全、审计与恢复

### 8.1 Git-Backed 审计

`storage/index/` 必须初始化为独立 Git 仓库。

每次写入必须自动 commit。

Commit 示例：

```text
feat(index): update traffic/yellow_light from cursor_session_abc
```

### 8.2 Rebuild Capability

系统必须提供 `rebuild_index`：

- 扫描所有 OKF Markdown。
- 解析 YAML Front Matter。
- 重建 `nodes`、`edges`、`aliases`、`node_fts`。
- 恢复图片资产索引。
- 校验 Raw 和 asset hash。

目标：

- 中小规模索引两秒内重建。
- 大规模索引可增量重建。

### 8.3 数据主权

系统默认本地闭环：

- OKF 文件本地存储。
- SQLite 本地存储。
- Git 本地审计。
- Raw 文件本地只读。

外部依赖只允许用户显式配置：

- LLM API。
- Vision Model API。
- Embedding API。

---

## 9. MVP 范围

### 9.1 必须实现

- OKF Markdown 事实源。
- SQLite 拓扑缓存。
- SHA256 Raw 增量缓存。
- 持久化摄入队列。
- 两步摄入：分析草稿 + 原子写入。
- 图片资产抽取与 `asset/image` 节点。
- MCP 查询工具。
- MCP 写入工具。
- 双轨混合检索：SQLite FTS/BM25 + 可选轻量语义召回。
- 局部图谱激活。
- Mutation Queue。
- 文件锁和锁 TTL。
- Git 自动审计。
- 人类审计 proposal。
- `rebuild_index()`。
- `validate_index()`。
- 关系边 `created_at`、`confidence`、`weight`、`last_activated_at`。

### 9.2 可以延后

- 图形化审计面板。
- 高质量 PDF 版面还原。
- 视频关键帧摄入。
- 多用户权限系统。
- 云端同步。
- 高级向量索引调优。

### 9.3 明确不做

- 直接修改 Raw 文件。
- 静默合并疑似重复概念。
- 把全文塞进 SQLite。
- 以向量数据库替代 OKF 事实源。
- 无锁并发写入。
- 无 Git commit 的索引修改。
- 自动删除低置信知识而不经人类审计。

---

## 10. 验收清单

项目进入日常试用前，必须满足：

- Raw 文件只读策略通过测试证明。
- 未变化 SHA256 文件不会重复摄入。
- 批量摄入任务可恢复、可重试、可隔离失败。
- 分析阶段不直接写 OKF。
- 写入阶段原子化更新 OKF、SQLite 和 Git。
- PDF/Markdown 图片可生成 `asset/image` 节点。
- 图片事实性描述可被上下文激活。
- 关键词脱靶时，轻量语义召回能找到候选叶子节点。
- 候选叶子节点能通过 SQLite 激活父级锚点。
- 默认上下文包控制在 2k-5k tokens。
- 多客户端并发写入不会覆盖同一 OKF 文件。
- 写冲突能生成 `knowledge_merge` 提议。
- 所有索引变更都有 Git commit。
- SQLite 损坏后可从 OKF 重建。
- `contradict` 关系被保留并优先进入上下文。
- 低置信、长期未激活关系可被 lint 发现并进入审计。
- 人类对合并、独立、别名、衰减和知识合并拥有最终裁决权。

---

## 11. 推荐实施顺序

1. 建立 OKF Markdown 事实源和 SQLite schema。
2. 实现 `rebuild_index()` 与 `validate_index()`。
3. 实现 Raw SHA256 缓存和摄入队列。
4. 实现两步摄入：分析 JSON 和原子写入。
5. 实现 MCP 查询工具和局部图谱激活。
6. 实现 FTS/BM25 和可选轻量语义召回。
7. 实现 MCP 写入工具、Mutation Queue 和文件锁。
8. 实现 Git 自动审计。
9. 实现图片资产抽取、Vision 描述和 `asset/image` 节点。
10. 实现 proposal、人类裁决和知识合并。
11. 实现 TTL/Decay lint 和低质量关系审计。
12. 做多客户端并发、恢复和性能测试。

---

## 12. 附录：用户级 / 项目级作用域（对话扩展）

> 本节是对 PRD 主体"单一共享记忆"模型的对话扩展（本次开发新增需求）。
> 主体章节仍以无作用域的扁平索引为基线；启用作用域后，知识按平面组织。

### 12.1 目标

支持"用户级别与项目级别的知识沉淀与关联"：一个用户挂多个项目时，
记忆按平面隔离，不互相污染；项目知识可通过显式边桥接用户级记忆。

### 12.2 平面定义

| 平面 | 节点 id 前缀 | 内容 |
|---|---|---|
| 用户级 | `user/` | 跨项目的个人知识：偏好、习惯、长期事实 |
| 项目级 | `projects/<pid>/` | 单项目知识；`projects/<pid>` 本身是该项目锚点（hub） |
| 全局（兼容） | 无前缀 | 分层前的存量节点，所有作用域可见，可逐步迁移 |

### 12.3 规则

- 作用域由节点 id 前缀确定（`user/...`、`projects/<pid>/...`）。
- 检索（`search_nodes` / `activate_context`）接受可选 `scope` 参数：
  `"user"` 或 `"project:<pid>"`；缺省为全量。
- 全局存量节点在任意作用域下可见（向后兼容，不强制迁移）。
- 跨平面关联使用普通关系边：项目节点连接 `user/` 节点后，项目作用域的
  激活会沿边把用户级记忆一并带出。
- 相似节点检测按作用域隔离：`user/` 内的节点不与 `projects/<pid>/` 内的
  节点互相提议合并。
- 客户端（如 DSH 插件）通过配置声明当前项目，引导模型按作用域检索与沉淀。

### 12.4 实施

- `src/core/scope.ts`：作用域解析、判定与 SQL 过滤片段。
- `search_nodes` / `activate_context` / `detectSimilarNodes` 增加 scope 支持。
- DSH 插件：`project` 配置项 + system prompt 引导说明。
