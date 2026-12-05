import { raiseSourceReviewProposals } from "../core/source-lint.js";
import { openDatabase } from "../storage/sqlite.js";
import { optionalNumber, positionalArgs, runCli } from "./cli-utils.js";

runCli(() => {
  const args = positionalArgs();
  const limit = optionalNumber(args[0], 20);
  const db = openDatabase();
  try {
    return raiseSourceReviewProposals(db, { limit });
  } finally {
    db.close();
  }
});
