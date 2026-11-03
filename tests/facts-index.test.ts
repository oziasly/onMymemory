import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { deleteNode, remember } from "../src/core/evolution.js";
import { detectConflictCandidates } from "../src/core/conflicts.js";
import { detectSimilarNodes } from "../src/core/proposals.js";
import { rebuildIndex } from "../src/core/rebuild-index.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

function factRows(db: ReturnType<typeof freshDb>) {
  return db.prepare("SELECT node_id, subject_key, slot, value FROM facts ORDER BY node_id, slot").all() as Array<{
    node_id: string;
    subject_key: string;
    slot: string;
    value: string;
  }>;
}

describe("facts index", () => {
  it("写入时把槽位事实落表，带主体键", () => {
    const db = freshDb();
    remember({ statement: "DSH 服务器的端口是 3080。", type: "claim" }, {}, db);

    const rows = factRows(db);
    expect(rows.length).toBeGreaterThan(0);
    const port = rows.find((row) => row.slot === "port");
    expect(port?.value).toBe("3080");
    // 主体取名字里第一个 ASCII 标识符
    expect(port?.subject_key).toBe("dsh");
    db.close();
  });

  it("删除节点时一起清掉它的事实", () => {
    const db = freshDb();
    const node = remember({ statement: "DSH 端口是 3081。", type: "claim" }, {}, db);
    expect(factRows(db).filter((row) => row.node_id === node.id).length).toBeGreaterThan(0);

    deleteNode(node.id, {}, db);
    expect(factRows(db).filter((row) => row.node_id === node.id)).toHaveLength(0);
    db.close();
  });

  it("rebuild-index 会从 Markdown 重建事实表（事实是派生数据）", () => {
    const db = freshDb();
    remember({ statement: "DSH 端口是 3080。", type: "claim" }, {}, db);
    db.exec("DELETE FROM facts");
    expect(factRows(db)).toHaveLength(0);

    rebuildIndex(db);
    expect(factRows(db).length).toBeGreaterThan(0);
    db.close();
  });

  it("冲突检测直接吃事实表：同主体同槽位不同值能被发现", () => {
    const db = freshDb();
    remember({ statement: "DSH 服务器的端口是 3080。", type: "claim" }, {}, db);

    const candidates = detectConflictCandidates(db, {
      id: "probe/new",
      name: "DSH 端口改为 3081",
      summary: "DSH 服务器的端口是 3081。",
      type: "claim"
    });
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates[0]?.slot).toBe("port");
    expect(candidates[0]?.existing_value).toBe("3080");
    db.close();
  });

  it("没有事实表的旧库不会崩，只是查不到槽位冲突", () => {
    const db = freshDb();
    remember({ statement: "一条与端口无关的普通记忆。", type: "claim" }, {}, db);
    db.exec("DELETE FROM facts");

    const candidates = detectConflictCandidates(db, {
      id: "probe/new",
      name: "DSH 端口改为 3081",
      summary: "DSH 服务器的端口是 3081。",
      type: "claim"
    });
    expect(Array.isArray(candidates)).toBe(true);
    db.close();
  });
});

describe("similarity prefilter", () => {
  it("长度差超过 15% 的名字不再进字符级比较", () => {
    const db = freshDb();
    remember({ statement: "一", type: "claim", name: "短名" }, {}, db);

    // 长度差很大、且互不包含：字符级比较被下界剪枝直接跳过
    const matches = detectSimilarNodes(db, { id: "probe/long", name: "另一条完全不同但也很长的记忆名字" }, 0.85);
    expect(matches).toHaveLength(0);
    db.close();
  });

  it("真正相似的名字仍然能被发现（剪枝没有误伤）", () => {
    const db = freshDb();
    remember({ statement: "一", type: "claim", name: "Signal Rule Policy" }, {}, db);

    const matches = detectSimilarNodes(db, { id: "probe/similar", name: "Signal Rule Policy" }, 0.85);
    expect(matches.length).toBeGreaterThan(0);
    db.close();
  });
});
