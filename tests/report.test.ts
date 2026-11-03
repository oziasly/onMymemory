import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { remember } from "../src/core/evolution.js";
import { buildReport } from "../src/core/report.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("visibility report", () => {
  it("渲染出节点统计与基本分节", () => {
    const db = freshDb();
    remember({ statement: "DSH 端口是 3080。", type: "claim" }, {}, db);

    const { html, counts } = buildReport(db);
    expect(counts.nodes).toBeGreaterThan(0);
    expect(html).toContain("NexusMemory 面板");
    expect(html).toContain("节点类型");
    expect(html).toContain("观察（信念与证据数）");
    expect(html).toContain("待裁决提议");
    expect(html).toContain("DSH 端口是 3080");
    db.close();
  });

  it("空库也能渲染（不抛错、有占位）", () => {
    const db = freshDb();
    const { html, counts } = buildReport(db);
    expect(counts.nodes).toBe(0);
    expect(html).toContain("还没有观察层节点");
    expect(html).toContain("队列是空的");
    db.close();
  });

  it("带交互控件：搜索框、类型过滤、可排序表头", () => {
    const db = freshDb();
    remember({ statement: "DSH 端口是 3080。", type: "claim" }, {}, db);
    const { html } = buildReport(db);
    expect(html).toContain('id="q"');
    expect(html).toContain('id="type-filter"');
    expect(html).toContain("data-filterable");
    expect(html).toContain("data-search=");
    expect(html).toContain("data-sort");
    // 交互逻辑内联，离线可用（不引外部脚本）
    expect(html).toContain("apply()");
    expect(html).not.toContain("<script src=");
    db.close();
  });

  it("HTML 转义：节点名里的标签不会变成真实标签", () => {
    const db = freshDb();
    remember({ statement: "<script>alert(1)</script> 注入尝试。", type: "claim" }, {}, db);

    const { html } = buildReport(db);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    db.close();
  });
});
