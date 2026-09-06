import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { remember, statementToName } from "../src/core/evolution.js";
import { openDatabase } from "../src/storage/sqlite.js";
import { readOkfNode } from "../src/core/okf.js";

describe("remember (dialogue-driven memory)", () => {
  it("settles a statement into a claim node with an auto-derived name", () => {
    const db = openDatabase();
    const result = remember({
      statement: "黄灯是红灯前的过渡信号。车辆应减速准备停止。",
      parent_hubs: ["projects/nexusmemory"]
    }, { client: "test", session: "s1" }, db);

    expect(result.similar_proposals).toBe(0);
    expect(result.reused).toBeUndefined();
    const node = readOkfNode(result.id);
    expect(node.metadata.type).toBe("claim");
    expect(node.metadata.name).toBe("黄灯是红灯前的过渡信号");
    expect(node.content).toContain("黄灯是红灯前的过渡信号");
    expect(node.metadata.parent_hubs).toEqual(["projects/nexusmemory"]);
    db.close();
  });

  it("honors explicit type, name and reason", () => {
    const db = openDatabase();
    const result = remember({
      statement: "本项目的记忆目标是随检索而丰富。",
      type: "decision",
      name: "记忆目标",
      reason: "对话沉淀演示"
    }, { client: "test", session: "s1" }, db);

    const node = readOkfNode(result.id);
    expect(node.metadata.type).toBe("decision");
    expect(node.metadata.name).toBe("记忆目标");
    expect(node.content).toContain("本项目的记忆目标是随检索而丰富");
    db.close();
  });

  it("is idempotent: re-remembering the same fact reuses the node", () => {
    const db = openDatabase();
    const first = remember({ statement: "黄灯是红灯前的过渡信号" }, {}, db);
    const second = remember({ statement: "黄灯是红灯前的过渡信号" }, {}, db);
    expect(second.reused).toBe(true);
    expect(second.id).toBe(first.id);
    db.close();
  });

  it("rejects an empty statement", () => {
    const db = openDatabase();
    expect(() => remember({ statement: "   " }, {}, db)).toThrow(/non-empty statement/);
    db.close();
  });
});

describe("statementToName", () => {
  it("takes the first sentence and truncates long ones", () => {
    expect(statementToName("第一句。第二句。")).toBe("第一句");
    const long = "这是一个非常长的陈述，用来验证名称自动生成时的截断逻辑是否能够按预期工作，需要超过四十八个字符才能触发截断分支。第二句。";
    const name = statementToName(long);
    expect(name.endsWith("…")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(49);
  });
});

describe("remember scoped ids", () => {
  it("honors explicit id", () => {
    const db = openDatabase();
    const r = remember({
      statement: "用户偏好深色主题。",
      id: "user/dark_mode",
      type: "decision"
    }, { client: "test" }, db);
    expect(r.id).toBe("user/dark_mode");
    expect(readOkfNode(r.id).metadata.id).toBe("user/dark_mode");
    db.close();
  });

  it("derives a project id from scope and canonicalizes the project name", () => {
    const db = openDatabase();
    const r = remember({
      statement: "项目使用 BLE 唤醒热点连接相机。",
      scope: "project:AirPods-to-Pocket3",
      type: "claim"
    }, { client: "test" }, db);
    expect(r.id.startsWith("projects/airpods_to_pocket3/")).toBe(true);
    const node = readOkfNode(r.id);
    expect(node.metadata.id.startsWith("projects/airpods_to_pocket3/")).toBe(true);
    db.close();
  });

  it("derives a project id from a project parent hub and canonicalizes it", () => {
    const db = openDatabase();
    const r = remember({
      statement: "项目迁移后使用统一路径。",
      parent_hubs: ["projects/AirPods-to-Pocket3"],
      type: "claim"
    }, { client: "test" }, db);
    expect(r.id.startsWith("projects/airpods_to_pocket3/")).toBe(true);
    const node = readOkfNode(r.id);
    expect(node.metadata.parent_hubs).toContain("projects/airpods_to_pocket3");
    db.close();
  });
});
