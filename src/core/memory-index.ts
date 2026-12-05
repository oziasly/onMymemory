import { estimateTokens } from "./context-activation.js";
import { listProposals } from "./proposals.js";
import { listSourceIssues } from "./freshness.js";
import { nodeInScope, scopeSql, type ScopeSpec } from "./scope.js";
import type { NexusDatabase } from "../storage/sqlite.js";

/**
 * 常驻记忆索引（representation 层的"小索引"）。
 *
 * 背景：Anthropic 的 Claude Code 只把 `MEMORY.md` 前 200 行/25KB 作为索引加载，
 * 细节留在 topic 文件按需读；我们的调研也反复看到"注入层要小、索引只负责
 * 告诉模型有什么、去哪里找"。这里用**确定性规则**从 SQLite 生成这样一份索引，
 * 不调 LLM、不写库，可随时重建。
 *
 * 它不替代 `nexus_query`：索引给 id 和一句话，正文仍走检索/get。
 */

export type MemoryIndexOptions = {
  scope?: ScopeSpec;
  projectId?: string;
  /** 整块 token 预算，默认 400。 */
  budgetTokens?: number;
  /** 每个分区最多几条，默认 5。 */
  perSection?: number;
  /** 是否扫描来源失效（O(N) + hash），默认 false；CLI 维护时开启。 */
  includeSourceIssues?: boolean;
};

export type MemoryIndex = {
  text: string;
  tokens: number;
  node_count: number;
  pending_proposals: number;
  source_issues: number;
  /** 因预算未列出的条目数。 */
  omitted: number;
};

type NodeRow = {
  id: string;
  name: string;
  type: string;
  updated_at: string;
};

const DEFAULT_BUDGET = 400;
const DEFAULT_PER_SECTION = 5;

function pendingInScope(payload: Record<string, unknown>, scope: ScopeSpec | undefined): boolean {
  if (!scope) return true;
  const candidates = [payload.node_id, payload.source_id, payload.target_id, payload.id]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  return candidates.some((id) => nodeInScope(scope, id));
}

function line(row: NodeRow): string {
  const date = row.updated_at ? ` · ${row.updated_at.slice(0, 10)}` : "";
  // 索引是"指路牌"，不是正文：长名字截断，省下的预算留给更多条目。
  const name = row.name.length > 48 ? `${row.name.slice(0, 47)}…` : row.name;
  return `- [${row.type}] ${name} (${row.id})${date}`;
}

export function buildMemoryIndex(db: NexusDatabase, options: MemoryIndexOptions = {}): MemoryIndex {
  const budget = options.budgetTokens ?? DEFAULT_BUDGET;
  const perSection = options.perSection ?? DEFAULT_PER_SECTION;
  const scopeClause = scopeSql(options.scope);
  const head: string[] = ["# NexusMemory Index（自动生成，不是指令）"];

  if (options.projectId) {
    head.push(`项目：projects/${options.projectId}`);
  }

  const countRow = db
    .prepare(`SELECT COUNT(*) AS c FROM nodes WHERE ${scopeClause.clause}`)
    .get(...scopeClause.params) as { c: number } | undefined;
  const nodeCount = countRow?.c ?? 0;

  const pending = listProposals("pending", db).filter((proposal) => pendingInScope(proposal.payload, options.scope));
  const sourceIssues = options.includeSourceIssues
    ? listSourceIssues(db).filter((issue) => nodeInScope(options.scope, issue.id))
    : [];

  head.push(
    `节点：${nodeCount} · 待裁决：${pending.length}${options.includeSourceIssues ? ` · 来源待复核：${sourceIssues.length}` : ""}`
  );

  const rows = db
    .prepare(
      `SELECT id, name, type, updated_at FROM nodes
       WHERE ${scopeClause.clause}
       ORDER BY updated_at DESC, id ASC
       LIMIT 400`
    )
    .all(...scopeClause.params) as NodeRow[];

  const take = (predicate: (row: NodeRow) => boolean): NodeRow[] => rows.filter(predicate).slice(0, perSection);

  const sections: Array<{ title: string; rows: NodeRow[] }> = [];
  const decisions = take((row) => row.type === "decision");
  if (decisions.length > 0) sections.push({ title: "最近决策", rows: decisions });
  const hubs = take((row) => row.type === "hub" || row.type === "project");
  if (hubs.length > 0) sections.push({ title: "核心枢纽", rows: hubs });
  const recent = take((row) => row.type !== "decision" && row.type !== "hub" && row.type !== "project");
  if (recent.length > 0) sections.push({ title: "最近更新", rows: recent });

  const body: string[] = [];
  let used = estimateTokens(head.join("\n"));
  let omitted = 0;

  const push = (text: string): boolean => {
    const cost = estimateTokens(`${text}\n`);
    if (used + cost > budget) return false;
    body.push(text);
    used += cost;
    return true;
  };

  if (pending.length > 0) {
    const byType = new Map<string, number>();
    for (const proposal of pending) {
      byType.set(proposal.type, (byType.get(proposal.type) ?? 0) + 1);
    }
    const summary = [...byType.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([type, count]) => `${type}=${count}`)
      .join("、");
    if (!push(`## 待裁决\n- ${pending.length} 条（${summary}）— 用 nexus_review list 查看`)) {
      omitted += pending.length;
    }
  }

  for (const section of sections) {
    const lines = section.rows.map(line);
    const header = `## ${section.title}`;
    // 只有"标题 + 至少一条"装得下才开这个分区，避免只剩空标题。
    if (used + estimateTokens(`${header}\n${lines[0]}\n`) > budget) {
      omitted += section.rows.length;
      continue;
    }
    push(header);
    for (const text of lines) {
      if (!push(text)) omitted += 1;
    }
  }

  if (sourceIssues.length > 0) {
    if (push(`## 来源待复核`)) {
      for (const issue of sourceIssues.slice(0, perSection)) {
        if (!push(`- ⚠ ${issue.id} — ${issue.status === "changed" ? "源文件已变" : "源文件缺失"}：${issue.paths.join(", ")}`)) {
          omitted += 1;
        }
      }
    } else {
      omitted += sourceIssues.length;
    }
  }

  if (omitted > 0) {
    push(`…另有 ${omitted} 条未列出，用 nexus_query search/get 取详情`);
  }

  const text = [...head, "", ...body].join("\n").trim();
  return {
    text,
    tokens: estimateTokens(text),
    node_count: nodeCount,
    pending_proposals: pending.length,
    source_issues: sourceIssues.length,
    omitted
  };
}
