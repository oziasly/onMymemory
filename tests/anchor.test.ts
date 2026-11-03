import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { createAnchor, createNode, remember } from "../src/core/evolution.js";
import { readOkfNode } from "../src/core/okf.js";
import { validateIndex } from "../src/core/rebuild-index.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("create_anchor", () => {
  it("缺 reason 不再崩：用「项目：<name>」兜底", () => {
    const db = freshDb();
    // 回归：之前会抛 Cannot read properties of undefined (reading 'trim')
    const anchor = createAnchor({ name: "projects/财经调查", child_node_ids: [] }, {}, db);
    expect(anchor.id).toBe("projects/财经调查");
    // summary 落在正文里，不在 front matter
    expect(readOkfNode(anchor.id).content).toContain("项目：projects/财经调查");
    db.close();
  });

  it("name 是平面路径时直接作为锚点 id，不套 hub/ 前缀", () => {
    const db = freshDb();
    const anchor = createAnchor({ name: "projects/alpha", child_node_ids: [] }, {}, db);
    expect(anchor.id).toBe("projects/alpha");
    const weird = db.prepare("SELECT COUNT(*) c FROM nodes WHERE id LIKE 'hub/%'").get() as { c: number };
    expect(weird.c).toBe(0);
    db.close();
  });

  it("把子节点挂到锚点上，索引保持干净", () => {
    const db = freshDb();
    const child = remember({ statement: "财经调查：C30 混凝土 480–520 元/方。", type: "claim", scope: "project:财经调查" }, {}, db);
    const anchor = createAnchor({ name: "projects/财经调查", child_node_ids: [child.id] }, {}, db);
    expect(readOkfNode(child.id).metadata.parent_hubs).toContain(anchor.id);
    expect(validateIndex(db)).toHaveLength(0);
    db.close();
  });

  it("缺必填字段时给可读错误，而不是 TypeError", () => {
    const db = freshDb();
    expect(() => createAnchor({ child_node_ids: [] } as never, {}, db)).toThrow(/name is required/);
    expect(() => createAnchor({ name: "x", child_node_ids: "nope" } as never, {}, db)).toThrow(/child_node_ids must be an array/);
    expect(() => createNode({ type: "claim", name: "只有名字" } as never, {}, db)).toThrow(/summary is required/);
    db.close();
  });
});
