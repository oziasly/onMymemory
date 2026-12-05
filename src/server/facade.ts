/**
 * Facade tools: collapse the 22 full tools into 6 slim entry points so the
 * model's context window only carries a few small schemas instead of ~22.
 * Each facade tool takes an `action` field and dispatches to the full
 * implementations.
 *
 *  - nexus_query     search | get | activate
 *  - nexus_remember  settle a fact into memory
 *  - nexus_write     create_node | update_node | delete_node | add_relation | create_anchor
 *  - nexus_review    list | decide | create | lint_decay | suggest_anchors | events
 *  - nexus_ingest    enqueue | get_job | run_job | retry
 *  - nexus_maintain  rebuild | validate | inspect_locks
 */
import { getEdgesForNodes, searchNodes } from "../core/graph.js";
import { activateContext } from "../core/context-activation.js";
import { createAnchor, createNode, remember, updateNode, addRelation, deleteNode } from "../core/evolution.js";
import { generateAnchorProposals, generateDecayProposals, listActivationEvents } from "../core/feedback.js";
import { enqueueIngest, getIngestJob, retryFailedJobs, runIngestJob } from "../core/ingest.js";
import { inspectLocks } from "../core/locking.js";
import { readOkfNode } from "../core/okf.js";
import { bulkDismissLegacyConflicts, createProposal, decideProposal, listProposals, planConflicts } from "../core/proposals.js";
import { raiseObservationProposals } from "../core/observation-lint.js";
import { raiseProcedureProposals } from "../core/procedure-lint.js";
import { raiseSourceReviewProposals } from "../core/source-lint.js";
import { buildMemoryIndex } from "../core/memory-index.js";
import { rebuildIndex, validateIndex } from "../core/rebuild-index.js";
import { type ScopeSpec } from "../core/scope.js";
import { type NexusDatabase } from "../storage/sqlite.js";

const ACTION = (values: string[]) => ({
  type: "string",
  description: `One of: ${values.join(" | ")}`,
  enum: values
});

export const facadeToolDefinitions = [
  {
    name: "nexus_query",
    description: "Query memory: search nodes, read one node, activate context, or build a resident index (scope: user | project:<pid>).",
    inputSchema: {
      type: "object",
      properties: {
        action: ACTION(["search", "get", "activate", "index"]),
        query: { type: "string", description: "Search text (search/activate)" },
        id: { type: "string", description: "Node id (get)" },
        limit: { type: "number" },
        token_budget: { type: "number" },
        scope: { type: "string" }
      },
      required: ["action"]
    }
  },
  {
    name: "nexus_remember",
    description: "Settle a fact from conversation into memory as an OKF node (claim/decision/concept).",
    inputSchema: {
      type: "object",
      properties: {
        statement: { type: "string" },
        type: { type: "string" },
        name: { type: "string" },
        id: { type: "string", description: "Optional explicit node id; wins over scope/parent_hubs." },
        scope: { type: "string", description: "Optional scope: user | project:<pid>. Drives id/scope feature." },
        aliases: { type: "array", items: { type: "string" } },
        parent_hubs: { type: "array", items: { type: "string" } },
        connections: { type: "array" },
        raw_sources: { type: "array", description: "Hashed raw files backing this fact." },
        source: { type: "string", description: "Human-readable provenance (URL / doc path / config key), not a hashed raw file." },
        observed_at: { type: "string", description: "ISO timestamp when the fact was observed; defaults to now for fact_kind=state." },
        fact_kind: { type: "string", enum: ["config", "state"], description: "config = durable configuration (requires source/raw_sources); state = current state that goes stale." },
        reason: { type: "string" }
      },
      required: ["statement"]
    }
  },
  {
    name: "nexus_write",
    description: "Write knowledge: create node, update node, delete node, add relation, or create anchor.",
    inputSchema: {
      type: "object",
      properties: {
        action: ACTION(["create_node", "update_node", "delete_node", "add_relation", "create_anchor"]),
        type: { type: "string" },
        id: { type: "string" },
        name: { type: "string" },
        summary: { type: "string" },
        aliases: { type: "array", items: { type: "string" } },
        parent_hubs: { type: "array", items: { type: "string" } },
        connections: { type: "array" },
        raw_sources: { type: "array" },
        patch: { type: "object" },
        source: { type: "string" },
        target: { type: "string" },
        relation_type: { type: "string" },
        metadata: { type: "object" },
        reason: { type: "string" },
        child_node_ids: { type: "array", items: { type: "string" } }
      },
      required: ["action"]
    }
  },
  {
    name: "nexus_review",
    description: "Human review: list proposals, decide one, create a proposal, or run decay/anchor lint.",
    inputSchema: {
      type: "object",
      properties: {
        action: ACTION([
          "list",
          "decide",
          "create",
          "lint_decay",
          "suggest_anchors",
          "events",
          "plan",
          "bulk_dismiss",
          "lint_observations",
          "lint_procedures",
          "lint_sources"
        ]),
        status: { type: "string" },
        id: { type: "string" },
        decision: { type: "string", description: "Ruling for decide: keep_independent | alias_absorb | approve_merge | accept_relation | downgrade_relation | delete_relation | keep_contradiction | supersede | dismiss_conflict | mark_stale | accept_current_source | dismiss_source_review" },
        type: { type: "string" },
        payload: { type: "object" },
        inactive_days: { type: "number" },
        low_confidence: { type: "number" },
        very_low_confidence: { type: "number" },
        min_cooccurrence: { type: "number" },
        limit: { type: "number" }
      },
      required: ["action"]
    }
  },
  {
    name: "nexus_ingest",
    description: "Ingest a raw file: enqueue, get job status, run job, or retry failed jobs.",
    inputSchema: {
      type: "object",
      properties: {
        action: ACTION(["enqueue", "get_job", "run_job", "retry"]),
        raw_path: { type: "string" },
        source_client: { type: "string" },
        job_id: { type: "string" }
      },
      required: ["action"]
    }
  },
  {
    name: "nexus_maintain",
    description: "Maintenance: rebuild index, validate index, or inspect locks.",
    inputSchema: {
      type: "object",
      properties: {
        action: ACTION(["rebuild", "validate", "inspect_locks"])
      },
      required: ["action"]
    }
  }
] as const;

function scopeOf(args: Record<string, unknown>): ScopeSpec | undefined {
  return args.scope ? String(args.scope) as ScopeSpec : undefined;
}

/** Dispatch a facade tool call to the full implementations. */
export function facadeDispatch(name: string, args: Record<string, unknown>, db: NexusDatabase): unknown {
  const action = String(args.action ?? "");
  switch (name) {
    case "nexus_query":
      if (action === "search") return searchNodes(db, String(args.query ?? ""), Number(args.limit ?? 10), scopeOf(args));
      if (action === "get") {
        const node = readOkfNode(String(args.id));
        return { ...node, edges: getEdgesForNodes(db, [String(args.id)]) };
      }
      if (action === "activate") {
        return activateContext(db, String(args.query ?? ""), Number(args.token_budget ?? 5000), { client: "mcp", session: "mcp_session" }, scopeOf(args));
      }
      if (action === "index") {
        const requestedScope = scopeOf(args);
        const projectId = requestedScope?.startsWith("project:")
          ? requestedScope.slice("project:".length)
          : args.project_id !== undefined
            ? String(args.project_id)
            : undefined;
        const scope = requestedScope ?? (projectId ? (`project:${projectId}` as ScopeSpec) : undefined);
        return buildMemoryIndex(db, {
          scope,
          projectId,
          budgetTokens: args.token_budget !== undefined ? Number(args.token_budget) : undefined,
          includeSourceIssues: Boolean(args.include_source_issues)
        });
      }
      throw new Error(`nexus_query: unknown action: ${action}`);

    case "nexus_remember":
      return remember(args as Parameters<typeof remember>[0], { client: "mcp", session: "mcp_session" }, db);

    case "nexus_write":
      if (action === "create_node") return createNode(args as Parameters<typeof createNode>[0], { client: "mcp", session: "mcp_session" }, db);
      if (action === "update_node") return updateNode(String(args.id), args.patch as Parameters<typeof updateNode>[1], { client: "mcp", session: "mcp_session" }, db);
      if (action === "delete_node") return deleteNode(String(args.id), { client: "mcp", session: "mcp_session" }, db);
      if (action === "add_relation") {
        return addRelation(String(args.source), String(args.target), String(args.relation_type), (args.metadata ?? {}) as Parameters<typeof addRelation>[3], { client: "mcp", session: "mcp_session" }, db);
      }
      if (action === "create_anchor") return createAnchor(args as Parameters<typeof createAnchor>[0], { client: "mcp", session: "mcp_session" }, db);
      throw new Error(`nexus_write: unknown action: ${action}`);

    case "nexus_review":
      if (action === "list") return listProposals(args.status ? String(args.status) : undefined, db);
      if (action === "decide") return decideProposal(String(args.id), String(args.decision ?? ""), db);
      if (action === "create") return createProposal(String(args.type), (args.payload ?? {}) as Record<string, unknown>, db);
      if (action === "lint_decay") {
        return generateDecayProposals(db, {
          inactiveDays: args.inactive_days !== undefined ? Number(args.inactive_days) : undefined,
          lowConfidence: args.low_confidence !== undefined ? Number(args.low_confidence) : undefined,
          veryLowConfidence: args.very_low_confidence !== undefined ? Number(args.very_low_confidence) : undefined
        });
      }
      if (action === "suggest_anchors") {
        return generateAnchorProposals(db, { minCooccurrence: args.min_cooccurrence !== undefined ? Number(args.min_cooccurrence) : undefined });
      }
      if (action === "events") return listActivationEvents(db, args.limit !== undefined ? Number(args.limit) : 50);
      if (action === "plan") return planConflicts(db, args.sampleSize !== undefined ? Number(args.sampleSize) : 5);
      if (action === "bulk_dismiss") return bulkDismissLegacyConflicts(db);
      if (action === "lint_procedures") {
        return raiseProcedureProposals(db, {
          sessionsDir: args.sessions ? String(args.sessions) : undefined,
          limit: args.limit !== undefined ? Number(args.limit) : undefined,
          minSteps: args.minSteps !== undefined ? Number(args.minSteps) : 3
        });
      }
      if (action === "lint_observations") {
        return raiseObservationProposals(db, {
          minEvidence: args.minEvidence !== undefined ? Number(args.minEvidence) : 3,
          limit: args.limit !== undefined ? Number(args.limit) : 10
        });
      }
      if (action === "lint_sources") {
        return raiseSourceReviewProposals(db, {
          limit: args.limit !== undefined ? Number(args.limit) : 20
        });
      }
      throw new Error(`nexus_review: unknown action: ${action}`);

    case "nexus_ingest":
      if (action === "enqueue") return enqueueIngest(String(args.raw_path), String(args.source_client ?? "mcp"), db);
      if (action === "get_job") return getIngestJob(String(args.job_id), db);
      if (action === "run_job") return runIngestJob(String(args.job_id), db);
      if (action === "retry") return retryFailedJobs(db);
      throw new Error(`nexus_ingest: unknown action: ${action}`);

    case "nexus_maintain":
      if (action === "rebuild") return rebuildIndex(db);
      if (action === "validate") return validateIndex(db);
      if (action === "inspect_locks") return inspectLocks(db);
      throw new Error(`nexus_maintain: unknown action: ${action}`);

    default:
      throw new Error(`Unknown facade tool: ${name}`);
  }
}
