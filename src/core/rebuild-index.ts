import fs from "node:fs";
import { getPaths } from "../config.js";
import { listOkfFiles, readOkfNode, validateOkfNode } from "./okf.js";
import { rebuildSuppressedPairs } from "./proposals.js";
import {
  clearIndexTables,
  openDatabase,
  replaceNodeEdges,
  runTransaction,
  upsertNode,
  type NexusDatabase
} from "../storage/sqlite.js";

export type ValidationIssue = {
  file?: string;
  node_id?: string;
  severity: "error" | "warning";
  message: string;
};

export type RebuildResult = {
  nodes: number;
  /** distinct_from edges restored into the suppression cache. */
  suppressed_pairs: number;
  issues: ValidationIssue[];
};

export function validateIndex(db: NexusDatabase = openDatabase()): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const nodeIds = new Set<string>();
  for (const file of listOkfFiles()) {
    try {
      const node = readOkfNode(file);
      nodeIds.add(node.metadata.id);
      for (const error of validateOkfNode(node)) {
        issues.push({ file, node_id: node.metadata.id, severity: "error", message: error });
      }
      for (const source of node.metadata.raw_sources) {
        const absoluteSource = source.path.startsWith("/") ? source.path : `${getPaths().root}/${source.path}`;
        if (!fs.existsSync(absoluteSource)) {
          issues.push({
            file,
            node_id: node.metadata.id,
            severity: "warning",
            message: `raw source does not exist: ${source.path}`
          });
        }
      }
    } catch (error) {
      issues.push({ file, severity: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const file of listOkfFiles()) {
    try {
      const node = readOkfNode(file);
      for (const parent of node.metadata.parent_hubs) {
        if (!nodeIds.has(parent)) {
          issues.push({ file, node_id: node.metadata.id, severity: "warning", message: `missing parent hub: ${parent}` });
        }
      }
      for (const connection of node.metadata.connections) {
        if (!nodeIds.has(connection.target)) {
          issues.push({
            file,
            node_id: node.metadata.id,
            severity: "warning",
            message: `missing connection target: ${connection.target}`
          });
        }
      }
    } catch {
      // Already reported in the parse pass.
    }
  }
  return issues;
}

export function rebuildIndex(db: NexusDatabase = openDatabase()): RebuildResult {
  const issues: ValidationIssue[] = [];
  const nodes = listOkfFiles().map((file) => {
    try {
      const node = readOkfNode(file);
      for (const error of validateOkfNode(node)) {
        issues.push({ file, node_id: node.metadata.id, severity: "error", message: error });
      }
      return node;
    } catch (error) {
      issues.push({ file, severity: "error", message: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }).filter((node) => node !== null);

  runTransaction(db, () => {
    clearIndexTables(db);
    for (const node of nodes) {
      upsertNode(db, node);
    }
    for (const node of nodes) {
      replaceNodeEdges(db, node.metadata);
    }
  });

  // Human rulings must survive a rebuild: `suppressed_pairs` is derived from the
  // `distinct_from` edges in Markdown, never the other way around.
  const restored = rebuildSuppressedPairs(db);

  return {
    nodes: nodes.length,
    suppressed_pairs: restored,
    issues: [...issues, ...validateIndex(db)]
  };
}
