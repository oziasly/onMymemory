import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs } from "../config.js";
import { commitIndexChange } from "./audit.js";
import { normalizeText, nowIso, randomId } from "./ids.js";
import { readOkfNode, writeOkfNode } from "./okf.js";
import { scopeSql, type ScopeSpec } from "./scope.js";
import { openDatabase, upsertProposal, type NexusDatabase } from "../storage/sqlite.js";
import type { Proposal } from "../types/schema.js";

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
  const matches: Array<{ id: string; name: string; score: number; reason: string }> = [];
  for (const row of rows) {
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
    const target = readOkfNode(targetId);
    if (!target.metadata.aliases.includes(sourceId)) target.metadata.aliases.push(sourceId);
    target.metadata.updated_at = nowIso();
    writeOkfNode(target);
    commitIndexChange(`feat(index): merge ${sourceId} into ${targetId}`);
    return markProposal(db, proposal, "applied");
  }

  throw new Error(`Unsupported proposal action: ${action}`);
}
