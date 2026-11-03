/**
 * 观察层（F5）：把同一主体下的一簇记忆压成一条"有证据的信念"。
 *
 * 与竞品的差别（见总纲 §2.5）：
 * - **不引入 LLM 抽取**：信念文本是**摘取**（选最新、最可信的那条断言），
 *   而不是生成。零 token、可解释、可复现；
 * - **不覆盖原文**：observation 只是叠加的一层，证据记忆全部保留，用 `supports`
 *   边指回去，`proof_count` = 入边数；
 * - **仍然要人批准**：lint 只产出 `form_observation` / `refine_observation` 提议，
 *   批准后才落图。
 */

import { commitIndexChange } from "./audit.js";
import { nowIso, randomId } from "./ids.js";
import { normalizeConnection, readOkfNode, writeOkfNode } from "./okf.js";
import { runTransaction, upsertNode, type NexusDatabase } from "../storage/sqlite.js";

export type ObservationCandidate = {
  subject: string;
  /** 被选作信念文本的节点（最新、可信度最高的一条）。 */
  statementId: string;
  statement: string;
  evidenceIds: string[];
  proofCount: number;
  /** 已存在的观察节点 id（有值表示这是一次 refine，而不是首次 form）。 */
  existingObservationId?: string;
  /** 已有观察是否已被新证据追上（需要 refine）。 */
  existingStale?: boolean;
};

type EvidenceRow = {
  node_id: string;
  name: string;
  type: string;
  yaml: string;
  updated_at: string | null;
};

function parseYaml(json: string): {
  confidence?: number;
  source_type?: string;
  parent_hubs?: string[];
  stale_since?: string;
  refuted_at?: string;
} {
  try {
    return JSON.parse(json) as {
      confidence?: number;
      source_type?: string;
      parent_hubs?: string[];
      stale_since?: string;
      refuted_at?: string;
    };
  } catch {
    return {};
  }
}

/** 观察节点 id：`observations/<subject>-<hash>`，保持在根平面便于跨项目复用。 */
function observationId(subject: string, statement: string): string {
  const slug = subject.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase().slice(0, 40);
  return `observations/${slug || "subject"}-${randomId("obs").slice(-6)}`;
}

/**
 * 找出"值得固化"的主体。
 *
 * 判定只看结构，不做语义归纳：同一 `subject_key` 下至少有 `minEvidence` 条
 * 知识节点（claim/decision/concept），且这些节点尚未被任何 observation 通过
 * `supports` 边覆盖。
 */
export function findObservationCandidates(
  db: NexusDatabase,
  options: { minEvidence?: number; limit?: number } = {}
): ObservationCandidate[] {
  const minEvidence = options.minEvidence ?? 3;
  const limit = options.limit ?? 10;

  const groups = db
    .prepare(
      `SELECT f.subject_key AS subject, COUNT(DISTINCT f.node_id) AS c
       FROM facts f JOIN nodes n ON n.id = f.node_id
       WHERE f.subject_key <> '' AND n.type IN ('claim','decision','concept')
       GROUP BY f.subject_key
       HAVING c >= ?
       ORDER BY c DESC
       LIMIT ?`
    )
    .all(minEvidence, limit * 3) as Array<{ subject: string; c: number }>;

  const candidates: ObservationCandidate[] = [];
  for (const group of groups) {
    if (candidates.length >= limit) break;

    const rows = db
      .prepare(
        `SELECT DISTINCT n.id AS node_id, n.name, n.type, n.yaml_metadata AS yaml, n.updated_at
         FROM facts f JOIN nodes n ON n.id = f.node_id
         WHERE f.subject_key = ? AND n.type IN ('claim','decision','concept')`
      )
      .all(group.subject) as EvidenceRow[];
    if (rows.length < minEvidence) continue;

    // 已被观察覆盖的节点跳过，避免同一条证据被反复固化。
    const alreadyCovered = new Set(
      (
        db
          .prepare(
            `SELECT e.target AS target FROM edges e
             JOIN nodes n ON n.id = e.source
             WHERE e.relation_type = 'supports' AND n.type = 'observation'`
          )
          .all() as Array<{ target: string }>
      ).map((row) => row.target)
    );
    const fresh = rows.filter((row) => !alreadyCovered.has(row.node_id));
    if (fresh.length < minEvidence) continue;

    // 选"最新且 (confidence, raw 来源) 不差"的一条作为信念文本。
    const ranked = [...fresh].sort((a, b) => {
      const metaA = parseYaml(a.yaml);
      const metaB = parseYaml(b.yaml);
      const timeA = Date.parse(a.updated_at ?? "") || 0;
      const timeB = Date.parse(b.updated_at ?? "") || 0;
      if (timeA !== timeB) return timeB - timeA;
      return (metaB.confidence ?? 0.5) - (metaA.confidence ?? 0.5);
    });
    const chosen = ranked[0]!;

    const existing = db
      .prepare(`SELECT id, yaml_metadata AS yaml FROM nodes WHERE type = 'observation' AND id LIKE ? LIMIT 1`)
      .get(`observations/${group.subject.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase().slice(0, 40)}%`) as
      | { id: string; yaml: string }
      | undefined;
    const existingMeta = existing ? parseYaml(existing.yaml) : {};

    candidates.push({
      subject: group.subject,
      statementId: chosen.node_id,
      statement: chosen.name,
      evidenceIds: fresh.map((row) => row.node_id),
      proofCount: fresh.length,
      existingObservationId: existing?.id,
      existingStale: Boolean(existingMeta.stale_since)
    });
  }
  return candidates;
}

/**
 * 批准一条观察提议：新建或细化 observation 节点，并把它与证据用 `supports` 连起来。
 *
 * 原文一条都不删——观察是叠加层，证据链是它唯一的合法性来源。
 */
export function applyObservation(
  db: NexusDatabase,
  payload: Record<string, unknown>,
  source: { session?: string } = {}
): { id: string; created: boolean; proof_count: number } {
  const subject = String(payload.subject ?? "");
  const statement = String(payload.statement ?? "");
  const statementId = String(payload.statement_id ?? "");
  const evidenceIds = Array.isArray(payload.evidence_ids) ? payload.evidence_ids.map(String) : [];
  if (!subject || !statement) throw new Error("observation requires subject and statement");

  const existingId = payload.existing_observation_id ? String(payload.existing_observation_id) : "";
  const connections = evidenceIds.map((id) => ({ target: id, relation: "supports" as const }));

  if (existingId) {
    // refine：更新文本并补齐缺失的证据边（原文一条都不删）。
    const node = readOkfNode(existingId);
    const known = new Set(node.metadata.connections.map((connection) => `${connection.target}|${connection.relation}`));
    for (const connection of connections) {
      if (known.has(`${connection.target}|supports`)) continue;
      node.metadata.connections.push(normalizeConnection({ target: connection.target, relation: "supports" }));
    }
    node.metadata.updated_at = nowIso();
    // refine 之后这条信念重新"新鲜"；refuted 状态不因 refine 自动恢复。
    delete node.metadata.stale_since;
    node.content = `\n# ${statement}\n\n${statement}（基于 ${evidenceIds.length} 条记忆）\n`;
    writeOkfNode(node);
    runTransaction(db, () => upsertNode(db, node));
    commitIndexChange(`feat(index): refine observation ${existingId} (${evidenceIds.length} evidence)`);
    return { id: existingId, created: false, proof_count: evidenceIds.length };
  }

  const anchor = evidenceIds.length > 0 ? readOkfNode(evidenceIds[0]!).metadata.parent_hubs[0] : undefined;
  const id = observationId(subject, statement);
  const stamp = nowIso();
  const node = {
    metadata: {
      type: "observation" as const,
      id,
      name: statement,
      aliases: [],
      parent_hubs: anchor ? [anchor] : [],
      connections: connections.map((connection) => normalizeConnection({ target: connection.target, relation: "supports" })),
      raw_sources: [],
      confidence: 0.8,
      source_type: "inference" as const,
      verified_by: "none" as const,
      created_at: stamp,
      updated_at: stamp
    },
    content: `\n# ${statement}\n\n${statement}（基于 ${evidenceIds.length} 条记忆）\n`
  };
  writeOkfNode(node as never);
  runTransaction(db, () => upsertNode(db, node as never));
  commitIndexChange(`feat(index): form observation ${id} (${evidenceIds.length} evidence)`);
  return { id, created: true, proof_count: evidenceIds.length };

}

/**
 * 标记一条观察已被新证据追上（stale）。
 *
 * 不清空文本、不删证据：stale 只是"该复核了"的信号，召回时会提示。
 */
export function markObservationStale(
  db: NexusDatabase,
  observationId: string,
  reason = "new evidence arrived"
): { id: string; changed: boolean } {
  const node = readOkfNode(observationId);
  if (node.metadata.stale_since) return { id: observationId, changed: false };
  node.metadata.stale_since = nowIso();
  node.metadata.updated_at = nowIso();
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
  commitIndexChange(`feat(index): stale observation ${observationId} (${reason})`);
  return { id: observationId, changed: true };
}

/**
 * 否定一条观察（refute）：人判定这条信念不成立。
 *
 * 证据链与文本全部保留，只打 `refuted_at`——这是"曾经相信过什么"的证据，
 * 删掉才是丢知识。召回时 refuted 的观察不再参与渲染。
 */
export function refuteObservation(
  db: NexusDatabase,
  observationId: string,
  reason = "refuted by human"
): { id: string; refuted_at: string } {
  const node = readOkfNode(observationId);
  const stamp = nowIso();
  node.metadata.refuted_at = stamp;
  node.metadata.updated_at = stamp;
  node.metadata.confidence = 0;
  node.content = `${node.content.trimEnd()}\n\n> 已否定（${reason}，${stamp}）：证据保留，仅作为历史。\n`;
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
  commitIndexChange(`feat(index): refute observation ${observationId}`);
  return { id: observationId, refuted_at: stamp };
}
