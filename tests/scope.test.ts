import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { scopeOf, scopeSpecOf, nodeInScope, parseScope, type ScopeSpec } from "../src/core/scope.js";
import { createNode, remember } from "../src/core/evolution.js";
import { addRelation } from "../src/core/evolution.js";
import { searchNodes } from "../src/core/graph.js";
import { activateContext } from "../src/core/context-activation.js";
import { openDatabase } from "../src/storage/sqlite.js";
import { listProposals } from "../src/core/proposals.js";

describe("scope resolution", () => {
  it("classifies node ids into planes", () => {
    expect(scopeOf("user/preferences")).toEqual({ type: "user" });
    expect(scopeOf("projects/alpha/spec")).toEqual({ type: "project", projectId: "alpha" });
    expect(scopeOf("projects/alpha")).toEqual({ type: "project", projectId: "alpha" }); // hub itself
    expect(scopeOf("decisions/x")).toBeNull(); // legacy global
    expect(scopeOf("traffic/y")).toBeNull();
  });

  it("nodeInScope keeps legacy nodes visible everywhere", () => {
    expect(nodeInScope("user", "user/preferences")).toBe(true);
    expect(nodeInScope("user", "projects/alpha/spec")).toBe(false);
    expect(nodeInScope("user", "decisions/legacy")).toBe(true); // global
    expect(nodeInScope("project:alpha", "projects/alpha/spec")).toBe(true);
    expect(nodeInScope("project:alpha", "projects/beta/spec")).toBe(false);
    expect(nodeInScope("project:alpha", "projects/alpha")).toBe(true); // hub
    expect(nodeInScope("project:alpha", "decisions/legacy")).toBe(true);
    expect(nodeInScope(undefined, "anything")).toBe(true);
  });

  it("parses scope specs and derives prefixes", () => {
    expect(parseScope("user")).toEqual({ type: "user" });
    expect(parseScope("project:alpha")).toEqual({ type: "project", projectId: "alpha" });
    expect(() => parseScope("project:" as ScopeSpec)).toThrow();
    expect(() => parseScope("bogus" as ScopeSpec)).toThrow();
    expect(scopeSpecOf("user/x")).toBe("user");
    expect(scopeSpecOf("projects/a/x")).toBe("project:a");
    expect(scopeSpecOf("decisions/x")).toBeUndefined();
  });
});

describe("scope-aware retrieval", () => {
  it("search_nodes filters by scope while keeping legacy nodes", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "user/likes", name: "User Note", summary: "personal" }, {}, db);
    createNode({ type: "concept", id: "projects/alpha/spec", name: "Alpha Note", summary: "project a" }, {}, db);
    createNode({ type: "concept", id: "projects/beta/spec", name: "Beta Note", summary: "project b" }, {}, db);
    createNode({ type: "concept", id: "legacy/note", name: "Legacy Note", summary: "old global" }, {}, db);

    const all = searchNodes(db, "note");
    expect(all.map((c) => c.id).sort()).toEqual(["legacy/note", "projects/alpha/spec", "projects/beta/spec", "user/likes"]);

    const user = searchNodes(db, "note", 10, "user");
    expect(user.map((c) => c.id).sort()).toEqual(["legacy/note", "user/likes"]);

    const alpha = searchNodes(db, "note", 10, "project:alpha");
    expect(alpha.map((c) => c.id).sort()).toEqual(["legacy/note", "projects/alpha/spec"]);
    db.close();
  });

  it("activate_context honors scope and can bridge to user nodes via edges", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "projects/alpha/core", name: "Alpha Core", summary: "project core concept" }, {}, db);
    createNode({ type: "concept", id: "user/workstyle", name: "User Workstyle", summary: "personal preference" }, {}, db);
    // cross-plane bridge: project node relates to a user node
    addRelation("projects/alpha/core", "user/workstyle", "related_to", { weight: 0.9 }, {}, db);

    // Searching within the project finds the seed and expands to the user node via the edge.
    const result = activateContext(db, "Alpha Core", 5000, { client: "test" }, "project:alpha");
    expect(result.nodes.map((n) => n.id)).toContain("projects/alpha/core");
    expect(result.nodes.map((n) => n.id)).toContain("user/workstyle");
    expect(result.nodes.map((n) => n.id)).not.toContain("projects/beta/x");
    db.close();
  });

  it("scoped search still recalls via FTS when only FTS matches", () => {
    // Regression: the scope clause used a bare `id`, which is ambiguous in the
    // FTS query (node_fts.id vs nodes.id); the swallowed "ambiguous column
    // name: id" error silently dropped the entire FTS path under any scope.
    const db = openDatabase();
    // "缆缠"/"笔人" are bigrams spanning word boundaries inside the aliases
    // (光缆缠废 / 洋笔人岸). They exist only in the FTS bigrams column: not a
    // name/id substring (LIKE misses), not an exact alias (alias equality
    // misses) — so the only path that can surface these nodes is FTS.
    // Note: summary-only CJK words are still not recallable (bigrams cover
    // name+aliases only) — tracked separately as the CJK recall defect.
    createNode(
      { type: "concept", id: "projects/alpha/quantum", name: "量子纠缠调度器", aliases: ["光缆缠废"], summary: "只被全文检索召回的独特概念" },
      {},
      db
    );
    createNode(
      { type: "concept", id: "user/quantum_priv", name: "量子个人笔记", aliases: ["洋笔人岸"], summary: "用户平面里的独有概念" },
      {},
      db
    );

    const alpha = searchNodes(db, "缆缠", 10, "project:alpha");
    expect(alpha.map((c) => c.id)).toContain("projects/alpha/quantum");
    expect(alpha.map((c) => c.id)).not.toContain("user/quantum_priv");

    const user = searchNodes(db, "笔人", 10, "user");
    expect(user.map((c) => c.id)).toContain("user/quantum_priv");
    expect(user.map((c) => c.id)).not.toContain("projects/alpha/quantum");
    db.close();
  });

  it("similarity detection is isolated per scope", () => {
    const db = openDatabase();
    remember({ statement: "项目 X 的默认语言是 TypeScript。", name: "项目默认语言", type: "decision" }, {}, db);
    // same name in a different plane must not raise a merge proposal
    const second = remember({ statement: "用户偏好 TypeScript 编写后端。", name: "项目默认语言", type: "decision", parent_hubs: ["user/profile"] }, {}, db);
    expect(second.similar_proposals).toBe(0);
    const merges = listProposals("pending", db).filter((p) => p.type === "merge_nodes");
    expect(merges.length).toBe(0);
    db.close();
  });
});
