import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertInside, ensureStorageDirs, getPaths } from "../config.js";

export type RawFileInfo = {
  path: string;
  absolutePath: string;
  sha256: string;
  fileType: string;
  sizeBytes: number;
};

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".yaml",
  ".yml",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".css",
  ".html",
  ".xml",
  ".sql"
]);

export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export function resolveRawPath(rawPath: string): string {
  const paths = ensureStorageDirs();
  const absolutePath = path.isAbsolute(rawPath) ? rawPath : path.join(paths.root, rawPath);
  assertInside(absolutePath, paths.rawDir);
  return absolutePath;
}

export function hashFile(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest("hex");
}

export function detectFileType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (extension === ".pdf") return "pdf";
  if (extension === ".html" || extension === ".htm") return "html";
  if (extension === ".md" || extension === ".markdown") return "markdown";
  if (TEXT_EXTENSIONS.has(extension)) return "text";
  return "binary";
}

export function inspectRawFile(rawPath: string): RawFileInfo {
  const absolutePath = resolveRawPath(rawPath);
  const stat = fs.statSync(absolutePath);
  const paths = getPaths();
  return {
    path: path.relative(paths.root, absolutePath),
    absolutePath,
    sha256: hashFile(absolutePath),
    fileType: detectFileType(absolutePath),
    sizeBytes: stat.size
  };
}

export function readTextPreview(rawPath: string, maxChars = 12000): string {
  const absolutePath = resolveRawPath(rawPath);
  const fileType = detectFileType(absolutePath);
  if (fileType === "pdf") {
    return "PDF text extraction provider is not configured in this local runtime.";
  }
  if (!["text", "markdown", "html"].includes(fileType)) {
    return "";
  }
  const buffer = fs.readFileSync(absolutePath);
  return buffer.toString("utf8").slice(0, maxChars);
}

/**
 * raw 片段缓存（召回热路径用）。
 *
 * 同一个节点的同一段摘录在多次召回里会被反复读取；按 (绝对路径, maxChars, mtime)
 * 缓存即可，且不改变"raw 是只读层"的约定。
 */
type SnippetEntry = { key: string; text: string };
const SNIPPET_CACHE_LIMIT = 256;
const snippetCache = new Map<string, SnippetEntry>();

export const rawSnippetCache = {
  hits: 0,
  misses: 0,
  reset(): void {
    rawSnippetCache.hits = 0;
    rawSnippetCache.misses = 0;
  },
  clear(): void {
    snippetCache.clear();
  }
};

export function readRawSnippetCached(rawPath: string, maxChars = 2000): string {
  let absolutePath = "";
  let mtimeMs = 0;
  try {
    absolutePath = resolveRawPath(rawPath);
    mtimeMs = fs.statSync(absolutePath).mtimeMs;
  } catch {
    return "";
  }
  const cacheKey = `${absolutePath}\u0000${maxChars}`;
  const versioned = `${mtimeMs}`;
  const cached = snippetCache.get(cacheKey);
  if (cached && cached.key === versioned) {
    rawSnippetCache.hits += 1;
    snippetCache.delete(cacheKey);
    snippetCache.set(cacheKey, cached);
    return cached.text;
  }

  rawSnippetCache.misses += 1;
  const text = readRawSnippet(rawPath, maxChars);
  snippetCache.delete(cacheKey);
  snippetCache.set(cacheKey, { key: versioned, text });
  if (snippetCache.size > SNIPPET_CACHE_LIMIT) {
    const oldest = snippetCache.keys().next().value;
    if (oldest !== undefined) snippetCache.delete(oldest);
  }
  return text;
}

export function readRawSnippet(rawPath: string, maxChars = 2000): string {
  try {
    return readTextPreview(rawPath, maxChars);
  } catch {
    return "";
  }
}

export function scanRawSources(): RawFileInfo[] {
  const paths = ensureStorageDirs();
  const results: RawFileInfo[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name !== ".gitkeep") {
        results.push(inspectRawFile(path.relative(paths.root, fullPath)));
      }
    }
  }
  walk(paths.rawDir);
  return results;
}
