/**
 * 写入基准：单节点 `createNode` 全链路（队列 + 锁 + OKF 落盘 + SQLite 事务 +
 * 相似/冲突检测 + 一次 Git commit）随库规模的变化。
 *
 * 用法：
 *   node bench/write.mjs              # 默认 10/100/500/1000
 *   node bench/write.mjs 50,200,2000  # 自定义规模
 */

import { requireBuilt, report, stats, tempStore, time } from "./common.mjs";

requireBuilt();
const store = tempStore("nexus-bench-write-");

const { createNode } = await import("../dist/src/core/evolution.js");
const { openDatabase, initDb } = await import("../dist/src/storage/sqlite.js");
const { ensureStorageDirs } = await import("../dist/src/config.js");
const { ensureIndexGitRepo } = await import("../dist/src/core/audit.js");

ensureStorageDirs();
ensureIndexGitRepo();
const db = openDatabase();
initDb(db);

const sizes = (process.argv[2] ?? "10,100,500,1000")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0)
  .sort((a, b) => a - b);

const rows = [];
let created = 0;
for (const size of sizes) {
  // 补到目标规模（复用已建节点，保证每次只测"在当前规模下再写一条"）。
  while (created < size - 1) {
    createNode({ name: `基准填充 ${created}`, type: "claim", summary: `第 ${created} 条填充正文。` }, { session: "bench" }, db);
    created += 1;
  }

  const samples = [];
  const rounds = size >= 1000 ? 5 : 10;
  for (let i = 0; i < rounds; i += 1) {
    const { ms } = time(() => {
      createNode({ name: `基准节点 ${size}-${i}`, type: "claim", summary: `规模 ${size} 的第 ${i} 条测量正文。` }, { session: "bench" }, db);
    });
    samples.push(ms);
    created += 1;
  }
  const s = stats(samples);
  rows.push({
    nodes: String(size),
    median: s.median.toFixed(1),
    p95: s.p95.toFixed(1),
    min: s.min.toFixed(1),
    max: s.max.toFixed(1)
  });
}

// 斜率：用首末两行的中位数估算（ms/节点），用于判断是否超线性。
const slope = rows.length >= 2
  ? (Number(rows.at(-1).median) - Number(rows[0].median)) / (Number(rows.at(-1).nodes) - Number(rows[0].nodes))
  : 0;

const payload = report(
  "write",
  rows,
  [
    { key: "nodes", label: "库内节点" },
    { key: "median", label: "中位数 ms" },
    { key: "p95", label: "P95 ms" },
    { key: "min", label: "最小 ms" },
    { key: "max", label: "最大 ms" }
  ],
  { slope_ms_per_node: Number(slope.toFixed(4)), rounds_per_size: "5–10" }
);
console.log(`斜率：${slope.toFixed(4)} ms/节点（① 每次写入都含一次 Git commit，这是成本下限）`);

db.close();
store.dispose();
process.exit(0);
