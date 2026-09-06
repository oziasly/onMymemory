import { cjkBigrams, normalizeText } from "./ids.js";
import { scopeSql, type ScopeSpec } from "./scope.js";
import type { GraphEdge, OkfNodeType, SearchCandidate } from "../types/schema.js";
import type { NexusDatabase } from "../storage/sqlite.js";

type NodeRow = {
  id: string;
  name: string;
  type: OkfNodeType;
  confidence?: number | null;
  source_type?: string | null;
  raw_source_count?: number | null;
};

type EdgeRow = {
  source: string;
  target: string;
  relation_type: string;
  confidence: number;
  weight: number;
};

function toCandidate(row: NodeRow, score: number, reason: string): SearchCandidate {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    score,
    reason,
    confidence: row.confidence ?? undefined,
    source_type: row.source_type ?? undefined,
    raw_source_count: row.raw_source_count ?? undefined
  };
}

function uniqueCandidates(candidates: SearchCandidate[], limit: number): SearchCandidate[] {
  const byId = new Map<string, SearchCandidate>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.id);
    if (!existing || candidate.score > existing.score) {
      byId.set(candidate.id, candidate);
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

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

const NODE_QUALITY_COLUMNS = `
  , COALESCE(json_extract(n.yaml_metadata, '$.confidence'), 0.5) AS confidence
  , json_extract(n.yaml_metadata, '$.source_type') AS source_type
  , json_array_length(json_extract(n.yaml_metadata, '$.raw_sources')) AS raw_source_count
`;

/**
 * Lower retrieval scores for low-confidence, source-less memory.
 * A high-confidence, raw-backed node is not boosted beyond its base score;
 * this only prevents weak memories from crowding out stronger evidence.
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

export function searchNodes(db: NexusDatabase, query: string, limit = 10, scope?: ScopeSpec): SearchCandidate[] {
  const normalized = normalizeText(query);
  if (!normalized) return [];
  const candidates: SearchCandidate[] = [];
  // Qualify the filter column: the FTS query joins node_fts (which also has an
  // `id` column) with nodes, so a bare `id` in the scope clause is ambiguous
  // and SQLite throws "ambiguous column name: id" — silently killing scoped
  // FTS recall. Every query here aliases nodes as `n`, so filter on `n.id`.
  const scopeFilter = scopeSql(scope, "n.id");

  const exact = db.prepare(`SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS} FROM nodes n WHERE (n.id = ? OR lower(n.name) = lower(?)) AND ${scopeFilter.clause}`)
    .all(query, query, ...scopeFilter.params) as NodeRow[];
  for (const row of exact) {
    candidates.push(toCandidate(row, 1, "exact"));
  }

  const aliasRows = db.prepare(`
SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS}
FROM aliases a
JOIN nodes n ON n.id = a.node_id
WHERE a.normalized_alias = ? AND ${scopeFilter.clause}
`).all(normalized, ...scopeFilter.params) as NodeRow[];
  for (const row of aliasRows) {
    candidates.push(toCandidate(row, 0.96, "alias"));
  }

  const like = `%${query}%`;
  const likeRows = db.prepare(`SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS} FROM nodes n WHERE (n.id LIKE ? OR n.name LIKE ?) AND ${scopeFilter.clause} LIMIT ?`)
    .all(like, like, ...scopeFilter.params, limit) as NodeRow[];
  for (const row of likeRows) {
    candidates.push(toCandidate(row, 0.78, "like"));
  }

  const matchQuery = ftsQuery(query);
  if (matchQuery) {
    try {
      const ftsRows = db.prepare(`
SELECT n.id, n.name, n.type${NODE_QUALITY_COLUMNS}, bm25(node_fts) AS rank
FROM node_fts
JOIN nodes n ON n.id = node_fts.id
WHERE node_fts MATCH ? AND ${scopeFilter.clause}
ORDER BY rank
LIMIT ?
`).all(matchQuery, ...scopeFilter.params, limit) as Array<NodeRow & { rank: number }>;
      for (const row of ftsRows) {
        candidates.push(toCandidate(row, 0.7, "fts"));
      }
    } catch {
      // FTS syntax can reject punctuation-heavy queries. LIKE/exact candidates still apply.
    }
  }

  return uniqueCandidates(candidates.map(applyQualityPenalty), limit);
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

export function expandSubgraph(
  db: NexusDatabase,
  seedIds: string[],
  options: { maxNodes?: number; depth?: number } = {}
): { nodeIds: string[]; edges: GraphEdge[] } {
  const maxNodes = options.maxNodes ?? 20;
  const depth = options.depth ?? 2;
  const seen = new Set<string>();
  const queue: Array<{ id: string; depth: number }> = seedIds.map((id) => ({ id, depth: 0 }));
  const edges: GraphEdge[] = [];
  const edgeKeys = new Set<string>();

  while (queue.length > 0 && seen.size < maxNodes) {
    const current = queue.shift();
    if (!current || seen.has(current.id)) continue;
    seen.add(current.id);
    if (current.depth >= depth) continue;

    const rows = db.prepare(`
SELECT source, target, relation_type, confidence, weight
FROM edges
WHERE source = ? OR target = ?
ORDER BY
  CASE relation_type
    WHEN 'part_of' THEN 0
    WHEN 'contradict' THEN 1
    WHEN 'supersedes' THEN 2
    WHEN 'supports' THEN 3
    ELSE 4
  END,
  weight DESC,
  confidence DESC
LIMIT 20
`).all(current.id, current.id) as EdgeRow[];

    for (const row of rows) {
      const edgeKey = `${row.source}\u0000${row.target}\u0000${row.relation_type}`;
      if (edgeKeys.has(edgeKey)) continue;
      edgeKeys.add(edgeKey);
      edges.push(row);
      const next = row.source === current.id ? row.target : row.source;
      if (!seen.has(next) && seen.size + queue.length < maxNodes) {
        queue.push({ id: next, depth: current.depth + 1 });
      }
    }
  }

  return {
    nodeIds: [...seen],
    edges
  };
}
