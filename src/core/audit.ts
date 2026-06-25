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

export function commitIndexChange(message: string): CommitResult {
  ensureIndexGitRepo();
  const { indexDir } = ensureStorageDirs();
  git(["add", "-A"], indexDir);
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
