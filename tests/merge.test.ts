import { describe, expect, it } from "vitest";
import fs from "node:fs";
import "./test-utils.js";
import { createNode, addRelation } from "../src/core/evolution.js";
import { createProposal, decideProposal, mergeNodes, listProposals } from "../src/core/proposals.js";
import { openDatabase, nodeExists } from "../src/storage/sqlite.js";
import { readOkfNode, listOkfFiles } from "../src/core/okf.js";
import { searchNodes } from "../src/core/graph.js";

describe("mergeNodes", () => {
  function seed(db: ReturnType<typeof openDatabase>): void {
    createNode({ type: "concept", id: "dup/source", name: "Signal Policy", summary: "Source body: yellow timing rules." }, {}, db);
    createNode({ type: "concept", id: "dup/target", name: "Signal Policy", summary: "Target body: signal policy overview." }, {}, db);
    createNode({ type: "concept", id: "third/node", name: "Third Node", summary: "References the old concept." }, {}, db);
    // third/node points at source; target points at third
    addRelation("third/node", "dup/source", "related_to", { weight: 0.7 }, {}, db);
    addRelation("dup/source", "third/node", "supports", { weight: 0.6 }, {}, db);
  }

  it("merges metadata, rewrites inbound edges and deletes the source", () => {
    const db = openDatabase();
    seed(db);
    const result = mergeNodes(db, "dup/source", "dup/target", "test merge");

    expect(result.source_deleted).toBe(true);
    expect(result.edges_rewritten).toBeGreaterThanOrEqual(1);
    expect(nodeExists(db, "dup/source")).toBe(false);

    // target absorbed source's outbound connection
    const target = readOkfNode("dup/target");
    expect(target.metadata.aliases).toContain("dup/source");
    expect(target.metadata.connections.some((c) => c.target === "third/node" && c.relation === "supports")).toBe(true);
    expect(target.content).toContain("Source body");

    // third/node now points at target, not source
    const third = readOkfNode("third/node");
    expect(third.metadata.connections.some((c) => c.target === "dup/source")).toBe(false);
    expect(third.metadata.connections.some((c) => c.target === "dup/target" && c.relation === "related_to")).toBe(true);

    // SQLite mirrors OKF
    const edge = db.prepare("SELECT source, target, relation_type FROM edges WHERE source = ? AND relation_type = ?")
      .get("third/node", "related_to") as { target: string } | undefined;
    expect(edge?.target).toBe("dup/target");

    // source file is gone from disk
    const files = listOkfFiles();
    expect(files.some((f) => f.includes("dup/source"))).toBe(false);

    // source no longer surfaces in search
    const hits = searchNodes(db, "dup/source", 10);
    expect(hits.map((h) => h.id)).not.toContain("dup/source");
    db.close();
  });

  it("rejects self-merge and missing nodes", () => {
    const db = openDatabase();
    seed(db);
    expect(() => mergeNodes(db, "dup/source", "dup/source")).toThrow(/itself/);
    expect(() => mergeNodes(db, "nope", "dup/target")).toThrow(/does not exist/);
    db.close();
  });

  it("approve_merge applies via the proposal flow and keeps traceability", () => {
    const db = openDatabase();
    seed(db);
    // createNode's similarity detection raised a merge_nodes proposal already.
    const auto = listProposals("pending", db).find((p) => p.type === "merge_nodes");
    expect(auto).toBeDefined();

    const decided = decideProposal(auto!.id, "approve_merge", db);
    expect(decided.status).toBe("applied");
    // auto proposal merged the newer node (dup/target) into the existing one
    expect(nodeExists(db, "dup/target")).toBe(false);
    const survivor = readOkfNode("dup/source");
    expect(survivor.metadata.aliases).toContain("dup/target");
    const pending = listProposals("pending", db).filter((p) => p.type === "merge_nodes");
    expect(pending.length).toBe(0);
    db.close();
  });
});
