import { readOkfNode } from "./okf.js";
import { expandSubgraph, getNodeRecord, searchNodes } from "./graph.js";
import { applyActivationFeedback } from "./feedback.js";
import { readRawSnippet } from "../storage/raw-store.js";
import type { ScopeSpec } from "./scope.js";
import type { ActivatedContext, ContextNode, OkfMetadata } from "../types/schema.js";
import type { NexusDatabase } from "../storage/sqlite.js";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function nodeScore(seedIds: Set<string>, nodeId: string, content: string): number {
  let score = seedIds.has(nodeId) ? 1 : 0.5;
  if (content.includes("relation: contradict") || content.includes("contradict")) score += 0.1;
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
        score: candidate?.score ?? nodeScore(seedSet, id, content),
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
