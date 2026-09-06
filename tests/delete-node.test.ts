import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./test-utils.js";
import { createNode, deleteNode, addRelation } from "../src/core/evolution.js";
import { createProposal, listProposals } from "../src/core/proposals.js";
import { openDatabase, nodeExists } from "../src/storage/sqlite.js";
import { readOkfNode, writeOkfNode, listOkfFiles } from "../src/core/okf.js";
import { searchNodes } from "../src/core/graph.js";
import { validateIndex } from "../src/core/rebuild-index.js";
import { currentTempRoot } from "./test-utils.js";

describe("deleteNode", () => {
  function seed(db: ReturnType<typeof openDatabase>): void {
    createNode({ type: "concept", id: "doomed/node", name: "Doomed Node", summary: "Will be deleted." }, {}, db);
    createNode({ type: "concept", id: "keeper/one", name: "Keeper One", summary: "Points at the doomed node." }, {}, db);
    createNode({ type: "hub", id: "keeper/hub", name: "Keeper Hub", summary: "A hub the doomed node may reference." }, {}, db);
    // keeper/one -> doomed/node edge, doomed/node parented under the hub
    addRelation("keeper/one", "doomed/node", "related_to", { weight: 0.7 }, {}, db);
    const doomed = readOkfNode("doomed/node");
    doomed.metadata.parent_hubs = ["keeper/hub"];
    writeOkfNode(doomed);
  }

  it("removes the node from disk, SQLite, FTS and search, and commits", () => {
    const db = openDatabase();
    seed(db);
    const result = deleteNode("doomed/node", { client: "test", session: "delete-spec" }, db);

    expect(result.id).toBe("doomed/node");
    expect(nodeExists(db, "doomed/node")).toBe(false);

    // OKF file gone
    const files = listOkfFiles();
    expect(files.some((f) => f.includes("doomed/node"))).toBe(false);

    // SQLite rows gone: edges, aliases, FTS
    expect(db.prepare("SELECT count(*) AS n FROM edges WHERE source = ? OR target = ?").get("doomed/node", "doomed/node")).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM node_fts WHERE id = ?").get("doomed/node")).toEqual({ n: 0 });

    // search no longer surfaces it
    expect(searchNodes(db, "Doomed", 10).map((h) => h.id)).not.toContain("doomed/node");

    // mutation audit + git commit recorded
    const mutation = db.prepare("SELECT operation, status FROM mutation_queue WHERE target_node_id = ? ORDER BY rowid DESC").get("doomed/node") as { operation: string; status: string };
    expect(mutation.operation).toBe("delete_node");
    expect(mutation.status).toBe("committed");
    const headLog = fs.readFileSync(path.join(currentTempRoot(), "storage", "index", ".git", "logs", "HEAD"), "utf8");
    expect(headLog).toContain("delete doomed/node");

    // inbound references stripped: keeper/one no longer points at it
    const keeper = readOkfNode("keeper/one");
    expect(keeper.metadata.connections.some((c) => c.target === "doomed/node")).toBe(false);

    // validate_index reports no missing-target warnings for the deletion
    const issues = validateIndex(db);
    expect(issues.some((i) => i.message.includes("doomed/node"))).toBe(false);
    db.close();
  });

  it("strips parent_hubs pointing at the deleted node from other files", () => {
    const db = openDatabase();
    seed(db);
    createNode({ type: "concept", id: "hub/fan", name: "Hub Fan", summary: "Parented under keeper/hub." }, {}, db);
    const fan = readOkfNode("hub/fan");
    fan.metadata.parent_hubs = ["keeper/hub"];
    writeOkfNode(fan);

    deleteNode("keeper/hub", {}, db);
    const fanAfter = readOkfNode("hub/fan");
    expect(fanAfter.metadata.parent_hubs).not.toContain("keeper/hub");
    expect(validateIndex(db).some((i) => i.message.includes("keeper/hub"))).toBe(false);
    db.close();
  });

  it("rejects pending proposals that reference the deleted node", () => {
    const db = openDatabase();
    seed(db);
    createProposal("merge_nodes", { source_id: "doomed/node", target_id: "keeper/one", new_name: "Doomed Node", existing_name: "Keeper One", score: 0.9, reason: "test" }, db);
    deleteNode("doomed/node", {}, db);
    const all = listProposals(undefined, db);
    const related = all.filter((p) => JSON.stringify(p.payload).includes("doomed/node"));
    expect(related.length).toBeGreaterThan(0);
    for (const proposal of related) {
      expect(proposal.status).toBe("rejected");
    }
    db.close();
  });

  it("throws for a missing node and records a failed mutation", () => {
    const db = openDatabase();
    expect(() => deleteNode("does/not_exist", {}, db)).toThrow(/does not exist/);
    const mutation = db.prepare("SELECT status FROM mutation_queue WHERE target_node_id = ? ORDER BY created_at DESC").get("does/not_exist") as { status: string };
    expect(mutation.status).toBe("failed");
    db.close();
  });
});
