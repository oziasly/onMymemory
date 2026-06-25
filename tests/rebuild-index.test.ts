import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { createNode, addRelation } from "../src/core/evolution.js";
import { rebuildIndex } from "../src/core/rebuild-index.js";
import { openDatabase } from "../src/storage/sqlite.js";

describe("rebuild index", () => {
  it("reconstructs nodes, aliases and edges from OKF files", () => {
    const db = openDatabase();
    createNode({ type: "hub", id: "traffic/project", name: "Traffic Project", summary: "Hub" }, {}, db);
    createNode({
      type: "concept",
      id: "traffic/yellow",
      name: "Yellow Light",
      summary: "Yellow strategy",
      aliases: ["amber"],
      parent_hubs: ["traffic/project"]
    }, {}, db);
    addRelation("traffic/yellow", "traffic/project", "supports", {}, {}, db);

    db.exec("DELETE FROM node_fts; DELETE FROM aliases; DELETE FROM edges; DELETE FROM nodes;");
    const result = rebuildIndex(db);
    expect(result.nodes).toBe(2);
    expect(db.prepare("SELECT COUNT(*) AS count FROM nodes").get()).toMatchObject({ count: 2 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM aliases").get()).toMatchObject({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM edges").get()).toMatchObject({ count: 2 });
    db.close();
  });

  it("reconstructs edges when the target file sorts after the source file", () => {
    const db = openDatabase();
    createNode({
      type: "concept",
      id: "a/source",
      name: "Source",
      summary: "Source",
      connections: [{ target: "z/target", relation: "supports" }]
    }, {}, db);
    createNode({ type: "concept", id: "z/target", name: "Target", summary: "Target" }, {}, db);

    db.exec("DELETE FROM node_fts; DELETE FROM aliases; DELETE FROM edges; DELETE FROM nodes;");
    rebuildIndex(db);
    expect(db.prepare("SELECT COUNT(*) AS count FROM edges WHERE source = ? AND target = ?").get("a/source", "z/target"))
      .toMatchObject({ count: 1 });
    db.close();
  });
});
