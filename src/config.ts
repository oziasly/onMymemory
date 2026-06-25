import path from "node:path";
import fs from "node:fs";

export type NexusPaths = {
  root: string;
  storageDir: string;
  rawDir: string;
  indexDir: string;
  assetsDir: string;
  ingestDir: string;
  proposalsDir: string;
  dbPath: string;
};

export function getWorkspaceRoot(): string {
  return path.resolve(process.env.NEXUS_ROOT ?? process.cwd());
}

export function getPaths(): NexusPaths {
  const root = getWorkspaceRoot();
  const storageDir = path.join(root, "storage");
  return {
    root,
    storageDir,
    rawDir: path.join(storageDir, "raw"),
    indexDir: path.join(storageDir, "index"),
    assetsDir: path.join(storageDir, "assets"),
    ingestDir: path.join(storageDir, "ingest"),
    proposalsDir: path.join(storageDir, "proposals"),
    dbPath: path.join(storageDir, "nexus.db")
  };
}

export function ensureStorageDirs(): NexusPaths {
  const paths = getPaths();
  for (const dir of [
    paths.storageDir,
    paths.rawDir,
    paths.indexDir,
    paths.assetsDir,
    paths.ingestDir,
    paths.proposalsDir
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return paths;
}

export function assertInside(childPath: string, parentPath: string): void {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  if (child !== parent && !child.startsWith(parent + path.sep)) {
    throw new Error(`Path escapes allowed root: ${child}`);
  }
}

export function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}
