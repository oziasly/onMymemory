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
