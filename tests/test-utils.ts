import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach } from "vitest";
import { flushWriteback } from "../src/core/writeback-queue.js";

let previousRoot: string | undefined;
let tempRoot: string | undefined;

export function currentTempRoot(): string {
  if (!tempRoot) throw new Error("temp root is not initialized");
  return tempRoot;
}

beforeEach(() => {
  previousRoot = process.env.NEXUS_ROOT;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexusmemory-test-"));
  process.env.NEXUS_ROOT = tempRoot;
});

afterEach(() => {
  // 延迟回写必须在本测试的存储根还生效时排空，否则它会落到下一个根（真实库）。
  try {
    flushWriteback();
  } catch {
    // 排空失败不应让测试失败：队列本身还有"根变化即丢弃"的兜底。
  }
  if (previousRoot === undefined) {
    delete process.env.NEXUS_ROOT;
  } else {
    process.env.NEXUS_ROOT = previousRoot;
  }
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  tempRoot = undefined;
});
