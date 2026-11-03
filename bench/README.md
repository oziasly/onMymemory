# bench/ — 可复跑的基准

每个脚本都自建**临时存储根**（`NEXUS_ROOT` 指向 `mktemp -d`），不会碰真实的
`storage/`。数字以中位数为主、附 P95，因为单次测量容易被 GC 和磁盘抖动带偏。

```bash
npm run build          # 基准读的是编译产物 dist/
npm run bench -- --quick   # 小规模（CI 用）：10/200/600 节点
npm run bench              # 完整：10/100/500/1000 节点
node bench/write.mjs 50,200,2000   # 单独跑某个规模
node bench/recall.mjs 500
node bench/tokens.mjs
```

| 脚本 | 测什么 | 为什么重要 |
|---|---|---|
| `write.mjs` | `createNode` 全链路（队列/锁/OKF/SQLite/相似与冲突检测/**一次 Git commit**）随库规模的变化 | 斜率是"是否又退化成 O(N) 扫描"的护栏 |
| `recall.mjs` | 检索、图扩展、记忆块组装、`activateContext` 冷/热对比 | 冷热差就是缓存与延迟回写的效果 |
| `tokens.mjs` | `estimateTokens` 的中英文口径 + 注入出口脱敏回归 | 预算不准 = 预算失效 |

## 预算（`bench/run.mjs` 断言，CI 同款）

| 项 | 预算 | 依据 |
|---|---|---|
| 写入 @ 最大规模 | < 150 ms | 本地实测 30–50 ms；留量级余量抓退化，不抓抖动 |
| 写入斜率 | < 0.08 ms/节点 | 修好之前是 0.174；防再引入全库扫描 |
| `searchNodes` | < 10 ms | 实测 ~0.9 ms |
| 召回（热） | < 40 ms | 实测 ~4.5 ms（回写已移到后台队列） |
| 中文 token/字符 | 0.50–0.85 | ≈1.6 字符/token 的口径区间 |

## 已知口径

- **写入含一次 Git commit**：这是 ADR-1 的固定成本（1k 文件/1k commit 时约 10 ms），
  所以 1k 节点的目标已从"<30 ms"修正为"<60 ms 且无超线性增长"。
- **召回热态不含回写**：激活反馈排队到 `writeback-queue`，脚本结束前 `flushWriteback()`。
- **token 是估算**：没有真实 tokenizer，断言的是口径区间而不是精确值。
