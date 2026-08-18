import { activateContext } from "../core/context-activation.js";
import { openDatabase } from "../storage/sqlite.js";
import { optionalNumber, positionalArgs, requiredArg, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const query = requiredArg(args, 0, "query");
  const tokenBudget = optionalNumber(args[1], 5000);
  const scope = args[2] as "user" | `project:${string}` | undefined;
  const db = openDatabase();
  try {
    return activateContext(db, query, tokenBudget, { client: "cli", session: "cli_session" }, scope);
  } finally {
    db.close();
  }
});
