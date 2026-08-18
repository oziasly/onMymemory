import { remember } from "../core/evolution.js";
import { openDatabase } from "../storage/sqlite.js";
import { requiredArg, runCli } from "./cli-utils.js";

runCli(() => {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const statement = requiredArg(args, 0, "statement");
  const db = openDatabase();
  try {
    return remember({
      statement,
      type: (args[1] as "claim" | "decision" | "concept" | undefined) ?? "claim",
      name: args[2] ?? undefined
    }, { client: "cli", session: "cli_session" }, db);
  } finally {
    db.close();
  }
});
