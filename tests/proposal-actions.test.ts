import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { createNode, addRelation } from "../src/core/evolution.js";
import {
  createProposal,
  decideProposal,
  confirmRelation,
  downgradeRelation,
  removeRelation,
  summarizeProposal
} from "../src/core/proposals.js";
import { generateDecayProposals } from "../src/core/feedback.js";
import { openDatabase } from "../src/storage/sqlite.js";
import { listOkfFiles, readOkfNode } from "../src/core/okf.js";

describe("edge review actions (PRD §3.6.3)", () => {
  function seed(db: ReturnType<typeof openDatabase>): void {
    createNode({ type: "concept", id: "a", name: "Alpha", summary: "A." }, {}, db);
    createNode({ type: "concept", id: "b", name: "Beta", summary: "B." }, {}, db);
    addRelation("a", "b", "related_to", { weight: 0.8, confidence: 0.9 }, {}, db);
  }

  it("delete_relation removes the edge from OKF and SQLite", () => {
    const db = openDatabase();
    seed(db);
    const proposal = createProposal("relation_review", {
      source: "a", target: "b", relation_type: "related_to"
    }, db);

    const decided = decideProposal(proposal.id, "delete_relation", db);
    expect(decided.status).toBe("applied");
    const node = readOkfNode("a");
    expect(node.metadata.connections).toEqual([]);
    expect(db.prepare("SELECT 1 FROM edges WHERE source = ? AND target = ?").get("a", "b")).toBeUndefined();
    db.close();
  });

  it("downgrade_relation scales confidence and weight", () => {
    const db = openDatabase();
    seed(db);
    const proposal = createProposal("decay_review", {
      source: "a", target: "b", relation_type: "related_to", factor: 0.5
    }, db);

    const decided = decideProposal(proposal.id, "downgrade_relation", db);
    expect(decided.status).toBe("applied");
    const node = readOkfNode("a");
    const edge = node.metadata.connections[0];
    expect(edge.weight).toBeCloseTo(0.4); // 0.8 * 0.5
    expect(edge.confidence).toBeCloseTo(0.45); // 0.9 * 0.5
    const sqliteEdge = db.prepare("SELECT weight FROM edges WHERE source = ? AND target = ?").get("a", "b") as { weight: number };
    expect(sqliteEdge.weight).toBeCloseTo(0.4);
    db.close();
  });

  it("accept_relation confirms and optionally reinforces", () => {
    const db = openDatabase();
    seed(db);
    const proposal = createProposal("relation_review", {
      source: "a", target: "b", relation_type: "related_to", reinforce: true
    }, db);

    const decided = decideProposal(proposal.id, "accept_relation", db);
    expect(decided.status).toBe("applied");
    const node = readOkfNode("a");
    expect(node.metadata.connections[0].weight).toBeCloseTo(0.9); // 0.8 + 0.1
    db.close();
  });

  it("decay_review proposals close the loop via delete_relation", () => {
    const db = openDatabase();
    // low-confidence, evidence-less edge -> decay_review proposal
    createNode({ type: "concept", id: "x", name: "X", summary: "X." }, {}, db);
    createNode({
      type: "concept", id: "y", name: "Y", summary: "Y.",
      connections: [{ target: "x", relation: "related_to", confidence: 0.1, weight: 0.1 }]
    }, {}, db);
    const raised = generateDecayProposals(db);
    expect(raised.length).toBe(1);
    const proposal = createProposal("decay_review", {
      source: "y", target: "x", relation_type: "related_to"
    }, db);
    decideProposal(proposal.id, "delete_relation", db);
    expect(readOkfNode("y").metadata.connections).toEqual([]);
    db.close();
  });

  it("suggest_anchor 的 approve_anchor 会建锚点并把子节点挂上去", () => {
    const db = openDatabase();
    seed(db);
    const proposal = createProposal("suggest_anchor", {
      node_ids: ["a", "b"],
      cooccurrence_count: 6,
      reason: "co-activated 6 times",
      suggested_anchor_name: "a_and_b"
    }, db);

    const decided = decideProposal(proposal.id, "approve_anchor", db);
    expect(decided.status).toBe("applied");

    const anchor = listOkfFiles()
      .map((file) => readOkfNode(file))
      .find((node) => node.metadata.type === "hub" && node.metadata.name === "a_and_b");
    expect(anchor).toBeDefined();
    expect(readOkfNode("a").metadata.parent_hubs).toContain(String(anchor!.metadata.id));
    expect(readOkfNode("b").metadata.parent_hubs).toContain(String(anchor!.metadata.id));
    db.close();
  });

  it("alias_absorb 把新名称并进既有节点的 aliases", () => {
    const db = openDatabase();
    seed(db);
    const proposal = createProposal("merge_nodes", {
      source_id: "a",
      target_id: "b",
      new_name: "Alpha",
      existing_name: "Beta",
      score: 0.95
    }, db);

    const decided = decideProposal(proposal.id, "alias_absorb", db);
    expect(decided.status).toBe("applied");
    expect(readOkfNode("b").metadata.aliases).toContain("Alpha");
    expect(readOkfNode("a")).toBeDefined();
    db.close();
  });

  it("refute_observation 走提案裁决也能把既有观察标为不成立", () => {
    const db = openDatabase();
    createNode({ type: "observation", id: "obs1", name: "旧信念", summary: "旧信念正文。" }, {}, db);
    const proposal = createProposal("refine_observation", {
      statement: "新证据",
      existing_observation_id: "obs1",
      evidence_ids: ["ev1"]
    }, db);

    const decided = decideProposal(proposal.id, "refute_observation", db);
    expect(decided.status).toBe("rejected");
    expect(readOkfNode("obs1").metadata.refuted_at).toBeTruthy();
    db.close();
  });

  it("summarizeProposal 只暴露卡片需要的细节", () => {
    const db = openDatabase();
    seed(db);
    const merge = createProposal("merge_nodes", {
      source_id: "a",
      target_id: "b",
      new_name: "Alpha",
      existing_name: "Alpha (old)",
      score: 0.93,
      internal_debug: "should not leak"
    }, db);
    const card = summarizeProposal(merge);
    expect(card.detail).toMatchObject({
      kind: "merge",
      new_name: "Alpha",
      existing_name: "Alpha (old)",
      score: 0.93
    });
    expect(JSON.stringify(card)).not.toContain("should not leak");
    db.close();
  });

  it("confirmRelation / downgradeRelation / removeRelation work directly", () => {
    const db = openDatabase();
    seed(db);
    expect(downgradeRelation("a", "b", "related_to", 0.5, db).weight).toBeCloseTo(0.4);
    expect(confirmRelation("a", "b", "related_to", true, db).weight).toBeCloseTo(0.5);
    expect(removeRelation("a", "b", "related_to", db).removed).toBe(true);
    expect(removeRelation("a", "b", "related_to", db).removed).toBe(false); // already gone
    db.close();
  });
});
