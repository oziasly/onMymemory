import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { remember, statementToName } from "../src/core/evolution.js";
import { openDatabase } from "../src/storage/sqlite.js";
import { readOkfNode } from "../src/core/okf.js";
import { activateContext } from "../src/core/context-activation.js";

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

describe("remember source / observed_at / fact_kind", () => {
  it("stores a config fact with a human source and observed time", () => {
    const db = openDatabase();
    const result = remember({
      statement: "服务默认端口是 3000。",
      id: "projects/p/port_config",
      name: "Port Config",
      source: "config/default.yml:12",
      observed_at: "2026-12-01T00:00:00Z",
      fact_kind: "config"
    }, { client: "test" }, db);

    const node = readOkfNode(result.id);
    expect(node.metadata.source).toBe("config/default.yml:12");
    expect(node.metadata.observed_at).toBe("2026-12-01T00:00:00.000Z");
    expect(node.metadata.fact_kind).toBe("config");
    db.close();
  });

  it("requires a source for config facts", () => {
    const db = openDatabase();
    expect(() => remember({
      statement: "服务默认端口是 3000。",
      fact_kind: "config"
    }, {}, db)).toThrow(/config requires source/);
    db.close();
  });

  it("defaults observed_at to now for current-state facts", () => {
    const db = openDatabase();
    const result = remember({
      statement: "服务当前运行在 3001 端口。",
      id: "projects/p/current_port",
      fact_kind: "state"
    }, {}, db);
    const node = readOkfNode(result.id);
    expect(node.metadata.fact_kind).toBe("state");
    expect(node.metadata.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    db.close();
  });

  it("rejects invalid observed_at and fact_kind", () => {
    const db = openDatabase();
    expect(() => remember({ statement: "某条事实。", observed_at: "not-a-date" }, {}, db))
      .toThrow(/valid timestamp/);
    expect(() => remember({ statement: "某条事实。", fact_kind: "volatile" as "config" }, {}, db))
      .toThrow(/fact_kind/);
    db.close();
  });

  it("renders kind, source and observed_at in activated context", () => {
    const db = openDatabase();
    remember({
      statement: "服务默认端口是 3000。",
      id: "projects/p/port_config_ctx",
      name: "Port Config Ctx",
      source: "config/default.yml:12",
      observed_at: "2026-12-01T00:00:00Z",
      fact_kind: "config"
    }, {}, db);

    const result = activateContext(db, "Port Config Ctx", 5000);
    expect(result.context).toContain("Fact kind: config");
    expect(result.context).toContain("Source: config/default.yml:12");
    expect(result.context).toContain("Observed at: 2026-12-01T00:00:00.000Z");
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
