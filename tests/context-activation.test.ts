import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { activateContext } from "../src/core/context-activation.js";
import { createAnchor, createNode } from "../src/core/evolution.js";
import { openDatabase } from "../src/storage/sqlite.js";

describe("context activation", () => {
  it("activates parent anchors from a leaf hit", () => {
    const db = openDatabase();
    createNode({ type: "concept", id: "traffic/yellow", name: "Yellow Light", summary: "Yellow logic." }, {}, db);
    createAnchor({
      id: "traffic/project",
      name: "Traffic Project",
      reason: "Shared traffic light project.",
      child_node_ids: ["traffic/yellow"],
      type: "project"
    }, {}, db);

    const result = activateContext(db, "Yellow Light", 5000);
    expect(result.nodes.map((node) => node.id)).toContain("traffic/yellow");
    expect(result.nodes.map((node) => node.id)).toContain("traffic/project");
    db.close();
  });
});
