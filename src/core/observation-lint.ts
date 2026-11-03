/**
 * 观察层 lint：把候选变成**提议**（不直接落图，人来批）。
 *
 * 拆成独立模块是为了让 observation.ts 只依赖 okf/sqlite，从而不产生
 * proposals → observation → evolution → proposals 的初始化环。
 */

import { createProposal, listProposals } from "./proposals.js";
import { findObservationCandidates, markObservationStale, type ObservationCandidate } from "./observation.js";
import type { NexusDatabase } from "../storage/sqlite.js";

/** 为候选生成提议（幂等：同一主体已有 pending 提议则跳过）。 */
export function raiseObservationProposals(
  db: NexusDatabase,
  options: { minEvidence?: number; limit?: number } = {}
): { raised: number; candidates: ObservationCandidate[] } {
  const candidates = findObservationCandidates(db, options);
  const pending = listProposals("pending", db).filter(
    (proposal) => proposal.type === "form_observation" || proposal.type === "refine_observation"
  );
  const pendingSubjects = new Set(pending.map((proposal) => String(proposal.payload.subject ?? "")));

  let raised = 0;
  for (const candidate of candidates) {
    if (pendingSubjects.has(candidate.subject)) continue;
    // 已有观察被新证据追上：先打 stale 标记，再出 refine 提议。
    if (candidate.existingObservationId) {
      markObservationStale(db, candidate.existingObservationId, `new evidence for ${candidate.subject}`);
    }
    createProposal(
      candidate.existingObservationId ? "refine_observation" : "form_observation",
      {
        subject: candidate.subject,
        statement_id: candidate.statementId,
        statement: candidate.statement,
        evidence_ids: candidate.evidenceIds,
        proof_count: candidate.proofCount,
        existing_observation_id: candidate.existingObservationId
      },
      db
    );
    raised += 1;
  }
  return { raised, candidates };
}
