import { rebuildIndex } from "../core/rebuild-index.js";
import { openDatabase } from "../storage/sqlite.js";

const db = openDatabase();
const result = rebuildIndex(db);
db.close();
console.log(JSON.stringify(result, null, 2));
