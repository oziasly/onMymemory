import { commitIndexChange, ensureIndexGitRepo } from "./audit.js";
import { nowIso } from "./ids.js";
import { withLock } from "./locking.js";
import { listOkfFiles, nodeIdToPath, readOkfNode, readOkfNodeCached, writeOkfNode } from "./okf.js";
import { createProposal } from "./proposals.js";
import { openDatabase, type NexusDatabase } from "../storage/sqlite.js";
import type { ActivationEvent, ActivationFeedbackResult, GraphEdge } from "../types/schema.js";

/**
 * Retrieval feedback loop (PRD §3.4.2, §3.5.4, §5.3, §7.3).
 *
 * Every context activation leaves a trace:
 * - edges that entered the context package get `last_activated_at` refreshed;
 * - edges whose both endpoints were activated together are slightly strengthened
 *   (Hebbian-style: "used together becomes stronger", capped at 1);
 * - the activation itself is recorded in `activation_events` as raw material for
 *   co-occurrence anchor suggestions and decay linting.
 *
 * OKF Markdown remains the source of truth; SQLite is updated in lockstep and
 * every write lands in the nested index Git repo.
 */

/** Weight delta applied to an edge whose both endpoints were co-activated. */
export const STRENGTHEN_DELTA = 0.05;

/** Default window (days) after which an unactivated edge is flagged for review. */
export const DEFAULT_INACTIVE_DAYS = 365;

/** Edges below this confidence are decay candidates when also inactive. */
export const DEFAULT_LOW_CONFIDENCE = 0.4;

/** Edges below this confidence with no evidence are removal candidates. */
export const DEFAULT_VERY_LOW_CONFIDENCE = 0.2;

/** Minimum co-activation count before an anchor suggestion is raised. */
export const DEFAULT_MIN_COOCCURRENCE = 5;

type FeedbackSource = {
  client?: string;
  session?: string;
};

function pairKey(left: string, right: string): string {
  return [left, right].sort().join("\u0000");
}

export function recordActivationEvent(db: NexusDatabase, event: ActivationEvent): number {
  const result = db.prepare(`
INSERT INTO activation_events (query, client, session, seed_node_ids, activated_node_ids, token_budget, estimated_tokens)
VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(
    event.query,
    event.client ?? null,
    event.session ?? null,
    JSON.stringify(event.seed_node_ids),
    JSON.stringify(event.activated_node_ids),
    event.token_budget ?? null,
    event.estimated_tokens ?? null
  );
  return Number(result.lastInsertRowid);
}

export function listActivationEvents(db: NexusDatabase, limit = 50): Array<Record<string, unknown>> {
  return db.prepare(`
SELECT id, query, client, session, seed_node_ids, activated_node_ids, token_budget, estimated_tokens, created_at
FROM activation_events
ORDER BY id DESC
LIMIT ?
`).all(limit) as Array<Record<string, unknown>>;
}

/**
 * Write retrieval feedback back to OKF + SQLite + Git.
 * Never throws: activation must not fail because feedback writeback failed.
 */
/**
 * 回写节流：召回是高频操作，而每次回写都要改 OKF 文件并做一次 Git commit。
 * 在 169 节点的库上实测，`activate_context` 的 42.6ms 里有约 41.7ms 花在这条
 * 回写链路上（检索 0.84ms、图扩展 0.01ms），也就是说"记住这次激活"比"激活"
 * 贵了 50 倍。usage 信号本质上是遥测：SQLite 里的 last_activated_at 每次照写，
 * 但 OKF + Git 的回写按时间窗合并（默认 60 秒一次，`NEXUS_FEEDBACK_WRITEBACK_MS=0`
 * 可关掉节流恢复逐次回写）。
 */
let writebackIntervalMs = Number(process.env.NEXUS_FEEDBACK_WRITEBACK_MS ?? 60_000);
let lastWritebackAt = 0;

/** 测试用：重置节流计时。 */
export function resetFeedbackWritebackClock(): void {
  lastWritebackAt = 0;
}

/** 测试用：调整节流窗口（0 = 每次回写，Infinity = 从不回写）。 */
export function setFeedbackWritebackInterval(ms: number): void {
  writebackIntervalMs = ms;
}

export function applyActivationFeedback(
  db: NexusDatabase,
  query: string,
  seedNodeIds: string[],
  activatedNodeIds: string[],
  edges: GraphEdge[],
  source: FeedbackSource = {},
  tokenBudget?: number,
  estimatedTokens?: number
): ActivationFeedbackResult {
  try {
    ensureIndexGitRepo();
    if (activatedNodeIds.length === 0 || edges.length === 0) {
      const eventId = recordActivationEvent(db, {
        query,
        client: source.client,
        session: source.session,
        seed_node_ids: seedNodeIds,
        activated_node_ids: activatedNodeIds,
        token_budget: tokenBudget,
        estimated_tokens: estimatedTokens
      });
      return { applied: true, edges_updated: 0, edges_strengthened: 0, event_id: eventId };
    }

    const now = nowIso();
    const activated = new Set(activatedNodeIds);
    const touchedSources = new Set<string>();
    let edgesUpdated = 0;
    let edgesStrengthened = 0;

    // 1. SQLite fast path: refresh last_activated_at and strengthen co-activated edges.
    const updateEdge = db.prepare(`
UPDATE edges
SET last_activated_at = ?, weight = ?, updated_at = ?
WHERE source = ? AND target = ? AND relation_type = ?
`);
    for (const edge of edges) {
      const strengthened = activated.has(edge.source) && activated.has(edge.target);
      const newWeight = strengthened ? Math.min(1, edge.weight + STRENGTHEN_DELTA) : edge.weight;
      updateEdge.run(now, newWeight, now, edge.source, edge.target, edge.relation_type);
      edgesUpdated += 1;
      if (strengthened && newWeight > edge.weight) edgesStrengthened += 1;
      touchedSources.add(edge.source);
    }

    // 2. 节流窗口内只做 SQLite 更新（last_activated_at 已在上面的 UPDATE 里写掉），
    //    不碰 OKF、不产生 commit；权重增量也留到下一次回写时一起算，
    //    避免 SQLite 与 OKF 的 weight 长期漂移。
    const writebackDue = writebackIntervalMs <= 0 || Date.now() - lastWritebackAt >= writebackIntervalMs;
    if (!writebackDue) {
      const eventId = recordActivationEvent(db, {
        query,
        client: source.client,
        session: source.session,
        seed_node_ids: seedNodeIds,
        activated_node_ids: activatedNodeIds,
        token_budget: tokenBudget,
        estimated_tokens: estimatedTokens
      });
      return { applied: true, edges_updated: 0, edges_strengthened: 0, event_id: eventId, writeback: false };
    }
    lastWritebackAt = Date.now();

    // 3. OKF source of truth: rewrite only the nodes whose state actually moved。
    //    全量回写 62 条边牵动的节点时，一次 commit 前后要写十几个文件；
    //    只写"权重增加"或"last_activated_at 超过一天"的节点，效果一样但便宜得多。
    const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
    const strengthenedTargets = new Map<string, Set<string>>();
    for (const edge of edges) {
      if (!activated.has(edge.source) || !activated.has(edge.target)) continue;
      if (!strengthenedTargets.has(edge.source)) strengthenedTargets.set(edge.source, new Set());
      strengthenedTargets.get(edge.source)!.add(edge.target);
    }

    // 只回写"权重真的变了"或"last_activated_at 超过一天"的节点：全量回写时一次
    // commit 前后要写十几个文件，而 usage 信号的价值并不需要那个频率。
    const touched = [...touchedSources].filter((nodeId) => {
      if ((strengthenedTargets.get(nodeId)?.size ?? 0) > 0) return true;
      try {
        const okf = readOkfNodeCached(nodeId);
        return okf.metadata.connections.some((connection) => {
          if (!connection.last_activated_at) return true;
          const at = Date.parse(connection.last_activated_at);
          return Number.isNaN(at) || at < staleBefore;
        });
      } catch {
        return false;
      }
    });
    for (const nodeId of touched) {
      const filePath = nodeIdToPath(nodeId);
      withLock(db, `file:${filePath}`, "okf_file", nodeId, () => {
        const node = readOkfNode(nodeId);
        const targetSet = strengthenedTargets.get(nodeId) ?? new Set<string>();
        let changed = false;
        node.metadata.connections = node.metadata.connections.map((connection) => {
          const strengthened = activated.has(nodeId) && targetSet.has(connection.target);
          const nextWeight = strengthened
            ? Math.min(1, (connection.weight ?? 1) + STRENGTHEN_DELTA)
            : connection.weight ?? 1;
          const nextActivatedAt = activated.has(nodeId) ? now : connection.last_activated_at ?? null;
          if (connection.last_activated_at === nextActivatedAt && (connection.weight ?? 1) === nextWeight) {
            return connection;
          }
          changed = true;
          return { ...connection, last_activated_at: nextActivatedAt, weight: nextWeight, updated_at: now };
        });
        if (changed) {
          node.metadata.updated_at = now;
          writeOkfNode(node);
        }
      });
    }

    // 3. One Git commit covering the whole writeback.
    const commit = commitIndexChange(`feat(index): activation feedback for "${query.slice(0, 60)}"`);

    // 4. Record the activation event for co-occurrence mining.
    const eventId = recordActivationEvent(db, {
      query,
      client: source.client,
      session: source.session,
      seed_node_ids: seedNodeIds,
      activated_node_ids: activatedNodeIds,
      token_budget: tokenBudget,
      estimated_tokens: estimatedTokens
    });

    return { applied: true, edges_updated: edgesUpdated, edges_strengthened: edgesStrengthened, event_id: eventId, commit };
  } catch (error) {
    return {
      applied: false,
      edges_updated: 0,
      edges_strengthened: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

type DecayOptions = {
  inactiveDays?: number;
  lowConfidence?: number;
  veryLowConfidence?: number;
};

export type DecayCandidate = {
  source: string;
  target: string;
  relation_type: string;
  confidence: number;
  weight: number;
  last_activated_at: string | null;
  evidence_count: number;
  suggestion: "review" | "remove";
  reason: string;
};

/**
 * Find low-confidence, long-inactive, or evidence-less edges (PRD §7.2/§7.3).
 * `contradict` edges are never auto-decayed. Returns candidates without writing.
 */
export function detectDecayCandidates(db: NexusDatabase, options: DecayOptions = {}): DecayCandidate[] {
  const inactiveDays = options.inactiveDays ?? DEFAULT_INACTIVE_DAYS;
  const lowConfidence = options.lowConfidence ?? DEFAULT_LOW_CONFIDENCE;
  const veryLowConfidence = options.veryLowConfidence ?? DEFAULT_VERY_LOW_CONFIDENCE;
  const cutoff = new Date(Date.now() - inactiveDays * 24 * 60 * 60 * 1000).toISOString();

  const rows = db.prepare(`
SELECT source, target, relation_type, confidence, weight, last_activated_at, evidence_json
FROM edges
`).all() as Array<{
    source: string;
    target: string;
    relation_type: string;
    confidence: number;
    weight: number;
    last_activated_at: string | null;
    evidence_json: string | null;
  }>;

  const candidates: DecayCandidate[] = [];
  for (const row of rows) {
    if (row.relation_type === "contradict") continue;
    const evidenceCount = row.evidence_json ? (JSON.parse(row.evidence_json) as unknown[]).length : 0;
    const inactive = row.last_activated_at === null || row.last_activated_at < cutoff;

    if (row.confidence < veryLowConfidence && evidenceCount === 0) {
      candidates.push({
        ...row,
        evidence_count: evidenceCount,
        suggestion: "remove",
        reason: `confidence ${row.confidence.toFixed(2)} < ${veryLowConfidence} with no evidence`
      });
    } else if (row.confidence < lowConfidence && inactive) {
      candidates.push({
        ...row,
        evidence_count: evidenceCount,
        suggestion: "review",
        reason: `confidence ${row.confidence.toFixed(2)} < ${lowConfidence} and inactive since ${row.last_activated_at ?? "never"}`
      });
    }
  }
  return candidates;
}

/**
 * Raise `decay_review` proposals for decay candidates, de-duplicated against
 * existing pending proposals (PRD §7.3: lint never deletes, only proposes).
 */
export function generateDecayProposals(db: NexusDatabase, options: DecayOptions = {}): DecayCandidate[] {
  const pendingKeys = new Set<string>();
  const pending = db.prepare(`
SELECT payload_json FROM proposals WHERE type = 'decay_review' AND status = 'pending'
`).all() as Array<{ payload_json: string }>;
  for (const row of pending) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload.edge_key) pendingKeys.add(String(payload.edge_key));
  }

  const raised: DecayCandidate[] = [];
  for (const candidate of detectDecayCandidates(db, options)) {
    const edgeKey = pairKey(candidate.source, candidate.target);
    if (pendingKeys.has(edgeKey)) continue;
    pendingKeys.add(edgeKey);
    createProposal("decay_review", {
      edge_key: edgeKey,
      source: candidate.source,
      target: candidate.target,
      relation_type: candidate.relation_type,
      confidence: candidate.confidence,
      weight: candidate.weight,
      last_activated_at: candidate.last_activated_at,
      evidence_count: candidate.evidence_count,
      suggestion: candidate.suggestion,
      reason: candidate.reason
    }, db);
    raised.push(candidate);
  }
  return raised;
}

export type AnchorSuggestion = {
  node_ids: string[];
  cooccurrence_count: number;
  reason: string;
};

/**
 * Detect node pairs that are repeatedly activated together and propose a shared
 * parent anchor (PRD §3.4.2). Skips pairs that already share a hub or that
 * already have a pending `suggest_anchor` proposal.
 */
export function detectCooccurrenceAnchors(
  db: NexusDatabase,
  options: { minCooccurrence?: number } = {}
): AnchorSuggestion[] {
  const minCooccurrence = options.minCooccurrence ?? DEFAULT_MIN_COOCCURRENCE;
  const events = db.prepare("SELECT activated_node_ids FROM activation_events").all() as Array<{
    activated_node_ids: string;
  }>;

  const counts = new Map<string, { a: string; b: string; count: number }>();
  for (const event of events) {
    const ids = JSON.parse(event.activated_node_ids) as string[];
    const unique = [...new Set(ids)].sort();
    for (let i = 0; i < unique.length; i += 1) {
      for (let j = i + 1; j < unique.length; j += 1) {
        const key = pairKey(unique[i], unique[j]);
        const existing = counts.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          counts.set(key, { a: unique[i], b: unique[j], count: 1 });
        }
      }
    }
  }

  // Existing shared hubs and already-pending anchor suggestions.
  const sharedHubKeys = new Set<string>();
  for (const file of listOkfFiles()) {
    const node = readOkfNode(file);
    for (const hub of node.metadata.parent_hubs) {
      sharedHubKeys.add(pairKey(node.metadata.id, hub));
    }
  }
  const pendingAnchorKeys = new Set<string>();
  const pending = db.prepare(`
SELECT payload_json FROM proposals WHERE type = 'suggest_anchor' AND status = 'pending'
`).all() as Array<{ payload_json: string }>;
  for (const row of pending) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    const ids = (payload.node_ids as string[]) ?? [];
    if (ids.length === 2) pendingAnchorKeys.add(pairKey(ids[0], ids[1]));
  }

  const suggestions: AnchorSuggestion[] = [];
  for (const [key, value] of counts) {
    if (value.count < minCooccurrence) continue;
    if (pendingAnchorKeys.has(key)) continue;
    const hasSharedHub = Boolean(
      db.prepare(`
SELECT 1 FROM edges
WHERE relation_type = 'part_of'
  AND ((source = ? AND target = ?) OR (source = ? AND target = ?))
LIMIT 1
`).get(value.a, value.b, value.b, value.a)
    );
    if (hasSharedHub) continue;
    suggestions.push({
      node_ids: [value.a, value.b],
      cooccurrence_count: value.count,
      reason: `co-activated ${value.count} times in shared retrieval sessions`
    });
  }
  return suggestions.sort((a, b) => b.cooccurrence_count - a.cooccurrence_count);
}

/**
 * Raise `suggest_anchor` proposals for co-activated pairs (PRD §3.4.2/§6.2),
 * de-duplicated against pending proposals.
 */
export function generateAnchorProposals(
  db: NexusDatabase,
  options: { minCooccurrence?: number } = {}
): AnchorSuggestion[] {
  const suggestions = detectCooccurrenceAnchors(db, options);
  for (const suggestion of suggestions) {
    createProposal("suggest_anchor", {
      node_ids: suggestion.node_ids,
      cooccurrence_count: suggestion.cooccurrence_count,
      reason: suggestion.reason,
      suggested_anchor_name: suggestion.node_ids
        .map((id) => id.split("/").pop())
        .filter(Boolean)
        .join("_and_")
    }, db);
  }
  return suggestions;
}

// Re-export for callers that need listOkfFiles (avoids a second import site).

