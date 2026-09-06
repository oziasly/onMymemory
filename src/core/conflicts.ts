import { listOkfFiles, readOkfNode } from "./okf.js";
import { normalizeText } from "./ids.js";
import { nodeInScope, scopeSpecOf } from "./scope.js";
import { createProposal } from "./proposals.js";
import type { NexusDatabase } from "../storage/sqlite.js";
import type { OkfNodeType } from "../types/schema.js";

/**
 * Lightweight conflict auto-prompt.
 *
 * This is intentionally conservative: it does not try to fully understand
 * semantics. It only raises a proposal when two same-scope knowledge nodes
 * share enough topical tokens AND have opposite polarity (one side contains
 * negation markers and the other does not). The final ruling is left to a
 * human through the normal proposal review flow.
 */

const NEGATION_MARKERS = [
  "不", "没", "无", "非", "否", "禁止", "不能", "不会", "不是", "不再", "没有",
  "not", "never", "no", "without", "cannot", "can't", "doesn't", "isn't"
];

const CONFLICT_PROPOSAL_TYPE = "conflict_review";

function hasNegation(text: string): boolean {
  return NEGATION_MARKERS.some((marker) => text.includes(marker));
}

function keywordTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  // Latin/alpha words of length >= 2 are topical units.
  for (const word of text.split(" ")) {
    if (word.length >= 2) tokens.add(word);
  }
  // CJK bigrams are good topical units for Chinese knowledge.
  const cjkSegments = text.match(/[\p{Script=Han}]+/gu) ?? [];
  for (const segment of cjkSegments) {
    if (segment.length < 2) continue;
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.add(segment.slice(i, i + 2));
    }
  }
  return tokens;
}

function overlapScore(left: Set<string>, right: Set<string>): number {
  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) overlap += 1;
  }
  return overlap;
}

export type ConflictCandidate = {
  node_id: string;
  name: string;
  reason: string;
  overlap: number;
};

export function detectConflictCandidates(
  db: NexusDatabase,
  candidate: { id: string; name: string; summary: string; type: OkfNodeType; parent_hubs?: string[] },
  minOverlap = 2
): ConflictCandidate[] {
  // Only knowledge-bearing node types need conflict prompts. Files, hubs,
  // assets and projects are organizational nodes, not factual claims.
  if (candidate.type !== "claim" && candidate.type !== "decision" && candidate.type !== "concept") {
    return [];
  }

  const scope = scopeSpecOf(candidate.id);
  const candidateText = normalizeText(`${candidate.name} ${candidate.summary}`);
  const candidateNeg = hasNegation(candidateText);

  const candidates: ConflictCandidate[] = [];
  const candidateTokens = keywordTokens(candidateText);

  for (const file of listOkfFiles()) {
    let node: ReturnType<typeof readOkfNode>;
    try {
      node = readOkfNode(file);
    } catch {
      continue;
    }
    if (node.metadata.id === candidate.id) continue;
    if (candidate.parent_hubs?.includes(node.metadata.id)) continue;
    if (!nodeInScope(scope, node.metadata.id)) continue;
    if (node.metadata.type !== "claim" && node.metadata.type !== "decision" && node.metadata.type !== "concept") continue;

    const existingText = normalizeText(
      `${node.metadata.name} ${node.metadata.aliases.join(" ")} ${node.content}`
    );
    if (!existingText) continue;
    const existingNeg = hasNegation(existingText);
    if (existingNeg === candidateNeg) continue;
    const overlap = overlapScore(candidateTokens, keywordTokens(existingText));
    if (overlap >= minOverlap) {
      candidates.push({
        node_id: node.metadata.id,
        name: node.metadata.name,
        reason: `New knowledge has opposite polarity to "${node.metadata.name}" and overlaps on ${overlap} topical token(s); possible conflict`,
        overlap
      });
    }
  }

  return candidates.sort((a, b) => b.overlap - a.overlap);
}

/** Raise conflict_review proposals for a freshly written node, de-duplicated against pending proposals. */
export function raiseConflictProposals(
  db: NexusDatabase,
  candidate: { id: string; name: string; summary: string; type: OkfNodeType; parent_hubs?: string[] }
): number {
  const matches = detectConflictCandidates(db, candidate);
  const pending = db.prepare(`
SELECT payload_json FROM proposals WHERE type = ? AND status = 'pending'
`).all(CONFLICT_PROPOSAL_TYPE) as Array<{ payload_json: string }>;
  const pendingKeys = new Set<string>();
  for (const row of pending) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload.source_id && payload.target_id) {
      pendingKeys.add(`${String(payload.source_id)}\u0000${String(payload.target_id)}`);
    }
  }

  let raised = 0;
  for (const match of matches) {
    const key = `${candidate.id}\u0000${match.node_id}`;
    if (pendingKeys.has(key)) continue;
    pendingKeys.add(key);
    createProposal(CONFLICT_PROPOSAL_TYPE, {
      source_id: candidate.id,
      target_id: match.node_id,
      source_name: candidate.name,
      target_name: match.name,
      reason: match.reason,
      overlap: match.overlap
    }, db);
    raised += 1;
  }
  return raised;
}
