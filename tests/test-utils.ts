import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach } from "vitest";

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
