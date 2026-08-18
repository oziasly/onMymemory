import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { createNode } from "../src/core/evolution.js";
import { searchNodes } from "../src/core/graph.js";
import { cjkBigrams } from "../src/core/ids.js";
import { openDatabase } from "../src/storage/sqlite.js";

describe("CJK retrieval (bigram recall)", () => {
  it("cjkBigrams extracts 2-grams from Han runs", () => {
    expect(cjkBigrams("黄灯策略")).toEqual(["黄灯", "灯策", "策略"]);
    expect(cjkBigrams("yellow light")).toEqual([]); // non-CJK
    expect(cjkBigrams("")).toEqual([]);
  });

  it("recalls a longer CJK name from a partial/overlapping query", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "traffic/yellow", name: "黄灯运行策略", summary: "关于黄灯运行逻辑的知识。" }, {}, db);

    // "黄灯策略" is not a substring of "黄灯运行策略", but shares bigrams.
    const hits = searchNodes(db, "黄灯策略", 10);
    expect(hits.map((h) => h.id)).toContain("traffic/yellow");
    // overlapping tail query also recalls
    const tailHits = searchNodes(db, "运行策略", 10);
    expect(tailHits.map((h) => h.id)).toContain("traffic/yellow");
    db.close();
  });

  it("keeps FTS recall for exact names", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "traffic/green", name: "绿灯运行策略", summary: "green" }, {}, db);
    const hits = searchNodes(db, "绿灯", 10);
    expect(hits.map((h) => h.id)).toContain("traffic/green");
    db.close();
  });
});
