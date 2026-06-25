import { runIngestJob } from "../core/ingest.js";
import { openDatabase } from "../storage/sqlite.js";
import { positionalArgs, requiredArg, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const jobId = requiredArg(args, 0, "job_id");
  const db = openDatabase();
  try {
    return runIngestJob(jobId, db);
  } finally {
    db.close();
  }
});
