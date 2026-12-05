# dsh-prime-memory 调研与 NexusMemory 优化建议

> 2026-12-06 · 源码基线：`drscrewdriver/dsh-prime-memory` commit `f3b4cb8`（package 0.29.5）。
> 本文是“源码核对 + 对照本项目”的决策文档，不是 README 摘要。
> 外部项目：[GitHub 仓库](https://github.com/drscrewdriver/dsh-prime-memory) · [中文 README](https://github.com/drscrewdriver/dsh-prime-memory/blob/main/README.md)

---

## 0. 结论先行

### 0.1 值得学，但不能整体照搬

`dsh-prime-memory` 是目前 DSH 生态里完成度最高的记忆插件之一：它不是“检索 + 工具”这么简单，而是把**记忆的进入、在场、退场、重建、评测**都做成了产品闭环。它真正强的地方有四块：

1. **自动在场**：每轮 `agent/pre-step` 注入，用户能看见“上下文注入 · memory”，模型不用先想起来调工具。
2. **生命周期**：L0 捕获 → L1 原子记忆 → L2 场景 → L3 画像，配合渐进阈值、闲置兜底、会话隔离。
3. **可治理**：软删/恢复、取代链、时效分级、冲突冻结、决策凭证。
4. **可验证**：自带 DSH-MemBench、recall@5、注入精度、token 成本，改插件前后能回归。

但它的**写入主链路依赖 LLM 蒸馏**。这与 NexusMemory 的三条硬约束（真源人可读可版本化、默认不调 LLM、人保留最终裁决权）直接冲突。照搬会把我们最大的差异——“23ms 级确定性写入、Git 可审计、零模型成本”——换成“每轮后台调用模型、失败要重试、结果不可复现”。

**判断：学它的“产品闭环”，不学它的“LLM 蒸馏引擎”。**

### 0.2 当前最该修的不是新功能

源码对照后发现三个比“再加一层记忆”更紧急的问题：

| 级别 | 问题 | 证据 | 影响 |
|---|---|---|---|
| **P0** | 捕获逻辑被包在 `if (config.injectMemory)` 里 | [`dsh-plugin/index.js:319`](../dsh-plugin/index.js#L319)、[`:643-744`](../dsh-plugin/index.js#L643-L744) | 关掉注入 = 连自动捕获也关掉，和配置语义相反 |
| **P0** | 记忆块只有一个全局 `memory` 变量，没有按 agent/session 隔离 | [`dsh-plugin/index.js:317`](../dsh-plugin/index.js#L317)、[`:433-446`](../dsh-plugin/index.js#L433-L446) | 多会话并发时，A 项目可能看到 B 项目刚刷新的记忆块 |
| **P0** | 插件层没有测试，全部 178 个测试都在 core | `tests/` 现状 | 上面两个问题不会被现有 CI 发现 |

第二个问题不是“代码风格”，而是**信任边界**。DSH 的 `systemPrompt.section()` 文档明确说：section 注册在**调用上下文的作用域**；scoped section 会遮蔽同名 global section。当前插件在 `apply(ctx)` 的全局上下文注册，`text` 回调不接收 `AssembleContext`，所有会话共用同一个 `memory.text`。因此必须按 agent 注册，或至少按 `context.scope` 取块。

### 0.3 推荐顺序

```text
P0 隔离与信任（1–2 天）
  ├─ 拆分 capture 与 injectMemory
  ├─ 每 agent/session 独立记忆块与作用域
  └─ 插件级双会话回归测试
        ↓
P1 在场与判断（3–5 天）
  ├─ 最近 8 条消息构造 query（不再只取 200 字符）
  ├─ 稳定索引/画像 + 动态命中双层注入
  ├─ RRF 后加时效软加权（30 天半衰期，地板 0.5）
  └─ 捕获按 turn 批量 + 幂等
        ↓
P2 生命周期与评测（1–2 周）
  ├─ valid_from/valid_to + as_of
  ├─ 软删/恢复（不依赖 Git 考古）
  ├─ 写入收据 / 审计流水
  └─ NexusBench：抽取/多跳/更新/时序/弃答五类能力
```

---

## 1. Prime Memory 真实实现（源码核对）

### 1.1 分层管线

| 层 | 实现 | 默认 | 备注 |
|---|---|---|---|
| **L0 捕获** | `session/event` 的 `turn/end`，只收真实 `source.kind === 'user'`；助手消息可剥代码块 | 开 | 写入前 8 类脱敏；当前版本 L0 正文已“写停”，历史读面由 DRSC 承接 |
| **L1 抽取** | LLM 从切片抽原子记忆，再让 LLM 做去重决策：`store/update/merge/skip/conflict` | 开 | 每条记录有决策凭证 `l1_receipts` |
| **L2 场景** | 距上次整合新增 ≥5 条触发，LLM 把同主题记忆合成场景块 | 开 | 最多 12 个场景 |
| **L3 画像** | 每 20 条新记忆蒸馏一次用户/团队画像 | 开 | 画像进稳定区，动态召回进消息侧 |
| **召回** | `agent/pre-step` 合成 user message；同会话去重；压缩后重置 | 开 | 每轮最多 5 条 / 2000 字符 / 5 秒超时 |
| **存储** | `records/*.jsonl` 为事实源，SQLite 检索，Markdown 是投影 | — | 与我们的“Markdown 即真源”相反 |

关键源码：

- 捕获与 turn 归并：[`src/hooks/capture.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/hooks/capture.ts#L140-L196)
- 渐进门槛与闲置兜底：[`src/pipeline/trigger.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/pipeline/trigger.ts#L12-L65)
- 消息侧注入与去重/压缩：[`src/hooks/recall.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/hooks/recall.ts#L451-L756)
- 召回去重存储：[`src/store/recall-dedupe.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/store/recall-dedupe.ts#L34-L129)

### 1.2 召回策略：不是“纯 FTS”

- 默认 `embedding.enabled=false`，但 `recall.strategy` 默认是 `hybrid`；向量源不可用时降级关键词。
- 支持 4 路：FTS/BM25、向量、图谱、时效；RRF `k=60`，每路先按 `max(2×limit, 20)` 截断。
- 时效衰减：`score × max(0.5, 0.5^(天数/半衰期))`，默认半衰期 30 天；老记忆最多损失一半排序分，不会沉底。
- 图谱是 L1 的派生投影，不提供直写图表的公共 API；纠正 = 改源 + 重投。

源码：[`src/store/search-utils.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/store/search-utils.ts#L20-L94)、[`src/store/l1.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/store/l1.ts#L960-L1040)。

### 1.3 生命周期与治理

- **软删/恢复**：默认 `memory_delete` 只退场，保留主表行 + 索引撤出；`records-restore` 可找回；物理清理必须落快照并校验。
- **时效四轴**：退场方式、查询期派生状态、客观持续性、现实有效期分开；`expired` 与 `superseded` 不混为一谈。
- **冲突冻结**：默认关闭；开启时“拿不准”的冲突不自动覆盖，双方都入库，等人裁决；队列有上限和超时安全阀。
- **决策凭证**：每次 L1 去重记录“当时看到的有序候选池 + 结论”，可在事后追问“为什么合并/覆盖”。

参考 ADR：[消息侧注入](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/docs/adr/0001-recall-injection-message-side.md)、[触发与隔离](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/docs/adr/0003-distill-trigger-warmup-session-isolation.md)、[决策凭证](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/docs/adr/0006-l1-decision-receipts.md)、[时效分级](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/docs/adr/0022-expiry-tiering-and-validity.md)。

### 1.4 评测

`bench/` 不只是延迟测试，而是端到端能力基准：

- 20 个对话场景 × 6 核心题型（抽取/多跳/时序/更新/场景/弃答）+ 扩展题型；
- 工作流赛道 A/B 对照：完成度、反问、token、步骤；
- 检索层离线指标 `recall@5`、注入精度、作废信息泄漏；
- 生命周期赛道：门控、off 捕获、rebuild 保真、遗忘。

README 自报 0.8.5 基线被动注入召回率 78.1%、端到端 95.2%；这是**作者自建场景库的自报结果**，不是独立复现，读数字时要保留这个前提。

---

## 2. README 会让人高估的地方

| 宣传点 | 源码事实 | 对我们的含义 |
|---|---|---|
| “默认混合检索” | `embedding.enabled` 默认 false；hybrid 在无向量时降级关键词 | 不要以为它开箱就是语义检索 |
| “知识图谱” | `graph.enabled` 默认 false | 是可选投影，不是主链路 |
| “冲突冻结” | `conflictFreeze.enabled` 默认 false | 默认仍自动 update/merge |
| “本地嵌入” | `allowLocalModels` 默认 true，但 `embedding.enabled` false | 开箱不下载模型 |
| “技能结晶/外部记忆” | 默认关闭 | 大量能力是 opt-in |
| “完整测试” | tests 数量很大，但仍有配置项标注“预留未接线” | 读配置时要看是否真消费 |
| “L0 捕获” | 当前版本 L0 正文写停，依赖 DRSC 投影 | 重建边界比 README 复杂 |
| “95.2% 准确率” | 自建场景、同源判卷、B 组对照有限 | 只能当方向性证据，不能当通用结论 |

这不是否定项目，而是提醒：**它强在工程完成度，不是每个宣传点都默认生效**。我们学机制时要看默认值和真实调用链。

---

## 3. NexusMemory 当前基线

### 3.1 已验证的健康面

- `npm test`：**28 个文件 / 178 个测试全绿**（2026-12-06 复跑）。
- 已有能力：四路 RRF（exact/alias/like/fts）、CJK bigram、per-source cap、质量惩罚、图扩展、token 预算降级、冻结/取代/冲突提议、观察层、过程记忆、作用域、来源新鲜度（工作区未提交改动）。
- 真源：`storage/index/**.md` + 独立 Git；SQLite 可重建。这是 Prime 没有的优势。

### 3.2 关键差距

| 能力 | Prime | 当前 | 判断 |
|---|---|---|---|
| 动态召回 | pre-step 合成消息，按 agent 去重 | `systemPrompt.section`，单全局槽 | **保留 section，但必须按 agent 隔离** |
| 查询上下文 | 会话末尾 8 条消息 / 2000 字符 | 当前 user 消息截 200 字符 | 追问、代词、省略句召回弱 |
| 稳定画像 | L3 画像 + L2 场景导航 | 只有项目行；`memory-index.ts` 未接线 | 先做确定性索引，不调 LLM |
| 自动捕获 | turn 级、渐进阈值、闲置兜底 | 每条 user 消息立即写，且被注入开关包住 | 先拆开关，再谈批量 |
| 时间衰减 | 30 天半衰期 + 地板 0.5 | 无检索时效权重 | 低成本、可解释，建议加 |
| 写入收据 | 决策凭证 + 软删/恢复 | 有 mutation/proposal，但无统一收据 | 审计是我們的强项，应该补 |
| 评测 | 端到端能力基准 | 只有延迟/预算 | 最值得补的一块 |
| 插件测试 | 大量测试 | 插件层 0 测试 | P0 |

### 3.3 当前代码里的三个具体缺陷

#### 缺陷 A：关闭注入会关闭捕获

[`dsh-plugin/index.js:319`](../dsh-plugin/index.js#L319) 开始 `if (config.injectMemory)`，而捕获的 `capture()` 定义、事件订阅、`refresh()` 都在这个块里（[`:643-744`](../dsh-plugin/index.js#L643-L744)）。配置项语义是：

- `injectMemory`：是否每轮注入；
- `capture`：是否自动捕获。

两者正交。现在 `injectMemory: false` 会让 `capture: "light"` 也失效。这是语义 bug，不是取舍。

#### 缺陷 B：全局记忆块与全局作用域

[`dsh-plugin/index.js:317`](../dsh-plugin/index.js#L317)：

```js
let memory = { text: "", hash: "", tokens: 0 };
```

[`:354`](../dsh-plugin/index.js#L354)：

```js
let currentScope = config.project ? {...} : undefined;
```

[`:433-446`](../dsh-plugin/index.js#L433-L446)：

```js
const memorySection = () => {
  assemblyCalls += 1;
  return memory.text;
};
ctx.systemPrompt.section({ name: "nexusmemory-memory", order: 950, ... });
```

这三个变量都不按 agent/session 分键。DSH 的 section 是全局注册，所有 agent 的组装都会调用同一个 `memorySection`。当两个会话交错时：

1. 会话 A 的 `user/message` 刷新 `memory` 为 A 项目内容；
2. 会话 B 组装系统提示，读到 A 的 `memory.text`；
3. B 的注入块出现 A 的项目记忆。

同理，`currentScope` 被最后一个事件覆盖，后续刷新可能用错 scope。**这是跨项目泄漏风险，必须按 agent 隔离。**

#### 缺陷 C：查询只取当前消息的 200 字符

[`dsh-plugin/index.js:734`](../dsh-plugin/index.js#L734)：

```js
refresh(text.slice(0, 200));
```

用户说“那这个方案呢？”时，检索 query 只有这 6 个字，丢失上一轮讨论的对象。Prime 用末尾 8 条消息 / 2000 字符，正是为了解决这个问题。我们不需要照搬消息侧注入，但应该照搬**查询构造**。

---

## 4. P0：隔离与信任（先修，不新增功能）

### 4.1 拆分捕获与注入

目标结构：

```js
// 注入：独立开关
if (config.injectMemory) {
  registerMemorySection();
}

// 捕获：独立开关，不受 injectMemory 影响
if (config.capture !== "off") {
  ctx.on("session/event", onSessionEvent);
}
```

验收：

- `injectMemory=false, capture=light`：不注入，但显式“记住：……”仍落库；
- `injectMemory=true, capture=off`：注入正常，不自动写；
- 两个开关的四种组合都有测试。

### 4.2 每个 agent 一份记忆块与作用域

优先方案：在 `agent/created` 时用 **agent 自己的 ctx** 注册 scoped section。

```js
const memoryByAgent = new Map(); // agentId -> { text, hash, tokens, nodeIds }
const scopeByAgent = new Map();  // agentId -> { scope, projectId }

const registerForAgent = (agent) => {
  agent.ctx.systemPrompt.section({
    name: "nexusmemory-memory",
    order: 950,
    interpolate: false,
    text: () => memoryByAgent.get(agent.id)?.text ?? ""
  });
};

ctx.on("agent/created", ({ agent }) => registerForAgent(agent));
```

如果当前 DSH 版本的 `agent.ctx.systemPrompt.section` 不可用，退化为“全局 section + provider 按 `context.scope` 查表”，但**绝不能继续用单个 `memory` 变量**。

同时：

- `currentScope` 改为 `scopeByAgent` / `scopeBySession`；
- 刷新串行队列按 agent 分键，不再用一个全局 `busy/queued`；
- 静态使用规范继续放全局 section（稳定前缀），动态记忆放 agent scoped section。

验收（必须自动化）：

1. 构造两个 session/agent，cwd 分别映射到 `project:a` 与 `project:b`；
2. 交错触发 `user/message`；
3. 分别组装两次系统提示；
4. 断言 A 的块只含 `projects/a/` 节点，B 只含 `projects/b/`，且不含对方节点 id；
5. 重复 20 次，确认无内存增长、无重复 section 注册。

### 4.3 补插件级测试

当前 `tests/` 全是 core，`dsh-plugin/index.js` 没有测试。至少补：

- `normalizeConfig` 的非法值（mode/project/injectBudget/capture）；
- `injectMemory=false` 仍捕获；
- 双会话作用域隔离；
- `dispose` 后 section/事件/DB 都释放；
- 空库/无命中时不注入空块。

这是本次调研中**投入产出比最高的一步**：不用改检索算法，就能防住最严重的信任问题。

---

## 5. P1：让记忆更“在场”，但保持确定性

### 5.1 查询用最近 8 条消息，而不是 200 字符

在插件内存里维护每会话的环形缓冲：

```js
const historyBySession = new Map(); // sessionId -> [{ role, text, ts }]

function buildRecallQuery(sessionId, currentText) {
  const history = historyBySession.get(sessionId) ?? [];
  const tail = [...history.slice(-7), { role: "user", text: currentText }];
  const text = tail.map(m => m.text).join(" ").trim();
  return text.length > 2000 ? text.slice(-2000) : text;
}
```

注意：

- 只存 user/assistant 的纯文本，不存工具结果；
- 注入块自身不进入历史（防回声）；
- 会话结束/压缩时清理或保留最近 N 条，避免内存泄漏。

验收：构造“第一轮说方案名，第二轮只问‘这个呢？’”的样本，旧实现 recall=0，新实现能召回方案节点。

### 5.2 双层注入：稳定索引 + 动态命中

不要把所有东西都塞进 600 token。建议分账：

```text
<nexus_memory_context>
  [稳定层 ≤150 token]
    用户画像 / 项目画像 / 最近决策索引（来自 memory-index.ts）
  [动态层 ≤450 token]
    本轮检索命中（正文摘要 + 来源/置信度 + 冲突提示）
</nexus_memory_context>
```

你工作区里的 [`src/core/memory-index.ts`](../src/core/memory-index.ts#L61-L165) 已经是正确的起点：确定性、不调 LLM、可重建、有预算和 omitted。建议：

- 把它接进插件稳定层，预算 120–160 token；
- 固定优先“用户画像 / 项目画像 / 最近决策”，不要让它被“最近更新”占满；
- `hub`/`project` 锚点只做导航，不占动态正文预算；
- 动态层复用 `activateContext` 的图扩展/关系渲染，但加 `readOnly` 跳过激活回写；
- `omitted` 同时报告“检索上限截断”和“预算未展开”，不要只说后者。

现有 [`src/core/injection.ts:146`](../src/core/injection.ts#L146) 只调 `searchNodes`，没有图扩展、没有 raw 证据、没有 `contradict/supersedes` 关系行。这是“存了但讲不出来”的缺口，建议在 P1 一并补。

### 5.3 RRF 后加时效软加权

Prime 的做法可以低成本移植：

```js
const halfLifeDays = 30;
const floor = 0.5;
const ageDays = Math.max(0, (Date.now() - updatedAt) / 86400000);
const weight = Math.max(floor, 0.5 ** (ageDays / halfLifeDays));
candidate.score *= weight;
```

要求：

- 只在最终排序用，保留原始 `score` 和 `rank_score`，便于审计；
- `halfLifeDays=0` 关闭；
- 不用于去重候选、冲突检测候选；
- 老记忆最多损失一半分，不硬淘汰；
- 加配置项 `recallDecayHalfLifeDays`，默认 30。

验收：两个相关度接近的节点，新的排前；一个高度相关的老节点仍能进前 5；关闭后顺序与现在逐字一致。

### 5.4 捕获按 turn 批量 + 幂等

当前每个 `user/message` 立即 `captureText`，每条命中都走一次完整写入 + Git commit。建议：

- 缓存每个 session 的本轮用户消息；
- `turn/end` 时统一抽取、去重、最多写 2 条（light）；
- 幂等键 `(sessionId, turn, rule, normalizedStatement)`；
- 捕获仍只读 user，不默认读 assistant；`eager` 若扩展 assistant，必须先过滤工具回声；
- 失败只记日志，不影响对话。

这不会提高“智能”，但会显著减少碎片记忆和 commit 次数，也给未来“候选态”留出接缝。

### 5.5 画像不要用 LLM 生成

Prime 的 L3 是 LLM 蒸馏；我们不应复制。建议：

- `user/profile` / `projects/<pid>/profile` 作为**人可编辑**的稳定节点；
- 允许 CLI/面板从高置信 decision/claim 生成“候选画像”，人批准后写入；
- 注入时优先读人写画像，缺失时退化为 `memory-index` 的确定性索引；
- 画像与动态命中分开计预算，避免画像挤掉本轮证据。

这符合“判断 > 数据、可审计 > 聪明”。

---

## 6. P2：生命周期、审计与评测

### 6.1 时间窗：只加两字段，不复制六态

Prime 的四轴/六态很完整，但我们当前连 `valid_from/valid_to` 都没有。建议最小实现：

- OKF front matter 增加可选 `valid_from` / `valid_to`；
- 缺省 = 永久有效；
- `nexus_query` 增加 `as_of`，只返回该时刻有效的节点；
- `supersedes` 时把旧节点 `valid_to` 设为新节点 `valid_from`；
- 不改现有 `stale_since` / `refuted_at` 语义；
- 不引入 `expired_suspect` 等六态，等真实需求出现再说。

你工作区里已加入来源新鲜度（[`src/core/freshness.ts`](../src/core/freshness.ts#L165-L199)）和 `review_source` 提议，这是“证据本身变了”的确定性检查，方向正确。建议把它限制在维护/面板/显式索引路径，不要每轮对全库做 hash。

### 6.2 软删/恢复

当前 `delete_node` 直接删工作区文件与索引，Git 历史是唯一后悔药。Prime 的“默认可逆、不可逆要显式”值得学，但不必做快照系统：

- `delete_node` 默认改为 tombstone：移动到 `storage/trash/<id>.md` 或写 `deleted_at`；
- 检索/注入默认排除；
- `nexus_query` 增加 `restore` 或 `nexus_maintain restore`；
- 物理清理单独命令 + dry-run + 二次确认；
- 文档明确：Git 历史仍保留，tombstone 不是“真删除”。

验收：删除后搜不到；恢复后节点/边/别名/FTS 都回来；重建索引后 tombstone 仍在。

### 6.3 写入收据

Prime 的 `l1_receipts` 解决“这条记忆当时为什么这么判”。我们不需要 LLM 决策，但需要可审计的写入结果：

```text
ts | operation | node_id | disposition | conflicts | session | source_hash
```

实现选择：

- 追加式 `storage/audit/receipts.jsonl`（进 Git，可 diff）；或
- SQLite `write_receipts` 表 + 定期导出（查询方便，但重建会丢）。

建议前者，符合“判断也要可审计”。面板和 `remember` 返回值都可以带一行收据。

### 6.4 NexusBench：最值得补的“能力”基准

当前 [`bench/README.md`](../bench/README.md#L15-L30) 只测写入/召回延迟、token 口径，不能回答“记忆有没有用”。建议做一个 20–30 题的中文小基准：

| 题型 | 数量 | 判据 |
|---|---:|---|
| 抽取 | 6 | 单会话事实能否召回 |
| 多跳 | 6 | 两个节点/两轮信息组合 |
| 更新 | 6 | 旧值不泄漏，新值正确 |
| 时序 | 4 | 事件先后/时间窗 |
| 弃答 | 4 | 无证据时明确说不知道 |

离线指标（不需要 LLM）：

- `recall@5`：gold 节点是否在前 5；
- `injection_precision`：注入行中含 gold 的比例；
- `stale_leak_rate`：更新题里旧值是否进入注入；
- `injection_tokens` / `omitted`：预算是否诚实。

端到端指标（可选，成本高）：

- 答案正确率；
- 反问/弃答准确率；
- 每轮输入 token 对比（记忆开/关）。

实现方式：复用 `bench/common.mjs` 的临时存储，fixture 固定，结果可复跑；先做离线指标进 CI，端到端按需跑。这样每次改检索/注入都有回归，而不是靠感觉。

---

## 7. 不建议照搬的 6 件事

| 不照搬 | 原因 |
|---|---|
| **L0–L3 LLM 蒸馏** | 违反“默认不调 LLM”；成本、失败重试、不可复现；我们的确定性写入是差异优势 |
| **JSONL 事实源 / DRSC 依赖** | 与“Markdown 即真源、人可读可 diff”冲突；重建边界更复杂 |
| **12+ 工具 / 巨量配置** | 我们的 6 facade 是优势；工具面扩张会增加模型选择成本 |
| **完整六态时效** | 当前数据量没有必要；先加 valid_from/valid_to 两字段即可 |
| **默认开启冲突冻结** | Prime 自己都默认关闭；冻结消耗人的注意力，我们已有 proposal 队列，不应再加一层 |
| **消息侧累积注入** | 我们的 section 在系统提示尾部，缓存友好；当前 DSH 实测 `context` 不进最终提示词。先修隔离，不因竞品改通道 |

关于最后一点要说明：Prime 用消息侧注入是为了“用户可见 + 压缩后重注 + 同会话去重”。我们如果未来要做“可见的注入行”，可以加一个**只读的回执/面板**，不必把动态记忆搬进消息历史。当前 `systemPrompt.section` 不是错，错的是全局单槽。

---

## 8. 两周落地表

| 时间 | 交付 | 验收 |
|---|---|---|
| D1 | 拆 capture/inject 开关 | 四种组合测试；`injectMemory=false` 仍能捕获 |
| D2–D3 | 每 agent scoped section + scope map | 双会话交错 20 次，零交叉节点 |
| D4 | 插件级测试 + fd/dispose 检查 | 插件测试进 CI；200 轮 fd 不增长 |
| D5–D6 | 最近 8 条消息 query + 环形缓冲 | 追问样本 recall 提升；内存有上限 |
| D7–D8 | 稳定索引 + 动态命中双层注入 | 总 token ≤600；空块不注入；`omitted` 分两类 |
| D9 | RRF 后时效软加权 | 新旧排序测试；关闭后逐字不变 |
| D10 | 捕获按 turn 批量 + 幂等 | 同一 turn 重放不重复写；commit 数下降 |
| D11–D14 | NexusBench 离线五类 | `recall@5`/stale leak/注入精度进 CI |

P2（软删/时间窗/收据）建议等 P0/P1 稳定后再排，不要同时动写入链路与注入链路。

---

## 9. 一句话总结

> Prime Memory 证明了“记忆必须自动在场、可治理、可评测”；
> NexusMemory 应该证明“同样的在场与治理，可以建立在确定性、人可读、Git 可审计的真源上”。

我们不需要变成另一个 Prime Memory。我们要补的是它已经解决、而我们还没做好的四件事：**隔离、在场、时效、评测**。

---

## 附录：证据索引

### 本项目

- 插件全局记忆/作用域：[`dsh-plugin/index.js:317`](../dsh-plugin/index.js#L317)、[`:354`](../dsh-plugin/index.js#L354)、[`:433-446`](../dsh-plugin/index.js#L433-L446)
- 捕获被注入开关包住：[`dsh-plugin/index.js:319`](../dsh-plugin/index.js#L319)、[`:643-744`](../dsh-plugin/index.js#L643-L744)
- 查询截断 200 字符：[`dsh-plugin/index.js:734`](../dsh-plugin/index.js#L734)
- 注入只走 searchNodes：[`src/core/injection.ts:146`](../src/core/injection.ts#L146)
- RRF 四路：[`src/core/graph.ts:81-164`](../src/core/graph.ts#L81-L164)
- 图扩展/关系渲染：[`src/core/context-activation.ts:123-271`](../src/core/context-activation.ts#L123-L271)
- 确定性索引：[`src/core/memory-index.ts:61-165`](../src/core/memory-index.ts#L61-L165)
- 来源新鲜度：[`src/core/freshness.ts:165-199`](../src/core/freshness.ts#L165-L199)
- 性能基准现状：[`bench/README.md:15-30`](../bench/README.md#L15-L30)

### Prime Memory

- 仓库：<https://github.com/drscrewdriver/dsh-prime-memory>
- 捕获：[`src/hooks/capture.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/hooks/capture.ts#L140-L196)
- 触发：[`src/pipeline/trigger.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/pipeline/trigger.ts#L12-L65)
- 召回：[`src/hooks/recall.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/hooks/recall.ts#L451-L756)
- 去重存储：[`src/store/recall-dedupe.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/store/recall-dedupe.ts#L34-L129)
- 检索/衰减/RRF：[`src/store/search-utils.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/store/search-utils.ts#L20-L94)
- 配置默认值：[`src/config.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/config.ts#L780-L826)
- 时效：[`src/store/validity.ts`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/src/store/validity.ts#L159)
- 基准：[`bench/README.md`](https://github.com/drscrewdriver/dsh-prime-memory/blob/f3b4cb83b3efcc88b6d424f57e7ed0e8b3aa1182/bench/README.md)
