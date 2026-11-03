import { listOkfFiles, normalizeConnection, readOkfNode, writeOkfNode } from "./okf.js";
import {
  extractFacts,
  sameSubject,
  singleValuedFacts,
  subjectOf,
  subjectTokens,
  FACT_SLOT_LABELS,
  type FactSlot,
  type StructuredFact
} from "./facts.js";
import { cjkBigrams, normalizeText, nowIso } from "./ids.js";
import { nodeInScope, scopeSpecOf, scopeSql, type ScopeSpec } from "./scope.js";
import { createProposal, hasDistinctEdge, isSuppressedPair } from "./proposals.js";
import { runTransaction, upsertNode, type NexusDatabase } from "../storage/sqlite.js";
import type { OkfMetadata, OkfNodeType } from "../types/schema.js";

/**
 * Structured inconsistency detection (PRD §3.3.3).
 *
 * Core rule: the system never decides which statement is TRUE. It only
 * decides what RELATION holds between two statements, and humans remain the
 * final arbiter for the cases that cannot be ordered mechanically:
 *
 *   1. same subject + same single-valued slot + different value
 *        The world (or the record) changed. Ordering is mechanical, so we
 *        write a `supersedes` edge and keep BOTH nodes — history is never
 *        destroyed. If ordering is unsafe (the older record is better
 *        verified), we escalate to a human instead of guessing.
 *   2. near-identical wording apart from a negation marker
 *        A genuine polarity contradiction. A human rules: keep_contradiction
 *        / supersede / dismiss_conflict.
 *   3. anything else -> silence.
 *
 * Only single-valued slots are compared (version / ip / port / hostname): a
 * subject can carry many paths or dates, but exactly one hostname and one
 * current version, so a value mismatch there is a real inconsistency.
 * Slots with more than one value on either side are skipped as ambiguous.
 *
 * This replaces the previous "any negation marker anywhere in the document"
 * heuristic, which produced many hundreds of pending false positives and no true
 * positive that survived review.
 */

const CONFLICT_PROPOSAL_TYPE = "conflict_review";

// 事实抽取/主体识别整体搬到 facts.ts（写入侧索引也要用）；这里再导出，
// 保持既有调用方与测试的 import 路径不变。
export { extractFacts, sameSubject, singleValuedFacts, subjectOf, subjectTokens, FACT_SLOT_LABELS } from "./facts.js";
export type { FactSlot, StructuredFact } from "./facts.js";

export type ConflictCandidate = {
  node_id: string;
  name: string;
  /** `auto_supersede` is resolved without bothering a human; `review` needs one. */
  kind: "auto_supersede" | "review";
  slot?: FactSlot;
  new_value?: string;
  existing_value?: string;
  reason: string;
};

export type ConflictSubject = {
  id: string;
  name: string;
  summary: string;
  type: OkfNodeType;
  parent_hubs?: string[];
  confidence?: number;
  source_type?: string;
  verified_by?: string;
  created_at?: string;
};

// ---------------------------------------------------------------------------
// Fact extraction
// ---------------------------------------------------------------------------

/** Chinese/English markers that flip a statement's polarity. */
const NEGATION_MARKERS = [
  "不", "没", "无", "非", "否", "禁止", "不能", "不会", "不是", "不再", "没有",
  "not", "never", "no", "without", "cannot", "can't", "doesn't", "isn't"
];

// ---------------------------------------------------------------------------
// Provenance ordering
// ---------------------------------------------------------------------------

export function provenanceWeight(node: {
  confidence?: number;
  source_type?: string;
  verified_by?: string;
}): number {
  let weight = node.confidence ?? 0.5;
  if (node.verified_by === "user" || node.verified_by === "human_confirmed" || node.verified_by === "raw") {
    weight += 0.2;
  }
  if (node.source_type === "raw") weight += 0.1;
  if (node.source_type === "inference") weight -= 0.1;
  return Math.round(weight * 100) / 100;
}

function parseTime(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

// ---------------------------------------------------------------------------
// Negation fallback: only when the statements are otherwise near-identical
// ---------------------------------------------------------------------------

function stripNegation(text: string): string {
  let out = text;
  for (const marker of NEGATION_MARKERS) {
    if (/^[a-z']+$/i.test(marker)) {
      out = out.replace(new RegExp(`\\b${marker}\\b`, "gi"), " ");
    } else {
      out = out.split(marker).join("");
    }
  }
  return out;
}

function hasNegation(text: string): boolean {
  return NEGATION_MARKERS.some((marker) =>
    /^[a-z']+$/i.test(marker)
      ? new RegExp(`\\b${marker}\\b`, "i").test(text)
      : text.includes(marker)
  );
}

function bigramSet(text: string): Set<string> {
  const compact = text.replace(/\s+/g, "").replace(/[#*`>]/g, "");
  const grams = new Set<string>();
  for (let i = 0; i < compact.length - 1; i += 1) {
    grams.add(compact.slice(i, i + 2));
  }
  return grams;
}

/**
 * Containment (not Dice) on distinct bigrams: the shorter statement must be
 * almost entirely present in the longer one. Duplicated headings or repeated
 * summaries therefore do not dilute the score.
 */
function bigramContainment(left: string, right: string): number {
  const a = bigramSet(left);
  const b = bigramSet(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) {
    if (b.has(gram)) shared += 1;
  }
  return shared / Math.min(a.size, b.size);
}

/**
 * True when two texts say the same thing except that one carries a negation
 * marker — the only case where negation is real evidence of contradiction.
 */
export function isNearIdenticalNegation(left: string, right: string, threshold = 0.8): boolean {
  if (hasNegation(left) === hasNegation(right)) return false;
  return bigramContainment(stripNegation(left), stripNegation(right)) >= threshold;
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

// observation 由多条证据派生，不参与"断言冲突"检测——否则它会和支撑它的
// 原始记忆互相判冲突。
const KNOWLEDGE_TYPES: ReadonlySet<string> = new Set(["claim", "decision", "concept"]);

/**
 * 候选池 1：同一主体的事实（走 `facts` 表，零文件读取）。
 *
 * 旧实现每写一条就 `listOkfFiles()` 遍历整个索引目录、逐个 `readOkfNode()`
 * 解析 YAML——写入延迟随库大小线性增长（实测 0.174 ms/节点，200 条时 52 ms）。
 */
type NodeFactsRow = {
  node_id: string;
  slot: FactSlot;
  value: string;
  owner: string | null;
  raw: string | null;
  name: string;
  type: string;
  yaml: string;
  updated_at: string | null;
};

function factsBySubject(db: NexusDatabase, subject: string, excludeId: string): Map<string, NodeFactsRow[]> {
  const byNode = new Map<string, NodeFactsRow[]>();
  if (!subject) return byNode;
  let rows: NodeFactsRow[] = [];
  try {
    rows = db
      .prepare(
        `SELECT f.node_id, f.slot, f.value, f.owner, f.raw, n.name, n.type, n.yaml_metadata AS yaml, n.updated_at
         FROM facts f JOIN nodes n ON n.id = f.node_id
         WHERE f.subject_key = ? AND f.node_id <> ?`
      )
      .all(subject, excludeId) as NodeFactsRow[];
  } catch {
    return byNode;
  }
  for (const row of rows) {
    const bucket = byNode.get(row.node_id) ?? [];
    bucket.push(row);
    byNode.set(row.node_id, bucket);
  }
  return byNode;
}

/**
 * 候选池 2：措辞相近的节点（走 FTS，最多 20 条）。
 *
 * 直接把 name / aliases / summary 一起取回来——这三列就在 FTS 表里，先用它们
 * 做"有没有否定词、是不是同一主体、措辞够不够像"的门槛判定，只有擦边的候选
 * 才去读文件正文。旧实现为每条候选都 `readOkfNode`，20 次 YAML 解析就是
 * 5.6ms 里的大头。
 */
type NegationRow = { id: string; name: string; aliases: string | null; summary: string | null; yaml: string };

function negationPool(
  db: NexusDatabase,
  candidate: ConflictSubject,
  scope: ScopeSpec | undefined,
  limit = 20
): NegationRow[] {
  const text = normalizeText(`${candidate.name} ${candidate.summary.slice(0, 80)}`);
  const tokens = text.split(" ").filter(Boolean).slice(0, 8);
  if (tokens.length === 0) return [];
  const match = tokens
    .flatMap((token) => [`${token}*`, ...cjkBigrams(token).map((bigram) => `"${bigram}"`)])
    .join(" OR ");
  const scopeFilter = scopeSql(scope, "n.id");
  try {
    return db
      .prepare(
        `SELECT n.id, node_fts.name, node_fts.aliases, node_fts.summary, n.yaml_metadata AS yaml
         FROM node_fts JOIN nodes n ON n.id = node_fts.id
         WHERE node_fts MATCH ? AND ${scopeFilter.clause}
         ORDER BY bm25(node_fts) LIMIT ?`
      )
      .all(match, ...scopeFilter.params, limit) as NegationRow[];
  } catch {
    return [];
  }
}

export function detectConflictCandidates(
  db: NexusDatabase,
  candidate: ConflictSubject
): ConflictCandidate[] {
  // Files, hubs, assets and projects are organizational nodes, not assertions.
  if (!KNOWLEDGE_TYPES.has(candidate.type)) return [];

  const scope = scopeSpecOf(candidate.id);
  const candidateBody = normalizeText(`${candidate.name} ${candidate.summary}`);
  const candidateFacts = extractFacts(`${candidate.name} ${candidate.summary}`);
  const candidateSingle = singleValuedFacts(candidateFacts);
  const candidateTime = parseTime(candidate.created_at ?? nowIso()) ?? Date.now();
  const candidateProv = provenanceWeight(candidate);
  const candidateNeg = hasNegation(candidateBody);
  const subject = subjectOf({ name: candidate.name, parent_hubs: candidate.parent_hubs }, candidateFacts);
  const candidateStrings = subjectTokens(candidate.name);

  const results: ConflictCandidate[] = [];
  const seen = new Set<string>();

  // --- Rule 1: same subject + same single-valued slot + different value -------
  // Facts come from the index (`facts` table), so this costs one query and no
  // file reads regardless of how large the library is.
  for (const [nodeId, rows] of factsBySubject(db, subject ?? "", candidate.id)) {
    if (!nodeInScope(scope, nodeId)) continue;
    if (candidate.parent_hubs?.includes(nodeId)) continue;
    if (hasDistinctEdge(db, candidate.id, nodeId) || isSuppressedPair(db, candidate.id, nodeId)) continue;

    let meta: OkfMetadata;
    try {
      meta = JSON.parse(rows[0]!.yaml) as OkfMetadata;
    } catch {
      continue;
    }
    if (!KNOWLEDGE_TYPES.has(meta.type)) continue;

    const existingSingle = new Map<FactSlot, StructuredFact>();
    const counts = new Map<FactSlot, number>();
    for (const row of rows) {
      counts.set(row.slot, (counts.get(row.slot) ?? 0) + 1);
      existingSingle.set(row.slot, {
        slot: row.slot,
        value: row.value,
        raw: row.raw ?? row.value,
        owner: row.owner
      });
    }
    // Only slots with exactly one value on the existing side are comparable.
    for (const [slot, count] of counts) {
      if (count !== 1) existingSingle.delete(slot);
    }

    const differing: Array<[FactSlot, StructuredFact, StructuredFact]> = [];
    for (const [slot, newFact] of candidateSingle) {
      const oldFact = existingSingle.get(slot);
      if (!oldFact) continue;
      if (oldFact.value === newFact.value) continue;
      if (newFact.owner && oldFact.owner && newFact.owner !== oldFact.owner) continue;
      if (!newFact.owner !== !oldFact.owner) continue; // exactly one side has an owner
      differing.push([slot, newFact, oldFact]);
    }
    if (differing.length === 0) continue;

    seen.add(nodeId);
    const [slot, newFact, oldFact] =
      differing.find(([s]) => candidateStrings.has(s) && subjectTokens(meta.name).has(s)) ?? differing[0]!;
    const ownerConfirmed = Boolean(newFact.owner && oldFact.owner && newFact.owner === oldFact.owner);
    const existingTime = parseTime(meta.updated_at) ?? parseTime(meta.created_at) ?? 0;
    const existingProv = provenanceWeight(meta);
    const newer = candidateTime > existingTime + 1000;
    const authoritativeEnough = candidateProv >= existingProv;
    const label = FACT_SLOT_LABELS[slot];

    if (newer && authoritativeEnough && ownerConfirmed) {
      results.push({
        node_id: nodeId,
        name: meta.name,
        kind: "auto_supersede",
        slot,
        new_value: newFact.raw,
        existing_value: oldFact.raw,
        reason:
          `Newer record changes ${newFact.owner}'s ${label} from "${oldFact.raw}" to "${newFact.raw}"; ` +
          `ordering is mechanical (timestamp + provenance), so it supersedes the older node.`
      });
      continue;
    }

    const why = !newer
      ? "the existing record is not older (same or later timestamp)"
      : !authoritativeEnough
        ? `the existing record is better verified (provenance ${existingProv} >= ${candidateProv})`
        : "the value's owner could not be confirmed";
    results.push({
      node_id: nodeId,
      name: meta.name,
      kind: "review",
      slot,
      new_value: newFact.raw,
      existing_value: oldFact.raw,
      reason:
        `Conflicting ${label}: "${oldFact.raw}" vs "${newFact.raw}", but ${why}; ` +
        `a human must decide (keep both / supersede / dismiss).`
    });
  }

  // --- Rule 2: same statement, opposite polarity -----------------------------
  // Wording comparison runs on a bounded FTS pool. The gate uses the indexed
  // name/aliases/summary; only a near-miss reads the node body from disk.
  const candidateNode = { name: candidate.name, parent_hubs: candidate.parent_hubs, facts: candidateFacts };
  for (const row of negationPool(db, candidate, scope)) {
    if (seen.has(row.id)) continue;
    if (candidate.parent_hubs?.includes(row.id)) continue;
    if (hasDistinctEdge(db, candidate.id, row.id) || isSuppressedPair(db, candidate.id, row.id)) continue;

    let meta: OkfMetadata;
    try {
      meta = JSON.parse(row.yaml) as OkfMetadata;
    } catch {
      continue;
    }
    if (!KNOWLEDGE_TYPES.has(meta.type)) continue;

    const indexed = normalizeText(`${row.name} ${row.aliases ?? ""} ${row.summary ?? ""}`);
    if (candidateNeg === hasNegation(indexed)) continue;
    const indexedFacts = extractFacts(indexed);
    if (!sameSubject(candidateNode, { name: row.name, parent_hubs: meta.parent_hubs, facts: indexedFacts })) continue;

    const left = `${candidate.name} ${candidate.summary}`;
    let right = `${row.name} ${row.summary ?? ""}`;
    let contained = isNearIdenticalNegation(left, right);
    if (!contained) {
      // 擦边：摘要可能截断，用正文复核一次（有界：只有接近阈值的候选才会读盘）。
      if (bigramContainment(stripNegation(left), stripNegation(right)) < 0.6) continue;
      try {
        const node = readOkfNode(row.id);
        right = `${node.metadata.name} ${node.content.slice(0, 1000)}`;
      } catch {
        continue;
      }
      contained = isNearIdenticalNegation(left, right);
    }
    if (!contained) continue;

    seen.add(row.id);
    results.push({
      node_id: row.id,
      name: row.name,
      kind: "review",
      reason:
        `Near-identical statements with opposite polarity to "${row.name}"; ` +
        `negation is only treated as evidence when the wording otherwise matches.`
    });
  }

  // Strongest evidence first: concrete slot mismatches before polarity wording.
  return results.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "auto_supersede" ? -1 : 1));
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

function addSupersedeEdge(db: NexusDatabase, sourceId: string, targetId: string, detail: string): boolean {
  let node: ReturnType<typeof readOkfNode>;
  try {
    node = readOkfNode(sourceId);
  } catch {
    return false;
  }
  const already = node.metadata.connections.some(
    (connection) => connection.target === targetId && connection.relation === "supersedes"
  );
  if (already) return false;
  node.metadata.connections.push(
    normalizeConnection({
      target: targetId,
      relation: "supersedes",
      confidence: 1,
      weight: 1,
      evidence: [{ source: "auto_supersede", locator: detail }]
    })
  );
  node.metadata.updated_at = nowIso();
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
  return true;
}

/**
 * Apply detection results for a freshly written node.
 *
 * - `auto_supersede` outcomes write a `supersedes` edge (old node preserved).
 * - `review` outcomes raise a de-duplicated `conflict_review` proposal, at most
 *   one per existing node, so a single write can never flood the queue.
 */
export function raiseConflictProposals(
  db: NexusDatabase,
  candidate: ConflictSubject
): { proposals: number; superseded: number } {
  const matches = detectConflictCandidates(db, candidate);
  if (matches.length === 0) return { proposals: 0, superseded: 0 };

  const pending = db
    .prepare(`SELECT payload_json FROM proposals WHERE type = ? AND status = 'pending'`)
    .all(CONFLICT_PROPOSAL_TYPE) as Array<{ payload_json: string }>;
  const pendingKeys = new Set<string>();
  for (const row of pending) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload.source_id && payload.target_id) {
      pendingKeys.add(`${String(payload.source_id)}\u0000${String(payload.target_id)}`);
    }
  }

  let proposals = 0;
  let superseded = 0;
  for (const match of matches) {
    const key = `${candidate.id}\u0000${match.node_id}`;
    if (pendingKeys.has(key)) continue;

    if (match.kind === "auto_supersede") {
      if (addSupersedeEdge(db, candidate.id, match.node_id, `${match.slot}: ${match.existing_value} -> ${match.new_value}`)) {
        superseded += 1;
      }
      continue;
    }

    pendingKeys.add(key);
    createProposal(
      CONFLICT_PROPOSAL_TYPE,
      {
        source_id: candidate.id,
        target_id: match.node_id,
        source_name: candidate.name,
        target_name: match.name,
        reason: match.reason,
        slot: match.slot,
        new_value: match.new_value,
        existing_value: match.existing_value,
        source_confidence: candidate.confidence,
        source_verified_by: candidate.verified_by
      },
      db
    );
    proposals += 1;
  }

  return { proposals, superseded };
}
