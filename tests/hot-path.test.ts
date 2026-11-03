import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { createNode } from "../src/core/evolution.js";
import { expandSubgraph } from "../src/core/graph.js";
import { nodeIdToPath, okfReadCache, readOkfNodeCached, writeOkfNode, readOkfNode } from "../src/core/okf.js";
import { rawSnippetCache, readRawSnippetCached } from "../src/storage/raw-store.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("graph expansion (batched)", () => {
  it("深度 2 的链式结构能扩到两跳，且不越界", () => {
    const db = freshDb();
    createNode({ type: "concept", id: "chain/a", name: "A", summary: "A" }, {}, db);
    createNode({ type: "concept", id: "chain/b", name: "B", summary: "B", parent_hubs: ["chain/a"] }, {}, db);
    createNode({ type: "concept", id: "chain/c", name: "C", summary: "C", parent_hubs: ["chain/b"] }, {}, db);
    createNode({ type: "concept", id: "chain/d", name: "D", summary: "D", parent_hubs: ["chain/c"] }, {}, db);

    const sub = expandSubgraph(db, ["chain/a"], { maxNodes: 10, depth: 2 });
    expect(sub.nodeIds).toEqual(expect.arrayContaining(["chain/a", "chain/b", "chain/c"]));
    // 深度 2 不应该摸到第三跳
    expect(sub.nodeIds).not.toContain("chain/d");
    db.close();
  });

  it("返回的边只连接入选节点（不夹带 frontier 邻居的边）", () => {
    const db = freshDb();
    createNode({ type: "concept", id: "keep/a", name: "Keep A", summary: "A" }, {}, db);
    createNode({ type: "concept", id: "keep/b", name: "Keep B", summary: "B", parent_hubs: ["keep/a"] }, {}, db);
    createNode({ type: "concept", id: "keep/far", name: "Far", summary: "Far" }, {}, db);

    const sub = expandSubgraph(db, ["keep/a"], { maxNodes: 5, depth: 2 });
    const selected = new Set(sub.nodeIds);
    for (const edge of sub.edges) {
      expect(selected.has(edge.source)).toBe(true);
      expect(selected.has(edge.target)).toBe(true);
    }
    db.close();
  });

  it("maxNodes 是硬上限", () => {
    const db = freshDb();
    for (let i = 0; i < 12; i += 1) {
      createNode({ type: "concept", id: `wide/n${i}`, name: `N${i}`, summary: "x", parent_hubs: ["wide/hub"] }, {}, db);
    }
    createNode({ type: "hub", id: "wide/hub", name: "Hub", summary: "hub" }, {}, db);

    const sub = expandSubgraph(db, ["wide/hub"], { maxNodes: 4, depth: 2 });
    expect(sub.nodeIds.length).toBeLessThanOrEqual(4);
    db.close();
  });
});

describe("okf read cache", () => {
  it("第二次读取命中缓存", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "cache/a", name: "Cache A", summary: "正文。" }, {}, db);
    okfReadCache.clear();
    okfReadCache.reset();

    readOkfNodeCached("cache/a");
    readOkfNodeCached("cache/a");
    expect(okfReadCache.hits).toBe(1);
    expect(okfReadCache.misses).toBe(1);
    db.close();
  });

  it("文件被外部改动后按 mtime 失效", async () => {
    const db = freshDb();
    createNode({ type: "claim", id: "cache/b", name: "Cache B", summary: "旧正文。" }, {}, db);
    const first = readOkfNodeCached("cache/b");
    expect(first.content).toContain("旧正文");

    // 绕过 writeOkfNode 直接改文件，并把 mtime 推到未来，模拟外部编辑
    const file = nodeIdToPath("cache/b");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("旧正文", "新正文"), "utf8");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);

    const second = readOkfNodeCached("cache/b");
    expect(second.content).toContain("新正文");
    db.close();
  });

  it("writeOkfNode 会主动失效，写入后立刻能读到新内容", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "cache/c", name: "Cache C", summary: "旧。" }, {}, db);
    readOkfNodeCached("cache/c");

    const node = readOkfNode("cache/c");
    node.content = "\n# Cache C\n\n新。\n";
    node.metadata.updated_at = new Date().toISOString();
    writeOkfNode(node);

    expect(readOkfNodeCached("cache/c").content).toContain("新。");
    db.close();
  });
});

describe("raw snippet cache", () => {
  it("同一片段第二次读取命中", () => {
    const db = freshDb();
    fs.mkdirSync(`${process.env.NEXUS_ROOT}/storage/raw`, { recursive: true });
    fs.writeFileSync(`${process.env.NEXUS_ROOT}/storage/raw/demo.md`, "示例原文片段。", "utf8");

    rawSnippetCache.clear();
    rawSnippetCache.reset();
    const first = readRawSnippetCached("storage/raw/demo.md", 100);
    const second = readRawSnippetCached("storage/raw/demo.md", 100);
    expect(first).toBe(second);
    expect(rawSnippetCache.hits).toBe(1);
    db.close();
  });
});
