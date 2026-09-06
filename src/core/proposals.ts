import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs } from "../config.js";
import { commitIndexChange } from "./audit.js";
import { normalizeText, nowIso, randomId } from "./ids.js";
import { listOkfFiles, nodeIdToPath, readOkfNode, writeOkfNode, normalizeConnection } from "./okf.js";
import { scopeSql, scopeOf, type ScopeSpec } from "./scope.js";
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
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) return 0.9;
  const maxLength = Math.max(left.length, right.length);
  return 1 - levenshtein(left, right) / maxLength;
}

export function detectSimilarNodes(
  db: NexusDatabase,
  candidate: { id: string; name: string; aliases?: string[] },
  threshold = 0.85,
  scope?: ScopeSpec
): Array<{ id: string; name: string; score: number; reason: string }> {
  const scopeFilter = scopeSql(scope);
  const rows = db.prepare(`SELECT id, name FROM nodes WHERE id <> ? AND ${scopeFilter.clause}`)
    .all(candidate.id, ...scopeFilter.params) as Array<{ id: string; name: string }>;
  const aliases = candidate.aliases ?? [];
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
    const score = Math.max(similarity(candidate.name, row.name), ...aliases.map((alias) => similarity(alias, row.name)), 0);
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
      return markProposal(db, proposal, "rejected");
    }
    throw new Error(`conflict_review supports keep_contradiction, supersede, dismiss_conflict; got ${action}`);
  }

  if (action === "keep_independent") {
    const left = String(proposal.payload.source_id ?? proposal.payload.new_id ?? "");
    const right = String(proposal.payload.target_id ?? proposal.payload.existing_id ?? "");
    if (left && right) recordSuppressedPair(db, left, right);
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
