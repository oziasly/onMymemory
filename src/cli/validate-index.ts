import { validateIndex } from "../core/rebuild-index.js";
import { openDatabase } from "../storage/sqlite.js";

const db = openDatabase();
const issues = validateIndex(db);
db.close();
console.log(JSON.stringify({ issues }, null, 2));
if (issues.some((issue) => issue.severity === "error")) {
  process.exitCode = 1;
}
