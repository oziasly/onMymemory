import { buildMemoryIndex } from "../core/memory-index.js";
import { openDatabase } from "../storage/sqlite.js";
import { optionalNumber, positionalArgs, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs().filter((arg) => arg !== "--sources");
  const includeSourceIssues = positionalArgs().includes("--sources");
  const scope = args[0] && args[0] !== "--" ? (args[0] as `project:${string}` | "user") : undefined;
  const budgetTokens = optionalNumber(args[1], 400);
  const projectId =
    scope && scope.startsWith("project:") ? scope.slice("project:".length) : undefined;

  const db = openDatabase();
  try {
    return buildMemoryIndex(db, { scope, projectId, budgetTokens, includeSourceIssues });
  } finally {
    db.close();
  }
});
