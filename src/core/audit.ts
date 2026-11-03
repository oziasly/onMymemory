import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs } from "../config.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "NexusMemory",
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "nexusmemory@local",
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "NexusMemory",
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "nexusmemory@local"
};

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

export function ensureIndexGitRepo(): void {
  const paths = ensureStorageDirs();
  if (!fs.existsSync(path.join(paths.indexDir, ".git"))) {
    git(["init"], paths.indexDir);
  }
}

export type CommitResult = {
  committed: boolean;
  hash?: string;
  message: string;
};

/**
 * 提交索引变更。
 *
 * `paths` 给出时只 `git add` 这些路径：每次写入只碰一两个文件，而 `add -A`
 * 要扫整个工作树——在 1000 节点的库上，仅这一步就随文件数线性增长。
 * 不给 paths 时保持旧行为（全量 add），用于修复脚本这类批量场景。
 */
export function commitIndexChange(message: string, paths?: string[]): CommitResult {
  ensureIndexGitRepo();
  const { indexDir } = ensureStorageDirs();
  if (paths && paths.length > 0) {
    git(["add", "--", ...paths], indexDir);
  } else {
    git(["add", "-A"], indexDir);
  }
  const status = git(["status", "--porcelain"], indexDir);
  if (!status) {
    return { committed: false, message };
  }
  git(["-c", "user.name=NexusMemory", "-c", "user.email=nexusmemory@local", "commit", "-m", message], indexDir);
  const hash = git(["rev-parse", "--short", "HEAD"], indexDir);
  return { committed: true, hash, message };
}

export function getAuditLog(limit = 20): string {
  ensureIndexGitRepo();
  const { indexDir } = ensureStorageDirs();
  try {
    return git(["log", `-${limit}`, "--oneline"], indexDir);
  } catch {
    return "";
  }
}
