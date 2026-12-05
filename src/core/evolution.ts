import fs from "node:fs";
import { commitIndexChange, ensureIndexGitRepo } from "./audit.js";
import {
  isValidConnection,
  listOkfFiles,
  nodeIdToPath,
  normalizeConnection,
  normalizeMetadata,
  readOkfNode,
  VALID_NODE_TYPES,
  writeOkfNode
} from "./okf.js";
import { detectSimilarNodes, createProposal, rejectProposalsReferencing } from "./proposals.js";
import { raiseConflictProposals } from "./conflicts.js";
import { nowIso, randomId, safeNodeIdFromName } from "./ids.js";
import { scopeSpecOf, parseScope, canonicalProjectId, type ScopeSpec } from "./scope.js";
import { withLock } from "./locking.js";
import { openDatabase, runTransaction, upsertNode, nodeExists, deleteNodeFromDb, type NexusDatabase } from "../storage/sqlite.js";
import type { OkfConnection, OkfMetadata, OkfNodeType, RawSource } from "../types/schema.js";

export type MutationSource = {
  client?: string;
  session?: string;
  reason?: string;
};

/**
 * Normalize `parent_hubs` so one project always maps to one canonical id.
 * `projects/AirPods-to-Pocket3` and `projects/airpods_to_pocket3` become the
 * same hub id, preventing duplicate project planes.
 */
function canonicalizeParentHubs(hubs?: string[]): string[] | undefined {
  if (!hubs) return undefined;
  return hubs.map((hub) => {
    if (hub.startsWith("projects/")) {
      return `projects/${canonicalProjectId(hub.slice("projects/".length))}`;
    }
    return hub;
  });
}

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
  confidence?: number;
  source_type?: string;
  verified_by?: string;
  /** Human-readable source reference (URL / doc path / config key). */
  source?: string;
  /** When the fact was observed (ISO 8601). */
  observed_at?: string;
  /** config = durable configuration; state = current state that goes stale. */
  fact_kind?: "config" | "state";
  /** 过程性记忆（type=procedure）专用。 */
  steps?: string[];
  preconditions?: string[];
  success_count?: number;
  failure_count?: number;
};

export function createNode(input: CreateNodeInput, source: MutationSource = {}, db: NexusDatabase = openDatabase()): {
  id: string;
  path: string;
  similar_proposals: number;
  conflict_proposals: number;
  superseded_edges: number;
} {
  ensureIndexGitRepo();
  assertWritableNode(input);
  if (input.parent_hubs?.length) ensurePlaneHubs(input.parent_hubs, db, source);
  const id = input.id ?? safeNodeIdFromName(input.name, input.type.replace("/", "_"));
  // 按 scope 推导出的 id（projects/<pid>/…）也要有对应锚点，否则 validate-index
  // 会报 missing parent hub，hub 列表里也会缺一块。
  const scopeHub = id.startsWith("projects/") ? id.split("/").slice(0, 2).join("/") : null;
  if (scopeHub && scopeHub !== id) ensurePlaneHubs([scopeHub], db, source);
  const filePath = nodeIdToPath(id);
  const mutationId = recordMutation(db, "create_node", id, filePath, input, source);
  try {
    const result = withLock(db, `file:${filePath}`, "okf_file", id, () => {
      const metadata = normalizeMetadata({
        type: input.type,
        id,
        name: input.name,
        aliases: input.aliases ?? [],
        parent_hubs: canonicalizeParentHubs(input.parent_hubs) ?? [],
        connections: input.connections ?? [],
        raw_sources: input.raw_sources ?? [],
        asset: input.asset,
        confidence: input.confidence,
        source_type: input.source_type,
        verified_by: input.verified_by,
        source: input.source,
        observed_at: input.observed_at,
        fact_kind: input.fact_kind,
        steps: input.steps,
        preconditions: input.preconditions,
        success_count: input.success_count,
        failure_count: input.failure_count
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
      const conflicts = raiseConflictProposals(db, {
        id,
        name: input.name,
        summary: input.summary,
        type: input.type,
        parent_hubs: input.parent_hubs ?? [],
        confidence: input.confidence,
        source_type: input.source_type,
        verified_by: input.verified_by,
        created_at: metadata.created_at
      });
      commitIndexChange(`feat(index): create ${id} from ${source.session ?? "local_session"}`, [filePath]);
      return {
        id,
        path: filePath,
        similar_proposals: similar.length,
        conflict_proposals: conflicts.proposals,
        superseded_edges: conflicts.superseded
      };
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
    confidence?: number;
    source_type?: string;
    verified_by?: string;
    verified_at?: string;
    source?: string;
    observed_at?: string;
    fact_kind?: "config" | "state";
    /** `null` clears the flag; a timestamp marks the node as needing re-verification. */
    stale_since?: string | null;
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
        parent_hubs: canonicalizeParentHubs(patch.parent_hubs) ?? node.metadata.parent_hubs,
        connections: (patch.connections ?? node.metadata.connections).map(normalizeConnection),
        raw_sources: patch.raw_sources ?? node.metadata.raw_sources,
        confidence: patch.confidence ?? node.metadata.confidence,
        source_type: patch.source_type ?? node.metadata.source_type,
        verified_by: patch.verified_by ?? node.metadata.verified_by,
        verified_at: patch.verified_at ?? node.metadata.verified_at,
        source: patch.source ?? node.metadata.source,
        observed_at: patch.observed_at ?? node.metadata.observed_at,
        fact_kind: patch.fact_kind ?? node.metadata.fact_kind,
        stale_since:
          patch.stale_since === null
            ? undefined
            : patch.stale_since ?? node.metadata.stale_since,
        updated_at: nowIso()
      });
      if (patch.summary !== undefined) {
        node.content = `# ${node.metadata.name}\n\n${requireText(patch.summary, "summary")}\n`;
      }
      writeOkfNode(node);
      runTransaction(db, () => upsertNode(db, node));
      commitIndexChange(`feat(index): update ${id} from ${source.session ?? "local_session"}`, [nodeIdToPath(id)]);
      return { id, path: filePath };
    });
    finishMutation(db, mutationId, "committed");
    return result;
  } catch (error) {
    finishMutation(db, mutationId, "failed", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export function deleteNode(
  id: string,
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { id: string; path: string; removed_edges: number; updated_referrers: number; rejected_proposals: number } {
  ensureIndexGitRepo();
  const filePath = nodeIdToPath(id);
  const mutationId = recordMutation(db, "delete_node", id, filePath, { id }, source);
  try {
    const result = withLock(db, `file:${filePath}`, "okf_file", id, () => {
      if (!nodeExists(db, id)) throw new Error(`Node does not exist: ${id}`);
      readOkfNode(id); // throws when the OKF file is missing or malformed

      // 1. Strip every reference to `id` from other nodes (connections +
      //    parent_hubs) so validate_index stays clean.
      let removedEdges = 0;
      let updatedReferrers = 0;
      const touched: string[] = [];
      for (const file of listOkfFiles()) {
        let referrer: ReturnType<typeof readOkfNode>;
        try {
          referrer = readOkfNode(file);
        } catch {
          continue; // parse errors are reported by validate_index
        }
        if (referrer.metadata.id === id) continue;
        const connections = referrer.metadata.connections.filter((connection) => connection.target !== id);
        const parentHubs = referrer.metadata.parent_hubs.filter((hub) => hub !== id);
        const changedConnections = connections.length !== referrer.metadata.connections.length;
        const changedHubs = parentHubs.length !== referrer.metadata.parent_hubs.length;
        removedEdges += referrer.metadata.connections.length - connections.length;
        removedEdges += referrer.metadata.parent_hubs.length - parentHubs.length;
        if (changedConnections || changedHubs) {
          referrer.metadata.connections = connections;
          referrer.metadata.parent_hubs = parentHubs;
          referrer.metadata.updated_at = nowIso();
          writeOkfNode(referrer);
          touched.push(referrer.metadata.id);
          updatedReferrers += 1;
        }
      }

      // 2. Delete the node's own OKF file (ENOENT means already gone).
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      // 3. SQLite: persist rewritten referrers, drop the node (edges/aliases/
      //    FTS/assets) and forget any "keep independent" pair involving it.
      runTransaction(db, () => {
        for (const referrerId of touched) {
          upsertNode(db, readOkfNode(referrerId));
        }
        deleteNodeFromDb(db, id);
        db.prepare("DELETE FROM suppressed_pairs WHERE left_node = ? OR right_node = ?").run(id, id);
      });

      // 4. Reject pending proposals that reference the deleted node so no
      //    dangling merge/relation review can be decided later.
      const rejectedProposals = rejectProposalsReferencing(db, id);

      // 删除会连带改写引用者，所以提交这些路径（文件已不存在时 git 仍会记录删除）。
      commitIndexChange(`feat(index): delete ${id} from ${source.session ?? "local_session"}`, [
        filePath,
        ...touched.map((referrerId) => nodeIdToPath(referrerId))
      ]);
      return { id, path: filePath, removed_edges: removedEdges, updated_referrers: updatedReferrers, rejected_proposals: rejectedProposals };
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
  input: {
    id?: string;
    name: string;
    /** 锚点摘要。缺省时用「项目：<name>」——它只是简介，不该成为必填门槛。 */
    reason?: string;
    child_node_ids?: string[];
    type?: "hub" | "project";
  },
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { id: string; children: string[] } {
  const name = requireText(input.name, "name");
  // name 形如 `projects/<pid>` 或 `user` 时，它本身就是锚点 id——不能再套一层
  // `hub/...` 前缀，否则会造出 `hub/projects_财经调查_3f50ee0b` 这种平行锚点。
  const normalizedName = name.trim().replace(/\s+/g, "_");
  const looksLikePlaneId = /^(?:user|projects\/[^/]+)$/i.test(normalizedName);
  const id = input.id ?? (looksLikePlaneId ? normalizedName : safeNodeIdFromName(name, input.type ?? "hub"));
  const children = input.child_node_ids ?? [];
  if (!Array.isArray(children)) throw new Error("child_node_ids must be an array of node ids");
  createNode({
    type: input.type ?? "hub",
    id,
    name,
    summary: typeof input.reason === "string" && input.reason.trim() ? input.reason : `项目：${name}`
  }, source, db);
  for (const childId of children) {
    const child = readOkfNode(childId);
    if (!child.metadata.parent_hubs.includes(id)) {
      child.metadata.parent_hubs.push(id);
      updateNode(childId, { parent_hubs: child.metadata.parent_hubs }, source, db);
    }
  }
  return { id, children };
}

export type RememberInput = {
  /** The fact to settle into the index, in natural language. Required. */
  statement: string;
  /** Node type. Defaults to "claim". */
  type?: OkfNodeType;
  /** Optional explicit node name; auto-derived from the statement when omitted. */
  name?: string;
  /** Optional explicit node id. When omitted, the id is derived from scope / parent_hubs / type. */
  id?: string;
  /** Optional scope: "user" or "project:<pid>". Takes precedence over parent_hubs for id derivation. */
  scope?: ScopeSpec;
  aliases?: string[];
  parent_hubs?: string[];
  connections?: OkfConnection[];
  raw_sources?: RawSource[];
  /** Optional note on why this is being remembered (goes into the audit record). */
  reason?: string;
  /** 0-1 node-level confidence; defaults to 0.5 for conversation memory. */
  confidence?: number;
  /** Where this memory came from; defaults to "conversation". */
  source_type?: string;
  /** Who verified this memory; defaults to "none". */
  verified_by?: string;
  /** Human-readable source reference (URL / doc path / config key). */
  source?: string;
  /** When the fact was observed (ISO 8601); defaults to now for fact_kind=state. */
  observed_at?: string;
  /** config = durable configuration; state = current state that goes stale. */
  fact_kind?: "config" | "state";
};

/** Derive a short human-readable name from the first sentence of a statement. */
export function statementToName(statement: string, maxChars = 48): string {
  const firstSentence = statement.split(/[。.!?！？\n]/)[0]?.trim() ?? statement;
  const trimmed = firstSentence.trim();
  if (!trimmed) return statement.trim().slice(0, maxChars) || "Remembered fact";
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

/**
 * Decide which ID prefix a remembered fact should use.
 *
 * Priority:
 * 1. explicit `id` (caller fully controls the node id);
 * 2. explicit `scope` (`user` / `project:<pid>`);
 * 3. a `projects/<pid>` parent hub;
 * 4. a `user/...` parent hub;
 * 5. fall back to the node type (legacy global, e.g. `claim/...`).
 */
/** 平面锚点：`user` 或 `projects/<pid>`，被引用时按需自动创建（PRD §3.4）。 */
const PLANE_HUB = /^(?:user|projects\/[a-z0-9][a-z0-9_-]*)$/i;

/** 写入前的显式校验：非法输入在 API 边界就报错，而不是落成坏数据。 */
/**
 * 必填字符串校验。
 *
 * 缺字段时不能让它一路走到 `undefined.trim()` —— 那会抛
 * "Cannot read properties of undefined (reading 'trim')"，调用方完全看不出是哪
 * 个参数缺了。这里在入口就把名字点出来。
 */
function requireText(value: unknown, field: string, hint = ""): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} is required${hint ? `（${hint}）` : ""}，got ${value === undefined ? "undefined" : JSON.stringify(value)}`);
  }
  return value;
}

function assertWritableNode(input: { type: string; name?: string; summary?: string; connections?: OkfConnection[] }): void {
  requireText(input.name, "name");
  requireText(input.summary, "summary");
  if (!VALID_NODE_TYPES.has(input.type as OkfNodeType)) {
    throw new Error(
      `Unsupported node type: ${input.type}. Allowed: ${[...VALID_NODE_TYPES].join(", ")}`
    );
  }
  for (const [index, connection] of (input.connections ?? []).entries()) {
    if (!isValidConnection(connection)) {
      throw new Error(
        `connections[${index}] requires both target and relation (got ${JSON.stringify(connection)})`
      );
    }
  }
}

/**
 * 让被引用的平面锚点（`user` / `projects/<pid>`）真实存在。
 *
 * 历史上有 9 个节点的 parent_hubs 指向根本不存在的项目 hub，导致
 * `validate-index` 一直报 missing parent hub，而这些引用本身是有意义的。
 * 创建时补一个最小 hub 节点，比删掉引用更保值。
 */
function ensurePlaneHubs(hubs: string[], db: NexusDatabase, source: MutationSource): void {
  for (const hub of hubs) {
    if (!PLANE_HUB.test(hub)) continue;
    if (nodeExists(db, hub)) continue;
    createNode(
      {
        id: hub,
        name: hub.startsWith("projects/") ? `项目：${hub.slice("projects/".length)}` : "用户级记忆",
        type: "hub",
        summary: `平面锚点（首次被引用时自动创建）：${hub}。`
      },
      source,
      db
    );
  }
}

export function rememberIdPrefix(input: Pick<RememberInput, "id" | "scope" | "parent_hubs" | "type">): string {
  if (input.id?.trim()) return input.id.trim();
  if (input.scope) {
    const parsed = parseScope(input.scope);
    return parsed.type === "user" ? "user" : `projects/${parsed.projectId}`;
  }
  const projectHub = input.parent_hubs?.find((hub) => hub.startsWith("projects/"));
  if (projectHub) {
    const pid = projectHub.slice("projects/".length);
    return `projects/${canonicalProjectId(pid)}`;
  }
  const userHub = input.parent_hubs?.find((hub) => hub.startsWith("user/"));
  if (userHub) return "user";
  return (input.type ?? "claim").replace("/", "_");
}

function normalizeFactKind(value: unknown): "config" | "state" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value !== "config" && value !== "state") {
    throw new Error(`fact_kind must be "config" or "state", got ${JSON.stringify(value)}`);
  }
  return value;
}

function normalizeSourceRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 500) throw new Error("source is too long (max 500 chars)");
  return trimmed;
}

function normalizeObservedAt(value: unknown, factKind?: "config" | "state"): string | undefined {
  if (value === undefined || value === null || value === "") {
    // 当前状态没有观察时间就失去意义：默认记为“此刻”。
    return factKind === "state" ? nowIso() : undefined;
  }
  if (typeof value !== "string") throw new Error("observed_at must be an ISO timestamp string");
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`observed_at is not a valid timestamp: ${JSON.stringify(value)}`);
  }
  return parsed.toISOString();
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
): {
  id: string;
  path: string;
  similar_proposals: number;
  conflict_proposals: number;
  superseded_edges: number;
  reused?: boolean;
} {
  const statement = input.statement.trim();
  if (!statement) throw new Error("remember requires a non-empty statement");
  const factKind = normalizeFactKind(input.fact_kind);
  const sourceRef = normalizeSourceRef(input.source);
  const observedAt = normalizeObservedAt(input.observed_at, factKind);
  if (factKind === "config" && !sourceRef && (input.raw_sources?.length ?? 0) === 0) {
    throw new Error("remember: fact_kind=config requires source or raw_sources");
  }
  const type = input.type ?? "claim";
  const name = input.name?.trim() || statementToName(statement);
  const explicitId = input.id?.trim();
  const id = explicitId ? explicitId : safeNodeIdFromName(name, rememberIdPrefix(input));
  if (nodeExists(db, id)) {
    return {
      id,
      path: nodeIdToPath(id),
      similar_proposals: 0,
      conflict_proposals: 0,
      superseded_edges: 0,
      reused: true
    };
  }
  return createNode({
    id,
    type,
    name,
    summary: statement,
    aliases: input.aliases,
    parent_hubs: input.parent_hubs,
    connections: input.connections,
    raw_sources: input.raw_sources,
    confidence: input.confidence ?? 0.5,
    source_type: input.source_type ?? "conversation",
    verified_by: input.verified_by ?? "none",
    source: sourceRef,
    observed_at: observedAt,
    fact_kind: factKind
  }, { ...source, reason: input.reason ?? source.reason }, db);
}

/**
 * 记录一次过程性记忆的使用结果（F6）。
 *
 * 成功就 +success_count，失败就 +failure_count；失败次数明显高于成功次数时，
 * 检索排序里会被降权（见 graph.ts 的质量惩罚），而不是被删除——"这条路走不通"
 * 本身也是知识。
 */
export function recordProcedureOutcome(
  id: string,
  ok: boolean,
  source: MutationSource = {},
  db: NexusDatabase = openDatabase()
): { id: string; success_count: number; failure_count: number } {
  const node = readOkfNode(id);
  if (node.metadata.type !== "procedure") {
    throw new Error(`recordProcedureOutcome requires a procedure node, got type=${node.metadata.type}`);
  }
  const filePath = nodeIdToPath(id);
  const result = withLock(db, `file:${filePath}`, "okf_file", id, () => {
    const success = (node.metadata.success_count ?? 0) + (ok ? 1 : 0);
    const failure = (node.metadata.failure_count ?? 0) + (ok ? 0 : 1);
    node.metadata.success_count = success;
    node.metadata.failure_count = failure;
    node.metadata.updated_at = nowIso();
    writeOkfNode(node);
    runTransaction(db, () => upsertNode(db, node));
    return { id, success_count: success, failure_count: failure };
  });
  commitIndexChange(`feat(index): record procedure ${id} ${ok ? "success" : "failure"}`, [filePath]);
  return result;
}
