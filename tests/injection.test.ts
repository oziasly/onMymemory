import { describe, expect, it } from "vitest";
import { addRelation, createNode } from "../src/core/evolution.js";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import {
  buildMemoryBlock,
  redactSecrets,
  MEMORY_TAG_OPEN,
  MEMORY_TAG_CLOSE,
  MEMORY_USAGE_WARNING
} from "../src/core/injection.js";
import { estimateTokens } from "../src/core/context-activation.js";
import { currentTempRoot } from "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

function seed(db: ReturnType<typeof freshDb>, name: string, summary: string, extra: Record<string, unknown> = {}) {
  return createNode({ name, type: "claim", summary, confidence: 0.5, ...extra }, { session: "test" }, db);
}

describe("estimateTokens", () => {
  it("中文按约 1.6 字符/token 估算，不再用 length/4", () => {
    const chinese = "黄灯是红灯前的过渡信号，车辆应减速准备停止。";
    // 旧口径 length/4 会把 24 个字算成 6 token；真实约 15。
    const estimate = estimateTokens(chinese);
    expect(estimate).toBeGreaterThan(Math.ceil(chinese.length / 4) * 2);
  });

  it("纯英文仍接近 4 字符/token", () => {
    const english = "Yellow is the transition signal before red.".repeat(4);
    const estimate = estimateTokens(english);
    expect(estimate).toBeGreaterThanOrEqual(Math.ceil(english.length / 4));
    expect(estimate).toBeLessThanOrEqual(Math.ceil((english.length / 4) * 1.2));
  });

  it("空串返回 0", () => {
    expect(estimateTokens("")).toBe(0);
  });
});

describe("redactSecrets", () => {
  it("擦掉 api key / bearer / 私钥 / 手机号 / 身份证", () => {
    const input = [
      "key sk-abcdefgh12345678",
      "auth Bearer abcdefghijklmnop",
      "password=hunter2",
      "phone 13800138000",
      "id 110101199003071234",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA",
      "-----END RSA PRIVATE KEY-----"
    ].join("\n");
    const output = redactSecrets(input);
    expect(output).not.toContain("sk-abcdefgh12345678");
    expect(output).not.toContain("abcdefghijklmnop");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("13800138000");
    expect(output).not.toContain("110101199003071234");
    expect(output).not.toContain("MIIEowIBAAKCAQEA");
    expect(output).toContain("[REDACTED:");
  });
});

describe("buildMemoryBlock", () => {
  it("空库且无项目时返回空块（调用方不得注入空内容）", () => {
    const db = freshDb();
    const block = buildMemoryBlock(db, "黄灯");
    expect(block.text).toBe("");
    expect(block.hash).toBe("");
    expect(block.tokens).toBe(0);
  });

  it("命中时输出协议标签、使用警告与节点名", () => {
    const db = freshDb();
    seed(db, "黄灯运行策略", "黄灯是红灯前的过渡信号，车辆应减速准备停止。");

    const block = buildMemoryBlock(db, "黄灯");
    expect(block.text).toContain(MEMORY_TAG_OPEN);
    expect(block.text).toContain(MEMORY_TAG_CLOSE);
    expect(block.text).toContain(MEMORY_USAGE_WARNING);
    expect(block.text).toContain("黄灯运行策略");
    expect(block.nodeIds.length).toBeGreaterThan(0);
    expect(block.hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("同输入产生同哈希（去重前提）", () => {
    const db = freshDb();
    seed(db, "黄灯运行策略", "黄灯是红灯前的过渡信号。");
    const a = buildMemoryBlock(db, "黄灯");
    const b = buildMemoryBlock(db, "黄灯");
    expect(a.hash).toBe(b.hash);
    expect(a.text).toBe(b.text);
  });

  it("预算收紧时降级为索引行并如实报告未展开条数", () => {
    const db = freshDb();
    for (let i = 0; i < 6; i += 1) {
      seed(db, `黄灯规则 ${i}`, `第 ${i} 条关于黄灯时长的规则，正文写长一点以便触发预算降级。`.repeat(3));
    }

    const roomy = buildMemoryBlock(db, "黄灯", { budgetTokens: 4000 });
    const tight = buildMemoryBlock(db, "黄灯", { budgetTokens: 120 });

    expect(roomy.omitted).toBe(0);
    expect(tight.omitted + tight.nodeIds.length).toBeGreaterThan(0);
    expect(tight.tokens).toBeLessThanOrEqual(roomy.tokens);
    // 预算极小时不应把整段正文塞进来
    expect(tight.text.length).toBeLessThan(roomy.text.length);
  });

  it("注入前脱敏，避免把密钥写进提示词", () => {
    const db = freshDb();
    seed(db, "部署密钥记录", "生产 key 是 sk-live-abcdefgh12345678，请勿外传。");

    const block = buildMemoryBlock(db, "部署密钥");
    expect(block.text).not.toContain("sk-live-abcdefgh12345678");
    expect(block.text).toContain("[REDACTED:api-key]");
  });

  it("声明项目时输出项目行与条目数，空命中也保留项目上下文", () => {
    const db = freshDb();
    createNode(
      { id: "projects/demo", name: "Demo 项目", type: "hub", summary: "示例项目。" },
      { session: "test" },
      db
    );
    createNode(
      { id: "projects/demo/黄灯规则", name: "黄灯规则", type: "claim", summary: "黄灯持续 3 秒。" },
      { session: "test" },
      db
    );

    const block = buildMemoryBlock(db, "完全不相关的查询词", { projectId: "demo" });
    // 只统计项目下的记忆节点（1 条），不含 hub 自身——hub 是组织节点，不是记忆。
    expect(block.text).toContain("项目：projects/demo（1 条记忆");
    expect(block.text).toContain(MEMORY_TAG_OPEN);
  });

  it("可选常驻索引：空查询也告诉模型库里有什么、去哪里找", () => {
    const db = freshDb();
    createNode({ id: "projects/demo", name: "Demo 项目", type: "hub", summary: "示例项目。" }, {}, db);
    createNode(
      { id: "projects/demo/构建工具", name: "构建工具", type: "decision", summary: "用 tsc 构建。" },
      {},
      db
    );

    const withIndex = buildMemoryBlock(db, "", {
      projectId: "demo",
      includeStableIndex: true,
      budgetTokens: 600
    });
    expect(withIndex.text).toContain("常驻索引");
    expect(withIndex.text).toContain("最近决策");
    expect(withIndex.text).toContain("projects/demo/构建工具");
    expect(withIndex.tokens).toBeLessThanOrEqual(600);

    const withoutIndex = buildMemoryBlock(db, "", { projectId: "demo", includeStableIndex: false });
    expect(withoutIndex.text).not.toContain("常驻索引");
  });

  it("可选图扩展：命中节点的一跳邻居也能进入注入", () => {
    const db = freshDb();
    createNode({ id: "graph/seed", name: "图扩展种子", type: "claim", summary: "图扩展种子的正文。" }, {}, db);
    createNode({ id: "graph/neighbor", name: "邻居文档", type: "claim", summary: "只有沿边才找得到的邻居。" }, {}, db);
    addRelation("graph/seed", "graph/neighbor", "related_to", {}, {}, db);

    const withoutGraph = buildMemoryBlock(db, "图扩展种子");
    expect(withoutGraph.text).not.toContain("邻居文档");

    const withGraph = buildMemoryBlock(db, "图扩展种子", { includeGraph: true });
    expect(withGraph.text).toContain("邻居文档");
  });

  it("可选关系渲染：入选节点之间的矛盾会显示在注入里", () => {
    const db = freshDb();
    createNode({ id: "relation/a", name: "端口规则 A", type: "claim", summary: "服务端口是 3080。" }, {}, db);
    createNode({ id: "relation/b", name: "端口规则 B", type: "claim", summary: "服务端口是 3081。" }, {}, db);
    addRelation("relation/a", "relation/b", "contradict", {}, {}, db);

    const block = buildMemoryBlock(db, "端口规则", { includeGraph: true, includeRelations: true });
    expect(block.text).toContain("Conflicts with");
  });

  it("scope 过滤生效：project scope 下不返回 user 平面节点", () => {
    const db = freshDb();
    createNode({ id: "user/tech_preference", name: "技术偏好", type: "decision", summary: "偏好 TypeScript。" }, { session: "t" }, db);
    createNode({ id: "projects/demo/构建工具", name: "构建工具", type: "decision", summary: "用 tsc 构建。" }, { session: "t" }, db);

    const scoped = buildMemoryBlock(db, "构建", { scope: "project:demo" });
    expect(scoped.text).not.toContain("技术偏好");
    expect(scoped.text).toContain("构建工具");
  });
});

describe("注入块与临时存储", () => {
  it("使用隔离的临时存储根（防止污染真实库）", () => {
    expect(currentTempRoot()).toContain("nexusmemory-test-");
  });
});
