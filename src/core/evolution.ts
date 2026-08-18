import { commitIndexChange, ensureIndexGitRepo } from "./audit.js";
import { nodeIdToPath, normalizeConnection, normalizeMetadata, readOkfNode, writeOkfNode } from "./okf.js";
import { detectSimilarNodes, createProposal } from "./proposals.js";
import { nowIso, randomId, safeNodeIdFromName } from "./ids.js";
import { scopeSpecOf } from "./scope.js";
import { withLock } from "./locking.js";
import { openDatabase, runTransaction, upsertNode, nodeExists, type NexusDatabase } from "../storage/sqlite.js";
import type { OkfConnection, OkfMetadata, OkfNodeType, RawSource } from "../types/schema.js";

export type MutationSource = {
  client?: string;
  session?: string;
  reason?: string;
};

function recordMutation(
  db: NexusDatabase,
  operation: string,
  targetNodeId: string | null,
  targetPath: string | null,
  payload: unknown,
  source: MutationSource
): string {
  const mutationId = randomId("mutation");
  db.prepare(`
INSERT INTO mutation_queue (
  mutation_id, target_node_id, target_path, operation, payload_json, source_client, source_session, status
) VALUES (?, ?, ?, ?, ?, ?, ?, 'running')
`).run(
    mutationId,
    targetNodeId,
    targetPath,
    operation,
    JSON.stringify(payload),
    source.client ?? "unknown",
    source.session ?? "unknown"
  );
  return mutationId;
}

function finishMutation(db: NexusDatabase, mutationId: string, status: "committed" | "failed", error?: string): void {
  db.prepare(`
UPDATE mutation_queue
SET status = ?, finished_at = CURRENT_TIMESTAMP, error_message = ?
WHERE mutation_id = ?
`).run(status, error ?? null, mutationId);
}

export type CreateNodeInput = {
  type: OkfNodeType;
  id?: string;
  name: string;
  summary: string;
  aliases?: string[];
  parent_hubs?: string[];
  connections?: OkfConnection[];
  raw_sources?: RawSource[];
  asset?: OkfMetadata["asset"];
};

export function createNode(input: CreateNodeInput, source: MutationSource = {}, db: NexusDatabase = openDatabase()): {
  id: string;
  path: string;
  similar_proposals: number;
} {
  ensureIndexGitRepo();
  const id = input.id ?? safeNodeIdFromName(input.name, input.type.replace("/", "_"));
  const filePath = nodeIdToPath(id);
  const mutationId = recordMutation(db, "create_node", id, filePath, input, source);
  try {
    const result = withLock(db, `file:${filePath}`, "okf_file", id, () => {
      const metadata = normalizeMetadata({
        type: input.type,
        id,
        name: input.name,
        aliases: input.aliases ?? [],
        parent_hubs: input.parent_hubs ?? [],
        connections: input.connections ?? [],
        raw_sources: input.raw_sources ?? [],
        asset: input.asset
      });
      const node = { metadata, content: `# ${input.name}\n\n${input.summary.trim()}\n` };
      const similar = detectSimilarNodes(db, { id, name: input.name, aliases: input.aliases }, 0.85, scopeSpecOf(id));
      writeOkfNode(node);
      runTransaction(db, () => upsertNode(db, node));
      for (const match of similar) {
        createProposal("merge_nodes", {
          source_id: id,
          target_id: match.id,
          new_name: input.name,
          existing_name: match.name,
          score: match.score,
          reason: match.reason
        }, db);
      }
      commitIndexChange(`feat(index): create ${id} from ${source.session ?? "local_session"}`);
      return { id, path: filePath, similar_proposals: similar.length };
    });
    finishMutation(db, mutationId, "committed");
    return result;
  } catch (error) {
    finishMutation(db, mutationId, "failed", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export function updateNode(
  id: string,
  patch: {
    name?: string;
    summary?: string;
    aliases?: string[];
    parent_hubs?: string[];
    connections?: OkfConnection[];
    raw_sources?: RawSource[];
  },
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { id: string; path: string } {
  ensureIndexGitRepo();
  const filePath = nodeIdToPath(id);
  const mutationId = recordMutation(db, "update_node", id, filePath, patch, source);
  try {
    const result = withLock(db, `file:${filePath}`, "okf_file", id, () => {
      const node = readOkfNode(id);
      node.metadata = normalizeMetadata({
        ...node.metadata,
        name: patch.name ?? node.metadata.name,
        aliases: patch.aliases ?? node.metadata.aliases,
        parent_hubs: patch.parent_hubs ?? node.metadata.parent_hubs,
        connections: (patch.connections ?? node.metadata.connections).map(normalizeConnection),
        raw_sources: patch.raw_sources ?? node.metadata.raw_sources,
        updated_at: nowIso()
      });
      if (patch.summary !== undefined) {
        node.content = `# ${node.metadata.name}\n\n${patch.summary.trim()}\n`;
      }
      writeOkfNode(node);
      runTransaction(db, () => upsertNode(db, node));
      commitIndexChange(`feat(index): update ${id} from ${source.session ?? "local_session"}`);
      return { id, path: filePath };
    });
    finishMutation(db, mutationId, "committed");
    return result;
  } catch (error) {
    finishMutation(db, mutationId, "failed", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export function addRelation(
  sourceId: string,
  targetId: string,
  relationType: string,
  metadata: Partial<OkfConnection> = {},
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { source: string; target: string; relation_type: string } {
  if (!nodeExists(db, sourceId)) throw new Error(`Source node does not exist: ${sourceId}`);
  if (!nodeExists(db, targetId)) throw new Error(`Target node does not exist: ${targetId}`);
  const node = readOkfNode(sourceId);
  const next = normalizeConnection({ ...metadata, target: targetId, relation: relationType });
  const remaining = node.metadata.connections.filter(
    (connection) => !(connection.target === targetId && connection.relation === relationType)
  );
  updateNode(sourceId, { connections: [...remaining, next] }, source, db);
  return { source: sourceId, target: targetId, relation_type: relationType };
}

export function createAnchor(
  input: { id?: string; name: string; reason: string; child_node_ids: string[]; type?: "hub" | "project" },
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { id: string; children: string[] } {
  const id = input.id ?? safeNodeIdFromName(input.name, input.type ?? "hub");
  createNode({
    type: input.type ?? "hub",
    id,
    name: input.name,
    summary: input.reason
  }, source, db);
  for (const childId of input.child_node_ids) {
    const child = readOkfNode(childId);
    if (!child.metadata.parent_hubs.includes(id)) {
      child.metadata.parent_hubs.push(id);
      updateNode(childId, { parent_hubs: child.metadata.parent_hubs }, source, db);
    }
  }
  return { id, children: input.child_node_ids };
}

export type RememberInput = {
  /** The fact to settle into the index, in natural language. Required. */
  statement: string;
  /** Node type. Defaults to "claim". */
  type?: OkfNodeType;
  /** Optional explicit node name; auto-derived from the statement when omitted. */
  name?: string;
  aliases?: string[];
  parent_hubs?: string[];
  connections?: OkfConnection[];
  raw_sources?: RawSource[];
  /** Optional note on why this is being remembered (goes into the audit record). */
  reason?: string;
};

/** Derive a short human-readable name from the first sentence of a statement. */
export function statementToName(statement: string, maxChars = 48): string {
  const firstSentence = statement.split(/[。.!?！？\n]/)[0]?.trim() ?? statement;
  const trimmed = firstSentence.trim();
  if (!trimmed) return statement.trim().slice(0, maxChars) || "Remembered fact";
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

/**
 * Dialogue-driven memory entry point (PRD §3.3): settle a fact from
 * conversation into the index as an OKF node. A thin, conversation-friendly
 * wrapper over the full write pipeline — mutation queue, file lock, similarity
 * detection (merge proposals), SQLite sync, and one Git commit.
 *
 * Idempotent: remembering the exact same fact twice (same auto-derived id)
 * reuses the existing node instead of overwriting it.
 */
export function remember(
  input: RememberInput,
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { id: string; path: string; similar_proposals: number; reused?: boolean } {
  const statement = input.statement.trim();
  if (!statement) throw new Error("remember requires a non-empty statement");
  const type = input.type ?? "claim";
  const name = input.name?.trim() || statementToName(statement);
  const id = safeNodeIdFromName(name, type.replace("/", "_"));
  if (nodeExists(db, id)) {
    return { id, path: nodeIdToPath(id), similar_proposals: 0, reused: true };
  }
  return createNode({
    type,
    name,
    summary: statement,
    aliases: input.aliases,
    parent_hubs: input.parent_hubs,
    connections: input.connections,
    raw_sources: input.raw_sources
  }, { ...source, reason: input.reason ?? source.reason }, db);
}
