import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { currentTempRoot } from "./test-utils.js";
import { enqueueIngest, runIngestJob } from "../src/core/ingest.js";
import { ensureStorageDirs } from "../src/config.js";
import { openDatabase } from "../src/storage/sqlite.js";

describe("ingest queue", () => {
  it("creates an analysis file and OKF file node", () => {
    const paths = ensureStorageDirs();
    const rawPath = path.join(paths.rawDir, "note.md");
    fs.writeFileSync(rawPath, "# Note\n\nYellow light design.", "utf8");
    const db = openDatabase();

    const job = enqueueIngest(path.relative(currentTempRoot(), rawPath), "test", db);
    expect(job.skipped).toBe(false);
    const analysis = runIngestJob(job.job_id, db);
    expect(analysis.nodes[0].type).toBe("file");
    expect(fs.existsSync(path.join(paths.ingestDir, job.job_id, "analysis.json"))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM nodes").get()).toMatchObject({ count: 1 });
    db.close();
  });
});
