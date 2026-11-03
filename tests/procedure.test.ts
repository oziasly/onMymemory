import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { createNode, recordProcedureOutcome } from "../src/core/evolution.js";
import { readOkfNode } from "../src/core/okf.js";
import { activateContext } from "../src/core/context-activation.js";
import { validateIndex } from "../src/core/rebuild-index.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

function seedProcedure(db: ReturnType<typeof freshDb>) {
  return createNode(
    {
      type: "procedure",
      id: "procedures/rebuild-index",
      name: "重建索引的标准步骤",
      summary: "当索引损坏或迁移后，按以下步骤重建并校验。",
      steps: ["npm run rebuild-index", "npm run validate-index", "确认 0 issue"],
      preconditions: ["OKF 目录可读", "没有其它进程在写"]
    },
    {},
    db
  );
}

describe("procedural memory", () => {
  it("步骤与前置条件写入 front matter", () => {
    const db = freshDb();
    seedProcedure(db);
    const node = readOkfNode("procedures/rebuild-index");
    expect(node.metadata.type).toBe("procedure");
    expect(node.metadata.steps).toHaveLength(3);
    expect(node.metadata.preconditions).toContain("OKF 目录可读");
    expect(validateIndex(db)).toHaveLength(0);
    db.close();
  });

  it("记录成功/失败会累加计数", () => {
    const db = freshDb();
    seedProcedure(db);

    recordProcedureOutcome("procedures/rebuild-index", true, {}, db);
    recordProcedureOutcome("procedures/rebuild-index", true, {}, db);
    const result = recordProcedureOutcome("procedures/rebuild-index", false, {}, db);

    expect(result.success_count).toBe(2);
    expect(result.failure_count).toBe(1);
    const node = readOkfNode("procedures/rebuild-index");
    expect(node.metadata.success_count).toBe(2);
    expect(node.metadata.failure_count).toBe(1);
    db.close();
  });

  it("只对标了 procedure 的节点记录结果", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "claims/not-a-procedure", name: "不是过程", summary: "断言。" }, {}, db);
    expect(() => recordProcedureOutcome("claims/not-a-procedure", true, {}, db)).toThrow(/requires a procedure/);
    db.close();
  });

  it("过程记忆能被正常召回", () => {
    const db = freshDb();
    seedProcedure(db);
    const activated = activateContext(db, "重建索引 步骤", 4000);
    expect(activated.nodes.map((node) => node.id)).toContain("procedures/rebuild-index");
    expect(activated.context).toContain("procedure");
    db.close();
  });
});
