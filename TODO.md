# NexusMemory TODO

## P0/P1 注入链路（2026-12-06）

- [x] `capture` 与 `injectMemory` 拆开；关闭注入不再关闭自动捕获。
- [x] 动态记忆块按 agent/session 隔离，注册在 `agent.ctx.systemPrompt.section`，
  不再使用插件全局单槽。
- [x] 召回 query 改为最近 8 条消息 / 2000 字符，压缩后清空历史。
- [x] 注入稳定层接入确定性 `memory-index`（≤160 token，给动态命中留 ≥80 token）。
- [x] 注入动态层支持一跳图扩展（最多 12 节点，扩展出的 hub/project 不占正文）。
- [x] 入选节点渲染 `contradict` / `supersedes` / `distinct_from` 关系行。
- [x] RRF 后可选时效软加权（插件默认 30 天半衰期，地板 0.5，保留审计字段）。
- [ ] 捕获按 `turn/end` 批量 + `(session, turn, rule, statement)` 幂等，
  减少每条 user 消息一次 Git commit 的碎片。
- [ ] 重启 DSH Web Host 后做真机验证：双会话不串、`injectMemory=false` 仍捕获、
  稳定索引/图扩展/关系行确实进入注入。

## P2：能力评测（优先）

- [ ] 新增 `bench/capability.mjs` 与固定 fixture：
  - 抽取、多跳、更新、时序、弃答五类；
  - 离线指标：`recall@5`、注入精度、旧值泄漏率、注入 token；
  - 可选端到端：答案正确率、弃答准确率、记忆开/关 token 对比；
  - 先做 20–30 道中文小题，离线部分进 CI。
- [ ] 为稳定索引、图扩展、关系渲染、时效衰减各保留一条回归用例，
  防止后续调参把当前收益吃掉。

## P2：生命周期与审计

- [ ] 软删/恢复：默认 tombstone（`storage/trash/` 或 `deleted_at`），
  检索/注入排除，增加 restore；物理清理单独命令、默认 dry-run，
  文档明确 Git 历史仍保留。
- [ ] 时间窗最小实现：OKF 可选 `valid_from` / `valid_to`，`nexus_query`
  支持 `as_of`；`supersedes` 时把旧节点 `valid_to` 设为新节点 `valid_from`。
  不复制六态时效，等真实需求出现再扩展。
- [ ] 写入收据：追加式 `storage/audit/receipts.jsonl` 或 SQLite 表，
  记录 operation / node_id / disposition / conflicts / session / source_hash。
- [ ] 面板展示每条注入的来源路径：稳定索引 / 直接命中 / 图扩展 / 关系行，
  便于排查“为什么模型看到了这条”。

## Done（2026-12-06）：来源有效性 + 常驻索引

- 来源有效性（P1）：`raw_sources[].sha256` 在召回时校验（按 size/mtime 缓存），
  源变更/丢失时在上下文中提示并降权（changed×0.8 / missing×0.7），不隐藏。
- `review_source` 提议：`lint-sources` 扫描 changed/missing，人工可
  `mark_stale`（保留内容、标待复核）、`accept_current_source`（核对后刷新 sha、
  清 stale、记人工确认）或 `dismiss_source_review`；pending/stale/rejected 去重。
- 常驻索引（P0 的 representation 层）：`memory-index` / MCP
  `nexus_query action=index` 按预算生成最近决策、枢纽、最近更新、待复核；
  确定性规则、不调 LLM、不写库。
- SQLite 补索引：`nodes(updated_at)`、`proposals(status,type)`、`aliases(node_id)`。
- 新增 9 个测试（`tests/freshness.test.ts`），全套 187 通过；bench 无回退。

## Done（本轮）

- 中文召回修复：FTS 索引加入 CJK 2-gram 列（`node_fts.bigrams`），查询侧
  bigram 展开——"黄灯策略" 可召回 "黄灯运行策略"（此前空结果）。存量库
  迁移：FTS5 虚拟表不支持 ALTER，initDb 检测缺列时 DROP 重建，`rebuild-index`
  填充。3 个新测试。
- Proposal 动作补全（PRD §3.6.3）：`delete_relation`（删边）/ `downgrade_relation`
  （降权）/ `accept_relation`（确认，可强化）——decay_review / relation_review
  提议现在有完整裁决闭环。5 个新测试。
- `approve_merge` 补全（PRD §3.6.3）：`mergeNodes` 完整合并——
  内容/别名/来源/出边去重合并进 target；全库重写指向 source 的入边与
  parent_hubs（防重复边）；删除 source（OKF 文件 + SQLite 级联 + FTS +
  assets），source id 保留为 target 别名可追溯；一次 Git commit。3 个新测试。
- 用户级 / 项目级作用域分层（PRD 附录 §12）：
  - `user/`（用户级）与 `projects/<pid>/`（项目级）平面；存量无前缀节点全局可见。
  - `search_nodes` / `activate_context` / 相似检测支持 `scope` 参数（"user" / "project:<pid>"）。
  - 跨平面显式边桥接：项目激活沿边带出用户级记忆。
  - DSH 插件 `project` 配置 + 引导；PRD 附录、README、6 个新测试（共 23 个）。
- `remember` 对话沉淀工具（PRD §3.3）：AI 在对话中一句话把事实沉淀为
  claim/decision/concept 节点，自动生成节点名，幂等复用，走完整写入管线
  （mutation 队列 + 锁 + 相似检测 + Git 审计）。MCP 工具 `remember` + CLI
  `npm run remember`。共 21 个 MCP 工具。
- 检索反馈闭环（PRD §3.4.2/§3.5.4/§5.3/§7.3）：
  - `activate_context` 写回 `last_activated_at`；共同激活边 `weight += 0.05`（OKF + SQLite + Git 一次 commit）。
  - `activation_events` 表记录每次激活（审计 + 共现挖掘原料）。
  - `lint-retrieval decay` / MCP `lint_decay`：低置信度 / 长期未激活 / 无 evidence 边 → `decay_review` 提议（`contradict` 不衰减，pending 去重）。
  - `lint-retrieval anchors` / MCP `suggest_anchors`：高频共现节点对 → `suggest_anchor` 提议（跳过已有共享 hub / 已有 pending）。
  - `keep_independent` 裁决持久化到 `suppressed_pairs`，相似检测不再提示被裁决的对。
  - 新增 MCP 工具 `create_proposal` / `lint_decay` / `suggest_anchors` / `list_activation_events`（共 20 个）。
  - 修复 `expandSubgraph` 重复边、`package.json` `bin` 路径错误。
- DeepSeek Harness 插件适配：`dsh-plugin/`（bundle + `--patch` dev overlay），20 个工具原生注册，复用编译产物、无子进程。
- 记忆正确性保障（本轮新增）：
  - OKF 节点支持 `confidence` / `source_type` / `verified_by` / `verified_at` 来源标注。
  - `remember` 默认把对话记忆标记为 `conversation` / `none`，ingest 节点标记为 `raw`。
  - `activate_context` 输出 `Source type` / `Confidence` / `Verified by` / `Raw sources` / `Evidence edges`。
  - `search_nodes` 对低置信、无来源记忆降权。
  - 新记忆与旧记忆话题重叠且极性相反时，自动生成 `conflict_review` proposal。
  - 新增 `tests/memory-quality.test.ts` 3 个测试。

## P1: 写入侧显著性（Anthropic 的“该记/不该记”）

- [x] `assessSalience`（Step 0）：`durable` / `ephemeral` / `pointer` 规则分类，
  写入 `capture` outcome + `salience_counts` + 收据提示；**不据此丢弃**。
- [x] 真实会话校准：100 个会话 / 1630 条消息，收紧宽泛触发词后 9 条候选，
  0 条 `ephemeral`；`backfill-history` 干跑输出 salience 分布与命中 trigger。
- [ ] 扩大样本（`eager` 档 / 更多会话），确认 `ephemeral` 的误杀率后再决定是否丢弃。
- [x] `remember` 支持 `source` / `observed_at` / `fact_kind`：`config` 必须有来源，
  `state` 默认记录观察时间；召回上下文渲染 `Fact kind` / `Source` / `Observed at`。
- 判断标准见 [docs/记忆写入准则.md](docs/记忆写入准则.md)。

## P1: 配置事实 / 当前状态的后续行为（2026-12-06）

- [ ] `state` 老化：`observed_at` 超过阈值（默认 30 天，可配）时降权，并生成
  `refresh_state` 提议；不自动删除，也不静默改写。
- [ ] `config` 召回偏好：带 `source` 的配置事实优先展示来源；配置变化时按
  `source` 定位复核。注意 `source` 是字符串、不做 hash 校验；需要文件级校验时
  仍用 `raw_sources`。
- [ ] 状态刷新闭环：新增 `refresh_state` 动作（或 `updateNode` 的专用路径），
  更新 `observed_at` 时保留旧值/历史，避免“刷新即覆盖”。
- [ ] `remember` 幂等复用目前不会更新新传入的 `source` / `observed_at`；
  决定是否补“仅在字段缺失时填充”，避免重复写。
- [ ] 检索支持 `fact_kind` 过滤（`kind=config|state`）并补测试。
- [x] 把 `memory-index` 默认接进 DSH 每轮注入（`injectStableIndex`，小预算），
  这是解决“模型不主动调工具”的下一步。

## P1: Replace Provider Stubs With Real Capabilities

- Add a PDF text extraction provider.
  - Start with `pdf-parse` or a local CLI-backed parser.
  - Preserve the current rule that raw files are read-only.
  - Store only previews, source locators, and OKF summaries, not full raw text in SQLite.
- Add a Vision description provider for image assets.
  - Generate factual descriptions for `asset/image` nodes.
  - Separate visible facts from model assumptions.
  - Keep `metadata-only` as the fallback provider.
- Add semantic retrieval provider support.
  - Keep FTS/BM25 as the default.
  - Add a configurable embedding provider interface.
  - Support local small models or user-supplied embedding APIs without making vectors the source of truth.

## P2: Strengthen Writes, Review, and Conflict Handling

- Complete proposal actions.
  - Implement full graph reference rewrites for `approve_merge`.
  - Persist `keep_independent` suppression decisions.
  - Add actions for relation review, downgrade, delete, and decay review.
- Upgrade the mutation queue.
  - Add a worker loop.
  - Add retry/backoff for failed mutations.
  - Add recovery for interrupted writes.
- Implement Knowledge Merge.
  - Detect non-auto-mergeable OKF conflicts.
  - Create conflict proposals.
  - Add branch-based conflict storage and human resolution flow.
- Harden Git audit handling.
  - Block new writes when the nested OKF index has unresolved changes.
  - Surface audit failures as actionable errors.

## P3: Testing, Performance, and Production Hardening

- Add MCP integration tests that call the stdio server.
- Add CLI command tests for P0 commands.
- Add concurrent write tests for same-node and different-node mutations.
- Add raw read-only policy tests.
- Add batch ingest tests where one failed file does not stop the batch.
- Add performance tests:
  - 1k-node rebuild.
  - 10k-node search.
  - 10k-node context activation.
- Add fixture-based tests for Markdown image extraction.
- Add larger OKF lint coverage for stale low-confidence edges.

## Deferred Product Work

- Build a graphical human audit panel.
- Add high-fidelity PDF layout parsing, such as MinerU-backed extraction.
- Add video keyframe ingest.
- Add multi-user permissions.
- Add cloud sync only if it can preserve local-first data ownership.
