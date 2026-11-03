/**
 * 过程记忆自动提炼（F6 的后半）：从**成功执行过的命令序列**里提"怎么做"。
 *
 * 为什么用会话日志而不是记忆文本：日志里有 `tool/call` 的原始命令和
 * `tool/result` 的成败，这是真实执行过的证据；从记忆文本里猜步骤等于凭空编造。
 *
 * 仍然零 LLM：步骤就是命令原文，名字取会话标题；lint 只出提议，人批准才落图。
 */

import { createHash } from "node:crypto";
import { createProposal, listProposals } from "./proposals.js";
import { readSessionLogs, successfulCommandRuns, type SessionLog } from "./session-log.js";
import type { NexusDatabase } from "../storage/sqlite.js";

export type ProcedureCandidate = {
  sessionId: string;
  title: string | null;
  cwd: string | null;
  steps: string[];
  fingerprint: string;
  failedCommands: number;
};

export function procedureFingerprint(steps: string[]): string {
  return createHash("sha256").update(steps.join("\u0000")).digest("hex").slice(0, 10);
}

/** 已有过程节点覆盖的指纹（避免同一条链路反复提议）。 */
function existingFingerprints(db: NexusDatabase): Set<string> {
  const rows = db.prepare("SELECT yaml_metadata AS yaml FROM nodes WHERE type = 'procedure'").all() as Array<{
    yaml: string;
  }>;
  const prints = new Set<string>();
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.yaml) as { steps?: string[] };
      if (Array.isArray(meta.steps) && meta.steps.length > 0) prints.add(procedureFingerprint(meta.steps));
    } catch {
      // 坏节点忽略：validate-index 会报。
    }
  }
  return prints;
}

/**
 * 找出值得固化的"成功命令序列"。
 *
 * 判定只看执行事实：连续 ≥ minSteps 条命令、期间没有失败结果。
 */
export function findProcedureCandidates(
  options: { sessionsDir?: string; limit?: number; minSteps?: number } = {},
  logs?: SessionLog[]
): ProcedureCandidate[] {
  const minSteps = options.minSteps ?? 3;
  const sessions = logs ?? readSessionLogs({ root: options.sessionsDir, limit: options.limit });
  const candidates: ProcedureCandidate[] = [];

  for (const log of sessions) {
    const runs = successfulCommandRuns(log, minSteps);
    if (runs.length === 0) continue;
    const steps = runs[0]!;
    candidates.push({
      sessionId: log.id,
      title: log.title,
      cwd: log.cwd,
      steps,
      fingerprint: procedureFingerprint(steps),
      failedCommands: log.commands.filter((command) => !command.ok).length
    });
  }
  return candidates;
}

/** 生成 `form_procedure` 提议（幂等：同指纹或同会话已有 pending 则跳过）。 */
export function raiseProcedureProposals(
  db: NexusDatabase,
  options: { sessionsDir?: string; limit?: number; minSteps?: number } = {},
  logs?: SessionLog[]
): { raised: number; candidates: ProcedureCandidate[] } {
  const candidates = findProcedureCandidates(options, logs);
  const covered = existingFingerprints(db);
  const pending = listProposals("pending", db).filter((proposal) => proposal.type === "form_procedure");
  const pendingFingerprints = new Set(
    pending.map((proposal) => String(proposal.payload.fingerprint ?? ""))
  );

  let raised = 0;
  for (const candidate of candidates) {
    if (covered.has(candidate.fingerprint) || pendingFingerprints.has(candidate.fingerprint)) continue;
    createProposal(
      "form_procedure",
      {
        session_id: candidate.sessionId,
        title: candidate.title,
        cwd: candidate.cwd,
        steps: candidate.steps,
        fingerprint: candidate.fingerprint,
        failed_commands: candidate.failedCommands,
        proof_count: candidate.steps.length
      },
      db
    );
    pendingFingerprints.add(candidate.fingerprint);
    raised += 1;
  }
  return { raised, candidates };
}
