import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../dsh-plugin/index.js";
import { createNode } from "../src/core/evolution.js";
import { initDb, openDatabase } from "../src/storage/sqlite.js";

type SectionConfig = {
  name: string;
  order: number;
  interpolate?: boolean;
  text: string | (() => string);
};

function makeAgent(id: string, cwd: string) {
  const sections: SectionConfig[] = [];
  const agent = {
    id,
    session: { id, header: { cwd } },
    ctx: {
      systemPrompt: {
        section: (section: SectionConfig) => {
          sections.push(section);
          return () => {};
        }
      }
    }
  };
  return { agent, sections };
}

function makeHarness(agents: Array<ReturnType<typeof makeAgent>["agent"]>) {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const effects: Array<() => void> = [];
  const globalSections: SectionConfig[] = [];
  const tools: Array<{ name: string }> = [];
  const logger = { info: () => {}, warn: () => {}, debug: () => {} };

  const ctx = {
    tools: {
      register: (def: { name: string }) => {
        tools.push(def);
        return () => {};
      }
    },
    systemPrompt: {
      section: (section: SectionConfig) => {
        globalSections.push(section);
        return () => {};
      }
    },
    on: (name: string, handler: (...args: unknown[]) => unknown) => {
      const list = listeners.get(name) ?? [];
      list.push(handler);
      listeners.set(name, list);
      return () => {
        const current = listeners.get(name) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get: (name: string) => {
      if (name === "agents") return { list: () => agents };
      if (name === "logger") return logger;
      return undefined;
    },
    effect: (callback: () => unknown) => {
      const dispose = callback();
      if (typeof dispose === "function") effects.push(dispose as () => void);
    },
    inject: () => {}
  };

  const emit = (name: string, ...args: unknown[]) => {
    for (const handler of listeners.get(name) ?? []) handler(...args);
  };

  return { ctx, emit, effects, globalSections, tools };
}

function userEvent(text: string, id = "m1") {
  return {
    type: "user/message",
    data: {
      id,
      source: { kind: "user" },
      content: [{ type: "text", text }]
    }
  };
}

describe("DSH 插件运行边界", () => {
  let root: string;
  let oldRoot: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nexusmemory-plugin-"));
    oldRoot = process.env.NEXUS_ROOT;
    process.env.NEXUS_ROOT = root;
    process.env.NEXUS_SESSIONS_ROOT = join(root, "sessions");
  });

  afterEach(() => {
    if (oldRoot === undefined) delete process.env.NEXUS_ROOT;
    else process.env.NEXUS_ROOT = oldRoot;
    delete process.env.NEXUS_SESSIONS_ROOT;
    rmSync(root, { recursive: true, force: true });
  });

  it("injectMemory=false 时仍按规则捕获（两个开关不耦合）", async () => {
    const a = makeAgent("session-a", "/tmp/project-a");
    const harness = makeHarness([a.agent]);
    await apply(harness.ctx, {
      storageRoot: root,
      report: false,
      injectMemory: false,
      capture: "light"
    });

    harness.emit("session/event", { id: "session-a", header: { cwd: "/tmp/project-a" } }, userEvent("以后这个项目都用 pnpm 安装依赖。"));

    const db = openDatabase();
    initDb(db);
    const rows = db.prepare("SELECT id FROM nodes WHERE id LIKE 'projects/project_a/%'").all() as Array<{ id: string }>;
    db.close();

    expect(rows.length).toBeGreaterThan(0);
    // 动态 section 不注册；静态 guidance 仍存在。
    expect(a.sections).toHaveLength(0);
    expect(harness.globalSections.some((section) => section.name === "nexusmemory-guidance")).toBe(true);
    for (const dispose of harness.effects) dispose();
  });

  it("两个会话各自注册 section，项目记忆不串", async () => {
    const a = makeAgent("session-a", "/tmp/project-a");
    const b = makeAgent("session-b", "/tmp/project-b");
    const db = openDatabase();
    initDb(db);
    createNode({ id: "projects/project_a/alpha", name: "Alpha memory", type: "claim", summary: "A only" }, {}, db);
    createNode({ id: "projects/project_b/beta", name: "Beta memory", type: "claim", summary: "B only" }, {}, db);
    db.close();

    const harness = makeHarness([a.agent, b.agent]);
    await apply(harness.ctx, {
      storageRoot: root,
      report: false,
      injectMemory: true,
      capture: "off"
    });

    // 首次空查询会渲染项目行；等异步 refresh 完成。
    await new Promise((resolve) => setTimeout(resolve, 100));
    const readSection = (section: SectionConfig | undefined): string => {
      if (!section) return "";
      return typeof section.text === "function" ? section.text() : section.text;
    };
    const textA = readSection(a.sections[0]);
    const textB = readSection(b.sections[0]);

    expect(a.sections).toHaveLength(1);
    expect(b.sections).toHaveLength(1);
    expect(textA).toContain("projects/project_a");
    expect(textA).toContain("常驻索引");
    expect(textA).not.toContain("project_b");
    expect(textB).toContain("projects/project_b");
    expect(textB).not.toContain("project_a");
    expect(textA).not.toBe(textB);

    // 触发 A 的检索；B 的 section 不得跟着变成 A 的内容。
    harness.emit("session/event", { id: "session-a", header: { cwd: "/tmp/project-a" } }, userEvent("Alpha memory", "a1"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readSection(a.sections[0])).toContain("Alpha memory");
    expect(readSection(a.sections[0])).not.toContain("Beta memory");
    expect(readSection(b.sections[0])).not.toContain("Alpha memory");

    // 再触发 B；A 仍保持自己的块。
    harness.emit("session/event", { id: "session-b", header: { cwd: "/tmp/project-b" } }, userEvent("Beta memory", "b1"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readSection(b.sections[0])).toContain("Beta memory");
    expect(readSection(b.sections[0])).not.toContain("Alpha memory");
    expect(readSection(a.sections[0])).not.toContain("Beta memory");

    for (const dispose of harness.effects) dispose();
  });

  it("注入关闭时不注册动态 section，但工具仍注册", async () => {
    const a = makeAgent("session-a", "/tmp/project-a");
    const harness = makeHarness([a.agent]);
    await apply(harness.ctx, {
      storageRoot: root,
      report: false,
      injectMemory: false,
      capture: "off"
    });

    expect(a.sections).toHaveLength(0);
    expect(harness.tools.length).toBeGreaterThan(0);
    for (const dispose of harness.effects) dispose();
  });
});
