# NexusMemory

NexusMemory is a local-first MCP memory server built around OKF Markdown files, SQLite topology acceleration, Git-backed audit logs, and dialogue-driven updates.

## Requirements

- Node.js 20+
- npm 10+
- Git available on `PATH`

## Quick Start

```bash
npm install --registry=https://mirrors.cloud.tencent.com/npm/
npm run init-storage
npm test
npm run dev
```

The server stores immutable raw inputs in `storage/raw/`, semantic OKF nodes in `storage/index/`, transient ingest analyses in `storage/ingest/`, extracted assets in `storage/assets/`, and audit proposals in `storage/proposals/`.

## Storage Layout

- `storage/raw/`: place source PDFs, Markdown, text, code, HTML, and image files here. NexusMemory treats this layer as read-only.
- `storage/index/`: OKF Markdown semantic index. This directory is initialized as its own local Git repo by `npm run init-storage`.
- `storage/assets/`: extracted or copied image assets from raw sources.
- `storage/ingest/`: persisted two-step ingest analysis JSON.
- `storage/proposals/`: human review proposals.
- `storage/nexus.db`: SQLite topology and retrieval cache. It is rebuildable and not committed.

## Common Commands

Initialize local storage and the nested OKF index repository:

```bash
npm run init-storage
```

Rebuild SQLite from OKF Markdown:

```bash
npm run rebuild-index
```

Validate OKF nodes and references:

```bash
npm run validate-index
```

Enqueue and run a raw file ingest job:

```bash
npm run enqueue-ingest -- storage/raw/example.md
npm run run-ingest-job -- <job_id>
```

Search nodes and activate context:

```bash
npm run search-nodes -- "yellow light" 10
npm run activate-context -- "yellow light policy" 5000
```

CJK recall: FTS indexes Han 2-grams, so partial/overlapping queries like
"黄灯策略" recall the longer name "黄灯运行策略". Run `npm run rebuild-index`
once after upgrading to populate the bigram column.

Audit the retrieval feedback loop (PRD §3.4.2/§3.5.4/§5.3/§7.3):

```bash
npm run lint-retrieval -- decay      # raise decay_review proposals for stale edges
npm run lint-retrieval -- anchors    # raise suggest_anchor proposals for co-activated pairs
npm run lint-retrieval -- events     # list recent activation events
```

Review proposals:

```bash
npm run list-proposals
npm run list-proposals -- pending
npm run decide-proposal -- <proposal_id> alias_absorb
```

## Retrieval Feedback Loop

Every `activate_context` call leaves a trace that makes the memory richer over time:

- Edges that entered the context package get `last_activated_at` refreshed (PRD §5.3).
- Edges whose both endpoints were co-activated gain `weight += 0.05` (Hebbian-style, capped at 1).
- Each activation is recorded in `activation_events` (SQLite), the raw material for co-occurrence mining.
- `lint-retrieval decay` raises `decay_review` proposals for low-confidence / long-inactive / evidence-less edges (`contradict` edges are never auto-decayed).
- `lint-retrieval anchors` raises `suggest_anchor` proposals for node pairs repeatedly activated together.
- A human `keep_independent` ruling is persisted (`suppressed_pairs`) so similarity detection stops nagging about that pair.

MCP tools: `create_proposal`, `lint_decay`, `suggest_anchors`, `list_activation_events`.

## Dialogue-Driven Memory (`remember`)

Settle a fact from conversation into the index (PRD §3.3) — the natural way for
an AI to persist what matters mid-dialogue:

```json
{ "statement": "黄灯是红灯前的过渡信号，车辆应减速准备停止。", "type": "claim", "parent_hubs": ["projects/nexusmemory"] }
```

- Node name is auto-derived from the first sentence (or pass `name` explicitly).
- Full write pipeline: mutation queue, file lock, similarity detection (merge
  proposals), SQLite sync, one Git commit.
- Idempotent: re-remembering the same fact reuses the existing node (`reused: true`).
- CLI: `npm run remember -- "some fact" [type] [name]`.

## Memory Provenance, Low-Confidence Downweighting, and Conflict Prompts

To avoid amplifying wrong knowledge, every OKF node can carry provenance metadata:

- `confidence`: 0-1 node-level confidence.
- `source_type`: `raw` | `conversation` | `inference` | `human_confirmed` | ...
- `verified_by`: `user` | `ai` | `raw` | `none` | ...
- `verified_at`: optional timestamp of human/AI verification.

`remember` defaults conversation memory to `confidence: 0.5`,
`source_type: "conversation"`, `verified_by: "none"`. Ingest-created file and
asset nodes are marked `source_type: "raw"`.

At query time:

- `activate_context` annotates each node in the prompt with `Source type`,
  `Confidence`, `Verified by`, `Raw sources`, and `Evidence edges`.
- `search_nodes` lowers the score of low-confidence, source-less memory so
  weak/unverified claims are less likely to crowd out raw-backed knowledge.

When a new knowledge node contains negation and overlaps an existing same-scope
claim/decision/concept, `create_node`/`remember` automatically raises a
`conflict_review` proposal for human ruling.

## Scopes: User-Level vs Project-Level (PRD §12)

Knowledge is organized into planes by node id prefix:

| Plane | id prefix | Purpose |
|---|---|---|
| User | `user/` | cross-project personal knowledge (preferences, habits) |
| Project | `projects/<pid>/` | one project's knowledge; `projects/<pid>` is its hub |
| Legacy global | (none) | pre-scoping nodes, visible in every scope |

- `search_nodes` / `activate_context` accept an optional `scope` (`"user"` or
  `"project:<pid>"`); default searches everything.
- Cross-plane edges bridge planes: activating a project scope pulls in `user/`
  nodes connected by edges.
- Similarity detection is per-scope (no cross-plane merge proposals).

```bash
npm run search-nodes -- "插件" 10                          # all planes
npm run search-nodes -- "插件" 10 "user"                   # user plane only
npm run search-nodes -- "插件" 10 "project:nexusmemory"    # one project
npm run activate-context -- "插件" 5000 "project:nexusmemory"
```

## DeepSeek Harness Plugin

`dsh-plugin/` turns NexusMemory into a native DeepSeek Harness plugin: all MCP tools are
registered on `ctx.tools` (no `mcp__` prefix) by reusing the compiled `dist/src/server/tools.js`
— no subprocess, shared storage.

Development overlay (no pnpm needed):

```bash
npm run build
dsh web --patch /Users/oziaslyz/Documents/onMymemory/dsh-plugin/cordis.patch.dev.yml
```

Installable bundle (needs pnpm):

```bash
dsh plugin --profile web add /Users/oziaslyz/Documents/onMymemory/dsh-plugin
```

Plugin config: `storageRoot` (defaults to `NEXUS_ROOT` or the dsh working directory) and
`toolTimeoutMs` (default 60000).

## MCP Server

Run the local server with:

```bash
npm run dev
```

Expose it to an MCP client as a stdio server command:

```json
{
  "command": "npm",
  "args": ["run", "dev"]
}
```

### Tool modes: slim facade (default) vs full

To keep the model's context window small, the server registers **6 facade
tools by default** (`NEXUS_TOOL_MODE=facade`); set `NEXUS_TOOL_MODE=full` to
register all 21:

| Facade tool | `action` values |
|---|---|
| `nexus_query` | `search` \| `get` \| `activate` |
| `nexus_remember` | — (settle a fact) |
| `nexus_write` | `create_node` \| `update_node` \| `add_relation` \| `create_anchor` |
| `nexus_review` | `list` \| `decide` \| `create` \| `lint_decay` \| `suggest_anchors` \| `events` |
| `nexus_ingest` | `enqueue` \| `get_job` \| `run_job` \| `retry` |
| `nexus_maintain` | `rebuild` \| `validate` \| `inspect_locks` |

Measured footprint: 6 tools ≈ 68% of the 21-tool definition size, and the
model only has to pick among 6 names instead of 21. The DSH plugin honours the
same `mode` config (`facade` default, `full` to opt out).


### Cursor

Add NexusMemory as a local stdio MCP server in Cursor's MCP settings:

```json
{
  "mcpServers": {
    "nexusmemory": {
      "command": "npm",
      "args": ["run", "dev"],
      "cwd": "/Users/oziaslyz/Documents/onMymemory"
    }
  }
}
```

### Claude Code

Register the same stdio command in Claude Code's MCP configuration:

```json
{
  "mcpServers": {
    "nexusmemory": {
      "command": "npm",
      "args": ["run", "dev"],
      "cwd": "/Users/oziaslyz/Documents/onMymemory"
    }
  }
}
```

### Windsurf

Use a local MCP server entry with the repository as `cwd`:

```json
{
  "mcpServers": {
    "nexusmemory": {
      "command": "npm",
      "args": ["run", "dev"],
      "cwd": "/Users/oziaslyz/Documents/onMymemory"
    }
  }
}
```

## Current Limits

- PDF extraction is provider-ready but not yet backed by a high-fidelity parser.
- Image nodes currently use metadata-only descriptions unless a Vision provider is added.
- Semantic vector retrieval has provider extension points; FTS/BM25 is the active default.
