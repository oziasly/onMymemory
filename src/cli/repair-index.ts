/**
 * 索引修复 CLI：默认干跑，`--apply` 才写盘（末尾只留一个 commit）。
 *
 *   npm run repair-index
 *   npm run repair-index -- --apply
 */

import { repairIndex } from "../core/repair.js";

const apply = process.argv.includes("--apply");
const summary = repairIndex({ apply });
console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", ...summary }, null, 2));
