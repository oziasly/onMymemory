/**
 * 基准套件入口：跑 write / recall / tokens，并按预算判定通过与否。
 *
 *   node bench/run.mjs            # 三个都跑，打印汇总并做预算断言
 *   node bench/run.mjs --quick    # 小规模（CI 用）
 *   node bench/run.mjs --no-check # 只测不判定
 *
 * 预算不是"越多越好"的炫耀值，而是**回归护栏**：CI 里比本地宽松一档，
 * 目的是抓住数量级退化（比如又出现一次 O(N) 扫描），不是抓 10% 的抖动。
 */

import { execFileSync } from "node:child_process";
import path from "node:path";

const args = new Set(process.argv.slice(2));
const quick = args.has("--quick");
const check = !args.has("--no-check");

const here = import.meta.dirname;

function run(script, extra = []) {
  const stdout = execFileSync(process.execPath, [path.join(here, script), ...extra], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024
  });
  // 每个脚本最后都会打一行 JSON（以 { 开头、含 "bench"）
  const line = stdout
    .split("\n")
    .reverse()
    .find((candidate) => candidate.trim().startsWith("{") && candidate.includes('"bench"'));
  if (!line) throw new Error(`${script} 没有输出 JSON 结果`);
  return { payload: JSON.parse(line), stdout };
}

const writeSizes = quick ? "10,200,600" : "10,100,500,1000";
const recallSize = quick ? "150" : "300";

const write = run("write.mjs", [writeSizes]);
const recall = run("recall.mjs", [recallSize]);
const tokens = run("tokens.mjs");

const median = (payload, key, value) => Number(payload.rows.find((row) => row[key] === value)?.median ?? NaN);
const stage = (payload, label) => Number(payload.rows.find((row) => row.stage === label)?.median ?? NaN);

const worstSize = String(writeSizes.split(",").map(Number).sort((a, b) => a - b).at(-1));
const summary = [
  { name: "写入 @ 最小规模", value: `${median(write.payload, "nodes", writeSizes.split(",")[0])} ms` },
  { name: `写入 @ ${worstSize}`, value: `${median(write.payload, "nodes", worstSize)} ms` },
  { name: "写入斜率", value: `${write.payload.slope_ms_per_node} ms/节点` },
  { name: "检索 searchNodes", value: `${stage(recall.payload, "searchNodes")} ms` },
  { name: "图扩展", value: `${stage(recall.payload, "expandSubgraph")} ms` },
  { name: "记忆块组装", value: `${stage(recall.payload, "buildMemoryBlock")} ms` },
  { name: "召回（热）", value: `${stage(recall.payload, "activateContext")} ms` },
  { name: "召回（冷缓存）", value: `${stage(recall.payload, "activateContext(cold cache)")} ms` },
  { name: "中文 token/字符", value: String(tokens.payload.chinese_tokens_per_char) }
];

console.log("\n== 汇总 ==\n");
for (const item of summary) console.log(`${item.name.padEnd(20)} ${item.value}`);

// 预算：本地与 CI 同一套（CI 机器慢，所以留足量级余量）。
const budgets = [
  {
    name: `写入 @ ${worstSize} < 150 ms`,
    actual: median(write.payload, "nodes", worstSize),
    pass: (value) => value < 150
  },
  {
    name: "写入斜率 < 0.08 ms/节点（防再次 O(N) 扫描）",
    actual: write.payload.slope_ms_per_node,
    pass: (value) => value < 0.08
  },
  {
    name: "检索 < 10 ms",
    actual: stage(recall.payload, "searchNodes"),
    pass: (value) => value < 10
  },
  {
    name: "召回（热）< 40 ms",
    actual: stage(recall.payload, "activateContext"),
    pass: (value) => value < 40
  },
  {
    name: "中文 token 口径 0.50–0.85",
    actual: tokens.payload.chinese_tokens_per_char,
    pass: (value) => value >= 0.5 && value <= 0.85
  }
];

if (check) {
  console.log("\n== 预算 ==\n");
  let failed = 0;
  for (const budget of budgets) {
    const ok = Number.isFinite(budget.actual) && budget.pass(budget.actual);
    if (!ok) failed += 1;
    console.log(`${ok ? "✓" : "✗"} ${budget.name}（实测 ${Number(budget.actual).toFixed(3)}）`);
  }
  if (failed > 0) {
    console.error(`\n${failed} 项预算未通过`);
    process.exit(1);
  }
}

console.log("\n全部基准通过。");
