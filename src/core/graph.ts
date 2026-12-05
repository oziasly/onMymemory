import { cjkBigrams, normalizeText } from "./ids.js";
import { scopeSql, type ScopeSpec } from "./scope.js";
import type { GraphEdge, OkfNodeType, SearchCandidate, SearchPath } from "../types/schema.js";
import type { NexusDatabase } from "../storage/sqlite.js";

type NodeRow = {
  id: string;
  name: string;
  type: OkfNodeType;
  confidence?: number | null;
  source_type?: string | null;
  raw_source_count?: number | null;
  updated_at?: string | null;
};

type EdgeRow = {
  source: string;
  target: string;
  relation_type: string;
  confidence: number;
  weight: number;
};

const NODE_QUALITY_COLUMNS = `
  , COALESCE(json_extract(n.yaml_metadata, '$.confidence'), 0.5) AS confidence
  , json_extract(n.yaml_metadata, '$.source_type') AS source_type
  , json_array_length(json_extract(n.yaml_metadata, '$.raw_sources')) AS raw_source_count
  , n.updated_at AS updated_at
`;

function ftsQuery(query: string): string {
  return normalizeText(query)
    .split(" ")
    .filter(Boolean)
    .flatMap((token) => {
      // Full-token prefix plus CJK bigrams (exact) to restore recall for
      // queries that overlap a longer CJK name only in the middle/end.
      const bigrams = cjkBigrams(token).map((b) => `"${b}"`);
      return [`${token}*`, ...bigrams];
    })
    .join(" OR ");
}

/**
 * Lower retrieval scores for low-confidence, source-less memory.
 *
 * Applied **after** fusion (and only once), so it cannot distort a single arm's
 * rank or double-penalise a node that several arms found.
 */
function applyQualityPenalty(candidate: SearchCandidate): SearchCandidate {
  const confidence = candidate.confidence ?? 0.5;
  const rawCount = candidate.raw_source_count ?? 0;
  let score = candidate.score;
  if (rawCount === 0 && confidence < 0.4) {
    score *= 0.5;
  } else if (rawCount === 0 && confidence < 0.6) {
    score *= 0.75;
  } else if (rawCount === 0) {
    score *= 0.9;
  } else if (confidence < 0.4) {
    score *= 0.85;
  }
  return { ...candidate, score };
}

/** RRF 常数：score = Σ 1 / (K + rank)。与竞品同口径，便于横向比较。 */
const RRF_K = 60;

/** 时效地板：老记忆最多损失一半排序分，不因旧而永远沉底。 */
const DECAY_FLOOR = 0.5;

export type SearchOptions = {
  /** 时间衰减半衰期（天）；0/缺省 = 关闭。 */
  decayHalfLifeDays?: number;
  /** 注入固定时钟，便于测试。 */
  now?: number;
};

function applyTimeDecay(
  candidate: SearchCandidate,
  halfLifeDays: number | undefined,
  now: number
): SearchCandidate {
  if (!(halfLifeDays && halfLifeDays > 0)) return candidate;
  const updatedAt = candidate.updated_at ? Date.parse(candidate.updated_at) : Number.NaN;
  const ageDays = Number.isFinite(updatedAt) ? Math.max(0, (now - updatedAt) / 86_400_000) : Infinity;
  const weight = Number.isFinite(ageDays)
    ? Math.max(DECAY_FLOOR, 0.5 ** (ageDays / halfLifeDays))
    : DECAY_FLOOR;
  return {
    ...candidate,
    raw_score: candidate.score,
    score: candidate.score * weight,
    decay_weight: weight
  };
}

/** 单路结果在被融合前的截断上限：防止某一路独占候选池。 */
export function perSourceCap(limit: number): number {
  return Math.max(limit * 2, 20);
}

type ArmHit = { id: string; name: string; type: OkfNodeType; row: NodeRow; rank: number; arm: SearchPath["arm"] };

/**
 * 用 RRF 融合多路结果。
 *
 * 旧实现给每一路硬编码一个常数分（exact 1.0 / alias 0.96 / like 0.78 / fts 0.7），
 * 问题有三个：分数是拍的、多路命中不会互相加强、加第 5 路必须改打分表。
 * RRF 只依赖名次，天然支持任意路数，并把"被多路同时命中"表达成分数更高。
 */
function fuseByRrf(arms: ArmHit[][], cap: number, options: SearchOptions = {}): SearchCandidate[] {
  const byId = new Map<string, { row: NodeRow; score: number; perPath: SearchPath[] }>();

  for (const arm of arms) {
    for (const hit of arm.slice(0, cap)) {
      const entry = byId.get(hit.id) ?? { row: hit.row, score: 0, perPath: [] };
      // rank 从 1 开始，与 RRF 论文/竞品实现一致。
      const contribution = 1 / (RRF_K + hit.rank + 1);
      entry.score += contribution;
      entry.perPath.push({ arm: hit.arm, rank: hit.rank, score: Number(contribution.toFixed(6)) });
      byId.set(hit.id, entry);
    }
  }

  return [...byId.entries()]
    .map(([id, entry]) => {
      const perPath = entry.perPath.sort((a, b) => a.rank - b.rank);
      const candidate: SearchCandidate = {
        id,
        name: entry.row.name,
        type: entry.row.type,
        score: entry.score,
        // reason 保留"最强证据"的可读标签：名次最靠前的那一路。
        reason: perPath[0]?.arm ?? "fts",
        per_path: perPath,
        confidence: entry.row.confidence ?? undefined,
        source_type: entry.row.source_type ?? undefined,
        raw_source_count: entry.row.raw_source_count ?? undefined,
        updated_at: entry.row.updated_at ?? undefined
      };
      const decayed = applyTimeDecay(candidate, options.decayHalfLifeDays, options.now ?? Date.now());
      return applyQualityPenalty(decayed);
    })
    .sort((a, b) => b.score - a.score);
}

export function searchNodes(
  db: NexusDatabase,
  query: string,
  limit = 10,
  scope?: ScopeSpec,
  options: SearchOptions = {}
): SearchCandidate[] {
  const normalized = normalizeText(query);
  if (!normalized) return [];
  const cap = perSourceCap(limit);
  // Qualify the filter column: the FTS query joins node_fts (which also has an
  // `id` column) with nodes, so a bare `id` in the scope clause is ambiguous
  // and SQLite throws "ambiguous column name: id" — silently killing scoped
  // FTS recall. Every query here aliases nodes as `n`, so filter on `n.id`.
  const scopeFilter = scopeSql(scope, "n.id");

  const exact = db.prepare(`SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS} FROM nodes n WHERE (n.id = ? OR lower(n.name) = lower(?)) AND ${scopeFilter.clause}`)
    .all(query, query, ...scopeFilter.params) as NodeRow[];

  const aliasRows = db.prepare(`
SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS}
FROM aliases a
JOIN nodes n ON n.id = a.node_id
WHERE a.normalized_alias = ? AND ${scopeFilter.clause}
`).all(normalized, ...scopeFilter.params) as NodeRow[];

  const like = `%${query}%`;
  const likeRows = db.prepare(`SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS} FROM nodes n WHERE (n.id LIKE ? OR n.name LIKE ?) AND ${scopeFilter.clause} LIMIT ?`)
    .all(like, like, ...scopeFilter.params, cap) as NodeRow[];

  const ftsRows: Array<NodeRow & { rank: number }> = [];
  const matchQuery = ftsQuery(query);
  if (matchQuery) {
    try {
      const rows = db.prepare(`
SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS}, bm25(node_fts) AS rank
FROM node_fts
JOIN nodes n ON n.id = node_fts.id
WHERE node_fts MATCH ? AND ${scopeFilter.clause}
ORDER BY rank
LIMIT ?
`).all(matchQuery, ...scopeFilter.params, cap) as Array<NodeRow & { rank: number }>;
      ftsRows.push(...rows);
    } catch {
      // FTS syntax can reject punctuation-heavy queries. LIKE/exact candidates still apply.
    }
  }

  const toHits = (rows: NodeRow[], arm: SearchPath["arm"]): ArmHit[] =>
    rows.map((row, index) => ({ id: row.id, name: row.name, type: row.type, row, rank: index, arm }));

  return fuseByRrf(
    [toHits(exact, "exact"), toHits(aliasRows, "alias"), toHits(likeRows, "like"), toHits(ftsRows, "fts")],
    cap,
    options
  ).slice(0, limit);
}

/** 批量取节点记录（一次 IN 查询），供召回渲染使用。 */
export function getNodeRecords(db: NexusDatabase, ids: string[]): Map<string, NodeRow> {
  const result = new Map<string, NodeRow>();
  if (ids.length === 0) return result;
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT id, name, type FROM nodes WHERE id IN (${placeholders})`)
    .all(...ids) as NodeRow[];
  for (const row of rows) result.set(row.id, row);
  return result;
}

export function getNodeRecord(db: NexusDatabase, id: string): NodeRow | undefined {
  return db.prepare("SELECT id, name, type FROM nodes WHERE id = ?").get(id) as NodeRow | undefined;
}

export function getEdgesForNodes(db: NexusDatabase, ids: string[]): GraphEdge[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  return db.prepare(`
SELECT source, target, relation_type, confidence, weight
FROM edges
WHERE source IN (${placeholders}) OR target IN (${placeholders})
`).all(...ids, ...ids) as GraphEdge[];
}

/** 关系类型的扩展优先级：结构边优先，冲突次之，其它最后。 */
const RELATION_PRIORITY = `CASE relation_type
    WHEN 'part_of' THEN 0
    WHEN 'contradict' THEN 1
    WHEN 'supersedes' THEN 2
    WHEN 'supports' THEN 3
    ELSE 4
  END`;

/** 一次取回一批节点的所有关联边，按优先级/权重排好。 */
function edgesForFrontier(db: NexusDatabase, ids: string[]): EdgeRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  return db
    .prepare(`
SELECT source, target, relation_type, confidence, weight
FROM edges
WHERE source IN (${placeholders}) OR target IN (${placeholders})
ORDER BY ${RELATION_PRIORITY}, weight DESC, confidence DESC
`)
    .all(...ids, ...ids) as EdgeRow[];
}

/**
 * 从种子节点做有界 BFS 扩展。
 *
 * 旧实现每出队一个节点就查一次边表（N+1，最多 24 次 SQL）。这里改成**按层批量**：
 * 每一层只发一条 `IN (…)` 查询，深度 2 时 SQL 次数从 ≤24 降到 ≤2。
 */
export function expandSubgraph(
  db: NexusDatabase,
  seedIds: string[],
  options: { maxNodes?: number; depth?: number } = {}
): { nodeIds: string[]; edges: GraphEdge[] } {
  const maxNodes = options.maxNodes ?? 20;
  const depth = options.depth ?? 2;

  const seen = new Set<string>();
  const edges: GraphEdge[] = [];
  const edgeKeys = new Set<string>();

  // 种子去重并截断（保持调用方给的顺序）
  let frontier: string[] = [];
  for (const id of seedIds) {
    if (seen.has(id) || frontier.length >= maxNodes) continue;
    seen.add(id);
    frontier.push(id);
  }

  for (let level = 0; level < depth && frontier.length > 0; level += 1) {
    const rows = edgesForFrontier(db, frontier);
    const nextFrontier: string[] = [];
    for (const row of rows) {
      const edgeKey = `${row.source}\u0000${row.target}\u0000${row.relation_type}`;
      if (edgeKeys.has(edgeKey)) continue;
      edgeKeys.add(edgeKey);
      edges.push(row);
      if (seen.size >= maxNodes) continue;
      for (const candidate of [row.target, row.source]) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        nextFrontier.push(candidate);
        break;
      }
    }
    frontier = nextFrontier;
  }

  // 只保留两端都在入选集合里的边：批量查询会把"frontier 邻居"的边一起带回来，
  // 若不过滤，激活反馈会去更新一堆没进上下文的边。
  const kept = edges.filter((edge) => seen.has(edge.source) && seen.has(edge.target));

  return {
    nodeIds: [...seen],
    edges: kept
  };
}
