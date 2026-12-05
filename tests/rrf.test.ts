import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { createNode } from "../src/core/evolution.js";
import { perSourceCap, searchNodes } from "../src/core/graph.js";
import { activateContext } from "../src/core/context-activation.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("RRF fusion", () => {
  it("被多路同时命中的节点排在只有一路命中之前", () => {
    const db = freshDb();
    // A：同时被 like 与 fts 命中（名字含查询词，正文也含）
    createNode({ type: "claim", id: "rrf/both", name: "黄灯策略", summary: "黄灯策略的完整说明，黄灯策略。" }, {}, db);
    // B：只有 fts 命中（名字不含完整查询词，正文含）
    createNode({ type: "claim", id: "rrf/fts_only", name: "信号规则", summary: "这里提到黄灯策略一次。" }, {}, db);

    const hits = searchNodes(db, "黄灯策略", 10);
    const both = hits.find((hit) => hit.id === "rrf/both");
    const ftsOnly = hits.find((hit) => hit.id === "rrf/fts_only");
    expect(both).toBeDefined();
    expect(ftsOnly).toBeDefined();
    // 两路各贡献一次 1/(K+rank)，单路只有一次 —— 融合分必然更高。
    expect(both!.score).toBeGreaterThan(ftsOnly!.score);
    db.close();
  });

  it("每路命中留下可审计的 per_path 明细", () => {
    const db = freshDb();
    createNode({ type: "claim", id: "rrf/paths", name: "冲突队列", summary: "冲突队列的说明。" }, {}, db);

    const [hit] = searchNodes(db, "冲突队列", 5);
    expect(hit?.per_path?.length).toBeGreaterThan(0);
    for (const path of hit!.per_path!) {
      expect(["exact", "alias", "like", "fts"]).toContain(path.arm);
      expect(path.rank).toBeGreaterThanOrEqual(0);
      expect(path.score).toBeGreaterThan(0);
    }
    // reason 取"名次最靠前"的那一路，便于人读
    expect(["exact", "alias", "like", "fts"]).toContain(hit!.reason);
    db.close();
  });

  it("单路候选有上限，防止一路独占候选池", () => {
    expect(perSourceCap(1)).toBe(20);
    expect(perSourceCap(10)).toBe(20);
    expect(perSourceCap(50)).toBe(100);
  });

  it("可选时效软加权：老记忆降权但有 0.5 地板", () => {
    const db = freshDb();
    const now = Date.parse("2026-12-06T00:00:00.000Z");
    createNode(
      { type: "claim", id: "rrf/decay_old", name: "衰减测试旧", summary: "衰减测试的旧说明。" },
      {},
      db
    );
    createNode(
      { type: "claim", id: "rrf/decay_new", name: "衰减测试新", summary: "衰减测试的新说明。" },
      {},
      db
    );
    db.prepare("UPDATE nodes SET updated_at = ? WHERE id = ?").run(
      new Date(now - 60 * 86_400_000).toISOString(),
      "rrf/decay_old"
    );
    db.prepare("UPDATE nodes SET updated_at = ? WHERE id = ?").run(
      new Date(now).toISOString(),
      "rrf/decay_new"
    );

    const hits = searchNodes(db, "衰减测试", 10, undefined, {
      decayHalfLifeDays: 30,
      now
    });
    const old = hits.find((hit) => hit.id === "rrf/decay_old");
    const fresh = hits.find((hit) => hit.id === "rrf/decay_new");
    expect(old?.decay_weight).toBeCloseTo(0.5, 3);
    expect(fresh?.decay_weight).toBeCloseTo(1, 3);
    expect(old?.raw_score).toBeGreaterThan(0);
    expect(old!.score).toBeLessThan(fresh!.score);

    const noDecay = searchNodes(db, "衰减测试", 10, undefined, { decayHalfLifeDays: 0, now });
    expect(noDecay.every((hit) => hit.decay_weight === undefined)).toBe(true);
    db.close();
  });
});

describe("budget degradation", () => {
  it("正文装不下时降级为索引行，而不是整条消失", () => {
    const db = freshDb();
    for (let i = 0; i < 6; i += 1) {
      createNode(
        {
          type: "claim",
          id: `budget/node_${i}`,
          name: `预算测试节点 ${i}`,
          summary: `第 ${i} 条关于预算降级的说明，正文故意写长一点以撑爆预算。`.repeat(3)
        },
        {},
        db
      );
    }

    const roomy = activateContext(db, "预算测试节点", 8000);
    const tight = activateContext(db, "预算测试节点", 300);

    expect(roomy.degraded_nodes).toBe(0);
    expect(tight.degraded_nodes).toBeGreaterThan(0);
    // 降级行必须带 id，模型据此还能回查正文
    expect(tight.context).toMatch(/- \[claim\] 预算测试节点 \d+ \(budget\/node_\d+\)/);
    expect(tight.estimated_tokens).toBeLessThanOrEqual(300);
    db.close();
  });

  it("降级与剪枝不重复计数", () => {
    const db = freshDb();
    for (let i = 0; i < 8; i += 1) {
      createNode(
        { type: "claim", id: `count/node_${i}`, name: `计数节点 ${i}`, summary: `第 ${i} 条计数测试正文。`.repeat(4) },
        {},
        db
      );
    }
    const activated = activateContext(db, "计数节点", 400);
    const total = activated.nodes.length + (activated.degraded_nodes ?? 0) + activated.pruned_nodes;
    // 图扩展最多 24 个节点，所以总数不可能超过这个上限；关键是三者互斥且无负数。
    expect(activated.pruned_nodes).toBeGreaterThanOrEqual(0);
    expect(activated.degraded_nodes ?? 0).toBeGreaterThanOrEqual(0);
    expect(total).toBeLessThanOrEqual(24);
    db.close();
  });

  it("图扩展节点不再压过检索命中（RRF 尺度回归）", () => {
    const db = freshDb();
    createNode({ type: "concept", id: "scale/seed", name: "尺度命中", summary: "精确命中的节点。" }, {}, db);
    createNode(
      {
        type: "claim",
        id: "scale/expanded",
        name: "尺度扩展",
        summary: "通过 part_of 边被扩展进来的节点。",
        parent_hubs: ["scale/seed"]
      },
      {},
      db
    );

    const activated = activateContext(db, "尺度命中", 8000);
    const ids = activated.nodes.map((node) => node.id);
    expect(ids[0]).toBe("scale/seed");
    expect(ids).toContain("scale/expanded");
    db.close();
  });
});
