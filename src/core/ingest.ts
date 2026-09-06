import fs from "node:fs";
import path from "node:path";
import { ensureStorageDirs, getPaths } from "../config.js";
import { describeAsset, extractAssetsForRaw } from "./assets.js";
import { nowIso, randomId, safeNodeIdFromName, shortHash } from "./ids.js";
import { createNode } from "./evolution.js";
import { inspectRawFile, readTextPreview } from "../storage/raw-store.js";
import { openDatabase, type NexusDatabase } from "../storage/sqlite.js";
import type { IngestAnalysis, IngestAnalysisNode, IngestJobStatus } from "../types/schema.js";

export type EnqueueResult = {
  job_id: string;
  status: IngestJobStatus;
  skipped: boolean;
  reason?: string;
};

function analysisPath(jobId: string): string {
  return path.join(ensureStorageDirs().ingestDir, jobId, "analysis.json");
}

function updateJob(
  db: NexusDatabase,
  jobId: string,
  status: IngestJobStatus,
  fields: { analysis_path?: string | null; error_message?: string | null } = {}
): void {
  db.prepare(`
UPDATE ingest_jobs
SET status = ?, analysis_path = COALESCE(?, analysis_path), error_message = ?, updated_at = CURRENT_TIMESTAMP
WHERE job_id = ?
`).run(status, fields.analysis_path ?? null, fields.error_message ?? null, jobId);
}

export function enqueueIngest(rawPath: string, sourceClient = "local", db: NexusDatabase = openDatabase()): EnqueueResult {
  const info = inspectRawFile(rawPath);
  db.prepare(`
INSERT INTO raw_sources (path, sha256, file_type, size_bytes, last_seen_at, ingest_status)
VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, 'pending')
ON CONFLICT(path) DO UPDATE SET
  sha256 = excluded.sha256,
  file_type = excluded.file_type,
  size_bytes = excluded.size_bytes,
  last_seen_at = CURRENT_TIMESTAMP,
  ingest_status = CASE
    WHEN raw_sources.sha256 = excluded.sha256 AND raw_sources.last_ingested_at IS NOT NULL THEN raw_sources.ingest_status
    ELSE 'pending'
  END
`).run(info.path, info.sha256, info.fileType, info.sizeBytes);

  const alreadyIngested = db.prepare(`
SELECT path FROM raw_sources
WHERE sha256 = ? AND last_ingested_at IS NOT NULL
LIMIT 1
`).get(info.sha256) as { path: string } | undefined;
  if (alreadyIngested) {
    db.prepare("UPDATE raw_sources SET ingest_status = 'committed', last_ingested_at = CURRENT_TIMESTAMP WHERE path = ?").run(info.path);
    return {
      job_id: `skipped_${shortHash(`${info.path}:${info.sha256}`, 12)}`,
      status: "skipped",
      skipped: true,
      reason: `sha256 already ingested from ${alreadyIngested.path}`
    };
  }

  const existing = db.prepare(`
SELECT job_id, status FROM ingest_jobs
WHERE raw_file_path = ? AND raw_sha256 = ? AND status NOT IN ('failed')
ORDER BY created_at DESC
LIMIT 1
`).get(info.path, info.sha256) as { job_id: string; status: IngestJobStatus } | undefined;
  if (existing) {
    return { job_id: existing.job_id, status: existing.status, skipped: false };
  }

  const jobId = randomId("ingest");
  db.prepare(`
INSERT INTO ingest_jobs (job_id, raw_file_path, raw_sha256, status, source_client)
VALUES (?, ?, ?, 'pending', ?)
`).run(jobId, info.path, info.sha256, sourceClient);
  return { job_id: jobId, status: "pending", skipped: false };
}

function buildAnalysis(jobId: string, rawFilePath: string, rawSha256: string): IngestAnalysis {
  const paths = getPaths();
  const preview = readTextPreview(rawFilePath);
  const rawName = path.basename(rawFilePath);
  const fileNodeId = safeNodeIdFromName(rawName, "files");
  const assets = extractAssetsForRaw(rawFilePath);
  const rawSource = { path: rawFilePath, sha256: rawSha256, locator: "file" };
  const nodes: IngestAnalysisNode[] = [
    {
      type: "file",
      id: fileNodeId,
      name: rawName,
      summary: [
        `Raw source ${rawName}.`,
        preview ? `Preview:\n${preview.slice(0, 2000)}` : "No text preview is available."
      ].join("\n\n"),
      raw_sources: [rawSource],
      confidence: 1,
      source_type: "raw",
      verified_by: "raw"
    }
  ];

  for (const asset of assets) {
    const assetNodeId = `assets/${asset.asset_id}`;
    nodes.push({
      type: "asset/image",
      id: assetNodeId,
      name: `Image asset ${asset.asset_id}`,
      summary: describeAsset(asset),
      parent_hubs: [fileNodeId],
      raw_sources: [{ path: rawFilePath, sha256: rawSha256, locator: asset.locator }],
      confidence: 1,
      source_type: "raw",
      verified_by: "raw",
      connections: [
        {
          target: fileNodeId,
          relation: "derived_from",
          confidence: 1,
          weight: 0.8,
          evidence: [{ source: rawFilePath, sha256: rawSha256, locator: asset.locator }]
        }
      ],
      asset: {
        kind: "image",
        asset_path: asset.asset_path,
        asset_sha256: asset.asset_sha256,
        description_model: "metadata-only",
        description_created_at: nowIso()
      }
    });
  }

  return {
    job_id: jobId,
    raw_file_path: rawFilePath,
    raw_sha256: rawSha256,
    preview,
    assets: assets.map((asset) => ({
      asset_id: asset.asset_id,
      asset_path: asset.asset_path,
      asset_sha256: asset.asset_sha256,
      locator: asset.locator
    })),
    nodes,
    uncertainties: preview ? [] : ["No text preview provider is available for this file type."],
    created_at: nowIso()
  };
}

export function runIngestJob(jobId: string, db: NexusDatabase = openDatabase()): IngestAnalysis {
  const job = db.prepare("SELECT * FROM ingest_jobs WHERE job_id = ?").get(jobId) as
    | { raw_file_path: string; raw_sha256: string; status: IngestJobStatus }
    | undefined;
  if (!job) throw new Error(`Ingest job not found: ${jobId}`);
  if (job.status === "committed") {
    const existingAnalysisPath = analysisPath(jobId);
    return JSON.parse(fs.readFileSync(existingAnalysisPath, "utf8")) as IngestAnalysis;
  }

  try {
    updateJob(db, jobId, "analyzing");
    const analysis = buildAnalysis(jobId, job.raw_file_path, job.raw_sha256);
    const outputPath = analysisPath(jobId);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(analysis, null, 2), "utf8");
    updateJob(db, jobId, "analyzed", { analysis_path: path.relative(pathsRoot(), outputPath) });

    updateJob(db, jobId, "writing");
    for (const node of analysis.nodes) {
      createNode({
        type: node.type,
        id: node.id,
        name: node.name,
        summary: node.summary,
        aliases: node.aliases,
        parent_hubs: node.parent_hubs,
        connections: node.connections,
        raw_sources: node.raw_sources,
        asset: node.asset,
        confidence: node.confidence,
        source_type: node.source_type,
        verified_by: node.verified_by
      }, { client: "ingest", session: jobId }, db);
    }
    db.prepare("UPDATE raw_sources SET ingest_status = 'committed', last_ingested_at = CURRENT_TIMESTAMP WHERE path = ?").run(job.raw_file_path);
    updateJob(db, jobId, "committed", { analysis_path: path.relative(pathsRoot(), outputPath) });
    return analysis;
  } catch (error) {
    updateJob(db, jobId, "failed", { error_message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

function pathsRoot(): string {
  return getPaths().root;
}

export function getIngestJob(jobId: string, db: NexusDatabase = openDatabase()): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM ingest_jobs WHERE job_id = ?").get(jobId) as Record<string, unknown> | undefined;
}

export function retryFailedJobs(db: NexusDatabase = openDatabase()): Array<Record<string, unknown>> {
  const failed = db.prepare("SELECT job_id FROM ingest_jobs WHERE status = 'failed'").all() as Array<{ job_id: string }>;
  return failed.map((job) => runIngestJob(job.job_id, db) as unknown as Record<string, unknown>);
}
