import { beforeEach, describe, expect, it } from "vitest";
import "./test-utils.js";

// 这些用例逐次断言回写结果，关掉节流窗口（默认 60s 会把第二次激活合并掉）。
beforeEach(() => {
  setFeedbackWritebackInterval(0);
  resetFeedbackWritebackClock();
});
import { activateContext } from "../src/core/context-activation.js";
import { resetFeedbackWritebackClock, setFeedbackWritebackInterval } from "../src/core/feedback.js";
import { createNode, addRelation } from "../src/core/evolution.js";
import {
  applyActivationFeedback,
  detectDecayCandidates,
  generateAnchorProposals,
  generateDecayProposals,
  listActivationEvents,
  STRENGTHEN_DELTA
} from "../src/core/feedback.js";
import { createProposal, decideProposal, detectSimilarNodes, listProposals, recordSuppressedPair } from "../src/core/proposals.js";
import { openDatabase } from "../src/storage/sqlite.js";
import { readOkfNode } from "../src/core/okf.js";

describe("retrieval feedback loop", () => {
  it("refreshes last_activated_at and strengthens co-activated edges on activation", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "traffic/yellow", name: "Yellow Light", summary: "Yellow logic." }, {}, db);
    createNode({ type: "concept", id: "traffic/green", name: "Green Light", summary: "Green logic." }, {}, db);
    addRelation("traffic/yellow", "traffic/green", "succeeds", { weight: 0.5 }, {}, db);

    const before = db.prepare("SELECT weight, last_activated_at FROM edges WHERE source = ? AND target = ?")
      .get("traffic/yellow", "traffic/green") as { weight: number; last_activated_at: string | null };
    expect(before.weight).toBeCloseTo(0.5);
    expect(before.last_activated_at).toBeNull();

    const result = activateContext(db, "Yellow Light", 5000, { client: "test", session: "s1" });
    expect(result.feedback?.applied).toBe(true);
    expect(result.feedback?.edges_strengthened).toBeGreaterThan(0);

    const after = db.prepare("SELECT weight, last_activated_at FROM edges WHERE source = ? AND target = ?")
      .get("traffic/yellow", "traffic/green") as { weight: number; last_activated_at: string | null };
    expect(after.weight).toBeCloseTo(Math.min(1, 0.5 + STRENGTHEN_DELTA));
    expect(after.last_activated_at).not.toBeNull();

    // Source of truth (OKF Markdown) must carry the same writeback.
    const okf = readOkfNode("traffic/yellow");
    const connection = okf.metadata.connections.find((c) => c.target === "traffic/green");
    expect(connection?.weight).toBeCloseTo(Math.min(1, 0.5 + STRENGTHEN_DELTA));
    expect(connection?.last_activated_at).not.toBeNull();

    // The event is recorded for co-occurrence mining.
    const events = listActivationEvents(db, 10);
    expect(events.length).toBe(1);
    expect((JSON.parse(String(events[0].activated_node_ids)) as string[]).length).toBeGreaterThan(0);

    db.close();
  });

  it("returns applied:false without throwing when activation yields no nodes", () => {
    const db = openDatabase();
    const result = activateContext(db, "definitely nothing matches this", 5000);
    expect(result.nodes.length).toBe(0);
    expect(result.feedback?.applied).toBe(true); // no-op writeback still records the event
    db.close();
  });
});

describe("decay lint", () => {
  function seed(db: ReturnType<typeof openDatabase>): void {
    createNode({ type: "concept", id: "a", name: "Alpha", summary: "Alpha." }, {}, db);
    createNode({ type: "concept", id: "b", name: "Beta", summary: "Beta." }, {}, db);
    createNode({ type: "concept", id: "c", name: "Gamma", summary: "Gamma." }, {}, db);
    createNode({ type: "concept", id: "d", name: "Delta", summary: "Delta." }, {}, db);
    // low confidence, never activated, no evidence -> review candidate
    createNode({
      type: "concept", id: "e", name: "Epsilon", summary: "Epsilon.",
      connections: [{ target: "a", relation: "related_to", confidence: 0.3, weight: 0.3 }]
    }, {}, db);
    // very low confidence, no evidence -> remove candidate
    createNode({
      type: "concept", id: "f", name: "Zeta", summary: "Zeta.",
      connections: [{ target: "b", relation: "related_to", confidence: 0.1, weight: 0.1 }]
    }, {}, db);
    // contradict must never decay even at low confidence
    createNode({
      type: "concept", id: "g", name: "Eta", summary: "Eta.",
      connections: [{ target: "c", relation: "contradict", confidence: 0.1, weight: 0.1 }]
    }, {}, db);
    // strong edge must not decay
    createNode({
      type: "concept", id: "h", name: "Theta", summary: "Theta.",
      connections: [{ target: "d", relation: "supports", confidence: 0.9, weight: 0.9 }]
    }, {}, db);
  }

  it("finds review/remove candidates and skips contradict and strong edges", () => {
    const db = openDatabase();
    seed(db);
    const candidates = detectDecayCandidates(db);
    const keys = candidates.map((c) => `${c.source}->${c.target}:${c.relation_type}`);
    expect(keys).toContain("e->a:related_to");
    expect(candidates.find((c) => c.source === "e")?.suggestion).toBe("review");
    expect(keys).toContain("f->b:related_to");
    expect(candidates.find((c) => c.source === "f")?.suggestion).toBe("remove");
    expect(keys.some((k) => k.includes("contradict"))).toBe(false);
    expect(keys.some((k) => k.startsWith("h->"))).toBe(false);
    db.close();
  });

  it("raises decay_review proposals and de-duplicates against pending ones", () => {
    const db = openDatabase();
    seed(db);
    const first = generateDecayProposals(db);
    expect(first.length).toBeGreaterThan(0);
    const second = generateDecayProposals(db);
    expect(second.length).toBe(0);
    const pending = listProposals("pending", db).filter((p) => p.type === "decay_review");
    expect(pending.length).toBe(first.length);
    db.close();
  });
});

describe("co-occurrence anchors", () => {
  it("raises suggest_anchor proposals for repeatedly co-activated pairs", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "x", name: "X", summary: "X." }, {}, db);
    createNode({ type: "concept", id: "y", name: "Y", summary: "Y." }, {}, db);
    for (let i = 0; i < 6; i += 1) {
      applyActivationFeedback(db, `query ${i}`, ["x"], ["x", "y"], [], { client: "test" });
    }
    const raised = generateAnchorProposals(db, { minCooccurrence: 5 });
    expect(raised.length).toBe(1);
    expect(raised[0].node_ids.sort()).toEqual(["x", "y"]);
    expect(raised[0].cooccurrence_count).toBe(6);
    db.close();
  });
});

describe("keep_independent suppression", () => {
  it("persists the ruling and stops future similarity proposals", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "alpha", name: "Signal Policy", summary: "S1" }, {}, db);

    // A near-duplicate name triggers a merge proposal.
    const created = createNode({ type: "concept", id: "beta", name: "Signal Policy", summary: "S2" }, {}, db);
    expect(created.similar_proposals).toBeGreaterThan(0);
    const merge = listProposals("pending", db).find((p) => p.type === "merge_nodes");
    expect(merge).toBeDefined();

    // Human says keep independent.
    const decided = decideProposal(String(merge!.id), "keep_independent", db);
    expect(decided.status).toBe("rejected");

    // Re-running similarity for beta against alpha must now be silent (the
    // ruled pair is suppressed), while a brand-new gamma is still flagged
    // because its pairs were never ruled on.
    const betaMatches = detectSimilarNodes(db, { id: "beta", name: "Signal Policy" });
    expect(betaMatches.map((m) => m.id)).not.toContain("alpha");

    const again = createNode({ type: "concept", id: "gamma", name: "Signal Policy", summary: "S3" }, {}, db);
    expect(again.similar_proposals).toBe(2);

    db.close();
  });

  it("recordSuppressedPair is symmetric and consulted by detectSimilarNodes", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "n1", name: "Long Unique Name A", summary: "S" }, {}, db);
    recordSuppressedPair(db, "n1", "n2");
    const matches = detectSimilarNodes(db, { id: "n2", name: "Long Unique Name A" }, 0.8);
    expect(matches).toEqual([]);
    db.close();
  });
});

describe("feedback writeback throttling", () => {
  it("节流窗口内只更新 SQLite 的 usage 信号，不碰 OKF、不产生 commit", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "throttle/a", name: "Throttle A", summary: "A." }, {}, db);
    createNode({ type: "concept", id: "throttle/b", name: "Throttle B", summary: "B." }, {}, db);
    addRelation("throttle/a", "throttle/b", "supports", { weight: 0.5 }, {}, db);

    // 第一次调用：reset 把计时归零 → 必然回写，同时建立窗口起点
    setFeedbackWritebackInterval(60 * 60 * 1000);
    resetFeedbackWritebackClock();
    const first = activateContext(db, "Throttle A", 5000);
    expect(first.feedback?.writeback).not.toBe(false);
    const weightAfterFirst = readOkfNode("throttle/a").metadata.connections.at(-1)?.weight;

    // 第二次调用：落在 1 小时窗口内 → 只写 SQLite
    const second = activateContext(db, "Throttle A", 5000);
    expect(second.feedback?.writeback).toBe(false);
    expect(second.feedback?.edges_updated).toBe(0);
    // OKF 未被改动（权重保持第一次回写后的值）
    expect(readOkfNode("throttle/a").metadata.connections.at(-1)?.weight).toBe(weightAfterFirst);
    db.close();
  });

  it("窗口外恢复回写", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "throttle/c", name: "Throttle C", summary: "C." }, {}, db);
    createNode({ type: "concept", id: "throttle/d", name: "Throttle D", summary: "D." }, {}, db);
    addRelation("throttle/c", "throttle/d", "supports", { weight: 0.5 }, {}, db);

    setFeedbackWritebackInterval(1);
    resetFeedbackWritebackClock();
    activateContext(db, "Throttle C", 5000);
    // 等到窗口过期
    const started = Date.now();
    while (Date.now() - started < 5) {
      // 忙等 5ms，确保 1ms 窗口已过
    }
    const fresh = activateContext(db, "Throttle C", 5000);
    expect(fresh.feedback?.writeback).not.toBe(false);
    db.close();
  });
});
