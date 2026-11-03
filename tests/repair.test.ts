import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { createNode } from "../src/core/evolution.js";
import { listOkfFiles, nodeIdToPath, readOkfNode, writeOkfNode } from "../src/core/okf.js";
import { repairIndex } from "../src/core/repair.js";
import { validateIndex } from "../src/core/rebuild-index.js";
import { currentTempRoot } from "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("write-path guards", () => {
  it("拒绝不支持的节点类型（历史上写出过 correction）", () => {
    const db = freshDb();
    expect(() =>
      createNode({ type: "correction" as never, name: "纠正某条结论", summary: "纠正内容。" }, {}, db)
    ).toThrow(/Unsupported node type/);
    db.close();
  });

  it("拒绝缺 target/relation 的连接", () => {
    const db = freshDb();
    expect(() =>
      createNode(
        {
          type: "claim",
          name: "带坏边的节点",
          summary: "正文。",
          connections: [{ relation: "supports" } as never]
        },
        {},
        db
      )
    ).toThrow(/requires both target and relation/);
    db.close();
  });

  it("引用项目平面时自动补建 hub，不再产生 missing parent hub", () => {
    const db = freshDb();
    createNode(
      { type: "claim", id: "projects/demo/约定", name: "约定", summary: "演示约定。", parent_hubs: ["projects/demo"] },
      {},
      db
    );

    expect(db.prepare("SELECT 1 FROM nodes WHERE id = ?").get("projects/demo")).toBeTruthy();
    const issues = validateIndex(db).filter((issue) => /missing parent hub/.test(issue.message));
    expect(issues).toHaveLength(0);
    db.close();
  });
});

describe("repair-index", () => {
  it("干跑不写盘，只报告将要做什么", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "repair/broken", name: "坏边节点", summary: "正文。" }, {}, db);
    // 直接改文件，模拟历史坏数据（绕过写入侧校验）
    const file = nodeIdToPath("repair/broken");
    const markdown = fs.readFileSync(file, "utf8");
    fs.writeFileSync(
      file,
      markdown.replace(
        "connections: []",
        "connections:\n  - created_at: 2026-01-01T00:00:00.000Z\n    weight: 1\n    confidence: 1\n    evidence: []"
      ),
      "utf8"
    );
    expect(validateIndex(db).some((issue) => /target is required/.test(issue.message))).toBe(true);

    const summary = repairIndex({ apply: false, db, commit: false });
    expect(summary.drop_connection).toBe(1);
    // 干跑后文件仍然有坏边
    expect(fs.readFileSync(file, "utf8")).toContain("weight: 1");
    db.close();
  });

  it("apply 后坏边被移除、索引可校验；重复执行是幂等的", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "repair/fixme", name: "待修节点", summary: "正文。" }, {}, db);
    const file = nodeIdToPath("repair/fixme");
    const markdown = fs.readFileSync(file, "utf8");
    fs.writeFileSync(
      file,
      markdown.replace(
        "connections: []",
        "connections:\n  - created_at: 2026-01-01T00:00:00.000Z\n    weight: 1\n    confidence: 1\n    evidence: []"
      ),
      "utf8"
    );

    const first = repairIndex({ apply: true, db, commit: false });
    expect(first.drop_connection).toBe(1);
    expect(first.wrote).toBeGreaterThan(0);
    expect(validateIndex(db).filter((issue) => /target is required/.test(issue.message))).toHaveLength(0);

    const second = repairIndex({ apply: true, db, commit: false });
    expect(second.drop_connection).toBe(0);
    expect(second.wrote).toBe(0);
    db.close();
  });

  it("把不支持的 correction 类型归并成 claim", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "repair/correction", name: "纠正某结论", summary: "正文。" }, {}, db);
    const file = nodeIdToPath("repair/correction");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^type: claim$/m, "type: correction"), "utf8");

    const summary = repairIndex({ apply: true, db, commit: false });
    expect(summary.retype).toBe(1);
    expect(readOkfNode("repair/correction").metadata.type).toBe("claim");
    expect(validateIndex(db).filter((issue) => /unsupported type/.test(issue.message))).toHaveLength(0);
    db.close();
  });

  it("为悬空的平面锚点补建 hub 节点", () => {
    const db = freshDb();
    createNode(
      { type: "claim", id: "projects/orphan/记忆", name: "孤立记忆", summary: "正文。", parent_hubs: ["projects/orphan"] },
      {},
      db
    );
    // 删掉自动补建的 hub，模拟历史数据
    fs.rmSync(nodeIdToPath("projects/orphan"), { force: true });
    db.prepare("DELETE FROM nodes WHERE id = ?").run("projects/orphan");

    const summary = repairIndex({ apply: true, db, commit: false });
    expect(summary.create_hub).toBe(1);
    expect(fs.existsSync(path.join(currentTempRoot(), "storage", "index", "projects", "orphan.md"))).toBe(true);
    expect(validateIndex(db).filter((issue) => /missing parent hub/.test(issue.message))).toHaveLength(0);
    db.close();
  });

  it("扫描不会漏掉已存在节点的文件", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "repair/scan", name: "扫描节点", summary: "正文。" }, {}, db);
    expect(listOkfFiles().some((file) => file.endsWith("repair/scan.md"))).toBe(true);
    db.close();
  });
});
