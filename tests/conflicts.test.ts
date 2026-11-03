import { describe, expect, it } from "vitest";
import { openDatabase, runTransaction, upsertNode } from "../src/storage/sqlite.js";
import { remember } from "../src/core/evolution.js";
import { readOkfNode, writeOkfNode } from "../src/core/okf.js";
import { listProposals } from "../src/core/proposals.js";
import { extractFacts, isNearIdenticalNegation } from "../src/core/conflicts.js";
import "./test-utils.js";

/** Push a node's timestamps into the past so a later write is "newer". */
function backdate(db: ReturnType<typeof openDatabase>, id: string, iso: string): void {
  const node = readOkfNode(id);
  node.metadata.created_at = iso;
  node.metadata.updated_at = iso;
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
}

describe("structured fact extraction", () => {
  it("extracts single-valued slots and ignores IPs that look like versions", () => {
    const facts = extractFacts(
      "Dell 服务器 IP 是 192.168.31.187，端口 22，DSH 版本 0.2.1-rc.5，主机名已改为 homeassistant"
    );
    const byslot = Object.fromEntries(facts.map((f) => [f.slot, f.value]));
    expect(byslot.ip).toBe("192.168.31.187");
    expect(byslot.port).toBe("22");
    expect(byslot.version).toBe("0.2.1-rc.5");
    expect(byslot.hostname).toBe("homeassistant");
  });
});

describe("near-identical negation", () => {
  it("only treats negation as evidence when the wording otherwise matches", () => {
    expect(
      isNearIdenticalNegation("黄灯是红灯前的过渡信号", "黄灯不是红灯前的过渡信号")
    ).toBe(true);
    // Negation inside unrelated wording is not a conflict signal.
    expect(
      isNearIdenticalNegation(
        "小红书登录态走 OpenCLI Browser Bridge，非 storageState 文件",
        "本机（oziaslyz 的 Mac，macOS 15）"
      )
    ).toBe(false);
  });
});

describe("structured conflict detection", () => {
  it("auto-supersedes a newer single-valued fact instead of asking a human", () => {
    const db = openDatabase();
    const old = remember({ statement: "DSH 版本是 0.1.5-rc.3", type: "claim" }, {}, db);
    backdate(db, old.id, "2026-01-01T00:00:00.000Z");

    const fresh = remember({ statement: "DSH 已升级到 0.2.1-rc.5", type: "claim" }, {}, db);

    expect(fresh.superseded_edges).toBe(1);
    expect(fresh.conflict_proposals).toBe(0);
    const node = readOkfNode(fresh.id);
    expect(
      node.metadata.connections.some((c) => c.target === old.id && c.relation === "supersedes")
    ).toBe(true);
    // The superseded node is kept, never deleted (PRD §3.3.3).
    expect(readOkfNode(old.id).metadata.id).toBe(old.id);
    expect(listProposals("pending", db).filter((p) => p.type === "conflict_review")).toHaveLength(0);
    db.close();
  });

  it("escalates to a human when the older record is better verified", () => {
    const db = openDatabase();
    const old = remember(
      {
        statement: "主机名是 oziasly-inspiron-7590",
        type: "claim",
        parent_hubs: ["user/machine"],
        confidence: 1,
        source_type: "raw",
        verified_by: "user"
      },
      {},
      db
    );
    backdate(db, old.id, "2026-01-01T00:00:00.000Z");

    const fresh = remember(
      {
        statement: "主机名已改为 homeassistant",
        type: "claim",
        parent_hubs: ["user/machine"],
        source_type: "conversation"
      },
      {},
      db
    );

    expect(fresh.superseded_edges).toBe(0);
    expect(fresh.conflict_proposals).toBe(1);
    const [conflict] = listProposals("pending", db).filter((p) => p.type === "conflict_review");
    expect(conflict?.payload.source_id).toBe(fresh.id);
    expect(conflict?.payload.target_id).toBe(old.id);
    expect(String(conflict?.payload.reason)).toContain("better verified");
    db.close();
  });

  it("stays silent for unrelated notes that merely share negation characters", () => {
    const db = openDatabase();
    remember(
      { statement: "小红书登录态走 OpenCLI Browser Bridge，非 storageState 文件", type: "claim" },
      {},
      db
    );
    const unrelated = remember(
      { statement: "本机（oziaslyz 的 Mac，macOS 15）系统版本与硬件", type: "claim" },
      {},
      db
    );
    expect(unrelated.conflict_proposals).toBe(0);
    expect(unrelated.superseded_edges).toBe(0);
    db.close();
  });

  it("does not auto-supersede when a slot is ambiguous (multiple values on one side)", () => {
    const db = openDatabase();
    const old = remember(
      {
        statement: "本次扫描发现两个版本 1.2.3 和 1.2.4 并存",
        type: "claim",
        parent_hubs: ["user/machine"]
      },
      {},
      db
    );
    backdate(db, old.id, "2026-01-01T00:00:00.000Z");

    const fresh = remember(
      { statement: "版本已更新到 1.3.0", type: "claim", parent_hubs: ["user/machine"] },
      {},
      db
    );
    expect(fresh.superseded_edges).toBe(0);
    db.close();
  });
});
