import { readOkfNodeCached } from "./okf.js";
import { expandSubgraph, getNodeRecord, getNodeRecords, searchNodes } from "./graph.js";
import { applyActivationFeedback } from "./feedback.js";
import { readRawSnippetCached } from "../storage/raw-store.js";
import { checkNodeSources, formatSourceWarning } from "./freshness.js";
import type { ScopeSpec } from "./scope.js";
import type { ActivatedContext, ContextNode, GraphEdge, OkfMetadata } from "../types/schema.js";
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

/**
 * 图扩展节点的分数：按"种子的最高分"等比缩放。
 *
 * RRF 融合后的分数是 ~1/61 这个量级，而旧实现给扩展节点写死 1 / 0.5——两者混在
 * 一起排序时，扩展节点会无条件盖过所有检索命中。这里改成 `seedMax * 0.5`，
 * 保证语义仍是"命中优先、扩展其次"，且与打分口径无关。
 */
function nodeScore(db: NexusDatabase, seedIds: Set<string>, nodeId: string, seedMax: number): number {
  const base = seedMax * (seedIds.has(nodeId) ? 1 : 0.5);
  // 只有确实通过 contradict / supersedes 边相连的节点才加一点权重，
  // 不再看正文里有没有出现 "contradict" 这个词。
  return hasConflictEdge(db, nodeId) ? base * 1.15 : base;
}

/**
 * 把一个节点的冲突/取代关系渲染成上下文里的一两行。
 *
 * 之前这些边只存在于图里：`contradict` 在扩展时还被优先拉进来，但渲染只输出
 * 类型/来源/正文，模型看到两段并列文字并不知道它们互相矛盾（"能存不能讲"）。
 * 这里只处理 contradict / supersedes 两类，且目标必须在本次入选集合内，
 * 避免为了渲染再去读一堆无关节点。
 */
const RELATION_LABELS: Record<string, (other: string, otherId: string) => string> = {
  contradict: (other, otherId) => `⚠ Conflicts with ${other} (${otherId}) — 两种说法都保留，需要时以用户当前要求为准`,
  supersedes: (other, otherId) => `↑ Supersedes ${other} (${otherId}) — 本条更新`,
  distinct_from: (other, otherId) => `≠ Distinct from ${other} (${otherId}) — 人已裁定两者不是同一件事`
};

export function relationLines(
  db: NexusDatabase,
  nodeId: string,
  selected: Set<string>,
  edges: GraphEdge[]
): string[] {
  const lines: string[] = [];
  for (const edge of edges) {
    const other = edge.source === nodeId ? edge.target : edge.target === nodeId ? edge.source : null;
    if (!other || !selected.has(other)) continue;
    const record = getNodeRecord(db, other);
    if (!record) continue;
    if (edge.relation_type === "supersedes") {
      // 方向很重要：本条取代别人，还是被别人取代。
      const label =
        edge.source === nodeId
          ? RELATION_LABELS.supersedes!
          : (name: string, id: string) => `↑ Superseded by ${name} (${id}) — 本条为历史`;
      lines.push(label(record.name, other));
      continue;
    }
    const render = RELATION_LABELS[edge.relation_type];
    if (render) lines.push(render(record.name, other));
  }
  return lines;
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
  const seedMax = candidates.reduce((max, candidate) => Math.max(max, candidate.score), 0);

  // 一次取回整张子图的 id→{name,type}，避免每个节点一条 SQL。
  const records = getNodeRecords(db, subgraph.nodeIds);

  for (const id of subgraph.nodeIds) {
    // Expansion may cross planes through edges (a project node connecting to a
    // user node). Keep nodes that are in scope or reachable as graph context.
    const record = records.get(id);
    if (!record) continue;
    try {
      const okf = readOkfNodeCached(id);
      // 被否定的观察保留在库里作为历史，但不再进入上下文。
      if (okf.metadata.refuted_at) continue;
      const rawSnippets = okf.metadata.raw_sources
        .map((source) => readRawSnippetCached(source.path, 1200))
        .filter(Boolean)
        .map((snippet, index) => `Raw excerpt ${index + 1}:\n${snippet}`)
        .join("\n\n");
      const content = `${okf.content.trim()}\n${rawSnippets ? `\n${rawSnippets}` : ""}`.trim();
      const candidate = candidates.find((item) => item.id === id);
      const provenance = resolveProvenance(okf.metadata);
      const sourceSummary = checkNodeSources(okf.metadata.raw_sources);
      // 源失效不是"删除"，而是"降权 + 提示"：内容仍可能有用，但不该压过
      // 来源仍然有效的同主题记忆。
      const freshnessFactor =
        sourceSummary.status === "changed" ? 0.8 : sourceSummary.status === "missing" ? 0.7 : 1;
      nodes.push({
        id,
        name: record.name,
        type: record.type,
        content,
        score: (candidate?.score ?? nodeScore(db, seedSet, id, seedMax)) * freshnessFactor,
        reason: candidate?.reason ?? "graph",
        confidence: provenance.confidence,
        source_type: provenance.source_type,
        verified_by: provenance.verified_by,
        verified_at: okf.metadata.verified_at,
        source: okf.metadata.source,
        observed_at: okf.metadata.observed_at,
        fact_kind: okf.metadata.fact_kind,
        raw_source_count: provenance.raw_source_count,
        evidence_count: provenance.evidence_count,
        stale_since: okf.metadata.stale_since,
        source_summary: sourceSummary.status === "none" ? undefined : sourceSummary
      });
    } catch {
      // OKF can disappear between query and read; rebuild/validate will report it.
    }
  }

  const ranked = nodes.sort((a, b) => b.score - a.score);
  const selected: ContextNode[] = [];
  const selectedIds = new Set<string>();
  const header = `# NexusMemory Activated Context\n\nQuery: ${query}\n`;
  let estimated = estimateTokens(header);

  type Picked = { node: ContextNode; body: string; degraded: boolean; relations: string[] };
  const picked: Picked[] = [];
  let pruned = 0;

  const provenanceOf = (node: ContextNode): string => {
    const base = `Source type: ${node.source_type ?? "unknown"}\nConfidence: ${node.confidence?.toFixed(2) ?? "unknown"}\nVerified by: ${node.verified_by ?? "none"}\nRaw sources: ${node.raw_source_count ?? 0}\nEvidence edges: ${node.evidence_count ?? 0}`;
    const extras = [
      node.fact_kind ? `Fact kind: ${node.fact_kind}` : "",
      node.source ? `Source: ${node.source}` : "",
      node.observed_at ? `Observed at: ${node.observed_at}` : ""
    ].filter(Boolean);
    const warning = node.source_summary ? formatSourceWarning(node.source_summary) : null;
    const lines = [base, ...extras, ...(warning ? [warning] : [])];
    return lines.join("\n");
  };

  // 第一趟：决定谁能进预算。装不下正文的降级成索引行；索引行也装不下才算剪掉。
  for (const node of ranked) {
    const body = `\n\n## ${node.name} (${node.id})\nType: ${node.type}\nReason: ${node.reason}\n${provenanceOf(node)}\n\n${node.content}\n`;
    const bodyTokens = estimateTokens(body);
    if (estimated + bodyTokens <= tokenBudget) {
      picked.push({ node, body, degraded: false, relations: [] });
      selected.push(node);
      selectedIds.add(node.id);
      estimated += bodyTokens;
      continue;
    }
    const indexLine = `- [${node.type}] ${node.name} (${node.id})${node.confidence === undefined ? "" : ` · conf ${node.confidence.toFixed(2)}`}\n`;
    const indexTokens = estimateTokens(indexLine);
    if (estimated + indexTokens <= tokenBudget) {
      picked.push({ node, body: indexLine, degraded: true, relations: [] });
      estimated += indexTokens;
      continue;
    }
    pruned += 1;
  }

  // 第二趟：入选集合已确定，此时补关系行不会指向被剪掉的节点。
  for (const entry of picked) {
    if (entry.degraded) continue;
    if (entry.node.stale_since) {
      const staleLine = `⚠ Stale since ${entry.node.stale_since.slice(0, 10)} — 出现了尚未纳入的新证据，此信念待复核`;
      const staleCost = estimateTokens(`${staleLine}\n`);
      if (estimated + staleCost <= tokenBudget) {
        entry.relations.push(staleLine);
        estimated += staleCost;
      }
    }
    for (const line of relationLines(db, entry.node.id, selectedIds, subgraph.edges)) {
      const cost = estimateTokens(`${line}\n`);
      if (estimated + cost > tokenBudget) break;
      entry.relations.push(line);
      estimated += cost;
    }
  }

  let context = header;
  for (const entry of picked) {
    const relationBlock = entry.relations.length > 0 ? `${entry.relations.join("\n")}\n` : "";
    if (entry.degraded) {
      context += entry.body;
      continue;
    }
    // 关系行插在正文之前，与"元信息 → 关系 → 正文"的阅读顺序一致。
    context += entry.body.replace("\n\n", `\n${relationBlock}\n`);
  }
  const degradedCount = picked.filter((entry) => entry.degraded).length;
  if (pruned > 0) {
    const tail = `\n（另有 ${pruned} 条因预算未展开，可用 nexus_query get <id> 取全文）\n`;
    if (estimated + estimateTokens(tail) <= tokenBudget) {
      context += tail;
      estimated += estimateTokens(tail);
    }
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
    pruned_nodes: Math.max(0, ranked.length - selected.length - degradedCount),
    degraded_nodes: degradedCount,
    feedback
  };
}
