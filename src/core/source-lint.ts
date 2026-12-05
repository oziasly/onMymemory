import { createProposal, listProposals } from "./proposals.js";
import { listSourceIssues } from "./freshness.js";
import type { NexusDatabase } from "../storage/sqlite.js";

/**
 * 来源复核提议（记忆卫生，P1）。
 *
 * 读取路径只提示、不写库；这里把"源文件已变/已丢失"变成一条**待人类裁决的
 * 提议**。人可以选择 `mark_stale`（保留内容，标记待复核）或
 * `dismiss_source_review`（认为变化不影响结论）。
 *
 * 与 decay 的区别：decay 处理"没人用/置信度低"，source review 处理
 * "证据本身变了"。两者都只提议，不自动改库。
 */

export type SourceReviewOptions = {
  /** 最多生成多少条提议，默认 20。 */
  limit?: number;
};

export type SourceReviewResult = {
  issues: number;
  created: number;
  skipped: number;
  proposals: Array<{ id: string; node_id: string; status: string; paths: string[] }>;
};

export function raiseSourceReviewProposals(
  db: NexusDatabase,
  options: SourceReviewOptions = {}
): SourceReviewResult {
  const limit = options.limit ?? 20;
  const issues = listSourceIssues(db);

  // 同一节点已有 pending 的 review_source 时跳过，避免重复刷屏；
  // 已标 stale 的节点也不再重复提；人明确 dismiss 过的 (节点, 状态) 同样跳过。
  const allProposals = listProposals(undefined, db);
  const pendingNodeIds = new Set(
    allProposals
      .filter((proposal) => proposal.type === "review_source" && proposal.status === "pending")
      .map((proposal) => String(proposal.payload.node_id ?? ""))
      .filter(Boolean)
  );
  const dismissed = new Set(
    allProposals
      .filter((proposal) => proposal.type === "review_source" && proposal.status === "rejected")
      .map((proposal) => `${String(proposal.payload.node_id ?? "")}:${String(proposal.payload.source_status ?? "")}`)
  );
  const staleNodeIds = new Set(
    (
      db
        .prepare(
          `SELECT id FROM nodes WHERE json_extract(yaml_metadata, '$.stale_since') IS NOT NULL`
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id)
  );

  const created: SourceReviewResult["proposals"] = [];
  let skipped = 0;
  for (const issue of issues) {
    if (created.length >= limit) break;
    if (pendingNodeIds.has(issue.id)) {
      skipped += 1;
      continue;
    }
    if (staleNodeIds.has(issue.id) || dismissed.has(`${issue.id}:${issue.status}`)) {
      skipped += 1;
      continue;
    }
    const reason =
      issue.status === "changed"
        ? "源文件内容已变化（sha256 不匹配），旧结论可能不再成立"
        : "源文件已丢失，无法继续核验";
    const proposal = createProposal(
      "review_source",
      {
        node_id: issue.id,
        name: issue.name,
        source_status: issue.status,
        paths: issue.paths,
        reason,
        suggested_action: "mark_stale"
      },
      db
    );
    pendingNodeIds.add(issue.id);
    created.push({ id: proposal.id, node_id: issue.id, status: issue.status, paths: issue.paths });
  }

  return { issues: issues.length, created: created.length, skipped, proposals: created };
}
