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

import { captureCandidates, extractCandidates, type CaptureCandidate, type CaptureMode } from "../core/capture.js";
import { assessSalience, type SalienceVerdict } from "../core/salience.js";
import { readSessionLogs, type SessionLog } from "../core/session-log.js";
import { openDatabase } from "../storage/sqlite.js";
import type { ScopeSpec } from "../core/scope.js";

type MessagePlan = { sessionId: string; candidate: CaptureCandidate };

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
  const salienceCounts: Record<SalienceVerdict, number> = { durable: 0, ephemeral: 0, pointer: 0 };
  const salienceSamples: Record<Exclude<SalienceVerdict, "durable">, string[]> = { ephemeral: [], pointer: [] };
  let scannedMessages = 0;
  let skippedEmpty = 0;
  let duplicates = 0;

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
        if (seen.has(key)) {
          duplicates += 1;
          continue;
        }
        seen.add(key);
        const salience = assessSalience(candidate.statement);
        salienceCounts[salience.verdict] += 1;
        if (salience.verdict !== "durable" && salienceSamples[salience.verdict].length < 8) {
          salienceSamples[salience.verdict].push(candidate.statement);
        }
        plans.push({ sessionId: log.id, candidate });
      }
    }
  }

  const summary = {
    mode: apply ? "apply" : "dry-run",
    sessions: logs.length,
    messages_scanned: scannedMessages,
    messages_without_candidates: skippedEmpty,
    unique_candidates: plans.length,
    duplicates_skipped: duplicates,
    scope: scope ?? "user",
    salience_counts: salienceCounts,
    salience_samples: salienceSamples
  };

  if (!apply) {
    console.log(
      JSON.stringify(
        {
          ...summary,
          sample: plans.slice(0, 10).map((plan) => ({
            statement: plan.candidate.statement,
            rule: plan.candidate.rule,
            trigger: plan.candidate.trigger,
            salience: assessSalience(plan.candidate.statement).verdict
          }))
        },
        null,
        2
      )
    );
    return;
  }

  // 2. 真正写库：每条语句走完整写入管线（含幂等与冲突检测）。
  const db = openDatabase();
  const totals = { accept: 0, merge: 0, defer: 0, drop: 0 };
  const failures: Array<{ statement: string; reason: string }> = [];

  let index = 0;
  for (const plan of plans) {
    index += 1;
    // 直接落"已抽好的候选"：不再重放整段原文，因此不会被 captureText 的
    // per-call 上限二次截断，也不会把截断误报成规则过滤。
    const result = captureCandidates(db, [plan.candidate], {
      mode,
      session: `backfill:${plan.sessionId}`,
      scope
    });
    const outcome = result.outcomes[0];
    if (!outcome || outcome.disposition === "drop") {
      totals.drop += 1;
      failures.push({ statement: plan.candidate.statement, reason: outcome?.reason ?? "capture failed" });
    } else {
      totals[outcome.disposition] += 1;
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

try {
  main();
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
}
