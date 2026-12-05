import { remember } from "../core/evolution.js";
import { openDatabase } from "../storage/sqlite.js";
import { runCli } from "./cli-utils.js";

runCli(() => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");

  const valueFlags = new Set(["--source", "--observed-at", "--kind"]);
  const flagValue = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  // 位置参数 = 跳过 flag 及其值之后的剩余参数：statement [type] [name]。
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith("--")) positional.push(arg);
  }

  const statement = positional[0];
  if (!statement) throw new Error("Missing required argument: statement");

  const db = openDatabase();
  try {
    return remember({
      statement,
      type: (positional[1] as "claim" | "decision" | "concept" | undefined) ?? "claim",
      name: positional[2] ?? undefined,
      source: flagValue("--source"),
      observed_at: flagValue("--observed-at"),
      fact_kind: flagValue("--kind") as "config" | "state" | undefined
    }, { client: "cli", session: "cli_session" }, db);
  } finally {
    db.close();
  }
});
