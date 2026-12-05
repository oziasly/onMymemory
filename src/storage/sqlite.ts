import DatabaseConstructor, { type Database } from "better-sqlite3";
import { ensureStorageDirs } from "../config.js";
import { markdownSummary } from "../core/okf.js";
import { cjkBigrams, normalizeText } from "../core/ids.js";
import type { OkfConnection, OkfMetadata, OkfNode, Proposal } from "../types/schema.js";
import { extractFacts, subjectOf } from "../core/facts.js";

export type NexusDatabase = Database;

export function openDatabase(dbPath?: string): NexusDatabase {
  const paths = ensureStorageDirs();
  const db = new DatabaseConstructor(dbPath ?? paths.dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // FTS5 deletes spill to temp files; keep them in memory so rebuild_index
  // still works when the process cannot write to the system temp directory
  // (sandboxed/landlocked environments fail with SQLITE_CANTOPEN otherwise).
  db.pragma("temp_store = MEMORY");
  initDb(db);
  return db;
}

export function initDb(db: NexusDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    raw_file_path TEXT,
    yaml_metadata TEXT NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    confidence REAL DEFAULT 1.0,
    weight REAL DEFAULT 1.0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_activated_at TIMESTAMP,
    evidence_json TEXT,
    decay_json TEXT,
    UNIQUE(source, target, relation_type),
    FOREIGN KEY(source) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY(target) REFERENCES nodes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS aliases (
    alias TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    normalized_alias TEXT NOT NULL,
    FOREIGN KEY(node_id) REFERENCES nodes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS raw_sources (
    path TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    file_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_ingested_at TIMESTAMP,
    ingest_status TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS ingest_jobs (
    job_id TEXT PRIMARY KEY,
    raw_file_path TEXT NOT NULL,
    raw_sha256 TEXT NOT NULL,
    status TEXT NOT NULL,
    analysis_path TEXT,
    source_client TEXT,
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS assets (
    asset_id TEXT PRIMARY KEY,
    asset_path TEXT NOT NULL,
    asset_sha256 TEXT NOT NULL,
    source_raw_path TEXT NOT NULL,
    locator TEXT,
    okf_node_id TEXT,
    description_model TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    decided_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS mutation_queue (
    mutation_id TEXT PRIMARY KEY,
    target_node_id TEXT,
    target_path TEXT,
    operation TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    source_client TEXT,
    source_session TEXT,
    status TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMP,
    finished_at TIMESTAMP,
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS locks (
    lock_key TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS activation_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query TEXT NOT NULL,
    client TEXT,
    session TEXT,
    seed_node_ids TEXT NOT NULL,
    activated_node_ids TEXT NOT NULL,
    token_budget INTEGER,
    estimated_tokens INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS suppressed_pairs (
    left_node TEXT NOT NULL,
    right_node TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (left_node, right_node)
);

CREATE TABLE IF NOT EXISTS facts (
  node_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  slot TEXT NOT NULL,
  value TEXT NOT NULL,
  owner TEXT,
  raw TEXT,
  PRIMARY KEY (node_id, slot, value)
);
CREATE INDEX IF NOT EXISTS idx_facts_subject ON facts(subject_key, slot);

CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target);
CREATE INDEX IF NOT EXISTS idx_edges_relation ON edges(relation_type);
CREATE INDEX IF NOT EXISTS idx_aliases_normalized ON aliases(normalized_alias);
CREATE INDEX IF NOT EXISTS idx_aliases_node ON aliases(node_id);
CREATE INDEX IF NOT EXISTS idx_nodes_updated ON nodes(updated_at);
CREATE INDEX IF NOT EXISTS idx_proposals_status_type ON proposals(status, type);
CREATE INDEX IF NOT EXISTS idx_raw_sources_sha ON raw_sources(sha256);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_status ON ingest_jobs(status);
CREATE INDEX IF NOT EXISTS idx_locks_expires ON locks(expires_at);
CREATE INDEX IF NOT EXISTS idx_activation_events_created ON activation_events(created_at);
`);

  const ftsExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_fts'")
    .get();
  if (!ftsExists) {
    db.exec("CREATE VIRTUAL TABLE node_fts USING fts5(id UNINDEXED, name, aliases, summary, bigrams)");
  } else {
    // Migrate pre-bigram schemas: FTS5 virtual tables cannot be ALTERed, so
    // rebuild the (empty) table; contents are restored by rebuild_index or
    // the next upsertNode.
    const ftsColumns = db.prepare("PRAGMA table_info(node_fts)").all() as Array<{ name: string }>;
    if (!ftsColumns.some((column) => column.name === "bigrams")) {
      db.exec("DROP TABLE node_fts");
      db.exec("CREATE VIRTUAL TABLE node_fts USING fts5(id UNINDEXED, name, aliases, summary, bigrams)");
    }
  }

  ensureNodeNameColumns(db);
}

/**
 * 相似度检测的热循环要在 1000 节点上跑，逐行 normalizeText（NFKC + 正则）就占了
 * 十几毫秒。把"归一化名 + 长度"存成列，查询时直接用，循环里只做长度比较与
 * 必要的 Levenshtein。
 */
function ensureNodeNameColumns(db: NexusDatabase): void {
  const columns = db.prepare("PRAGMA table_info(nodes)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("name_norm")) db.exec("ALTER TABLE nodes ADD COLUMN name_norm TEXT");
  if (!names.has("name_len")) db.exec("ALTER TABLE nodes ADD COLUMN name_len INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS idx_nodes_name_len ON nodes(name_len)");
}

export function runTransaction<T>(db: NexusDatabase, fn: () => T): T {
  return db.transaction(fn)();
}

export function clearIndexTables(db: NexusDatabase): void {
  db.exec(`
DELETE FROM node_fts;
DELETE FROM aliases;
DELETE FROM edges;
DELETE FROM facts;
DELETE FROM nodes;
`);
}

export function nodeExists(db: NexusDatabase, nodeId: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(nodeId));
}

function insertFts(db: NexusDatabase, metadata: OkfMetadata, content: string): void {
  db.prepare("DELETE FROM node_fts WHERE id = ?").run(metadata.id);
  const summary = markdownSummary(content);
  // Bigrams cover name + aliases **and the summary body**: unicode61 does not
  // segment Chinese, so a CJK word that appears only in the summary was
  // unreachable ("黄灯策略" could not find a node whose body contains it).
  // Measured before the change: a summary-only query matched zero rows.
  const bigramSource = `${metadata.name} ${metadata.aliases.join(" ")} ${summary}`;
  const bigrams = cjkBigrams(bigramSource).join(" ");
  db.prepare("INSERT INTO node_fts (id, name, aliases, summary, bigrams) VALUES (?, ?, ?, ?, ?)").run(
    metadata.id,
    metadata.name,
    metadata.aliases.join(" "),
    summary,
    bigrams
  );
}

function replaceAliases(db: NexusDatabase, metadata: OkfMetadata): void {
  db.prepare("DELETE FROM aliases WHERE node_id = ?").run(metadata.id);
  const stmt = db.prepare("INSERT OR REPLACE INTO aliases (alias, node_id, normalized_alias) VALUES (?, ?, ?)");
  for (const alias of metadata.aliases) {
    stmt.run(alias, metadata.id, normalizeText(alias));
  }
}

function insertEdge(db: NexusDatabase, source: string, connection: OkfConnection): void {
  if (!nodeExists(db, source) || !nodeExists(db, connection.target)) return;
  db.prepare(`
INSERT INTO edges (
  source, target, relation_type, confidence, weight, created_at, updated_at, last_activated_at, evidence_json, decay_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(source, target, relation_type) DO UPDATE SET
  confidence = excluded.confidence,
  weight = excluded.weight,
  updated_at = excluded.updated_at,
  last_activated_at = excluded.last_activated_at,
  evidence_json = excluded.evidence_json,
  decay_json = excluded.decay_json
`).run(
    source,
    connection.target,
    connection.relation,
    connection.confidence ?? 1,
    connection.weight ?? 1,
    connection.created_at ?? new Date().toISOString(),
    connection.updated_at ?? new Date().toISOString(),
    connection.last_activated_at ?? null,
    JSON.stringify(connection.evidence ?? []),
    connection.decay ? JSON.stringify(connection.decay) : null
  );
}

export function replaceNodeEdges(db: NexusDatabase, metadata: OkfMetadata): void {
  db.prepare("DELETE FROM edges WHERE source = ?").run(metadata.id);
  for (const parentHub of metadata.parent_hubs) {
    insertEdge(db, metadata.id, {
      target: parentHub,
      relation: "part_of",
      created_at: metadata.created_at,
      updated_at: metadata.updated_at,
      confidence: 1,
      weight: 1
    });
  }
  for (const connection of metadata.connections) {
    insertEdge(db, metadata.id, connection);
  }
}

export function upsertNode(db: NexusDatabase, node: OkfNode): void {
  const { metadata } = node;
  db.prepare(`
INSERT INTO nodes (id, name, type, raw_file_path, yaml_metadata, updated_at, name_norm, name_len)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  type = excluded.type,
  raw_file_path = excluded.raw_file_path,
  yaml_metadata = excluded.yaml_metadata,
  updated_at = excluded.updated_at,
  name_norm = excluded.name_norm,
  name_len = excluded.name_len
`).run(
    metadata.id,
    metadata.name,
    metadata.type,
    metadata.raw_sources[0]?.path ?? null,
    JSON.stringify(metadata),
    metadata.updated_at,
    normalizeText(metadata.name),
    normalizeText(metadata.name).length
  );
  replaceAliases(db, metadata);
  insertFts(db, metadata, node.content);
  replaceNodeFacts(db, metadata, node.content);
  replaceNodeEdges(db, metadata);
}

/**
 * 把节点里的单值事实落进 `facts` 表，供冲突检测按主体直接查。
 *
 * 抽取口径必须与检测侧一致（name + aliases + 正文前 2000 字），否则两边会看到
 * 不同的事实集。`subject_key` 为空串表示"没有可识别主体"，这类节点仍能被
 * 否定措辞规则（FTS 候选池）找到。
 */
function replaceNodeFacts(db: NexusDatabase, metadata: OkfMetadata, content: string): void {
  db.prepare("DELETE FROM facts WHERE node_id = ?").run(metadata.id);
  const facts = extractFacts(`${metadata.name} ${metadata.aliases.join(" ")} ${content.slice(0, 2000)}`);
  if (facts.length === 0) return;
  const subject = subjectOf({ name: metadata.name, parent_hubs: metadata.parent_hubs }, facts) ?? "";
  const insert = db.prepare("INSERT OR REPLACE INTO facts (node_id, subject_key, slot, value, owner, raw) VALUES (?, ?, ?, ?, ?, ?)");
  for (const fact of facts) {
    insert.run(metadata.id, subject, fact.slot, fact.value, fact.owner, fact.raw);
  }
}

/** Delete a node and everything that references it in SQLite: edges, aliases,
 * FTS row and asset links. Edges/aliases also cascade via foreign keys, but the
 * explicit deletes keep this robust even when foreign_keys is off. */
export function deleteNodeFromDb(
  db: NexusDatabase,
  id: string
): { removed_edges: number; removed_aliases: number; removed_assets: number; removed_nodes: number } {
  const removedEdges = db.prepare("DELETE FROM edges WHERE source = ? OR target = ?").run(id, id).changes;
  const removedAliases = db.prepare("DELETE FROM aliases WHERE node_id = ?").run(id).changes;
  db.prepare("DELETE FROM node_fts WHERE id = ?").run(id);
  db.prepare("DELETE FROM facts WHERE node_id = ?").run(id);
  const removedAssets = db.prepare("DELETE FROM assets WHERE okf_node_id = ?").run(id).changes;
  const removedNodes = db.prepare("DELETE FROM nodes WHERE id = ?").run(id).changes;
  return { removed_edges: removedEdges, removed_aliases: removedAliases, removed_assets: removedAssets, removed_nodes: removedNodes };
}

export function upsertProposal(db: NexusDatabase, proposal: Proposal): void {
  db.prepare(`
INSERT INTO proposals (id, type, status, payload_json, created_at, decided_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  status = excluded.status,
  payload_json = excluded.payload_json,
  decided_at = excluded.decided_at
`).run(
    proposal.id,
    proposal.type,
    proposal.status,
    JSON.stringify(proposal.payload),
    proposal.created_at,
    proposal.decided_at ?? null
  );
}

export function closeDatabase(db: NexusDatabase): void {
  db.close();
}
