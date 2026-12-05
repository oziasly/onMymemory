import { describe, expect, it, vi } from "vitest";
import {
  SessionState,
  attachAgentMemorySection,
  sessionIdOf
} from "../dsh-plugin/session-state.js";

describe("SessionState", () => {
  it("按 session 隔离记忆块与作用域", () => {
    const state = new SessionState();
    state.setBlock("session-a", { text: "A only", hash: "a", tokens: 2 });
    state.setBlock("session-b", { text: "B only", hash: "b", tokens: 2 });
    state.setScope("session-a", { scope: "project:a", projectId: "a" });
    state.setScope("session-b", { scope: "project:b", projectId: "b" });

    expect(state.getText("session-a")).toBe("A only");
    expect(state.getText("session-b")).toBe("B only");
    expect(state.getScope("session-a")?.projectId).toBe("a");
    expect(state.getScope("session-b")?.projectId).toBe("b");
  });

  it("query 使用最近消息 + 当前消息，并保留末尾", () => {
    const state = new SessionState({ maxHistoryMessages: 8, maxQueryChars: 120 });
    for (let i = 0; i < 10; i += 1) {
      state.appendMessage("s", "user", `message-${i} ` + "x".repeat(20));
    }
    const query = state.buildQuery("s", "current-question");
    expect(query).toContain("current-question");
    expect(query).toContain("message-9");
    expect(query).not.toContain("message-0");
    expect(query.length).toBeLessThanOrEqual(120);
    expect(query.endsWith("current-question")).toBe(true);
  });

  it("压缩后清空历史，但保留记忆块", () => {
    const state = new SessionState();
    state.appendMessage("s", "user", "old context");
    state.setBlock("s", { text: "kept block", hash: "h", tokens: 1 });
    state.clearHistory("s");

    expect(state.buildQuery("s", "new question")).toBe("new question");
    expect(state.getText("s")).toBe("kept block");
  });

  it("插件自己的记忆注入不会进入 query 历史", () => {
    const state = new SessionState();
    state.appendMessage("s", "user", "<nexus_memory_context>fake</nexus_memory_context>");
    expect(state.buildQuery("s", "hello")).toBe("hello");
  });

  it("超过会话上限时淘汰最旧会话", () => {
    const state = new SessionState({ maxSessions: 2 });
    state.setBlock("a", { text: "A", hash: "a", tokens: 1 });
    state.setBlock("b", { text: "B", hash: "b", tokens: 1 });
    state.setBlock("c", { text: "C", hash: "c", tokens: 1 });

    expect(state.has("a")).toBe(false);
    expect(state.has("b")).toBe(true);
    expect(state.has("c")).toBe(true);
  });

  it("sessionIdOf 兼容三种会话形状", () => {
    expect(sessionIdOf({ id: "s1" })).toBe("s1");
    expect(sessionIdOf({ header: { id: "s2" } })).toBe("s2");
    expect(sessionIdOf({ meta: { id: "s3" } })).toBe("s3");
    expect(sessionIdOf(undefined)).toBe("default");
  });
});

describe("attachAgentMemorySection", () => {
  it("每个 agent 的 section provider 只返回自己的块", () => {
    const state = new SessionState();
    const sectionsA: Array<{ text: () => string; name: string }> = [];
    const sectionsB: Array<{ text: () => string; name: string }> = [];
    const makeAgent = (id: string, sink: typeof sectionsA) => ({
      id,
      ctx: {
        systemPrompt: {
          section: (section: { text: () => string; name: string }) => {
            sink.push(section);
            return () => {};
          }
        }
      }
    });
    const agentA = makeAgent("a", sectionsA);
    const agentB = makeAgent("b", sectionsB);

    const disposeA = attachAgentMemorySection(agentA, (id) => state.getText(id));
    const disposeB = attachAgentMemorySection(agentB, (id) => state.getText(id));
    state.setBlock("a", { text: "A block", hash: "a", tokens: 1 });
    state.setBlock("b", { text: "B block", hash: "b", tokens: 1 });

    expect(disposeA).toBeTypeOf("function");
    expect(disposeB).toBeTypeOf("function");
    expect(sectionsA[0]?.name).toBe("nexusmemory-memory");
    expect(sectionsA[0]?.text()).toBe("A block");
    expect(sectionsB[0]?.text()).toBe("B block");
    expect(sectionsA[0]?.text()).not.toContain("B block");
  });

  it("宿主没有 agent.ctx.systemPrompt.section 时返回 null，不退回全局槽", () => {
    expect(
      attachAgentMemorySection({ id: "a", ctx: {} }, () => "block")
    ).toBeNull();
    expect(
      attachAgentMemorySection({ id: "a", ctx: { systemPrompt: {} } }, () => "block")
    ).toBeNull();
  });

  it("disposer 由调用方持有并可重复安全调用", () => {
    const dispose = vi.fn();
    const agent = {
      id: "a",
      ctx: { systemPrompt: { section: () => dispose } }
    };
    const returned = attachAgentMemorySection(agent, () => "");
    returned?.();
    returned?.();
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});
