import { searchNodes } from "../core/graph.js";
import { openDatabase } from "../storage/sqlite.js";
import { optionalNumber, positionalArgs, requiredArg, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const query = requiredArg(args, 0, "query");
  const limit = optionalNumber(args[1], 10);
  const scope = args[2] as "user" | `project:${string}` | undefined;
  const db = openDatabase();
  try {
    return searchNodes(db, query, limit, scope);
  } finally {
    db.close();
  }
});
