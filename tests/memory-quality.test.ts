import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { createNode, remember } from "../src/core/evolution.js";
import { readOkfNode } from "../src/core/okf.js";
import { searchNodes } from "../src/core/graph.js";
import { activateContext } from "../src/core/context-activation.js";
import { listProposals, decideProposal } from "../src/core/proposals.js";
import { openDatabase } from "../src/storage/sqlite.js";

describe("memory source annotation", () => {
  it("annotates activated context with provenance and confidence", () => {
    const db = openDatabase();
    createNode({
      type: "claim",
      id: "user/test_fact",
      name: "Test Fact",
      summary: "A remembered fact.",
      confidence: 0.4,
      source_type: "conversation",
      verified_by: "none"
    }, {}, db);

    const result = activateContext(db, "Test Fact", 5000);
    const node = result.nodes.find((n) => n.id === "user/test_fact");
    expect(node).toBeDefined();
    expect(node?.source_type).toBe("conversation");
    expect(node?.confidence).toBe(0.4);
    expect(node?.verified_by).toBe("none");
    expect(node?.raw_source_count).toBe(0);
    expect(result.context).toContain("Source type: conversation");
    expect(result.context).toContain("Confidence: 0.40");
    expect(result.context).toContain("Verified by: none");
    db.close();
  });

  it("downweights low-confidence source-less memory in search", () => {
    const db = openDatabase();
    createNode({
      type: "claim",
      id: "claims/high_confidence",
      name: "Signal Rule",
      summary: "Signal rule backed by a raw source.",
      raw_sources: [{ path: "storage/raw/signal.md", sha256: "abc123" }],
      confidence: 1,
      source_type: "raw",
      verified_by: "raw"
    }, {}, db);
    createNode({
      type: "claim",
      id: "claims/low_confidence",
      name: "Signal Rule",
      summary: "Signal rule from an unverified conversation.",
      confidence: 0.1,
      source_type: "conversation",
      verified_by: "none"
    }, {}, db);

    const hits = searchNodes(db, "Signal Rule", 10);
    const high = hits.find((h) => h.id === "claims/high_confidence");
    const low = hits.find((h) => h.id === "claims/low_confidence");
    expect(high).toBeDefined();
    expect(low).toBeDefined();
    expect(low!.score).toBeLessThan(high!.score);
    db.close();
  });
});

describe("automatic conflict prompts", () => {
  it("raises a conflict_review proposal when a new memory negates an existing one", () => {
    const db = openDatabase();
    const first = remember({
      statement: "黄灯是红灯前的过渡信号。",
      type: "claim",
      source_type: "raw",
      confidence: 1,
      verified_by: "user"
    }, {}, db);

    const second = remember({
      statement: "黄灯不是红灯前的过渡信号。",
      type: "claim",
      source_type: "conversation",
      confidence: 0.3,
      verified_by: "none"
    }, {}, db);

    expect(second.conflict_proposals).toBeGreaterThan(0);
    const conflicts = listProposals("pending", db).filter((p) => p.type === "conflict_review");
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0].payload.target_id).toBe(first.id);
    expect(conflicts[0].payload.source_id).toBe(second.id);

    const decided = decideProposal(conflicts[0].id, "keep_contradiction", db);
    expect(decided.status).toBe("applied");
    const after = readOkfNode(second.id);
    expect(after.metadata.connections.some((c) => c.target === first.id && c.relation === "contradict")).toBe(true);
    db.close();
  });
});
