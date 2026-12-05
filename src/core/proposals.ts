import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs } from "../config.js";
import { commitIndexChange } from "./audit.js";
import { normalizeText, nowIso, randomId } from "./ids.js";
import { listOkfFiles, nodeIdToPath, readOkfNode, writeOkfNode, normalizeConnection } from "./okf.js";
import { scopeSql, scopeOf, type ScopeSpec } from "./scope.js";
import { applyObservation, refuteObservation } from "./observation.js";
import { refreshSourceHashes } from "./freshness.js";
import { createAnchor, createNode, updateNode } from "./evolution.js";
import { nodeExists, openDatabase, runTransaction, upsertNode, upsertProposal, type NexusDatabase } from "../storage/sqlite.js";
import type { OkfConnection, OkfMetadata, Proposal } from "../types/schema.js";

function proposalPath(id: string): string {
  return path.join(ensureStorageDirs().proposalsDir, `${id}.json`);
}

function pairKey(left: string, right: string): string {
  return [left, right].sort().join("\u0000");
}

/** Persist a human "keep independent" ruling so similarity detection stops nagging. */
export function recordSuppressedPair(db: NexusDatabase, left: string, right: string): void {
  const [a, b] = [left, right].sort();
  db.prepare(`
INSERT OR IGNORE INTO suppressed_pairs (left_node, right_node)
VALUES (?, ?)
`).run(a, b);
}

export function isSuppressedPair(db: NexusDatabase, left: string, right: string): boolean {
  const [a, b] = [left, right].sort();
  return Boolean(db.prepare("SELECT 1 FROM suppressed_pairs WHERE left_node = ? AND right_node = ?").get(a, b));
}

/**
 * Persist a human ruling into the graph instead of only into SQLite.
 *
 * `delete_node` deletes the workspace file but Git history keeps the text, and
 * `storage/nexus.db` is documented as throwaway; a ruling that lives only in
 * `suppressed_pairs` therefore disappears on `rm nexus.db && rebuild-index`
 * (measured: 1 -> 0). Negative knowledge - "these two are not the same thing" -
 * is exactly what stops the system from nagging again, so it has to survive.
 *
 * The edge is written to the OKF node (source of truth) and committed; the
 * SQLite row stays as a fast lookup cache and is rebuilt from these edges.
 */
export function recordDistinctPair(
  db: NexusDatabase,
  left: string,
  right: string,
  detail: { reason?: string; decidedBy?: string } = {}
): boolean {
  recordSuppressedPair(db, left, right);
  let node: ReturnType<typeof readOkfNode>;
  try {
    node = readOkfNode(left);
  } catch {
    return false;
  }
  const already = node.metadata.connections.some(
    (connection) => connection.target === right && connection.relation === "distinct_from"
  );
  if (already) return false;
  node.metadata.connections.push(
    normalizeConnection({
      target: right,
      relation: "distinct_from",
      confidence: 1,
      weight: 1,
      evidence: [{ source: detail.decidedBy ?? "human_conflict_review", locator: detail.reason ?? "kept independent" }]
    })
  );
  node.metadata.updated_at = nowIso();
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
  commitIndexChange(`feat(index): distinct_from ${left} ~ ${right}`);
  return true;
}

/** True when a human already ruled that these two are different subjects. */
export function hasDistinctEdge(db: NexusDatabase, left: string, right: string): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1 AS hit FROM edges
         WHERE relation_type = 'distinct_from'
           AND ((source = ? AND target = ?) OR (source = ? AND target = ?))
         LIMIT 1`
      )
      .get(left, right, right, left) as { hit: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Rebuild the `suppressed_pairs` cache from `distinct_from` edges.
 *
 * Called after `rebuild_index` so that deleting the SQLite file no longer
 * erases human rulings: the edges live in Markdown, the table is derived.
 */
export function rebuildSuppressedPairs(db: NexusDatabase): number {
  db.prepare("DELETE FROM suppressed_pairs").run();
  const rows = db
    .prepare(`SELECT source, target FROM edges WHERE relation_type = 'distinct_from'`)
    .all() as Array<{ source: string; target: string }>;
  const insert = db.prepare("INSERT OR IGNORE INTO suppressed_pairs (left_node, right_node) VALUES (?, ?)");
  for (const row of rows) {
    const [a, b] = [row.source, row.target].sort();
    insert.run(a, b);
  }
  return rows.length;
}

/**
 * Group pending conflict reviews into "plans" so a human rules per subject
 * instead of per row (mnemon's reconciliation idea, scaled down).
 *
 * A plan is only a view: it never changes anything. Grouping key is the conflict
 * slot when the new detector produced one ("port", "hostname" ...), otherwise the
 * subject pair, which is how legacy rows from the old detector cluster.
 */
export type ConflictPlan = {
  key: string;
  kind: "slot" | "subject" | "legacy";
  count: number;
  newest: string;
  oldest: string;
  items: Array<{ id: string; source_id: string; target_id: string; reason: string }>;
};

export function planConflicts(db: NexusDatabase = openDatabase(), sampleSize = 5): ConflictPlan[] {
  const rows = db
    .prepare(`SELECT * FROM proposals WHERE type = 'conflict_review' AND status = 'pending' ORDER BY created_at ASC`)
    .all() as Array<Record<string, unknown>>;

  const plans = new Map<string, ConflictPlan>();
  for (const row of rows) {
    const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
    const slot = typeof payload.slot === "string" ? payload.slot : "";
    const legacy = !slot && payload.overlap !== undefined;
    const subject = normalizeText(`${String(payload.source_name ?? "")} ${String(payload.target_name ?? "")}`)
      .split(" ")
      .slice(0, 3)
      .join(" ");
    const key = slot ? `slot:${slot}` : legacy ? "legacy:overlap-heuristic" : `subject:${subject}`;
    const kind: ConflictPlan["kind"] = slot ? "slot" : legacy ? "legacy" : "subject";
    const createdAt = String(row.created_at);
    const plan = plans.get(key) ?? {
      key,
      kind,
      count: 0,
      newest: createdAt,
      oldest: createdAt,
      items: []
    };
    plan.count += 1;
    if (createdAt > plan.newest) plan.newest = createdAt;
    if (createdAt < plan.oldest) plan.oldest = createdAt;
    if (plan.items.length < sampleSize) {
      plan.items.push({
        id: String(row.id),
        source_id: String(payload.source_id ?? ""),
        target_id: String(payload.target_id ?? ""),
        reason: String(payload.reason ?? "")
      });
    }
    plans.set(key, plan);
  }
  return [...plans.values()].sort((a, b) => b.count - a.count);
}

/**
 * Rewrite the JSON mirror from SQLite.
 *
 * Proposals are stored twice: the `proposals` table (what every reader uses) and
 * one JSON file per proposal (a human-readable mirror). The mirror is not
 * transactional with the table, so it can drift - measured in this repo: files
 * said 438 pending while the table said 296. Readers never depend on the files,
 * but a stale mirror is a trap for anyone counting with `ls`, so bulk operations
 * resync it afterwards.
 */
export function resyncProposalFiles(db: NexusDatabase = openDatabase()): number {
  const rows = db.prepare("SELECT * FROM proposals").all() as Array<Record<string, unknown>>;
  let written = 0;
  for (const row of rows) {
    const proposal: Proposal = {
      id: String(row.id),
      type: String(row.type),
      status: row.status as Proposal["status"],
      payload: JSON.parse(String(row.payload_json)),
      created_at: String(row.created_at),
      decided_at: row.decided_at ? String(row.decided_at) : null
    };
    fs.writeFileSync(proposalPath(proposal.id), JSON.stringify(proposal, null, 2), "utf8");
    written += 1;
  }
  return written;
}

/**
 * Dismiss legacy conflict noise in bulk.
 *
 * Rows written by the old heuristic carry `overlap` and no `slot`. The current
 * detector compares subjects and single-valued slots, so it will not regenerate
 * them; dismissing them clears the queue without pretending a judgement was
 * made. Real conflicts (with a slot) are left for a human, and dismissing them
 * individually still records a `distinct_from` edge.
 */
export function bulkDismissLegacyConflicts(
  db: NexusDatabase = openDatabase()
): { dismissed: number; remaining: number } {
  const rows = db
    .prepare(`SELECT * FROM proposals WHERE type = 'conflict_review' AND status = 'pending'`)
    .all() as Array<Record<string, unknown>>;

  let dismissed = 0;
  let remaining = 0;
  for (const row of rows) {
    const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
    const isLegacy = payload.slot === undefined && payload.overlap !== undefined;
    if (!isLegacy) {
      remaining += 1;
      continue;
    }
    const proposal: Proposal = {
      id: String(row.id),
      type: "conflict_review",
      status: "pending",
      payload,
      created_at: String(row.created_at),
      decided_at: null
    };
    markProposal(db, proposal, "rejected");
    dismissed += 1;
  }
  if (dismissed > 0) resyncProposalFiles(db);
  return { dismissed, remaining };
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function similarity(a: string, b: string): number {
  return similarityNormalized(normalizeText(a), normalizeText(b));
}

/** 入参必须已经 normalizeText 过；热循环里用它避免重复归一化。 */
function similarityNormalized(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) return 0.9;
  const maxLength = Math.max(left.length, right.length);
  // Levenshtein 的距离至少是长度差，所以相似度不可能超过 1 - |Δlen|/maxLen。
  // 阈值是 0.85 时，长度差超过 15% 的名字直接跳过——省掉全部字符级计算，
  // 这是 200 条库上 4.5ms → 0.4ms 的主要来源。
  if (Math.abs(left.length - right.length) / maxLength > 0.15) return 0;
  return 1 - levenshtein(left, right) / maxLength;
}

export function detectSimilarNodes(
  db: NexusDatabase,
  candidate: { id: string; name: string; aliases?: string[] },
  threshold = 0.85,
  scope?: ScopeSpec
): Array<{ id: string; name: string; score: number; reason: string }> {
  const scopeFilter = scopeSql(scope);
  // 候选名与别名只归一化一次——之前每比较一行都重新 normalizeText 一遍，
  // 在 600 节点库上这一项就占了 9.4ms 里的大头。
  const candidateNames = [candidate.name, ...(candidate.aliases ?? [])]
    .map((value) => normalizeText(value))
    .filter(Boolean);
  const lengths = candidateNames.map((value) => value.length);
  const minLength = Math.floor(Math.min(...lengths) * 0.85);
  const maxLength = Math.ceil(Math.max(...lengths) / 0.85);
  // SQLite 里没有预存长度列，用 length(name) 先做粗略过滤（比逐行 Levenshtein 便宜得多）。
  // name_norm/name_len 是写入时算好的派生列：查询只做范围比较，循环里不再
  // normalizeText（1000 节点上这一步原本要十几毫秒）。
  const rows = db
    .prepare(
      `SELECT id, name, COALESCE(name_norm, '') AS name_norm FROM nodes
       WHERE id <> ? AND COALESCE(name_len, length(name)) BETWEEN ? AND ? AND ${scopeFilter.clause}`
    )
    .all(candidate.id, minLength, maxLength, ...scopeFilter.params) as Array<{
    id: string;
    name: string;
    name_norm: string;
  }>;
  const candidateScope = scopeOf(candidate.id);
  const matches: Array<{ id: string; name: string; score: number; reason: string }> = [];
  for (const row of rows) {
    // Similarity proposals must stay within the same plane: a `user/...` node
    // should not be merged with a legacy-global node just because retrieval
    // happens to surface both.
    const rowScope = scopeOf(row.id);
    const samePlane = candidateScope === null
      ? rowScope === null
      : rowScope !== null && candidateScope.type === rowScope.type && candidateScope.projectId === rowScope.projectId;
    if (!samePlane) continue;
    if (isSuppressedPair(db, candidate.id, row.id)) continue;
    const rowName = row.name_norm || normalizeText(row.name);
    const score = candidateNames.reduce((best, name) => Math.max(best, similarityNormalized(name, rowName)), 0);
    if (score >= threshold) {
      matches.push({ ...row, score, reason: "name_similarity" });
    }
  }
  return matches.sort((a, b) => b.score - a.score);
}

export function createProposal(type: string, payload: Record<string, unknown>, db: NexusDatabase = openDatabase()): Proposal {
  const proposal: Proposal = {
    id: randomId("proposal"),
    type,
    status: "pending",
    payload,
    created_at: nowIso(),
    decided_at: null
  };
  upsertProposal(db, proposal);
  fs.writeFileSync(proposalPath(proposal.id), JSON.stringify(proposal, null, 2), "utf8");
  return proposal;
}

export function listProposals(status?: string, db: NexusDatabase = openDatabase()): Proposal[] {
  const rows = status
    ? db.prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC").all(status)
    : db.prepare("SELECT * FROM proposals ORDER BY created_at DESC").all();
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    type: String(row.type),
    status: row.status as Proposal["status"],
    payload: JSON.parse(String(row.payload_json)),
    created_at: String(row.created_at),
    decided_at: row.decided_at ? String(row.decided_at) : null
  }));
}

function markProposal(db: NexusDatabase, proposal: Proposal, status: Proposal["status"]): Proposal {
  const updated = { ...proposal, status, decided_at: nowIso() };
  upsertProposal(db, updated);
  fs.writeFileSync(proposalPath(updated.id), JSON.stringify(updated, null, 2), "utf8");
  return updated;
}

/** Reject every pending proposal whose payload references `nodeId` (used when a
 * node is deleted, so no dangling merge/relation review can be decided later). */
/**
 * 通用忽略：不应用任何图变更，只把提议标记为 rejected。
 *
 * 面板需要"忽略"这个动作对所有类型都成立——每个类型有自己的应用动作
 * （approve_procedure / approve_merge / supersede…），但"这条我不想处理"
 * 是统一的。
 */
export function dismissProposal(id: string, db: NexusDatabase = openDatabase()): Proposal {
  const row = db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`Proposal not found: ${id}`);
  const proposal: Proposal = {
    id: String(row.id),
    type: String(row.type),
    status: row.status as Proposal["status"],
    payload: JSON.parse(String(row.payload_json)),
    created_at: String(row.created_at),
    decided_at: row.decided_at ? String(row.decided_at) : null
  };
  return markProposal(db, proposal, "rejected");
}

export function rejectProposalsReferencing(db: NexusDatabase, nodeId: string): number {
  let rejected = 0;
  for (const proposal of listProposals("pending", db)) {
    if (JSON.stringify(proposal.payload).includes(`"${nodeId}"`)) {
      markProposal(db, proposal, "rejected");
      rejected += 1;
    }
  }
  return rejected;
}

/** Remove a relation edge from OKF + SQLite and commit (PRD §3.6.3 删除关系). */
export function removeRelation(
  sourceId: string,
  targetId: string,
  relationType: string,
  db: NexusDatabase = openDatabase()
): { removed: boolean } {
  const node = readOkfNode(sourceId);
  const remaining = node.metadata.connections.filter(
    (connection) => !(connection.target === targetId && connection.relation === relationType)
  );
  if (remaining.length === node.metadata.connections.length) return { removed: false };
  node.metadata.connections = remaining;
  node.metadata.updated_at = nowIso();
  writeOkfNode(node);
  db.prepare("DELETE FROM edges WHERE source = ? AND target = ? AND relation_type = ?")
    .run(sourceId, targetId, relationType);
  commitIndexChange(`feat(index): remove relation ${sourceId} -${relationType}-> ${targetId}`);
  return { removed: true };
}

/** Scale an edge's confidence/weight down (PRD §3.6.3 降权关系). */
export function downgradeRelation(
  sourceId: string,
  targetId: string,
  relationType: string,
  factor = 0.5,
  db: NexusDatabase = openDatabase()
): { downgraded: boolean; confidence: number; weight: number } {
  const node = readOkfNode(sourceId);
  const connection = node.metadata.connections.find(
    (c) => c.target === targetId && c.relation === relationType
  );
  if (!connection) return { downgraded: false, confidence: 0, weight: 0 };
  const nextConfidence = Math.max(0, Math.min(1, (connection.confidence ?? 1) * factor));
  const nextWeight = Math.max(0, Math.min(1, (connection.weight ?? 1) * factor));
  connection.confidence = nextConfidence;
  connection.weight = nextWeight;
  connection.updated_at = nowIso();
  node.metadata.updated_at = nowIso();
  writeOkfNode(node);
  db.prepare(`
UPDATE edges SET confidence = ?, weight = ?, updated_at = ?
WHERE source = ? AND target = ? AND relation_type = ?
`).run(nextConfidence, nextWeight, nowIso(), sourceId, targetId, relationType);
  commitIndexChange(`feat(index): downgrade relation ${sourceId} -${relationType}-> ${targetId}`);
  return { downgraded: true, confidence: nextConfidence, weight: nextWeight };
}

/** Confirm an edge under review, optionally reinforcing it (PRD §3.6.3 接受关系). */
export function confirmRelation(
  sourceId: string,
  targetId: string,
  relationType: string,
  reinforce = false,
  db: NexusDatabase = openDatabase()
): { confirmed: boolean; weight: number } {
  const node = readOkfNode(sourceId);
  const connection = node.metadata.connections.find(
    (c) => c.target === targetId && c.relation === relationType
  );
  if (!connection) return { confirmed: false, weight: 0 };
  if (reinforce) {
    connection.weight = Math.min(1, (connection.weight ?? 1) + 0.1);
    connection.updated_at = nowIso();
    node.metadata.updated_at = nowIso();
    writeOkfNode(node);
    db.prepare("UPDATE edges SET weight = ?, updated_at = ? WHERE source = ? AND target = ? AND relation_type = ?")
      .run(connection.weight, nowIso(), sourceId, targetId, relationType);
    commitIndexChange(`feat(index): confirm relation ${sourceId} -${relationType}-> ${targetId}`);
  }
  return { confirmed: true, weight: connection.weight ?? 1 };
}

export type MergeResult = {
  merged: string;
  into: string;
  edges_rewritten: number;
  source_deleted: boolean;
};

/**
 * Fully merge `sourceId` into `targetId` (PRD §3.6.3 "一键准许"):
 *
 * 1. Merge source content, aliases, raw sources and outgoing connections into
 *    target (deduplicated).
 * 2. Rewrite every inbound edge across the whole index: other nodes'
 *    connections and parent_hubs pointing at source now point at target.
 * 3. Delete the source node from OKF + SQLite (edges/aliases/FTS cascade),
 *    keep `sourceId` as an alias on target for traceability.
 * 4. One Git commit covers the whole merge.
 */
export function mergeNodes(
  db: NexusDatabase,
  sourceId: string,
  targetId: string,
  reason = ""
): MergeResult {
  if (!sourceId || !targetId) throw new Error("mergeNodes requires source_id and target_id");
  if (sourceId === targetId) throw new Error(`Cannot merge a node into itself: ${sourceId}`);
  if (!nodeExists(db, sourceId)) throw new Error(`Source node does not exist: ${sourceId}`);
  if (!nodeExists(db, targetId)) throw new Error(`Target node does not exist: ${targetId}`);

  const source = readOkfNode(sourceId);
  const target = readOkfNode(targetId);
  const sourcePath = nodeIdToPath(sourceId);
  let edgesRewritten = 0;
  const touched = new Set<string>([targetId]);

  // 1. Merge source metadata + content into target (deduplicated).
  for (const alias of [sourceId, ...source.metadata.aliases]) {
    if (!target.metadata.aliases.includes(alias)) target.metadata.aliases.push(alias);
  }
  for (const raw of source.metadata.raw_sources) {
    if (!target.metadata.raw_sources.some((r) => r.path === raw.path && r.sha256 === raw.sha256)) {
      target.metadata.raw_sources.push(raw);
    }
  }
  for (const connection of source.metadata.connections) {
    if (!target.metadata.connections.some((c) => c.target === connection.target && c.relation === connection.relation)) {
      target.metadata.connections.push(connection);
    }
  }
  const sourceBody = source.content.replace(/^# .+\n?/, "").trim();
  if (sourceBody && !target.content.includes(sourceBody.slice(0, 60))) {
    const header = `## 合并自 ${sourceId}${reason ? `（${reason}）` : ""}`;
    target.content = `${target.content.trim()}\n\n${header}\n\n${sourceBody}\n`;
  }
  target.metadata.updated_at = nowIso();

  // 2. Rewrite inbound edges across every OKF file (skip source itself).
  for (const file of listOkfFiles()) {
    let node: ReturnType<typeof readOkfNode>;
    try {
      node = readOkfNode(file);
    } catch {
      continue; // parse errors are reported by validate_index
    }
    if (node.metadata.id === sourceId) continue;
    const before = JSON.stringify(node.metadata);
    const rewrittenConnections: OkfConnection[] = [];
    for (const connection of node.metadata.connections) {
      if (connection.target !== sourceId) {
        rewrittenConnections.push(connection);
        continue;
      }
      edgesRewritten += 1;
      // Avoid creating a duplicate edge if this node already points at target
      // with the same relation.
      const already = node.metadata.connections.some(
        (c) => c !== connection && c.target === targetId && c.relation === connection.relation
      );
      if (!already) rewrittenConnections.push({ ...connection, target: targetId, updated_at: nowIso() });
    }
    node.metadata.connections = rewrittenConnections;
    node.metadata.parent_hubs = node.metadata.parent_hubs.map((hub) => {
      if (hub !== sourceId) return hub;
      edgesRewritten += 1;
      return targetId;
    });
    if (JSON.stringify(node.metadata) !== before) {
      node.metadata.updated_at = nowIso();
      writeOkfNode(node);
      touched.add(node.metadata.id);
    }
  }

  // 3. Persist: target + all rewritten nodes, then delete source.
  writeOkfNode(target);
  runTransaction(db, () => {
    for (const id of touched) {
      if (id === sourceId) continue;
      upsertNode(db, readOkfNode(id));
    }
    db.prepare("DELETE FROM node_fts WHERE id = ?").run(sourceId);
    db.prepare("DELETE FROM assets WHERE okf_node_id = ?").run(sourceId);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(sourceId);
  });

  // 4. Delete the source OKF file and commit everything at once.
  let sourceDeleted = false;
  try {
    fs.unlinkSync(sourcePath);
    sourceDeleted = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  commitIndexChange(`feat(index): merge ${sourceId} into ${targetId}${reason ? ` (${reason})` : ""}`);

  return { merged: sourceId, into: targetId, edges_rewritten: edgesRewritten, source_deleted: sourceDeleted };
}

function applyConflictEdge(db: NexusDatabase, proposal: Proposal, relation: string): void {
  const sourceId = String(proposal.payload.source_id ?? "");
  const targetId = String(proposal.payload.target_id ?? "");
  if (!sourceId || !targetId) throw new Error("conflict_review requires source_id and target_id");
  if (!nodeExists(db, sourceId) || !nodeExists(db, targetId)) {
    throw new Error("conflict_review references a missing node");
  }
  const node = readOkfNode(sourceId);
  if (!node.metadata.connections.some((c) => c.target === targetId && c.relation === relation)) {
    node.metadata.connections.push(normalizeConnection({
      target: targetId,
      relation,
      confidence: 1,
      weight: 1,
      evidence: [{ source: "human_conflict_review" }]
    }));
    node.metadata.updated_at = nowIso();
    writeOkfNode(node);
    runTransaction(db, () => upsertNode(db, node));
    commitIndexChange(`feat(index): conflict ${relation} ${sourceId} -> ${targetId}`);
  }
}

/** 面板卡片所需的稳定字段：原始 payload 不直接外泄，按类型只给需要的细节。 */
export type ProposalCard = {
  id: string;
  type: string;
  created_at: string;
  subject: string | null;
  reason: string | null;
  steps: number | null;
  proof_count: number | null;
  detail: Record<string, unknown> | null;
};

export function summarizeProposal(proposal: Proposal): ProposalCard {
  const payload = proposal.payload ?? {};
  const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
  const subject =
    str(payload.subject) ??
    str(payload.title) ??
    str(payload.source_name) ??
    str(payload.existing_name) ??
    str(payload.suggested_anchor_name) ??
    str(payload.source_id) ??
    str(payload.name);

  let detail: Record<string, unknown> | null = null;
  if (proposal.type === "merge_nodes") {
    detail = {
      kind: "merge",
      new_name: str(payload.new_name),
      existing_name: str(payload.existing_name),
      score: typeof payload.score === "number" ? payload.score : null
    };
  } else if (proposal.type === "conflict_review") {
    detail = {
      kind: "conflict",
      source_name: str(payload.source_name),
      target_name: str(payload.target_name),
      slot: str(payload.slot),
      new_value: str(payload.new_value),
      existing_value: str(payload.existing_value)
    };
  } else if (proposal.type === "suggest_anchor") {
    detail = {
      kind: "anchor",
      node_ids: Array.isArray(payload.node_ids) ? payload.node_ids.map(String) : [],
      cooccurrence_count: payload.cooccurrence_count ?? null,
      suggested_anchor_name: str(payload.suggested_anchor_name)
    };
  } else if (proposal.type === "decay_review" || proposal.type === "relation_review") {
    detail = {
      kind: "decay",
      source: str(payload.source),
      target: str(payload.target),
      relation_type: str(payload.relation_type),
      confidence: payload.confidence ?? null,
      weight: payload.weight ?? null,
      suggestion: str(payload.suggestion)
    };
  } else if (proposal.type === "form_observation" || proposal.type === "refine_observation") {
    detail = {
      kind: "observation",
      statement: str(payload.statement),
      existing_observation_id: str(payload.existing_observation_id),
      evidence_count: Array.isArray(payload.evidence_ids) ? payload.evidence_ids.length : null
    };
  } else if (proposal.type === "form_procedure") {
    detail = {
      kind: "procedure",
      title: str(payload.title),
      session_id: str(payload.session_id)
    };
  } else if (proposal.type === "review_source") {
    detail = {
      kind: "source_review",
      node_id: str(payload.node_id),
      source_status: str(payload.source_status),
      paths: Array.isArray(payload.paths) ? payload.paths.map(String) : []
    };
  }

  return {
    id: proposal.id,
    type: proposal.type,
    created_at: proposal.created_at,
    subject,
    reason: str(payload.reason),
    steps: Array.isArray(payload.steps) ? payload.steps.length : null,
    proof_count: typeof payload.proof_count === "number" ? payload.proof_count : null,
    detail
  };
}

export function decideProposal(id: string, action: string, db: NexusDatabase = openDatabase()): Proposal {
  const row = db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`Proposal not found: ${id}`);
  const proposal: Proposal = {
    id: String(row.id),
    type: String(row.type),
    status: row.status as Proposal["status"],
    payload: JSON.parse(String(row.payload_json)),
    created_at: String(row.created_at),
    decided_at: row.decided_at ? String(row.decided_at) : null
  };

  if (proposal.type === "conflict_review") {
    if (action === "keep_contradiction") {
      applyConflictEdge(db, proposal, "contradict");
      return markProposal(db, proposal, "applied");
    }
    if (action === "supersede") {
      applyConflictEdge(db, proposal, "supersedes");
      return markProposal(db, proposal, "applied");
    }
    if (action === "dismiss_conflict") {
      const left = String(proposal.payload.source_id ?? "");
      const right = String(proposal.payload.target_id ?? "");
      // "Not a conflict" is knowledge: write it into the graph so the pair is
      // never raised again, even after the index is rebuilt from scratch.
      if (left && right) recordDistinctPair(db, left, right, { reason: "dismissed by human" });
      return markProposal(db, proposal, "rejected");
    }
    throw new Error(`conflict_review supports keep_contradiction, supersede, dismiss_conflict; got ${action}`);
  }

  if (proposal.type === "form_procedure") {
    if (action === "approve_procedure") {
      const steps = Array.isArray(proposal.payload.steps) ? proposal.payload.steps.map(String) : [];
      if (steps.length === 0) throw new Error("form_procedure requires steps");
      const fingerprint = String(proposal.payload.fingerprint ?? "") || steps.join("|").slice(0, 10);
      const title = String(proposal.payload.title ?? "").trim();
      const name = `${title || `会话 ${String(proposal.payload.session_id ?? "").slice(0, 8)}`} 的成功步骤`;
      createNode(
        {
          id: `procedures/${fingerprint}`,
          name,
          type: "procedure",
          summary: `来自会话 ${String(proposal.payload.session_id ?? "")} 的成功命令序列（${steps.length} 步）。`,
          steps,
          success_count: 1,
          source_type: "inference"
        },
        { session: "procedure_review" },
        db
      );
      return markProposal(db, proposal, "applied");
    }
    if (action === "dismiss_procedure") {
      return markProposal(db, proposal, "rejected");
    }
    throw new Error(`form_procedure supports approve_procedure / dismiss_procedure; got ${action}`);
  }

  if (proposal.type === "form_observation" || proposal.type === "refine_observation") {
    if (action === "approve_observation") {
      applyObservation(db, proposal.payload);
      return markProposal(db, proposal, "applied");
    }
    if (action === "dismiss_observation") {
      return markProposal(db, proposal, "rejected");
    }
    if (action === "refute_observation") {
      // 否决的是"已存在的观察"，不是提议本身：观察保留为历史，打 refuted_at。
      const observationId = String(proposal.payload.existing_observation_id ?? "");
      if (!observationId) throw new Error("refute_observation requires an existing observation");
      refuteObservation(db, observationId, `refuted via proposal ${proposal.id}`);
      return markProposal(db, proposal, "rejected");
    }
    throw new Error(
      `observation proposals support approve_observation / dismiss_observation / refute_observation; got ${action}`
    );
  }

  if (proposal.type === "review_source") {
    if (action === "mark_stale") {
      const nodeId = String(proposal.payload.node_id ?? "");
      if (!nodeId) throw new Error("review_source requires node_id");
      // 只标记、不删除：内容与原始来源都保留，读取层会提示"待复核"。
      updateNode(nodeId, { stale_since: nowIso() }, { session: "source_review" }, db);
      return markProposal(db, proposal, "applied");
    }
    if (action === "accept_current_source") {
      const nodeId = String(proposal.payload.node_id ?? "");
      if (!nodeId) throw new Error("review_source requires node_id");
      const node = readOkfNode(nodeId);
      const refreshed = refreshSourceHashes(node.metadata.raw_sources);
      if (refreshed.updated === 0) {
        throw new Error("accept_current_source: no changed source to accept (file may be missing)");
      }
      // 人已核对新内容：刷新 sha、清除 stale、记录一次人工确认。
      updateNode(
        nodeId,
        {
          raw_sources: refreshed.sources,
          stale_since: null,
          verified_by: "user",
          verified_at: nowIso()
        },
        { session: "source_review" },
        db
      );
      return markProposal(db, proposal, "applied");
    }
    if (action === "dismiss_source_review") {
      return markProposal(db, proposal, "rejected");
    }
    throw new Error(
      `review_source supports mark_stale / accept_current_source / dismiss_source_review; got ${action}`
    );
  }

  if (action === "keep_independent") {
    const left = String(proposal.payload.source_id ?? proposal.payload.new_id ?? "");
    const right = String(proposal.payload.target_id ?? proposal.payload.existing_id ?? "");
    if (left && right) recordDistinctPair(db, left, right, { reason: "kept independent by human" });
    return markProposal(db, proposal, "rejected");
  }

  if (action === "alias_absorb") {
    const targetId = String(proposal.payload.target_id ?? proposal.payload.existing_id ?? "");
    const alias = String(proposal.payload.alias ?? proposal.payload.new_name ?? "");
    if (!targetId || !alias) throw new Error("alias_absorb requires target_id/existing_id and alias/new_name");
    const node = readOkfNode(targetId);
    if (!node.metadata.aliases.includes(alias)) {
      node.metadata.aliases.push(alias);
      node.metadata.updated_at = nowIso();
      writeOkfNode(node);
      commitIndexChange(`feat(index): alias absorb ${alias} into ${targetId}`);
    }
    return markProposal(db, proposal, "applied");
  }

  if (action === "approve_merge") {
    const sourceId = String(proposal.payload.source_id ?? proposal.payload.new_id ?? "");
    const targetId = String(proposal.payload.target_id ?? proposal.payload.existing_id ?? "");
    if (!sourceId || !targetId) throw new Error("approve_merge requires source_id/new_id and target_id/existing_id");
    mergeNodes(db, sourceId, targetId, "approved by human review");
    return markProposal(db, proposal, "applied");
  }

  if (proposal.type === "suggest_anchor") {
    if (action === "approve_anchor") {
      const nodeIds = Array.isArray(proposal.payload.node_ids)
        ? proposal.payload.node_ids.map(String).filter(Boolean)
        : [];
      const suggestedName = String(proposal.payload.suggested_anchor_name ?? "").trim();
      if (nodeIds.length === 0) throw new Error("approve_anchor requires node_ids");
      if (!suggestedName) throw new Error("approve_anchor requires suggested_anchor_name");
      const reason = String(
        proposal.payload.reason ?? `共现 ${String(proposal.payload.cooccurrence_count ?? "?")} 次`
      );
      createAnchor({ name: suggestedName, reason, child_node_ids: nodeIds }, { session: "anchor_review" }, db);
      return markProposal(db, proposal, "applied");
    }
    if (action === "dismiss_anchor") {
      return markProposal(db, proposal, "rejected");
    }
    throw new Error(`suggest_anchor supports approve_anchor / dismiss_anchor; got ${action}`);
  }

  // Edge-review actions: accept / downgrade / delete a relation (PRD §3.6.3).
  // Payloads come from relation_review or decay_review proposals.
  if (action === "accept_relation" || action === "downgrade_relation" || action === "delete_relation") {
    const sourceId = String(proposal.payload.source ?? proposal.payload.source_id ?? "");
    const targetId = String(proposal.payload.target ?? proposal.payload.target_id ?? "");
    const relationType = String(proposal.payload.relation_type ?? proposal.payload.relation ?? "");
    if (!sourceId || !targetId || !relationType) {
      throw new Error(`${action} requires source/target/relation_type in the proposal payload`);
    }
    if (action === "delete_relation") {
      removeRelation(sourceId, targetId, relationType, db);
    } else if (action === "downgrade_relation") {
      const factor = Number(proposal.payload.factor ?? 0.5);
      downgradeRelation(sourceId, targetId, relationType, Number.isFinite(factor) ? factor : 0.5, db);
    } else {
      confirmRelation(sourceId, targetId, relationType, Boolean(proposal.payload.reinforce), db);
    }
    return markProposal(db, proposal, "applied");
  }

  throw new Error(`Unsupported proposal action: ${action}`);
}
