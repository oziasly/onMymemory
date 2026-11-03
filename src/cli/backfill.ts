/**
 * 历史会话回填（F2 的后半）：把 DSH 已持久化的会话逐条喂给捕获规则。
 *
 * 设计取舍：
 * - **默认干跑**：先告诉你"会写多少条"，确认后再 `--apply`；
 * - **默认只回填到用户平面**：会话日志里的 `cwd` 是目录名，和我们库里的
 *   `projects/<pid>` 并不是同一个命名空间（仓库目录叫 onMymemory，项目 id 是
 *   nexusmemory），自动映射会造出平行项目平面。要落到某个项目请显式
 *   `--scope project:<pid>`；
 * - **逐条判作用域**的事交给捕获规则本身；回填只负责"把历史消息送进去"。
 *
 *   npm run backfill-history                          # 干跑：只统计
 *   npm run backfill-history -- --apply               # 真的写
 *   npm run backfill-history -- --scope project:dsh --limit 10 --mode eager
 */

import { captureText, extractCandidates, type CaptureMode } from "../core/capture.js";
import { readSessionLogs, type SessionLog } from "../core/session-log.js";
import { openDatabase } from "../storage/sqlite.js";
import type { ScopeSpec } from "../core/scope.js";

type MessagePlan = { sessionId: string; statement: string; text: string };

function normalizeStatement(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

function main(): void {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const limitIndex = args.indexOf("--limit");
  const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) : undefined;
  const scopeIndex = args.indexOf("--scope");
  const scopeArg = scopeIndex >= 0 ? args[scopeIndex + 1] : undefined;
  const modeIndex = args.indexOf("--mode");
  const mode = (modeIndex >= 0 ? String(args[modeIndex + 1]) : "light") as CaptureMode;
  const sessionsIndex = args.indexOf("--sessions");
  const sessionsRoot = sessionsIndex >= 0 ? args[sessionsIndex + 1] : undefined;

  if (scopeArg && scopeArg !== "user" && !scopeArg.startsWith("project:")) {
    console.error("--scope 只接受 user 或 project:<pid>");
    process.exit(2);
  }
  const scope = scopeArg as ScopeSpec | undefined;

  const logs: SessionLog[] = readSessionLogs({ root: sessionsRoot, limit });

  // 1. 先做一遍纯抽取（不写库），按语句去重，得到"将要写什么"。
  const seen = new Set<string>();
  const plans: MessagePlan[] = [];
  let scannedMessages = 0;
  let skippedEmpty = 0;

  for (const log of logs) {
    for (const message of log.messages) {
      scannedMessages += 1;
      const candidates = extractCandidates(message.text, mode);
      if (candidates.length === 0) {
        skippedEmpty += 1;
        continue;
      }
      for (const candidate of candidates) {
        const key = normalizeStatement(candidate.statement);
        if (seen.has(key)) continue;
        seen.add(key);
        plans.push({ sessionId: log.id, statement: candidate.statement, text: message.text });
      }
    }
  }

  const summary = {
    mode: apply ? "apply" : "dry-run",
    sessions: logs.length,
    messages_scanned: scannedMessages,
    messages_without_candidates: skippedEmpty,
    unique_candidates: plans.length,
    scope: scope ?? "user"
  };

  if (!apply) {
    console.log(JSON.stringify({ ...summary, sample: plans.slice(0, 10).map((plan) => plan.statement) }, null, 2));
    return;
  }

  // 2. 真正写库：每条语句走完整写入管线（含幂等与冲突检测）。
  const db = openDatabase();
  const totals = { accept: 0, merge: 0, defer: 0, drop: 0 };
  const failures: Array<{ statement: string; reason: string }> = [];

  let index = 0;
  for (const plan of plans) {
    index += 1;
    // 同一段文本可能产生多条候选，这里按语句重放捕获（captureText 会自行再抽一次，
    // 因此只喂原文、只统计与这句匹配的那条结果）。
    const result = captureText(db, plan.text, {
      mode,
      session: `backfill:${plan.sessionId}`,
      scope
    });
    const wanted = result.outcomes.find(
      (outcome) => normalizeStatement(outcome.statement) === normalizeStatement(plan.statement)
    );
    if (!wanted) {
      // 该句在本次调用里被上限截断或被过滤，计入 drop 并记录原因。
      totals.drop += 1;
      failures.push({ statement: plan.statement, reason: "not captured in this call (limit or filter)" });
    } else if (wanted.disposition === "drop") {
      totals.drop += 1;
      failures.push({ statement: plan.statement, reason: wanted.reason ?? "filtered" });
    } else {
      totals[wanted.disposition] += 1;
    }
    if (index % 50 === 0) console.error(`… 已处理 ${index}/${plans.length}`);
  }
  db.close();

  console.log(
    JSON.stringify(
      { ...summary, written: totals.accept + totals.merge + totals.defer, dispositions: totals, failures: failures.slice(0, 10) },
      null,
      2
    )
  );
}

main();
