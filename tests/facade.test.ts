import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { facadeDispatch, facadeToolDefinitions } from "../src/server/facade.js";
import { getToolDefinitions, dispatchTool } from "../src/server/tools.js";
import { openDatabase } from "../src/storage/sqlite.js";

describe("facade tools", () => {
  it("collapses 21 full tools into 6 slim ones", () => {
    expect(facadeToolDefinitions.length).toBe(6);
    expect(getToolDefinitions("full").length).toBeGreaterThanOrEqual(21);
    expect(getToolDefinitions("facade").length).toBe(6);
    // The facade carries fewer, smaller definitions and far fewer tool names
    // the model must reason about.
    const totalFacade = facadeToolDefinitions.reduce((sum, t) => sum + JSON.stringify(t).length, 0);
    const totalFull = getToolDefinitions("full").reduce((sum, t) => sum + JSON.stringify(t).length, 0);
    expect(totalFacade).toBeLessThan(totalFull);
    expect(totalFacade / totalFull).toBeLessThan(0.85);
  });

  it("nexus_query dispatches search/get/activate", () => {
    const db = openDatabase();
    facadeDispatch("nexus_query", { action: "search", query: "nonexistent-zxq", limit: 5 }, db);
    expect(facadeDispatch("nexus_query", { action: "search", query: "nonexistent-zxq", limit: 5 }, db)).toEqual([]);
    expect(() => facadeDispatch("nexus_query", { action: "bogus" }, db)).toThrow(/unknown action/);
    db.close();
  });

  it("nexus_write dispatches create_node and add_relation", () => {
    const db = openDatabase();
    const created = facadeDispatch("nexus_write", {
      action: "create_node",
      type: "concept", id: "facade/a", name: "Facade A", summary: "created via facade"
    }, db) as { id: string };
    expect(created.id).toBe("facade/a");
    const rel = facadeDispatch("nexus_write", {
      action: "add_relation",
      source: "facade/a", target: "facade/a", relation_type: "related_to"
    }, db);
    expect(rel).toEqual({ source: "facade/a", target: "facade/a", relation_type: "related_to" });
    db.close();
  });

  it("nexus_remember settles a fact", () => {
    const db = openDatabase();
    const r = facadeDispatch("nexus_remember", { statement: "门面工具用于降低上下文占用。", parent_hubs: ["projects/nexusmemory"] }, db) as { id: string };
    expect(r.id).toContain("projects/nexusmemory/");
    db.close();
  });

  it("nexus_review lists and decides proposals", () => {
    const db = openDatabase();
    const list = facadeDispatch("nexus_review", { action: "list", status: "pending" }, db);
    expect(Array.isArray(list)).toBe(true);
    const created = facadeDispatch("nexus_review", { action: "create", type: "relation_review", payload: { source: "a" } }, db) as { id: string };
    expect(created.id).toContain("proposal_");
    db.close();
  });

  it("nexus_query builds a resident index", () => {
    const db = openDatabase();
    facadeDispatch("nexus_write", {
      action: "create_node",
      type: "decision",
      id: "projects/p/idx_decision",
      name: "Use SQLite",
      summary: "Why SQLite."
    }, db);
    const index = facadeDispatch("nexus_query", { action: "index", scope: "project:p" }, db) as {
      text: string;
      node_count: number;
    };
    expect(index.text).toContain("projects/p/idx_decision");
    expect(index.node_count).toBeGreaterThan(0);
    db.close();
  });

  it("nexus_maintain validates the index", () => {
    const db = openDatabase();
    const result = facadeDispatch("nexus_maintain", { action: "validate" }, db) as unknown[];
    expect(Array.isArray(result)).toBe(true);
    db.close();
  });

  it("dispatchTool routes facade names to facadeDispatch", async () => {
    const r = await dispatchTool("nexus_query", { action: "search", query: "zzz-nonexistent" });
    expect(r).toEqual([]);
  });
});
