/**
 * bench 公共工具：临时存储、计时、格式化。
 *
 * 所有基准都在自己的临时库里跑，绝不碰真实的 storage/——基准是测量，不是写记忆。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 建一个隔离的存储根，返回 { root, dispose }。 */
export function tempStore(prefix = "nexus-bench-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.NEXUS_ROOT = root;
  return {
    root,
    dispose() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

/** 测量一次异步/同步调用的毫秒数。 */
export function time(fn) {
  const started = performance.now();
  const value = fn();
  return { ms: performance.now() - started, value };
}

/** 多次测量的中位数与分位数（避免偶发 GC 抖动误导结论）。 */
export function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const median = at(0.5);
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return { median, p95: at(0.95), min: sorted[0], max: sorted[sorted.length - 1], mean };
}

export function fmt(ms) {
  if (ms >= 100) return `${ms.toFixed(0)} ms`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

/** 等宽表格输出（不引第三方依赖）。 */
export function table(rows, columns) {
  const widths = columns.map((column) =>
    Math.max(column.label.length, ...rows.map((row) => String(row[column.key] ?? "").length))
  );
  const line = (cells) => cells.map((cell, index) => String(cell).padEnd(widths[index])).join("  ");
  const header = line(columns.map((column) => column.label));
  const divider = widths.map((width) => "─".repeat(width)).join("  ");
  const body = rows.map((row) => line(columns.map((column) => row[column.key] ?? ""))).join("\n");
  return `${header}\n${divider}\n${body}`;
}

/** dist 还没构建时给出明确提示，而不是让 import 抛个看不懂的错。 */
export function requireBuilt() {
  const dist = path.join(process.cwd(), "dist", "src", "core", "evolution.js");
  if (!fs.existsSync(dist)) {
    console.error("dist/ 不存在或未更新：先跑 `npm run build`，再跑基准。");
    process.exit(2);
  }
}

/** 基准脚本的统一输出：JSON（机器读）+ 表格（人读）。 */
export function report(name, rows, columns, extra = {}) {
  const payload = { bench: name, at: new Date().toISOString(), ...extra, rows };
  console.log(`\n== ${name} ==\n`);
  console.log(table(rows, columns));
  console.log(`\n${JSON.stringify(payload)}\n`);
  return payload;
}
