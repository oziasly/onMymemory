/**
 * 过程性记忆（F6）命令行：
 *
 *   npm run procedure -- <id> --ok        # 记录一次成功
 *   npm run procedure -- <id> --fail      # 记录一次失败
 *   npm run procedure -- --list [n]       # 列出过程节点与成功率
 */

import { openDatabase } from "../storage/sqlite.js";
import { recordProcedureOutcome } from "../core/evolution.js";

const args = process.argv.slice(2);
const listIndex = args.indexOf("--list");

const db = openDatabase();
if (listIndex >= 0) {
  const limit = Number(args[listIndex + 1] ?? 20);
  const rows = db
    .prepare(
      `SELECT id, name, yaml_metadata AS yaml FROM nodes WHERE type = 'procedure' ORDER BY updated_at DESC LIMIT ?`
    )
    .all(limit) as Array<{ id: string; name: string; yaml: string }>;
  console.log(
    JSON.stringify(
      rows.map((row) => {
        const meta = JSON.parse(row.yaml) as { steps?: string[]; success_count?: number; failure_count?: number };
        return {
          id: row.id,
          name: row.name,
          steps: meta.steps?.length ?? 0,
          success: meta.success_count ?? 0,
          failure: meta.failure_count ?? 0
        };
      }),
      null,
      2
    )
  );
  process.exit(0);
}

const id = args[0];
if (!id) {
  console.error("usage: npm run procedure -- <id> --ok|--fail | --list [n]");
  process.exit(2);
}
const ok = args.includes("--ok");
if (!ok && !args.includes("--fail")) {
  console.error("specify --ok or --fail");
  process.exit(2);
}
console.log(JSON.stringify(recordProcedureOutcome(id, ok, { session: "cli" }, db), null, 2));
