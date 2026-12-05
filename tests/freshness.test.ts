import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import "./test-utils.js";
import { currentTempRoot } from "./test-utils.js";
import {
  checkNodeSources,
  checkSource,
  listSourceIssues,
  sourceHashCache
} from "../src/core/freshness.js";
import { raiseSourceReviewProposals } from "../src/core/source-lint.js";
import { buildMemoryIndex } from "../src/core/memory-index.js";
import { createNode } from "../src/core/evolution.js";
import { readOkfNode } from "../src/core/okf.js";
import { activateContext } from "../src/core/context-activation.js";
import { buildMemoryBlock } from "../src/core/injection.js";
import { decideProposal, listProposals } from "../src/core/proposals.js";
import { openDatabase } from "../src/storage/sqlite.js";

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function writeRaw(relativePath: string, content: string): { path: string; sha256: string } {
  const absolute = path.join(currentTempRoot(), relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, "utf8");
  return { path: relativePath, sha256: sha256(content) };
}

describe("source freshness", () => {
  it("distinguishes ok / changed / missing / unverified", () => {
    const raw = writeRaw("storage/raw/note.md", "v1");
    expect(checkSource({ ...raw, sha256: sha256("v1") }).status).toBe("ok");

    fs.writeFileSync(path.join(currentTempRoot(), raw.path), "v2", "utf8");
    expect(checkSource({ ...raw, sha256: sha256("v1") }).status).toBe("changed");

    expect(checkSource({ path: "storage/raw/gone.md", sha256: "x" }).status).toBe("missing");
    expect(checkSource({ path: raw.path, sha256: "" }).status).toBe("unverified");
  });

  it("caches hashes until size or mtime changes", () => {
    const raw = writeRaw("storage/raw/cache.md", "cache-me");
    sourceHashCache.reset();
    checkSource({ ...raw, sha256: raw.sha256 });
    checkSource({ ...raw, sha256: raw.sha256 });
    expect(sourceHashCache.hits).toBeGreaterThan(0);
    expect(sourceHashCache.misses).toBeGreaterThan(0);
  });

  it("summarises the worst status and lists affected paths", () => {
    const ok = writeRaw("storage/raw/ok.md", "ok");
    const changed = writeRaw("storage/raw/changed.md", "old");
    fs.writeFileSync(path.join(currentTempRoot(), changed.path), "new", "utf8");
    const summary = checkNodeSources([
      { ...ok, sha256: ok.sha256 },
      { ...changed, sha256: changed.sha256 }
    ]);
    expect(summary.status).toBe("changed");
    expect(summary.changed).toEqual([changed.path]);
    expect(summary.checked).toBe(2);
  });
});

describe("source review proposals", () => {
  it("raises once, marks stale on approval, and stops repeating", () => {
    const raw = writeRaw("storage/raw/spec.md", "original");
    const db = openDatabase();
    createNode(
      {
        type: "claim",
        id: "projects/p/claim_from_spec",
        name: "Spec Claim",
        summary: "A claim backed by a spec.",
        raw_sources: [{ path: raw.path, sha256: raw.sha256 }],
        source_type: "raw",
        verified_by: "raw"
      },
      {},
      db
    );

    // 源文件被改写，sha 不再匹配。
    fs.writeFileSync(path.join(currentTempRoot(), raw.path), "rewritten", "utf8");
    expect(listSourceIssues(db).map((issue) => issue.id)).toContain("projects/p/claim_from_spec");

    const first = raiseSourceReviewProposals(db);
    expect(first.created).toBe(1);
    const pending = listProposals("pending", db).filter((proposal) => proposal.type === "review_source");
    expect(pending).toHaveLength(1);

    const second = raiseSourceReviewProposals(db);
    expect(second.created).toBe(0);
    expect(second.skipped).toBeGreaterThan(0);

    const decided = decideProposal(pending[0]!.id, "mark_stale", db);
    expect(decided.status).toBe("applied");
    expect(readOkfNode("projects/p/claim_from_spec").metadata.stale_since).toBeTruthy();

    const third = raiseSourceReviewProposals(db);
    expect(third.created).toBe(0);
    db.close();
  });

  it("surfaces a source warning in activated context", () => {
    const raw = writeRaw("storage/raw/ctx.md", "before");
    const db = openDatabase();
    createNode(
      {
        type: "claim",
        id: "projects/p/ctx_claim",
        name: "Context Claim",
        summary: "A claim whose source will change.",
        raw_sources: [{ path: raw.path, sha256: raw.sha256 }],
        source_type: "raw",
        verified_by: "raw"
      },
      {},
      db
    );
    fs.writeFileSync(path.join(currentTempRoot(), raw.path), "after", "utf8");

    const result = activateContext(db, "Context Claim", 5000);
    expect(result.context).toContain("Source changed");
    expect(result.nodes.find((node) => node.id === "projects/p/ctx_claim")?.source_summary?.status).toBe("changed");
    db.close();
  });

  it("accepts the current source: refreshes sha, clears stale, records human verification", () => {
    const raw = writeRaw("storage/raw/accept.md", "draft");
    const db = openDatabase();
    createNode(
      {
        type: "claim",
        id: "projects/p/accept_claim",
        name: "Accept Claim",
        summary: "Claim.",
        raw_sources: [{ path: raw.path, sha256: raw.sha256 }],
        source_type: "raw",
        verified_by: "raw"
      },
      {},
      db
    );
    fs.writeFileSync(path.join(currentTempRoot(), raw.path), "final", "utf8");

    const raised = raiseSourceReviewProposals(db);
    expect(raised.created).toBe(1);
    const proposal = listProposals("pending", db).find((item) => item.type === "review_source")!;
    expect(decideProposal(proposal.id, "accept_current_source", db).status).toBe("applied");

    const node = readOkfNode("projects/p/accept_claim");
    expect(node.metadata.raw_sources[0]!.sha256).toBe(sha256("final"));
    expect(node.metadata.stale_since).toBeUndefined();
    expect(node.metadata.verified_by).toBe("user");
    expect(listSourceIssues(db)).toHaveLength(0);
    db.close();
  });

  it("downweights a node whose source changed, without hiding it", () => {
    const freshRaw = writeRaw("storage/raw/fresh.md", "fresh");
    const staleRaw = writeRaw("storage/raw/stale.md", "v1");
    const db = openDatabase();
    createNode(
      {
        type: "claim",
        id: "projects/p/topic_fresh",
        name: "Shared Topic Fresh",
        summary: "Fresh claim.",
        raw_sources: [{ path: freshRaw.path, sha256: freshRaw.sha256 }]
      },
      {},
      db
    );
    createNode(
      {
        type: "claim",
        id: "projects/p/topic_changed",
        name: "Shared Topic Changed",
        summary: "Stale claim.",
        raw_sources: [{ path: staleRaw.path, sha256: staleRaw.sha256 }]
      },
      {},
      db
    );
    fs.writeFileSync(path.join(currentTempRoot(), staleRaw.path), "v2", "utf8");

    const result = activateContext(db, "Shared Topic", 5000);
    const fresh = result.nodes.find((node) => node.id === "projects/p/topic_fresh");
    const changed = result.nodes.find((node) => node.id === "projects/p/topic_changed");
    expect(fresh).toBeDefined();
    expect(changed).toBeDefined();
    expect(changed!.score).toBeLessThan(fresh!.score);
    db.close();
  });

  it("marks a changed source in the injected memory block", () => {
    const raw = writeRaw("storage/raw/inject.md", "v1");
    const db = openDatabase();
    createNode(
      {
        type: "claim",
        id: "projects/p/injected_claim",
        name: "Injected Claim",
        summary: "Claim shown in the injected block.",
        raw_sources: [{ path: raw.path, sha256: raw.sha256 }]
      },
      {},
      db
    );
    fs.writeFileSync(path.join(currentTempRoot(), raw.path), "v2", "utf8");

    const block = buildMemoryBlock(db, "Injected Claim");
    expect(block.text).toContain("源已变更");
    expect(block.nodeIds).toContain("projects/p/injected_claim");
    db.close();
  });
});

describe("memory index", () => {
  it("lists decisions, hubs and recent nodes within a budget", () => {
    const db = openDatabase();
    createNode(
      { type: "decision", id: "projects/p/decision_one", name: "Use SQLite", summary: "Why SQLite." },
      {},
      db
    );
    createNode(
      { type: "hub", id: "projects/p", name: "Project P", summary: "Hub." },
      {},
      db
    );
    createNode(
      { type: "claim", id: "projects/p/claim_one", name: "A Claim", summary: "A claim." },
      {},
      db
    );

    const index = buildMemoryIndex(db, { scope: "project:p", projectId: "p", budgetTokens: 400 });
    expect(index.text).toContain("# NexusMemory Index");
    expect(index.text).toContain("最近决策");
    expect(index.text).toContain("projects/p/decision_one");
    expect(index.node_count).toBeGreaterThanOrEqual(3);
    expect(index.tokens).toBeLessThanOrEqual(400);
    db.close();
  });

  it("includes source issues only when asked", () => {
    const raw = writeRaw("storage/raw/index_src.md", "v1");
    const db = openDatabase();
    createNode(
      {
        type: "claim",
        id: "projects/p/index_src",
        name: "Index Src",
        summary: "Claim.",
        raw_sources: [{ path: raw.path, sha256: raw.sha256 }]
      },
      {},
      db
    );
    fs.writeFileSync(path.join(currentTempRoot(), raw.path), "v2", "utf8");

    const without = buildMemoryIndex(db, { scope: "project:p" });
    expect(without.text).not.toContain("来源待复核");
    const withIssues = buildMemoryIndex(db, { scope: "project:p", includeSourceIssues: true });
    expect(withIssues.text).toContain("来源待复核");
    expect(withIssues.source_issues).toBe(1);
    db.close();
  });
});
