import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { remember } from "../src/core/evolution.js";
import { activateContext } from "../src/core/context-activation.js";
import { createProposal, decideProposal, listProposals } from "../src/core/proposals.js";
import { planConflicts, bulkDismissLegacyConflicts } from "../src/core/proposals.js";
import { rebuildIndex } from "../src/core/rebuild-index.js";
import { readOkfNode, writeOkfNode } from "../src/core/okf.js";
import { runTransaction, upsertNode } from "../src/storage/sqlite.js";
import { currentTempRoot } from "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

function backdate(db: ReturnType<typeof freshDb>, id: string, iso: string): void {
  const node = readOkfNode(id);
  node.metadata.created_at = iso;
  node.metadata.updated_at = iso;
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
}

describe("negative rulings are durable", () => {
  it("dismiss_conflict 写入 distinct_from 边，而不是只改队列状态", () => {
    const db = freshDb();
    const a = remember({ statement: "黄灯是红灯前的过渡信号。", type: "claim" }, {}, db);
    const b = remember({ statement: "黄灯不是红灯前的过渡信号。", type: "claim" }, {}, db);
    const proposal = createProposal(
      "conflict_review",
      { source_id: b.id, target_id: a.id, source_name: "b", target_name: "a", reason: "test" },
      db
    );

    decideProposal(proposal.id, "dismiss_conflict", db);

    const node = readOkfNode(b.id);
    expect(
      node.metadata.connections.some((c) => c.target === a.id && c.relation === "distinct_from")
    ).toBe(true);
    db.close();
  });

  it("删库重建之后，人的裁决仍然存在（这是之前会失败的验收）", () => {
    const db = freshDb();
    const a = remember({ statement: "端口是 3080。", type: "claim" }, {}, db);
    const b = remember({ statement: "端口是 3081。", type: "claim" }, {}, db);
    const proposal = createProposal(
      "conflict_review",
      { source_id: b.id, target_id: a.id, source_name: "b", target_name: "a", reason: "test" },
      db
    );
    decideProposal(proposal.id, "dismiss_conflict", db);
    db.close();

    // 模拟 README 允许的操作：删掉可重建的索引库
    const dbPath = path.join(currentTempRoot(), "storage", "nexus.db");
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.rmSync(`${dbPath}${suffix}`);
    }

    const rebuilt = openDatabase();
    initDb(rebuilt);
    const result = rebuildIndex(rebuilt);
    expect(result.suppressed_pairs).toBeGreaterThan(0);

    const rows = rebuilt.prepare("SELECT COUNT(*) AS c FROM suppressed_pairs").get() as { c: number };
    expect(rows.c).toBeGreaterThan(0);
    rebuilt.close();
  });

  it("已裁定的对不会再次被检测成冲突", () => {
    const db = freshDb();
    const a = remember({ statement: "DSH 端口是 3080。", type: "claim" }, {}, db);
    const b = remember({ statement: "DSH 端口是 3081。", type: "claim" }, {}, db);
    const proposal = createProposal(
      "conflict_review",
      { source_id: b.id, target_id: a.id, source_name: "b", target_name: "a", reason: "test" },
      db
    );
    decideProposal(proposal.id, "dismiss_conflict", db);

    // 再写一条同主体同槽位的新值：不应该因为旧的那对再报一次
    const fresh = remember({ statement: "DSH 端口已改为 3082。", type: "claim" }, {}, db);
    const pairs = listProposals("pending", db)
      .filter((p) => p.type === "conflict_review")
      .map((p) => `${p.payload.source_id}~${p.payload.target_id}`);
    expect(pairs).not.toContain(`${fresh.id}~${a.id}`);
    db.close();
  });
});

describe("conflicts are rendered into the context", () => {
  it("activate_context 输出里能看到对方说法与 id", () => {
    const db = freshDb();
    const a = remember({ statement: "黄灯是红灯前的过渡信号。", type: "claim" }, {}, db);
    const b = remember({ statement: "黄灯不是红灯前的过渡信号，是加速信号。", type: "claim" }, {}, db);
    const proposal = createProposal(
      "conflict_review",
      { source_id: b.id, target_id: a.id, source_name: "b", target_name: "a", reason: "test" },
      db
    );
    decideProposal(proposal.id, "keep_contradiction", db);

    const activated = activateContext(db, "黄灯", 2000);
    expect(activated.context).toContain("Conflicts with");
    expect(activated.context).toMatch(/黄灯/);
    db.close();
  });
});

describe("batch review", () => {
  it("plan 按槽位/主体把待裁决分组，且不修改任何数据", () => {
    const db = freshDb();
    const a = remember({ statement: "DSH 端口是 3080。", type: "claim" }, {}, db);
    const b = remember({ statement: "DSH 端口是 3081。", type: "claim" }, {}, db);
    createProposal(
      "conflict_review",
      {
        source_id: b.id,
        target_id: a.id,
        source_name: "b",
        target_name: "a",
        reason: "slot conflict",
        slot: "port",
        new_value: "3081",
        existing_value: "3080"
      },
      db
    );

    const plans = planConflicts(db);
    expect(plans.length).toBeGreaterThan(0);
    expect(plans[0]?.kind).toBe("slot");
    expect(plans[0]?.count).toBeGreaterThan(0);
    // 只读：还在 pending
    expect(listProposals("pending", db).some((p) => p.type === "conflict_review")).toBe(true);
    db.close();
  });

  it("bulk_dismiss 只清理旧检测器的历史噪声，保留真正带槽位的冲突", () => {
    const db = freshDb();
    const a = remember({ statement: "端口是 3080。", type: "claim" }, {}, db);
    const b = remember({ statement: "端口是 3081。", type: "claim" }, {}, db);

    // 旧检测器的样子：有 overlap，无 slot
    createProposal(
      "conflict_review",
      { source_id: a.id, target_id: b.id, source_name: "a", target_name: "b", reason: "legacy", overlap: 3 },
      db
    );
    // 新检测器的样子：带 slot
    createProposal(
      "conflict_review",
      {
        source_id: b.id,
        target_id: a.id,
        source_name: "b",
        target_name: "a",
        reason: "slot",
        slot: "port",
        new_value: "3081",
        existing_value: "3080"
      },
      db
    );

    const result = bulkDismissLegacyConflicts(db);
    expect(result.dismissed).toBe(1);
    expect(result.remaining).toBe(1);

    const pending = listProposals("pending", db).filter((p) => p.type === "conflict_review");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload.slot).toBe("port");
    db.close();
  });
});

describe("backdate helper", () => {
  it("可以把节点时间推到过去（供取代判定使用）", () => {
    const db = freshDb();
    const node = remember({ statement: "DSH 版本是 0.1.5-rc.3。", type: "claim" }, {}, db);
    backdate(db, node.id, "2026-01-01T00:00:00.000Z");
    expect(readOkfNode(node.id).metadata.created_at).toBe("2026-01-01T00:00:00.000Z");
    db.close();
  });
});
