import { activateContext } from "../core/context-activation.js";
import { createAnchor, createNode, remember, updateNode, addRelation, deleteNode } from "../core/evolution.js";
import { enqueueIngest, getIngestJob, retryFailedJobs, runIngestJob } from "../core/ingest.js";
import { generateAnchorProposals, generateDecayProposals, listActivationEvents } from "../core/feedback.js";
import { inspectLocks } from "../core/locking.js";
import { readOkfNode } from "../core/okf.js";
import { createProposal, decideProposal, listProposals } from "../core/proposals.js";
import { rebuildIndex, validateIndex } from "../core/rebuild-index.js";
import { searchNodes, getEdgesForNodes } from "../core/graph.js";
import { facadeDispatch, facadeToolDefinitions } from "./facade.js";
import { type ScopeSpec } from "../core/scope.js";
import { openDatabase, type NexusDatabase } from "../storage/sqlite.js";

export const toolDefinitions = [
  {
    name: "search_nodes",
    description: "Search OKF nodes by id, name, aliases or FTS/BM25 text. Optional scope: \"user\" or \"project:<pid>\" restricts to that plane; legacy global nodes stay visible in every scope.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
        scope: { type: "string" }
      },
      required: ["query"]
    }
  },
  {
    name: "get_node",
    description: "Read an OKF node and its adjacent edges.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"]
    }
  },
  {
    name: "activate_context",
    description: "Activate a local OKF subgraph and build a token-bounded context package. Optional scope restricts retrieval to one plane.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        token_budget: { type: "number" },
        scope: { type: "string" }
      },
      required: ["query"]
    }
  },
  {
    name: "enqueue_ingest",
    description: "Create a persistent ingest job for a raw file under storage/raw.",
    inputSchema: {
      type: "object",
      properties: {
        raw_path: { type: "string" },
        source_client: { type: "string" }
      },
      required: ["raw_path"]
    }
  },
  {
    name: "get_ingest_job",
    description: "Read ingest job status.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"]
    }
  },
  {
    name: "run_ingest_job",
    description: "Run analysis and write phases for an ingest job.",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"]
    }
  },
  {
    name: "create_node",
    description: "Create a new OKF node through the mutation queue.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        id: { type: "string" },
        name: { type: "string" },
        summary: { type: "string" },
        aliases: { type: "array", items: { type: "string" } },
        parent_hubs: { type: "array", items: { type: "string" } },
        connections: { type: "array" },
        raw_sources: { type: "array" }
      },
      required: ["type", "name", "summary"]
    }
  },
  {
    name: "remember",
    description: "Settle a fact from conversation into the knowledge index (dialogue-driven memory, PRD §3.3).",
    inputSchema: {
      type: "object",
      properties: {
        statement: { type: "string" },
        type: { type: "string" },
        name: { type: "string" },
        id: { type: "string", description: "Optional explicit node id; wins over scope/parent_hubs." },
        scope: { type: "string", description: "Optional scope: user | project:<pid>. Drives id prefix when id is omitted." },
        aliases: { type: "array", items: { type: "string" } },
        parent_hubs: { type: "array", items: { type: "string" } },
        connections: { type: "array" },
        raw_sources: { type: "array" },
        reason: { type: "string" }
      },
      required: ["statement"]
    }
  },
  {
    name: "update_node",
    description: "Patch an existing OKF node.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        patch: { type: "object" }
      },
      required: ["id", "patch"]
    }
  },
  {
    name: "delete_node",
    description: "Delete an OKF node: strips inbound connections/parent_hubs from other nodes, removes the OKF file, SQLite row, edges, aliases, FTS entry and asset links, rejects pending proposals referencing it, and commits.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }
      },
      required: ["id"]
    }
  },
  {
    name: "add_relation",
    description: "Add or replace a semantic edge in an OKF node.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        target: { type: "string" },
        relation_type: { type: "string" },
        metadata: { type: "object" }
      },
      required: ["source", "target", "relation_type"]
    }
  },
  {
    name: "create_anchor",
    description: "Create a hub/project anchor and attach child nodes.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        reason: { type: "string" },
        child_node_ids: { type: "array", items: { type: "string" } },
        type: { type: "string" }
      },
      required: ["name", "reason", "child_node_ids"]
    }
  },
  {
    name: "list_proposals",
    description: "List human review proposals.",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string" } }
    }
  },
  {
    name: "create_proposal",
    description: "Create a human review proposal.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        payload: { type: "object" }
      },
      required: ["type", "payload"]
    }
  },
  {
    name: "lint_decay",
    description: "Scan for low-confidence or long-inactive edges and raise decay_review proposals.",
    inputSchema: {
      type: "object",
      properties: {
        inactive_days: { type: "number" },
        low_confidence: { type: "number" },
        very_low_confidence: { type: "number" }
      }
    }
  },
  {
    name: "suggest_anchors",
    description: "Detect repeatedly co-activated node pairs and raise suggest_anchor proposals.",
    inputSchema: {
      type: "object",
      properties: { min_cooccurrence: { type: "number" } }
    }
  },
  {
    name: "list_activation_events",
    description: "List recent retrieval activation events (audit of the feedback loop).",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number" } }
    }
  },
  {
    name: "decide_proposal",
    description: "Apply a human decision to a proposal.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        action: { type: "string" }
      },
      required: ["id", "action"]
    }
  },
  {
    name: "rebuild_index",
    description: "Rebuild SQLite topology from OKF Markdown.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "validate_index",
    description: "Validate OKF Markdown, graph edges and raw references.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "inspect_locks",
    description: "Inspect active mutation locks.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "retry_failed_jobs",
    description: "Retry failed ingest jobs.",
    inputSchema: { type: "object", properties: {} }
  }
] as const;

/** Strip non-JSON values so tool results are always lossless JSON (DSH ToolRuntime
 * rejects undefined fields, NaN/Infinity, sparse arrays, etc.). JSON.stringify
 * already drops undefined object fields; NaN/Infinity are coerced to null. */
function toLosslessJson(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value, (_key, v) =>
    typeof v === "number" && !Number.isFinite(v) ? null : v
  ));
}

export type ToolMode = "full" | "facade";

/**
 * Tool list to register, depending on the desired context footprint.
 * "full" exposes all 22 tools; "facade" exposes 6 slim entry points whose
 * `action` field dispatches to the same implementations.
 */
export function getToolDefinitions(mode: ToolMode): ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return mode === "facade" ? facadeToolDefinitions as unknown as typeof toolDefinitions : toolDefinitions;
}

export async function dispatchTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const db = openDatabase();
  try {
    if (facadeToolDefinitions.some((tool) => tool.name === name)) {
      return toLosslessJson(facadeDispatch(name, args, db));
    }
    return toLosslessJson(dispatchCore(name, args, db));
  } finally {
    db.close();
  }
}

function dispatchCore(name: string, args: Record<string, unknown>, db: NexusDatabase): unknown {
    switch (name) {
      case "search_nodes":
        return searchNodes(db, String(args.query), Number(args.limit ?? 10), args.scope ? String(args.scope) as ScopeSpec : undefined);
      case "get_node": {
        const node = readOkfNode(String(args.id));
        return { ...node, edges: getEdgesForNodes(db, [String(args.id)]) };
      }
      case "activate_context":
        return activateContext(
          db,
          String(args.query),
          Number(args.token_budget ?? 5000),
          { client: "mcp", session: "mcp_session" },
          args.scope ? String(args.scope) as ScopeSpec : undefined
        );
      case "enqueue_ingest":
        return enqueueIngest(String(args.raw_path), String(args.source_client ?? "mcp"), db);
      case "get_ingest_job":
        return getIngestJob(String(args.job_id), db);
      case "run_ingest_job":
        return runIngestJob(String(args.job_id), db);
      case "create_node":
        return createNode(args as Parameters<typeof createNode>[0], { client: "mcp", session: "mcp_session" }, db);
      case "remember":
        return remember(args as Parameters<typeof remember>[0], { client: "mcp", session: "mcp_session" }, db);
      case "update_node":
        return updateNode(String(args.id), args.patch as Parameters<typeof updateNode>[1], { client: "mcp", session: "mcp_session" }, db);
      case "delete_node":
        return deleteNode(String(args.id), { client: "mcp", session: "mcp_session" }, db);
      case "add_relation":
        return addRelation(
          String(args.source),
          String(args.target),
          String(args.relation_type),
          (args.metadata ?? {}) as Parameters<typeof addRelation>[3],
          { client: "mcp", session: "mcp_session" },
          db
        );
      case "create_anchor":
        return createAnchor(args as Parameters<typeof createAnchor>[0], { client: "mcp", session: "mcp_session" }, db);
      case "list_proposals":
        return listProposals(args.status ? String(args.status) : undefined, db);
      case "create_proposal":
        return createProposal(String(args.type), (args.payload ?? {}) as Record<string, unknown>, db);
      case "decide_proposal":
        return decideProposal(String(args.id), String(args.action), db);
      case "lint_decay":
        return generateDecayProposals(db, {
          inactiveDays: args.inactive_days !== undefined ? Number(args.inactive_days) : undefined,
          lowConfidence: args.low_confidence !== undefined ? Number(args.low_confidence) : undefined,
          veryLowConfidence: args.very_low_confidence !== undefined ? Number(args.very_low_confidence) : undefined
        });
      case "suggest_anchors":
        return generateAnchorProposals(db, {
          minCooccurrence: args.min_cooccurrence !== undefined ? Number(args.min_cooccurrence) : undefined
        });
      case "list_activation_events":
        return listActivationEvents(db, args.limit !== undefined ? Number(args.limit) : 50);
      case "rebuild_index":
        return rebuildIndex(db);
      case "validate_index":
        return validateIndex(db);
      case "inspect_locks":
        return inspectLocks(db);
      case "retry_failed_jobs":
        return retryFailedJobs(db);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
}
