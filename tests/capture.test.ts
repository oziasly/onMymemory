import { describe, expect, it } from "vitest";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import {
  captureCandidates,
  captureLimit,
  captureText,
  extractCandidates,
  formatCaptureReceipt
} from "../src/core/capture.js";
import { listProposals } from "../src/core/proposals.js";
import "./test-utils.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

describe("extractCandidates", () => {
  it("捕获显式记忆指令，并带上触发词", () => {
    const candidates = extractCandidates("以后都用 pnpm 安装依赖。");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.rule).toBe("explicit");
    expect(candidates[0]?.trigger).toBe("以后");
    expect(candidates[0]?.type).toBe("decision");
  });

  it("丢弃疑问句、代码块与工具回声", () => {
    const text = [
      "这个能不能也支持一下？",
      "```bash",
      "npm run build",
      "```",
      "nexus_query 返回了 5 条记忆。",
      "记住：端口是 3081。"
    ].join("\n");
    const candidates = extractCandidates(text, "eager");
    expect(candidates.map((c) => c.statement)).toEqual(["记住：端口是 3081。"]);
  });

  it("light 档只认显式指令，eager 档才认槽位事实", () => {
    const sentence = "DSH 的端口是 3080。";
    expect(extractCandidates(sentence, "light")).toHaveLength(0);
    expect(extractCandidates(sentence, "eager")).toHaveLength(1);
    expect(extractCandidates(sentence, "eager")[0]?.rule).toBe("slot");
  });

  it("不把任务描述里的宽泛词当成记忆指令", () => {
    const text = [
      "目标：不是复述 README，而是验证真实实现、默认开关和关键取舍。",
      "请列出关键源码文件和准确行号、默认配置。",
      "必须由用户执行 sudo 创建账号。",
      "有的以后更新进展。"
    ].join("\n");
    expect(extractCandidates(text, "light")).toHaveLength(0);
  });

  it("仍然承认明确语境里的以后/必须/默认", () => {
    expect(extractCandidates("以后提交信息用英文。", "light")[0]?.trigger).toBe("以后");
    expect(extractCandidates("必须用 pnpm 安装依赖。", "light")[0]?.trigger).toBe("必须");
    expect(extractCandidates("默认用 pnpm 安装依赖。", "light")[0]?.trigger).toBe("默认");
  });

  it("不把名词性的规范/规定当成记忆指令", () => {
    const text = [
      "按照国家有关规定，利率执行 LPR5Y-30 个基点。",
      "提交信息要符合代码规范。",
      "历史版本已归档到 docs/规范/归档/。"
    ].join("\n");
    expect(extractCandidates(text, "light")).toHaveLength(0);
  });

  it("句首的约定/规范仍然捕获", () => {
    expect(extractCandidates("约定：提交信息用英文。", "light")[0]?.trigger).toBe("约定");
    expect(extractCandidates("规范：注释用中文。", "light")[0]?.trigger).toBe("规范");
  });

  it("不把“都用不了”“禁止规则”当成指令", () => {
    expect(extractCandidates("反向代理 下面所有功能我都用不了了。", "light")).toHaveLength(0);
    expect(extractCandidates("命中禁止规则时直接拒绝。", "light")).toHaveLength(0);
    expect(extractCandidates("**禁止跳过此步。", "light")[0]?.trigger).toBe("禁止");
  });

  it("批内去重：同一句重复出现只留一条", () => {
    const candidates = extractCandidates("记住：发布窗口是周三。记住：发布窗口是周三。");
    expect(candidates).toHaveLength(1);
  });

  it("每档有上限", () => {
    expect(captureLimit("off")).toBe(0);
    expect(captureLimit("light")).toBe(2);
    expect(captureLimit("eager")).toBe(5);
  });
});

describe("captureText", () => {
  it("新事实 accept 并落库", () => {
    const db = freshDb();
    const result = captureText(db, "以后都用 pnpm 安装依赖。", { mode: "light", session: "s1" });
    expect(result.accepted).toBe(1);
    expect(result.outcomes[0]?.disposition).toBe("accept");
    expect(result.outcomes[0]?.id).toBeTruthy();
    db.close();
  });

  it("重复捕获同一条陈述 → merge（幂等，不新建）", () => {
    const db = freshDb();
    const first = captureText(db, "以后都用 pnpm 安装依赖。", { mode: "light", session: "s1" });
    const second = captureText(db, "以后都用 pnpm 安装依赖。", { mode: "light", session: "s1" });
    expect(first.outcomes[0]?.disposition).toBe("accept");
    expect(second.outcomes[0]?.disposition).toBe("merge");
    expect(second.outcomes[0]?.id).toBe(first.outcomes[0]?.id);
    db.close();
  });

  it("与既有记忆冲突时 → defer，并生成待裁决提案", () => {
    const db = freshDb();
    // 冲突检测按"主体标识"对齐，所以陈述里要带主体（DSH）——真实用法也是如此
    captureText(db, "记住：DSH 主机名是 oziasly-inspiron-7590。", { mode: "light", session: "s1" });
    const before = listProposals("pending", db).filter((p) => p.type === "conflict_review").length;

    const result = captureText(db, "记住：DSH 主机名已改为 homeassistant。", { mode: "light", session: "s1" });
    const after = listProposals("pending", db).filter((p) => p.type === "conflict_review").length;

    // 要么被判为可自动取代（accept + superseded），要么升级人工（defer）；
    // 两种都不允许静默丢弃。
    const outcome = result.outcomes[0];
    expect(outcome?.disposition === "defer" || outcome?.superseded === true).toBe(true);
    if (outcome?.disposition === "defer") expect(after).toBe(before + 1);
    db.close();
  });

  it("off 档不捕获任何东西", () => {
    const db = freshDb();
    const result = captureText(db, "记住：发布窗口是周三。", { mode: "off" });
    expect(result.outcomes).toHaveLength(0);
    expect(result.accepted).toBe(0);
    db.close();
  });

  it("每轮最多捕获 light 档的两条，并如实报告被上限跳过的一条", () => {
    const db = freshDb();
    const text = "记住：发布窗口固定为每周三上午。记住：发布前必须跑全量测试。记住：回滚脚本放在 scripts 目录下。";
    const result = captureText(db, text, { mode: "light" });
    expect(result.outcomes).toHaveLength(2);
    expect(result.skipped_by_limit).toBe(1);
    db.close();
  });

  it("captureCandidates 不截断：已抽出的 5 条全部落库", () => {
    const db = freshDb();
    const text = [
      "记住：发布窗口固定为每周三上午。",
      "记住：发布前必须跑全量测试。",
      "记住：回滚脚本放在 scripts 目录下。",
      "记住：数据库迁移必须先备份。",
      "记住：线上变更必须两人复核。"
    ].join("");
    const candidates = extractCandidates(text, "light");
    expect(candidates).toHaveLength(5);

    const result = captureCandidates(db, candidates, { mode: "light", session: "backfill" });
    expect(result.outcomes).toHaveLength(5);
    expect(result.dropped).toBe(0);
    expect(result.skipped_by_limit).toBe(0);
    expect(result.accepted).toBe(5);

    // 回填可重跑：同样 5 条第二次全部 merge，不新建节点。
    const second = captureCandidates(db, candidates, { mode: "light", session: "backfill" });
    expect(second.merged).toBe(5);
    expect(second.accepted).toBe(0);
    expect(db.prepare("SELECT COUNT(*) c FROM nodes").get()).toMatchObject({ c: 5 });
    db.close();
  });

  it("过短的陈述被丢弃（少于 8 字不记）", () => {
    const db = freshDb();
    const result = captureText(db, "记住：约定一。", { mode: "light" });
    expect(result.outcomes).toHaveLength(0);
    expect(extractCandidates("记住：约定一。", "light")).toHaveLength(0);
    db.close();
  });

  it("收据把四态翻译成人话", () => {
    const db = freshDb();
    const result = captureText(db, "以后都用 pnpm 安装依赖。", { mode: "light" });
    expect(formatCaptureReceipt(result)).toContain("写入");
    db.close();
  });

  it("收据附带显著性建议，但不改变写入行为", () => {
    const db = freshDb();
    const ephemeral = captureText(db, "记住：当前分支是 main。", { mode: "light" });
    expect(ephemeral.accepted).toBe(1);
    expect(ephemeral.outcomes[0]?.salience).toBe("ephemeral");
    expect(ephemeral.salience_counts.ephemeral).toBe(1);
    expect(formatCaptureReceipt(ephemeral)).toContain("可再观察");

    const pointer = captureText(db, "记住：回滚脚本放在 scripts 目录下。", { mode: "light" });
    expect(pointer.outcomes[0]?.salience).toBe("pointer");
    expect(formatCaptureReceipt(pointer)).toContain("指向来源");
    db.close();
  });
});
