import { ensureStorageDirs } from "../config.js";
import { ensureIndexGitRepo } from "../core/audit.js";
import { openDatabase } from "../storage/sqlite.js";

ensureStorageDirs();
ensureIndexGitRepo();
openDatabase().close();
console.log("NexusMemory storage initialized.");
