/**
 * 可见性面板 CLI：生成自包含的只读 HTML 快照。
 *
 *   npm run report                      # 写到 storage/report.html
 *   npm run report -- --out /tmp/x.html # 指定输出
 */

import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs } from "../config.js";
import { buildReport } from "../core/report.js";
import { openDatabase } from "../storage/sqlite.js";

const outIndex = process.argv.indexOf("--out");
const paths = ensureStorageDirs();
const outPath = outIndex >= 0 ? process.argv[outIndex + 1]! : path.join(paths.root, "storage", "report.html");

const db = openDatabase();
const { html, counts } = buildReport(db);
db.close();

fs.writeFileSync(outPath, html, "utf8");
console.log(JSON.stringify({ out: outPath, bytes: Buffer.byteLength(html), ...counts }, null, 2));
