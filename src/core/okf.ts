import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { assertInside, ensureStorageDirs, getPaths, toPosixPath } from "../config.js";
import { nowIso } from "./ids.js";
import type { OkfConnection, OkfMetadata, OkfNode, OkfNodeType } from "../types/schema.js";

const FRONT_MATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export const VALID_NODE_TYPES = new Set<OkfNodeType>([
  "concept",
  "claim",
  "project",
  "hub",
  "file",
  "decision",
  "observation",
  "procedure",
  "asset/image"
]);

export function nodeIdToPath(id: string): string {
  if (!id || id.startsWith("/") || id.includes("..")) {
    throw new Error(`Invalid OKF node id: ${id}`);
  }
  const paths = ensureStorageDirs();
  const filePath = path.join(paths.indexDir, `${id}.md`);
  assertInside(filePath, paths.indexDir);
  return filePath;
}

export function pathToNodeId(filePath: string): string {
  const paths = getPaths();
  const absolute = path.resolve(filePath);
  assertInside(absolute, paths.indexDir);
  const relative = path.relative(paths.indexDir, absolute);
  if (!relative.endsWith(".md")) {
    throw new Error(`OKF file must end with .md: ${filePath}`);
  }
  return toPosixPath(relative.slice(0, -3));
}

export function normalizeConnection(connection: OkfConnection): OkfConnection {
  const timestamp = nowIso();
  return {
    target: connection.target,
    relation: connection.relation,
    created_at: connection.created_at ?? timestamp,
    updated_at: connection.updated_at ?? connection.created_at ?? timestamp,
    last_activated_at: connection.last_activated_at ?? null,
    confidence: connection.confidence ?? 1,
    weight: connection.weight ?? 1,
    evidence: connection.evidence ?? [],
    decay: connection.decay
  };
}

export function normalizeMetadata(input: Partial<OkfMetadata> & Pick<OkfMetadata, "id" | "name" | "type">): OkfMetadata {
  const timestamp = nowIso();
  return {
    type: input.type,
    id: input.id,
    name: input.name,
    aliases: input.aliases ?? [],
    parent_hubs: input.parent_hubs ?? [],
    connections: (input.connections ?? []).map(normalizeConnection),
    raw_sources: input.raw_sources ?? [],
    asset: input.asset,
    confidence: input.confidence,
    source_type: input.source_type,
    verified_by: input.verified_by,
    verified_at: input.verified_at,
    source: input.source,
    observed_at: input.observed_at,
    fact_kind: input.fact_kind,
    stale_since: input.stale_since,
    refuted_at: input.refuted_at,
    steps: input.steps,
    preconditions: input.preconditions,
    success_count: input.success_count,
    failure_count: input.failure_count,
    created_at: input.created_at ?? timestamp,
    updated_at: input.updated_at ?? timestamp
  };
}

export function parseOkfMarkdown(markdown: string, filePath?: string): OkfNode {
  const match = markdown.match(FRONT_MATTER_RE);
  if (!match) {
    throw new Error(`Missing YAML Front Matter${filePath ? ` in ${filePath}` : ""}`);
  }
  const rawMetadata = YAML.parse(match[1] ?? "") as Partial<OkfMetadata>;
  if (!rawMetadata?.id || !rawMetadata?.name || !rawMetadata?.type) {
    throw new Error(`OKF metadata requires id, name and type${filePath ? ` in ${filePath}` : ""}`);
  }
  return {
    metadata: normalizeMetadata(rawMetadata as Partial<OkfMetadata> & Pick<OkfMetadata, "id" | "name" | "type">),
    content: match[2] ?? "",
    filePath
  };
}

// ---------------------------------------------------------------------------
// 读缓存（召回热路径用）
// ---------------------------------------------------------------------------

/**
 * 召回每次会读十几个节点的文件并解析 YAML——在 169 节点的库上单次
 * `activate_context` 就要几十毫秒。这里给**只读**路径加一层按 mtime 失效的
 * LRU：写入仍走 `readOkfNode` 原函数（写前改 metadata 会污染缓存对象），
 * 而 `writeOkfNode` 会主动让对应路径失效，所以不存在读到旧内容的问题。
 */
type NodeCacheEntry = { mtimeMs: number; node: OkfNode };

const NODE_CACHE_LIMIT = 512;
const nodeCache = new Map<string, NodeCacheEntry>();

export const okfReadCache = {
  hits: 0,
  misses: 0,
  reset(): void {
    okfReadCache.hits = 0;
    okfReadCache.misses = 0;
  },
  clear(): void {
    nodeCache.clear();
  }
};

/** 按 mtime 失效的只读缓存；仅供渲染类调用方使用。 */
export function readOkfNodeCached(filePathOrId: string): OkfNode {
  const filePath = filePathOrId.endsWith(".md") ? filePathOrId : nodeIdToPath(filePathOrId);
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch {
    nodeCache.delete(filePath);
    return readOkfNode(filePath);
  }

  const cached = nodeCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) {
    okfReadCache.hits += 1;
    // LRU：命中后移到队尾
    nodeCache.delete(filePath);
    nodeCache.set(filePath, cached);
    return cached.node;
  }

  okfReadCache.misses += 1;
  const node = readOkfNode(filePath);
  nodeCache.delete(filePath);
  nodeCache.set(filePath, { mtimeMs, node });
  if (nodeCache.size > NODE_CACHE_LIMIT) {
    const oldest = nodeCache.keys().next().value;
    if (oldest !== undefined) nodeCache.delete(oldest);
  }
  return node;
}

/** 写入后显式失效（mtime 精度不足时兜底）。 */
export function invalidateOkfCache(filePathOrId: string): void {
  const filePath = filePathOrId.endsWith(".md") ? filePathOrId : nodeIdToPath(filePathOrId);
  nodeCache.delete(filePath);
}

export function readOkfNode(filePathOrId: string): OkfNode {
  const filePath = filePathOrId.endsWith(".md") ? filePathOrId : nodeIdToPath(filePathOrId);
  const markdown = fs.readFileSync(filePath, "utf8");
  const node = parseOkfMarkdown(markdown, filePath);
  return node;
}

export function serializeOkfNode(node: OkfNode): string {
  const metadata = normalizeMetadata(node.metadata);
  return `---\n${YAML.stringify(metadata)}---\n\n${node.content.trimStart()}`;
}

export function writeOkfNode(node: OkfNode): string {
  const metadata = normalizeMetadata(node.metadata);
  const filePath = nodeIdToPath(metadata.id);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, serializeOkfNode({ ...node, metadata }), "utf8");
  fs.renameSync(tempPath, filePath);
  return filePath;
}

export function listOkfFiles(): string[] {
  const paths = ensureStorageDirs();
  const files: string[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(fullPath);
      }
    }
  }
  walk(paths.indexDir);
  return files.sort();
}

export function markdownSummary(content: string, maxChars = 1200): string {
  return content
    .replace(/^---[\s\S]*?---/m, "")
    .replace(/^# .+$/gm, "")
    .trim()
    .slice(0, maxChars);
}

/**
 * 一条连接是否具备最低限度信息：目标与关系。缺任何一个都没法参与图运算，
 * 写进 Markdown 只会变成"看起来像边、实际不可用"的垃圾（实测 5 条）。
 */
export function isValidConnection(connection: { target?: unknown; relation?: unknown }): boolean {
  return typeof connection.target === "string" && connection.target.length > 0
    && typeof connection.relation === "string" && connection.relation.length > 0;
}

export function validateOkfNode(node: OkfNode): string[] {
  const errors: string[] = [];
  const { metadata } = node;
  if (!metadata.id) errors.push("id is required");
  if (!metadata.name) errors.push("name is required");
  if (!metadata.type) errors.push("type is required");
  if (!VALID_NODE_TYPES.has(metadata.type)) errors.push(`unsupported type: ${metadata.type}`);
  if (node.filePath) {
    const expected = pathToNodeId(node.filePath);
    if (expected !== metadata.id) {
      errors.push(`id must match path: expected ${expected}, got ${metadata.id}`);
    }
  }
  if (metadata.confidence !== undefined && (metadata.confidence < 0 || metadata.confidence > 1)) {
    errors.push("confidence must be between 0 and 1");
  }
  for (const [index, connection] of metadata.connections.entries()) {
    if (!connection.target) errors.push(`connections[${index}].target is required`);
    if (!connection.relation) errors.push(`connections[${index}].relation is required`);
    if ((connection.confidence ?? 1) < 0 || (connection.confidence ?? 1) > 1) {
      errors.push(`connections[${index}].confidence must be between 0 and 1`);
    }
    if ((connection.weight ?? 1) < 0 || (connection.weight ?? 1) > 1) {
      errors.push(`connections[${index}].weight must be between 0 and 1`);
    }
  }
  return errors;
}
