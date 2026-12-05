import crypto from "node:crypto";
import fs from "node:fs";
import { resolveRawPath } from "../storage/raw-store.js";
import type { RawSource } from "../types/schema.js";
import type { NexusDatabase } from "../storage/sqlite.js";

/**
 * 来源有效性检查（记忆卫生，P1）。
 *
 * 为什么不是只做 provenance 展示：OKF 节点保存了写入时的 `raw_sources[].sha256`，
 * 但源文件会变。继续把旧结论当"当前事实"注入，比不注入更危险——这一点在
 * GitHub Copilot Memory 的"使用时校验引用"里被明确产品化。这里提供确定性的
 * 本地版本：只 stat/hash，不调 LLM，不写库。
 *
 * 状态优先级：changed > missing > unverified > ok。读取层据此决定降权/提示，
 * lint 层据此生成 `review_source` 提议，由人决定是否标 stale。
 */

export type SourceStatus = "ok" | "changed" | "missing" | "unverified";

export type SourceCheck = {
  path: string;
  status: SourceStatus;
  expected_sha256?: string;
  actual_sha256?: string;
  /** 无法解析路径、文件过大等情况的说明。 */
  detail?: string;
};

export type SourceSummary = {
  status: SourceStatus | "none";
  checked: number;
  changed: string[];
  missing: string[];
  unverified: string[];
};

/** 超过这个大小的文件不做内联 hash：召回热路径不能为了校验读 400MB。 */
const MAX_INLINE_HASH_BYTES = 64 * 1024 * 1024;

type HashCacheEntry = { size: number; mtimeMs: number; sha256: string };
const HASH_CACHE_LIMIT = 512;
const hashCache = new Map<string, HashCacheEntry>();

export const sourceHashCache = {
  hits: 0,
  misses: 0,
  reset(): void {
    sourceHashCache.hits = 0;
    sourceHashCache.misses = 0;
  },
  clear(): void {
    hashCache.clear();
  }
};

function hashFileCached(absolutePath: string, size: number, mtimeMs: number): string {
  const cached = hashCache.get(absolutePath);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    sourceHashCache.hits += 1;
    // LRU：命中后移到队尾。
    hashCache.delete(absolutePath);
    hashCache.set(absolutePath, cached);
    return cached.sha256;
  }
  sourceHashCache.misses += 1;
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(absolutePath)).digest("hex");
  hashCache.delete(absolutePath);
  hashCache.set(absolutePath, { size, mtimeMs, sha256 });
  if (hashCache.size > HASH_CACHE_LIMIT) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) hashCache.delete(oldest);
  }
  return sha256;
}

export function checkSource(source: RawSource): SourceCheck {
  const expected = source.sha256?.trim() || undefined;
  let absolutePath: string;
  try {
    absolutePath = resolveRawPath(source.path);
  } catch (error) {
    return {
      path: source.path,
      status: "unverified",
      expected_sha256: expected,
      detail: `outside raw directory: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolutePath);
  } catch {
    return { path: source.path, status: "missing", expected_sha256: expected };
  }
  if (!stat.isFile()) {
    return { path: source.path, status: "missing", expected_sha256: expected, detail: "not a regular file" };
  }
  if (!expected) {
    return { path: source.path, status: "unverified", detail: "no sha256 recorded" };
  }
  if (stat.size > MAX_INLINE_HASH_BYTES) {
    return {
      path: source.path,
      status: "unverified",
      expected_sha256: expected,
      detail: `file too large to hash inline (${stat.size} bytes)`
    };
  }

  let actual: string;
  try {
    actual = hashFileCached(absolutePath, stat.size, stat.mtimeMs);
  } catch (error) {
    return {
      path: source.path,
      status: "unverified",
      expected_sha256: expected,
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  return {
    path: source.path,
    status: actual === expected ? "ok" : "changed",
    expected_sha256: expected,
    actual_sha256: actual
  };
}

export function summarizeSources(checks: SourceCheck[]): SourceSummary {
  if (checks.length === 0) {
    return { status: "none", checked: 0, changed: [], missing: [], unverified: [] };
  }
  const changed = checks.filter((check) => check.status === "changed").map((check) => check.path);
  const missing = checks.filter((check) => check.status === "missing").map((check) => check.path);
  const unverified = checks.filter((check) => check.status === "unverified").map((check) => check.path);
  const status: SourceStatus = changed.length
    ? "changed"
    : missing.length
      ? "missing"
      : unverified.length
        ? "unverified"
        : "ok";
  return { status, checked: checks.length, changed, missing, unverified };
}

export function checkNodeSources(sources: RawSource[]): SourceSummary {
  return summarizeSources(sources.map(checkSource));
}

/**
 * 人确认"新来源内容可接受"时，把 raw_sources 的 sha256 更新为当前文件的实际值。
 * 只更新 changed 的条目；missing 无法刷新，保持原样（仍需人决定重新归档）。
 */
export function refreshSourceHashes(sources: RawSource[]): { sources: RawSource[]; updated: number } {
  let updated = 0;
  const next = sources.map((source) => {
    const check = checkSource(source);
    if (check.status === "changed" && check.actual_sha256) {
      updated += 1;
      return { ...source, sha256: check.actual_sha256 };
    }
    return source;
  });
  return { sources: next, updated };
}

export type SourceIssue = {
  id: string;
  name: string;
  status: "changed" | "missing";
  paths: string[];
};

/**
 * 扫描索引中所有带 raw_sources 的节点，返回需要复核的（changed/missing）。
 *
 * 这是 lint/维护路径，允许 O(N) 全表 + 逐个 hash；用 hash 缓存避免重复读。
 * 没有 raw_sources、或全部 ok/unverified 的节点不返回。
 */
export function listSourceIssues(db: NexusDatabase): SourceIssue[] {
  let rows: Array<{ id: string; name: string; yaml_metadata: string }>;
  try {
    rows = db
      .prepare(
        `SELECT id, name, yaml_metadata FROM nodes
         WHERE json_array_length(json_extract(yaml_metadata, '$.raw_sources')) > 0
         ORDER BY id`
      )
      .all() as Array<{ id: string; name: string; yaml_metadata: string }>;
  } catch {
    return [];
  }

  const issues: SourceIssue[] = [];
  for (const row of rows) {
    let sources: RawSource[];
    try {
      const metadata = JSON.parse(row.yaml_metadata) as { raw_sources?: RawSource[] };
      sources = Array.isArray(metadata.raw_sources) ? metadata.raw_sources : [];
    } catch {
      continue;
    }
    if (sources.length === 0) continue;
    const summary = summarizeSources(sources.map(checkSource));
    if (summary.status === "changed" || summary.status === "missing") {
      issues.push({
        id: row.id,
        name: row.name,
        status: summary.status,
        paths: summary.status === "changed" ? summary.changed : summary.missing
      });
    }
  }
  return issues;
}

/** 一行人类可读的提示，供激活上下文/索引复用。 */
export function formatSourceWarning(summary: SourceSummary): string | null {
  if (summary.status === "changed") {
    return `⚠ Source changed (sha256 mismatch): ${summary.changed.join(", ")} — 结论可能已过时，引用前先核对`;
  }
  if (summary.status === "missing") {
    return `⚠ Source missing: ${summary.missing.join(", ")} — 无法再核验，引用前先确认`;
  }
  return null;
}
