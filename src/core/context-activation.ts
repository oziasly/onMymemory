import { readOkfNode } from "./okf.js";
import { expandSubgraph, getNodeRecord, searchNodes } from "./graph.js";
import { applyActivationFeedback } from "./feedback.js";
import { readRawSnippet } from "../storage/raw-store.js";
import type { ScopeSpec } from "./scope.js";
import type { ActivatedContext, ContextNode, OkfMetadata } from "../types/schema.js";
import type { NexusDatabase } from "../storage/sqlite.js";

/**
 * 估算文本的 token 数。
 *
 * 旧实现是 `length / 4`（英文经验值），对中文会低估约 2.5 倍——实测一段混合
 * 中英文上下文系统估 900 token、实际约 1254（低估 39%），导致 `tokenBudget`
 * 契约失效（预算 5000 实际注入约 7000）。见总纲 §3.2。
 *
 * 现按字符类别分别估算：CJK/假名/谚文约 1.6 字符/token，其余约 4 字符/token，
 * 再乘 1.1 安全系数（tokenizer 未知，宁可略保守）。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const rest = text.length - cjk;
  return Math.ceil((cjk / 1.6 + rest / 4) * 1.1);
}

/**
 * 冲突/取代关系是否应体现在打分上。
 *
 * 旧实现用 `content.includes("contradict")` 判断——正文里只要出现这个词就给
 * 节点加分（哪怕是在讨论别人的实现）。改为按**边类型**判定（见总纲 §3.8）。
 */
function hasConflictEdge(db: NexusDatabase, nodeId: string): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1 AS hit FROM edges
         WHERE (source = ? OR target = ?) AND relation_type IN ('contradict', 'supersedes')
         LIMIT 1`
      )
      .get(nodeId, nodeId) as { hit: number } | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

function nodeScore(db: NexusDatabase, seedIds: Set<string>, nodeId: string): number {
  let score = seedIds.has(nodeId) ? 1 : 0.5;
  // 只有"确实通过 contradict / supersedes 边相连"的图扩展节点才加一点权重，
  // 不再看正文里有没有出现 "contradict" 这个词。
  if (hasConflictEdge(db, nodeId)) score += 0.1;
  return score;
}

function resolveProvenance(metadata: OkfMetadata): {
  confidence: number;
  source_type: string;
  verified_by: string;
  raw_source_count: number;
  evidence_count: number;
} {
  const rawSourceCount = metadata.raw_sources.length;
  const confidence = metadata.confidence ?? (rawSourceCount > 0 ? 0.8 : 0.5);
  const sourceType = metadata.source_type ?? (rawSourceCount > 0 ? "raw" : "conversation");
  const verifiedBy = metadata.verified_by ?? "none";
  const evidenceCount = metadata.connections.reduce((sum, connection) => sum + (connection.evidence?.length ?? 0), 0);
  return {
    confidence,
    source_type: sourceType,
    verified_by: verifiedBy,
    raw_source_count: rawSourceCount,
    evidence_count: evidenceCount
  };
}

export function activateContext(
  db: NexusDatabase,
  query: string,
  tokenBudget = 5000,
  source: { client?: string; session?: string } = {},
  scope?: ScopeSpec
): ActivatedContext {
  const candidates = searchNodes(db, query, 8, scope);
  const seedIds = candidates.map((candidate) => candidate.id);
  const seedSet = new Set(seedIds);
  const subgraph = expandSubgraph(db, seedIds, { maxNodes: 24, depth: 2 });
  const nodes: ContextNode[] = [];

  for (const id of subgraph.nodeIds) {
    // Expansion may cross planes through edges (a project node connecting to a
    // user node). Keep nodes that are in scope or reachable as graph context.
    const record = getNodeRecord(db, id);
    if (!record) continue;
    try {
      const okf = readOkfNode(id);
      const rawSnippets = okf.metadata.raw_sources
        .map((source) => readRawSnippet(source.path, 1200))
        .filter(Boolean)
        .map((snippet, index) => `Raw excerpt ${index + 1}:\n${snippet}`)
        .join("\n\n");
      const content = `${okf.content.trim()}\n${rawSnippets ? `\n${rawSnippets}` : ""}`.trim();
      const candidate = candidates.find((item) => item.id === id);
      const provenance = resolveProvenance(okf.metadata);
      nodes.push({
        id,
        name: record.name,
        type: record.type,
        content,
        score: candidate?.score ?? nodeScore(db, seedSet, id),
        reason: candidate?.reason ?? "graph",
        confidence: provenance.confidence,
        source_type: provenance.source_type,
        verified_by: provenance.verified_by,
        verified_at: okf.metadata.verified_at,
        raw_source_count: provenance.raw_source_count,
        evidence_count: provenance.evidence_count
      });
    } catch {
      // OKF can disappear between query and read; rebuild/validate will report it.
    }
  }

  const ranked = nodes.sort((a, b) => b.score - a.score);
  const selected: ContextNode[] = [];
  let context = `# NexusMemory Activated Context\n\nQuery: ${query}\n`;
  let estimated = estimateTokens(context);

  for (const node of ranked) {
    const provenanceLine = `Source type: ${node.source_type ?? "unknown"}\nConfidence: ${node.confidence?.toFixed(2) ?? "unknown"}\nVerified by: ${node.verified_by ?? "none"}\nRaw sources: ${node.raw_source_count ?? 0}\nEvidence edges: ${node.evidence_count ?? 0}`;
    const section = `\n\n## ${node.name} (${node.id})\nType: ${node.type}\nReason: ${node.reason}\n${provenanceLine}\n\n${node.content}\n`;
    const sectionTokens = estimateTokens(section);
    if (estimated + sectionTokens > tokenBudget && selected.length > 0) continue;
    selected.push(node);
    context += section;
    estimated += sectionTokens;
    if (estimated >= tokenBudget) break;
  }

  const feedback = applyActivationFeedback(
    db,
    query,
    seedIds,
    selected.map((node) => node.id),
    subgraph.edges,
    source,
    tokenBudget,
    estimated
  );

  return {
    query,
    token_budget: tokenBudget,
    estimated_tokens: estimated,
    candidates,
    nodes: selected,
    edges: subgraph.edges,
    context,
    pruned_nodes: Math.max(0, ranked.length - selected.length),
    feedback
  };
}
