import { listProposals } from "../core/proposals.js";
import { openDatabase } from "../storage/sqlite.js";
import { positionalArgs, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const status = args[0];
  const db = openDatabase();
  try {
    return listProposals(status, db);
  } finally {
    db.close();
  }
});
