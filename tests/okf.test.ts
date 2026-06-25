import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { nodeIdToPath, pathToNodeId, readOkfNode, writeOkfNode } from "../src/core/okf.js";
import { nowIso } from "../src/core/ids.js";

describe("OKF Markdown", () => {
  it("writes and reads a node with path-derived id", () => {
    const filePath = writeOkfNode({
      metadata: {
        type: "concept",
        id: "traffic/yellow_light",
        name: "Yellow Light",
        aliases: ["amber"],
        parent_hubs: [],
        connections: [],
        raw_sources: [],
        created_at: nowIso(),
        updated_at: nowIso()
      },
      content: "# Yellow Light\n\nSummary."
    });

    expect(filePath).toBe(nodeIdToPath("traffic/yellow_light"));
    expect(pathToNodeId(filePath)).toBe("traffic/yellow_light");
    expect(readOkfNode(filePath).metadata.aliases).toEqual(["amber"]);
  });
});
