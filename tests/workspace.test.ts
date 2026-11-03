import { describe, expect, it } from "vitest";
import { deriveProjectId, workspaceBasename } from "../src/core/workspace.js";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { remember } from "../src/core/evolution.js";
import { validateIndex } from "../src/core/rebuild-index.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("workspace → project id", () => {
  it("取路径最后一段", () => {
    expect(workspaceBasename("/home/u/Documents/my-project")).toBe("my-project");
    expect(workspaceBasename("/home/u/proj/")).toBe("proj");
    expect(workspaceBasename("C:\\Users\\u\\proj")).toBe("proj");
    expect(workspaceBasename(null)).toBeNull();
  });

  it("目录名规范化为项目 id", () => {
    expect(deriveProjectId("/home/u/Documents/my-project")).toBe("my_project");
    expect(deriveProjectId("/home/u/Documents/OnMymemory")).toBe("onmymemory");
  });

  it("映射表优先于目录名（解决 onMymemory ≠ nexusmemory 这类不一致）", () => {
    const map = { onmymemory: "nexusmemory", "legacy-dir": "legacy_project" };
    expect(deriveProjectId("/home/u/Documents/onMymemory", map)).toBe("nexusmemory");
    expect(deriveProjectId("/home/u/Documents/other", map)).toBe("other");
  });
});

describe("scope-derived anchors", () => {
  it("按 project scope 写入时自动补建 projects/<pid> 锚点", () => {
    const db = freshDb();
    remember({ statement: "新项目的端口约定是 8080。", type: "claim", scope: "project:newproj" }, {}, db);

    expect(db.prepare("SELECT 1 FROM nodes WHERE id = ?").get("projects/newproj")).toBeTruthy();
    expect(validateIndex(db).filter((issue) => /missing parent hub/.test(issue.message))).toHaveLength(0);
    db.close();
  });
});
