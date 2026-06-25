import { randomId } from "./ids.js";
import type { NexusDatabase } from "../storage/sqlite.js";

export type LockHandle = {
  lockKey: string;
  owner: string;
};

export function acquireLock(
  db: NexusDatabase,
  lockKey: string,
  targetType: string,
  targetId: string,
  ttlMs = 30000
): LockHandle {
  const owner = randomId("lock");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  db.prepare("DELETE FROM locks WHERE expires_at < ?").run(now.toISOString());
  try {
    db.prepare(`
INSERT INTO locks (lock_key, owner, target_type, target_id, expires_at)
VALUES (?, ?, ?, ?, ?)
`).run(lockKey, owner, targetType, targetId, expiresAt);
  } catch {
    throw new Error(`Resource is locked: ${lockKey}`);
  }
  return { lockKey, owner };
}

export function releaseLock(db: NexusDatabase, handle: LockHandle): void {
  db.prepare("DELETE FROM locks WHERE lock_key = ? AND owner = ?").run(handle.lockKey, handle.owner);
}

export function withLock<T>(
  db: NexusDatabase,
  lockKey: string,
  targetType: string,
  targetId: string,
  fn: () => T,
  ttlMs?: number
): T {
  const lock = acquireLock(db, lockKey, targetType, targetId, ttlMs);
  try {
    return fn();
  } finally {
    releaseLock(db, lock);
  }
}

export function inspectLocks(db: NexusDatabase): Array<Record<string, unknown>> {
  db.prepare("DELETE FROM locks WHERE expires_at < ?").run(new Date().toISOString());
  return db.prepare("SELECT * FROM locks ORDER BY created_at ASC").all() as Array<Record<string, unknown>>;
}
