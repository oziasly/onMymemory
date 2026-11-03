/**
 * 召回基准：检索（searchNodes）、图扩展（expandSubgraph）、完整召回
 * （activateContext，含注入块与激活反馈）的冷/热对比。
 *
 * 用法：
 *   node bench/recall.mjs            # 默认 300 节点
 *   node bench/recall.mjs 1000
 */

import { requireBuilt, report, stats, tempStore } from "./common.mjs";

requireBuilt();
const store = tempStore("nexus-bench-recall-");

const { createNode, addRelation } = await import("../dist/src/core/evolution.js");
const { openDatabase, initDb } = await import("../dist/src/storage/sqlite.js");
const { ensureStorageDirs } = await import("../dist/src/config.js");
const { ensureIndexGitRepo } = await import("../dist/src/core/audit.js");
const { searchNodes, expandSubgraph } = await import("../dist/src/core/graph.js");
const { activateContext } = await import("../dist/src/core/context-activation.js");
const { buildMemoryBlock } = await import("../dist/src/core/injection.js");
const { okfReadCache } = await import("../dist/src/core/okf.js");
const { flushWriteback, setWritebackInterval } = await import("../dist/src/core/writeback-queue.js");

ensureStorageDirs();
ensureIndexGitRepo();
// 召回期间的回写排队，不参与本次测量的前台成本。
setWritebackInterval(60_000);

const db = openDatabase();
initDb(db);

const size = Number(process.argv[2] ?? 300);
createNode({ type: "hub", id: "bench/hub", name: "基准主题", summary: "一组用于召回基准的记忆。" }, { session: "bench" }, db);
for (let i = 0; i < size; i += 1) {
  const id = `bench/n${i}`;
  createNode(
    {
      id,
      name: `基准记忆 ${i}：${i % 3 === 0 ? "黄灯时长" : i % 3 === 1 ? "端口约定" : "构建步骤"}`,
      type: "claim",
      summary: `第 ${i} 条基准正文，包含黄灯、端口 30${(i % 90) + 10} 与构建步骤等关键词。`,
      parent_hubs: ["bench/hub"]
    },
    { session: "bench" },
    db
  );
  if (i > 0 && i % 5 === 0) addRelation(`bench/n${i - 5}`, id, "supports", {}, { session: "bench" }, db);
}

const QUERY = "黄灯 端口 构建";
const measure = (label, fn, rounds = 20) => {
  fn(); // 预热（缓存、SQLite page cache）
  const samples = [];
  for (let i = 0; i < rounds; i += 1) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  const s = stats(samples);
  return { label, median: s.median, p95: s.p95 };
};

const search = measure("searchNodes", () => searchNodes(db, QUERY, 8));
const seeds = searchNodes(db, QUERY, 8).map((hit) => hit.id);
const expand = measure("expandSubgraph", () => expandSubgraph(db, seeds, { maxNodes: 24, depth: 2 }));
const block = measure("buildMemoryBlock", () => buildMemoryBlock(db, QUERY, { budgetTokens: 600, projectId: "bench" }));
const activate = measure("activateContext", () => activateContext(db, QUERY, 2000));

okfReadCache.clear();
const cold = measure("activateContext(cold cache)", () => {
  okfReadCache.clear();
  return activateContext(db, QUERY, 2000);
}, 5);

const rows = [search, expand, block, activate, cold].map((row) => ({
  stage: row.label,
  median: row.median.toFixed(2),
  p95: row.p95.toFixed(2)
}));

report("recall", rows, [
  { key: "stage", label: "阶段" },
  { key: "median", label: "中位数 ms" },
  { key: "p95", label: "P95 ms" }
], { nodes: size + 1, query: QUERY, writeback: "queued (background)" });

flushWriteback();
db.close();
store.dispose();
process.exit(0);
