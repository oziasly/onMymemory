/**
 * 索引修复（可测试的核心；CLI 见 src/cli/repair-index.ts）。
 *
 * 修三类历史问题（都发生在写入侧校验之前）：
 * 1. `connections` 缺 target/relation 的空边 → 移除；
 * 2. 不支持的节点类型 → 按映射表归并；
 * 3. `parent_hubs` 指向不存在的平面锚点 → 补建最小 hub（补节点比删引用保值）。
 */

import { commitIndexChange, ensureIndexGitRepo } from "./audit.js";
import { nowIso } from "./ids.js";
import {
  isValidConnection,
  listOkfFiles,
  readOkfNode,
  VALID_NODE_TYPES,
  writeOkfNode
} from "./okf.js";
import { ensureStorageDirs } from "../config.js";
import { openDatabase, runTransaction, upsertNode, type NexusDatabase } from "../storage/sqlite.js";
import type { OkfNodeType } from "../types/schema.js";

/** 旧类型 → 现行类型的归并表。新增项时请写清理由。 */
const TYPE_ALIASES: Record<string, OkfNodeType> = {
  // "correction" 是"对既有结论的纠正"，本质仍是一条断言；归并到 claim，
  // 原文里的"纠正：…"表述保留，检索语义不受影响。
  correction: "claim"
};

/** 只有平面锚点才自动补建，其余悬空引用只报告（避免凭空造出业务节点）。 */
const PLANE_HUB = /^(?:user|projects\/[a-z0-9][a-z0-9_-]*)$/i;

function hubName(id: string): string {
  if (id.startsWith("projects/")) return `项目：${id.slice("projects/".length)}`;
  return "用户级记忆";
}

export type RepairSummary = {
  apply: boolean;
  scanned: number;
  drop_connection: number;
  retype: number;
  create_hub: number;
  report_only: number;
  actions: RepairAction[];
  wrote?: number;
  commit?: unknown;
};

type RepairAction =
  | { kind: "drop_connection"; id: string; detail: string }
  | { kind: "retype"; id: string; detail: string }
  | { kind: "create_hub"; id: string; detail: string }
  | { kind: "report_only"; id: string; detail: string };



/**
 * 执行一次修复扫描。
 *
 * @param options.apply 为 false 时只返回将要执行的动作（干跑，不写盘、不提交）。
 * @param options.db 测试可注入；缺省打开真实库。
 */
export function repairIndex(options: { apply?: boolean; db?: NexusDatabase; commit?: boolean } = {}): RepairSummary {
  const apply = options.apply ?? false;
  const db = options.db ?? openDatabase();
  const shouldCommit = options.commit ?? true;
  ensureStorageDirs();
  ensureIndexGitRepo();

  const files = listOkfFiles();
  const ids = new Set<string>();
  for (const file of files) {
    try {
      ids.add(readOkfNode(file).metadata.id);
    } catch {
      // 解析失败的文件由 validate-index 报告，这里不重复处理。
    }
  }

  const actions: RepairAction[] = [];
  const dirtyNodes = new Map<string, ReturnType<typeof readOkfNode>>();

  for (const file of files) {
    let node: ReturnType<typeof readOkfNode>;
    try {
      node = readOkfNode(file);
    } catch {
      continue;
    }
    let dirty = false;

    const valid = node.metadata.connections.filter(isValidConnection);
    const dropped = node.metadata.connections.length - valid.length;
    if (dropped > 0) {
      node.metadata.connections = valid;
      dirty = true;
      actions.push({
        kind: "drop_connection",
        id: node.metadata.id,
        detail: `移除 ${dropped} 条缺 target/relation 的空边`
      });
    }

    const alias = TYPE_ALIASES[node.metadata.type];
    if (alias) {
      actions.push({ kind: "retype", id: node.metadata.id, detail: `${node.metadata.type} → ${alias}` });
      node.metadata.type = alias;
      dirty = true;
    } else if (!VALID_NODE_TYPES.has(node.metadata.type)) {
      actions.push({
        kind: "report_only",
        id: node.metadata.id,
        detail: `不支持的节点类型：${node.metadata.type}（无映射，需人工决定）`
      });
    }

    for (const hub of node.metadata.parent_hubs) {
      if (ids.has(hub)) continue;
      if (PLANE_HUB.test(hub)) {
        if (!actions.some((action) => action.kind === "create_hub" && action.id === hub)) {
          actions.push({ kind: "create_hub", id: hub, detail: `补建平面锚点（被 ${node.metadata.id} 引用）` });
        }
      } else {
        actions.push({
          kind: "report_only",
          id: node.metadata.id,
          detail: `悬空父锚点：${hub}（非平面锚点，不自动补建）`
        });
      }
    }

    if (dirty) {
      node.metadata.updated_at = nowIso();
      dirtyNodes.set(node.metadata.id, node);
    }
  }

  const summary: RepairSummary = {
    apply,
    scanned: files.length,
    drop_connection: actions.filter((action) => action.kind === "drop_connection").length,
    retype: actions.filter((action) => action.kind === "retype").length,
    create_hub: actions.filter((action) => action.kind === "create_hub").length,
    report_only: actions.filter((action) => action.kind === "report_only").length,
    actions
  };
  if (!apply) {
    if (!options.db) db.close();
    return summary;
  }

  const hubs = [...new Set(actions.filter((action) => action.kind === "create_hub").map((action) => action.id))];
  for (const hub of hubs) {
    if (ids.has(hub)) continue;
    const stamp = nowIso();
    const node = {
      metadata: {
        type: "hub" as OkfNodeType,
        id: hub,
        name: hubName(hub),
        aliases: [],
        parent_hubs: [],
        connections: [],
        raw_sources: [],
        confidence: 1,
        source_type: "inference" as const,
        verified_by: "none" as const,
        created_at: stamp,
        updated_at: stamp
      },
      content: `\n# ${hubName(hub)}\n\n平面锚点（修复脚本补建）：${hub}。\n`
    };
    writeOkfNode(node as never);
    runTransaction(db, () => upsertNode(db, node as never));
  }

  for (const node of dirtyNodes.values()) {
    writeOkfNode(node);
    runTransaction(db, () => upsertNode(db, node));
  }

  const changed = dirtyNodes.size + hubs.length;
  summary.wrote = changed;
  if (shouldCommit && changed > 0) {
    summary.commit = commitIndexChange("chore(index): repair malformed connections and missing anchors");
  }
  if (!options.db) db.close();
  return summary;
}
