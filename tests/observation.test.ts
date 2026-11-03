import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { remember } from "../src/core/evolution.js";
import { listProposals, decideProposal } from "../src/core/proposals.js";
import { raiseObservationProposals } from "../src/core/observation-lint.js";
import { findObservationCandidates, refuteObservation, markObservationStale } from "../src/core/observation.js";
import { activateContext } from "../src/core/context-activation.js";
import { readOkfNode } from "../src/core/okf.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

/** 造一批同主体的记忆（含端口事实，保证 subject_key 一致）。 */
function seedEvidence(db: ReturnType<typeof freshDb>, count = 3, label = "观察") {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    // 语句必须唯一：remember 对同一句话是幂等的（复用节点而不是新建）。
    const node = remember(
      { statement: `DSH 网关端口 ${3080 + i} 的第 ${i} 次${label}记录。`, type: "claim" },
      {},
      db
    );
    ids.push(node.id);
  }
  return ids;
}

describe("observation candidates", () => {
  it("同一主体攒够 3 条证据后进入候选", () => {
    const db = freshDb();
    seedEvidence(db, 3);
    const candidates = findObservationCandidates(db, { minEvidence: 3 });
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0]?.subject).toBe("dsh");
    expect(candidates[0]?.proofCount).toBeGreaterThanOrEqual(3);
    db.close();
  });

  it("证据不足时不出候选", () => {
    const db = freshDb();
    seedEvidence(db, 2);
    expect(findObservationCandidates(db, { minEvidence: 3 })).toHaveLength(0);
    db.close();
  });

  it("信念文本取最新的一条断言（摘取，不是生成）", () => {
    const db = freshDb();
    seedEvidence(db, 3);
    const [candidate] = findObservationCandidates(db, { minEvidence: 3 });
    expect(candidate?.statement).toContain("DSH 网关端口");
    expect(candidate?.evidenceIds).toContain(candidate?.statementId);
    db.close();
  });
});

describe("observation proposals", () => {
  it("lint 只生成提议，不落图；重复 lint 幂等", () => {
    const db = freshDb();
    seedEvidence(db, 3);

    const first = raiseObservationProposals(db, { minEvidence: 3 });
    expect(first.raised).toBeGreaterThan(0);
    const second = raiseObservationProposals(db, { minEvidence: 3 });
    expect(second.raised).toBe(0);

    const pending = listProposals("pending", db).filter((proposal) => proposal.type === "form_observation");
    expect(pending).toHaveLength(first.raised);
    // 还没有 observation 节点
    expect(db.prepare("SELECT COUNT(*) c FROM nodes WHERE type = 'observation'").get()).toEqual({ c: 0 });
    db.close();
  });

  it("批准后创建 observation，并用 supports 边指向全部证据", () => {
    const db = freshDb();
    const evidence = seedEvidence(db, 3);
    raiseObservationProposals(db, { minEvidence: 3 });
    const [proposal] = listProposals("pending", db).filter((p) => p.type === "form_observation");
    expect(proposal).toBeDefined();

    decideProposal(proposal!.id, "approve_observation", db);

    const observations = db.prepare("SELECT id FROM nodes WHERE type = 'observation'").all() as Array<{ id: string }>;
    expect(observations).toHaveLength(1);
    const node = readOkfNode(observations[0]!.id);
    const supports = node.metadata.connections.filter((connection) => connection.relation === "supports");
    expect(supports.length).toBe(evidence.length);
    for (const id of evidence) {
      expect(supports.some((connection) => connection.target === id)).toBe(true);
    }
    // 原文一条都没删
    for (const id of evidence) expect(readOkfNode(id).metadata.id).toBe(id);
    db.close();
  });

  it("dismiss 只改状态，不产生节点", () => {
    const db = freshDb();
    seedEvidence(db, 3);
    raiseObservationProposals(db, { minEvidence: 3 });
    const [proposal] = listProposals("pending", db).filter((p) => p.type === "form_observation");

    decideProposal(proposal!.id, "dismiss_observation", db);
    expect(db.prepare("SELECT COUNT(*) c FROM nodes WHERE type = 'observation'").get()).toEqual({ c: 0 });
    db.close();
  });

  it("已固化的证据不再触发新的 form 提议", () => {
    const db = freshDb();
    seedEvidence(db, 3);
    raiseObservationProposals(db, { minEvidence: 3 });
    const [proposal] = listProposals("pending", db).filter((p) => p.type === "form_observation");
    decideProposal(proposal!.id, "approve_observation", db);

    const again = raiseObservationProposals(db, { minEvidence: 3 });
    expect(again.raised).toBe(0);
    db.close();
  });

  it("observation 不参与断言冲突检测（避免与自己的证据互判）", () => {
    const db = freshDb();
    seedEvidence(db, 3);
    raiseObservationProposals(db, { minEvidence: 3 });
    const [proposal] = listProposals("pending", db).filter((p) => p.type === "form_observation");
    decideProposal(proposal!.id, "approve_observation", db);

    // 证据之间可能本来就有冲突（三条不同端口的记录），这里只断言
    // **observation 自己**没有被卷进冲突。
    const observation = (db.prepare("SELECT id FROM nodes WHERE type = 'observation'").get() as { id: string }).id;
    const conflicts = listProposals("pending", db).filter(
      (item) =>
        item.type === "conflict_review" &&
        (String(item.payload.source_id) === observation || String(item.payload.target_id) === observation)
    );
    expect(conflicts).toHaveLength(0);
    db.close();
  });
});

describe("observation lifecycle", () => {
  function approved(db: ReturnType<typeof freshDb>): string {
    seedEvidence(db, 3);
    raiseObservationProposals(db, { minEvidence: 3 });
    const [proposal] = listProposals("pending", db).filter((p) => p.type === "form_observation");
    decideProposal(proposal!.id, "approve_observation", db);
    return (db.prepare("SELECT id FROM nodes WHERE type = 'observation'").get() as { id: string }).id;
  }

  it("refute 保留证据与文本，只打 refuted_at 并降置信度", () => {
    const db = freshDb();
    const id = approved(db);
    const before = readOkfNode(id);
    const evidenceCount = before.metadata.connections.filter((c) => c.relation === "supports").length;

    const result = refuteObservation(db, id, "user says no");
    const after = readOkfNode(id);
    expect(result.refuted_at).toBeTruthy();
    expect(after.metadata.refuted_at).toBe(result.refuted_at);
    expect(after.metadata.confidence).toBe(0);
    // 证据链一条都没少
    expect(after.metadata.connections.filter((c) => c.relation === "supports")).toHaveLength(evidenceCount);
    expect(after.content).toContain("已否定");
    db.close();
  });

  it("被否定的观察不再进入上下文", () => {
    const db = freshDb();
    const id = approved(db);
    const before = activateContext(db, "DSH 网关端口", 4000);
    expect(before.nodes.map((node) => node.id)).toContain(id);

    refuteObservation(db, id, "user says no");
    const after = activateContext(db, "DSH 网关端口", 4000);
    expect(after.nodes.map((node) => node.id)).not.toContain(id);
    db.close();
  });

  it("新证据到达时标记 stale，refine 之后清除", () => {
    const db = freshDb();
    const id = approved(db);

    // 再来一批同主体、但语句不同的证据：lint 应把观察标成 stale 并出 refine 提议
    seedEvidence(db, 3, "复核");
    const { raised } = raiseObservationProposals(db, { minEvidence: 3 });
    expect(raised).toBeGreaterThan(0);
    const stale = readOkfNode(id).metadata.stale_since;
    expect(stale).toBeTruthy();

    // 召回里应出现 stale 提示
    const activated = activateContext(db, "DSH 网关端口", 4000);
    expect(activated.context).toContain("Stale since");

    const [refine] = listProposals("pending", db).filter((p) => p.type === "refine_observation");
    expect(refine).toBeDefined();
    decideProposal(refine!.id, "approve_observation", db);
    expect(readOkfNode(id).metadata.stale_since).toBeUndefined();
    db.close();
  });
});
