import { enqueueIngest } from "../core/ingest.js";
import { openDatabase } from "../storage/sqlite.js";
import { positionalArgs, requiredArg, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const rawPath = requiredArg(args, 0, "raw_path");
  const sourceClient = args[1] ?? "cli";
  const db = openDatabase();
  try {
    return enqueueIngest(rawPath, sourceClient, db);
  } finally {
    db.close();
  }
});
