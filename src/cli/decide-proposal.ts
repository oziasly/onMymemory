import { decideProposal } from "../core/proposals.js";
import { openDatabase } from "../storage/sqlite.js";
import { positionalArgs, requiredArg, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const id = requiredArg(args, 0, "id");
  const action = requiredArg(args, 1, "action");
  const db = openDatabase();
  try {
    return decideProposal(id, action, db);
  } finally {
    db.close();
  }
});
