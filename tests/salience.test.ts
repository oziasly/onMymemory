import { describe, expect, it } from "vitest";
import { assessSalience } from "../src/core/salience.js";

describe("assessSalience (advisory only)", () => {
  it("classifies decisions, rules and config facts as durable", () => {
    expect(assessSalience("决定用 SQLite 作为索引层。").verdict).toBe("durable");
    expect(assessSalience("以后都用 pnpm 安装依赖。").verdict).toBe("durable");
    expect(assessSalience("端口是 3080。").verdict).toBe("durable");
  });

  it("classifies re-observable current state as ephemeral", () => {
    expect(assessSalience("当前分支是 main。").verdict).toBe("ephemeral");
    expect(assessSalience("当前日期是 2026-12-06。").verdict).toBe("ephemeral");
    expect(assessSalience("pid 12345").verdict).toBe("ephemeral");
    expect(assessSalience("正在运行测试。").verdict).toBe("ephemeral");
    expect(assessSalience("current branch is main").verdict).toBe("ephemeral");
  });

  it("classifies pointers to files and sources", () => {
    expect(assessSalience("回滚脚本放在 scripts 目录下。").verdict).toBe("pointer");
    expect(assessSalience("详见 docs/学习与优化总纲.md").verdict).toBe("pointer");
    expect(assessSalience("src/core/freshness.ts:77").verdict).toBe("pointer");
    expect(assessSalience("see docs/foo.md").verdict).toBe("pointer");
  });

  it("keeps ambiguous config facts durable instead of guessing", () => {
    // 端口既可能是配置事实，也可能是当前状态；没有上下文时宁可判 durable。
    expect(assessSalience("服务默认端口是 3000，见 config/default.yml。").verdict).toBe("durable");
  });
});
