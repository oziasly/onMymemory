# NexusMemory

> 中文版（更完整、含取舍与局限）：[README.zh-CN.md](README.zh-CN.md)

NexusMemory is a local-first MCP memory server built around OKF Markdown files, SQLite topology acceleration, Git-backed audit logs, and dialogue-driven updates.

## Requirements

- Node.js 22.15+ (session-log reading uses the zlib zstd APIs added in Node 22.15)
- npm 10+
- Git available on `PATH`

## Quick Start

```bash
npm install --registry=https://mirrors.cloud.tencent.com/npm/
npm run init-storage
npm test
# Observable result (the store starts empty, so the first call returns []):
npm run --silent search-nodes -- "yellow light" 3
npm run --silent remember -- "Yellow is the transition signal before red." claim
npm run --silent activate-context -- "yellow light" 1200
```

`npm run dev` is the stdio MCP server: it prints nothing and waits for a client,
so it is deliberately not on the quick-start path.

The server stores immutable raw inputs in `storage/raw/`, semantic OKF nodes in `storage/index/`, transient ingest analyses in `storage/ingest/`, extracted assets in `storage/assets/`, and audit proposals in `storage/proposals/`.

## Storage Layout

- `storage/raw/`: place source PDFs, Markdown, text, code, HTML, and image files here. NexusMemory treats this layer as read-only.
- `storage/index/`: OKF Markdown semantic index. This directory is initialized as its own local Git repo by `npm run init-storage`.
- `storage/assets/`: extracted or copied image assets from raw sources.
- `storage/ingest/`: persisted two-step ingest analysis JSON.
- `storage/proposals/`: human review proposals.
- `storage/nexus.db`: SQLite topology and retrieval cache. It is rebuildable and not committed.

## Architecture

NexusMemory is a three-layer system: MCP/CLI surface → core domain logic →
dual storage (Markdown source of truth + SQLite derived index).

```text
MCP clients (Cursor / Claude Code / Windsurf / DSH plugin)  and  src/cli/*
        │   6 facade tools (NEXUS_TOOL_MODE=facade) or 22 full tools
        ▼
src/server   facade.ts · mcp-server.ts · tools.ts     tool registration & dispatch
        ▼
src/core
  evolution.ts           write path: create/update/delete node, relations, anchors
  graph.ts               retrieval: exact / alias / LIKE / FTS passes + scoring
  context-activation.ts  seed lookup → edge expansion → prompt package
  proposals.ts           merge/conflict/decay proposals + similarity detection
  scope.ts               user/ & project:<pid> planes (id prefix + SQL filter)
  okf.ts                 OKF Markdown read/write/validate (source of truth)
  ingest.ts · assets.ts · feedback.ts · audit.ts · locking.ts · conflicts.ts
        ▼
src/storage
  storage/index/   OKF Markdown nodes, own Git repo  ← source of truth
  storage/nexus.db SQLite index (WAL), rebuildable    ← derived cache
```

Source layout: `src/cli/` (npm-run commands), `src/core/` (domain logic),
`src/server/` (MCP stdio server + tool facade), `src/storage/` (persistence),
`src/types/` (shared schema).

Every write follows the same pipeline: mutation queue entry → file lock →
write the OKF Markdown file → one SQLite transaction syncing the index →
one Git commit in the index repo. The Markdown files are the source of
truth; `storage/nexus.db` can be deleted and rebuilt at any time with
`npm run rebuild-index` (`validate-index` re-checks node/reference integrity
against the same files).

### SQLite index (storage/nexus.db)

Opened in WAL mode with foreign keys on (`src/storage/sqlite.ts`). Scoping is
**not** stored in the schema — planes are derived from the node id prefix at
query time.

| Table | Purpose |
|---|---|
| `nodes` | one row per OKF node (id, name, type, raw_file_path, yaml_metadata) |
| `edges` | `parent_hubs` (as `part_of`) + `connections`; unique per (source, target, relation_type); confidence/weight/decay for the feedback loop |
| `aliases` | node aliases plus `normalized_alias` for exact alias lookup |
| `node_fts` | FTS5 virtual table (`id UNINDEXED, name, aliases, summary, bigrams`); `bigrams` holds Han 2-grams of **name, aliases and summary** |
| `facts` | single-valued slots (version / ip / port / hostname) per node, keyed by `subject_key` + slot; conflict detection queries this instead of scanning files |
| `raw_sources`, `ingest_jobs`, `assets` | ingest pipeline state |
| `proposals`, `mutation_queue`, `locks` | human review, durable mutations, concurrency |
| `activation_events`, `suppressed_pairs` | retrieval feedback loop material |

Write path (`create_node` / `update_node` / `remember`): after the Markdown
file is written, `upsertNode` syncs `nodes`, `aliases`, `node_fts`, `facts` and
`edges` in a single transaction; `delete_node` removes the corresponding
edges/aliases/FTS/facts/asset rows. Detection reads `facts` plus a bounded FTS
pool, so a write costs the same whether the library holds 200 or 2000 nodes. `rebuild_index` re-derives all of it from the
Markdown files, across all scopes.

Retrieval (`search_nodes`) runs four passes and fuses them with reciprocal rank
fusion, so a node several passes agree on outranks one only a single pass found:

| Pass | Mechanism |
|---|---|
| exact | id or name equality |
| alias | normalized alias equality |
| like | `%query%` on id and name |
| fts | FTS5 bm25; each token expands to `token*` plus CJK 2-gram phrases |

Each pass is capped (`max(2 * limit, 20)`) before fusion so one over-eager arm
cannot crowd the others out; `score = sum(1 / (60 + rank))`, and every candidate
carries a `per_path` list (arm, rank, contribution) so a ranking can be audited.
The quality penalty is applied once, after fusion. The scope filter is appended
to every pass.

`activate_context` packs nodes into the token budget: a node whose body does not
fit degrades to a one-line index entry rather than disappearing, and the number
of fully pruned nodes is reported.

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

CJK recall: the FTS `bigrams` column indexes Han 2-grams of node **names and
aliases**, so partial/overlapping queries like "黄灯策略" recall the longer
name "黄灯运行策略". Coverage note: CJK words that appear only in the summary
body are not yet recallable (summaries are FTS-indexed as plain text, not
bigram-expanded). Run `npm run rebuild-index` once after upgrading to populate
the bigram column.

Audit the retrieval feedback loop (PRD §3.4.2/§3.5.4/§5.3/§7.3):

```bash
npm run lint-retrieval -- decay      # raise decay_review proposals for stale edges
npm run lint-retrieval -- anchors    # raise suggest_anchor proposals for co-activated pairs
npm run lint-retrieval -- events     # list recent activation events
npm run lint-sources                 # raise review_source proposals for changed/missing raw files
npm run memory-index -- project:nexusmemory 400  # small, deterministic resident index
npm run memory-index -- project:nexusmemory 400 --sources  # also scan source freshness
```

Run the reproducible benchmarks (temporary stores, budget assertions):

```bash
npm run build && npm run bench        # write / recall / token budgets
npm run bench -- --quick              # smaller, what CI runs
```

Repair historical damage (empty edges, unknown node types, dangling anchors); dry-run by default:

```bash
npm run repair-index            # report only
npm run repair-index -- --apply # write, one Git commit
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
- `lint-sources` raises `review_source` proposals when a node's `raw_sources[].sha256` no longer matches the file on disk (or the file is gone). A human can `mark_stale` (keep the content, flag it for review), `accept_current_source` (refresh the sha after checking the new content), or `dismiss_source_review`.
- `activate_context` verifies source hashes on read (cached by size/mtime), prints a warning for changed/missing sources, and downweights those nodes instead of hiding them.
- A human `keep_independent` ruling is persisted (`suppressed_pairs`) so similarity detection stops nagging about that pair.

MCP tools: `create_proposal`, `lint_decay`, `suggest_anchors`, `list_activation_events`.

## Resident Memory Index

`buildMemoryIndex` renders a small, deterministic index (recent decisions, hubs,
recent updates, pending reviews) from the SQLite index — no LLM, no writes,
budgeted in tokens:

```bash
npm run memory-index -- project:nexusmemory 400
npm run memory-index -- project:nexusmemory 400 --sources
```

MCP callers can use `nexus_query` with `action: "index"` and the same `scope` /
`token_budget` fields. The index only carries ids and one-line context; full
text still comes from `nexus_query get` / `search`. This is the "small resident
index + on-demand detail" layer, not a replacement for retrieval.

## Dialogue-Driven Memory (`remember`)

Settle a fact from conversation into the index (PRD §3.3) — the natural way for
an AI to persist what matters mid-dialogue:

```json
{
  "statement": "服务默认端口是 3000。",
  "type": "claim",
  "source": "config/default.yml:12",
  "observed_at": "2026-12-01T00:00:00Z",
  "fact_kind": "config",
  "parent_hubs": ["projects/nexusmemory"]
}
```

- Node name is auto-derived from the first sentence (or pass `name` explicitly).
- `fact_kind: "config"` marks a durable configuration fact and requires `source` or `raw_sources`; `fact_kind: "state"` marks current state and defaults `observed_at` to now.
- `source` is human-readable provenance (URL / doc path / config key); it is separate from `source_type` (category) and `raw_sources` (hashed files).
- Full write pipeline: mutation queue, file lock, similarity detection (merge
  proposals), SQLite sync, one Git commit.
- Idempotent: re-remembering the same fact reuses the existing node (`reused: true`).
- CLI: `npm run remember -- "some fact" [type] [name] --source <ref> --observed-at <ISO> --kind config|state`.

## Memory Provenance, Low-Confidence Downweighting, and Conflict Prompts

To avoid amplifying wrong knowledge, every OKF node can carry provenance metadata:

- `confidence`: 0-1 node-level confidence.
- `source_type`: `raw` | `conversation` | `inference` | `human_confirmed` | ...
- `verified_by`: `user` | `ai` | `raw` | `none` | ...
- `verified_at`: optional timestamp of human/AI verification.
- `source`: human-readable source reference (URL / doc path / config key).
- `observed_at`: when the fact was observed (distinct from `created_at`).
- `fact_kind`: `config` (durable configuration) or `state` (current state).

`remember` defaults conversation memory to `confidence: 0.5`,
`source_type: "conversation"`, `verified_by: "none"`. Ingest-created file and
asset nodes are marked `source_type: "raw"`.

At query time:

- `activate_context` annotates each node in the prompt with `Source type`,
  `Confidence`, `Verified by`, `Raw sources`, and `Evidence edges`.
- `search_nodes` lowers the score of low-confidence, source-less memory so
  weak/unverified claims are less likely to crowd out raw-backed knowledge.

### Inconsistency detection (`src/core/conflicts.ts`)

The system never decides which statement is *true*; it only records what
*relation* holds, and humans keep the final ruling (PRD §3.3.3).

- **Structured slots.** Only single-valued facts are compared — `version`,
  `ip`, `port`, `hostname` — each with an *owner* taken from the nearest
  identifier (`macOS 15.6.1` and a project `v0.2` are different owners, so they
  never conflict). A slot with several values on either side is skipped as
  ambiguous, and loopback addresses are ignored.
- **Mechanical orderings are resolved automatically.** Same owner + same slot +
  different value + newer timestamp + not-worse provenance ⇒ a `supersedes`
  edge is written and the older node is kept as history. Nothing is deleted.
- **Only unorderable cases reach a human.** Same timestamp, a better-verified
  older record, or an unconfirmed owner ⇒ a `conflict_review` proposal carrying
  both values and their provenance. At most one proposal per existing node.
- **Negation only counts when the wording otherwise matches.** "黄灯是…" vs
  "黄灯不是…" is evidence; a stray 不/非/无 in unrelated prose is not.

Human rulings: `keep_contradiction` (keep both, mark `contradict`),
`supersede` (mark `supersedes`), `dismiss_conflict` (not a conflict).

## Scopes: User-Level vs Project-Level (PRD §12)

Knowledge is organized into planes by node id prefix:

| Plane | id prefix | Purpose |
|---|---|---|
| User | `user/` | cross-project personal knowledge (preferences, habits) |
| Project | `projects/<pid>/` | one project's knowledge; `projects/<pid>` is its hub |
| Legacy global | (none) | pre-scoping nodes, visible in every scope |

- `search_nodes` / `activate_context` accept an optional `scope` (`"user"` or
  `"project:<pid>"`); default searches everything.
- Scoping has no dedicated storage: `scope.ts` derives a node's plane from its
  id prefix and every retrieval pass gets a SQL filter on the id column
  (`user/...` / `projects/<pid>/...`); unprefixed legacy nodes stay visible in
  every scope.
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

### Load by default on every `dsh web` start

`--patch` is a per-invocation overlay — dsh composes layers in the order
bundles → profile patch → home patch → `--patch`, and does not remember CLI
patches. To make the plugin load by default, put the same insert into dsh's
**profile patch layer** (`~/.dsh/profiles/web/cordis.patch.yml`); it is
applied on every start and watched by HMR (editing the file hot-reloads the
composition — no restart needed, though code changes still require
`npm run build` because the plugin imports compiled `dist/`):

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- insert:
    - id: nexusmemory
      name: /Users/oziaslyz/Documents/onMymemory/dsh-plugin/index.js
      config:
        storageRoot: /Users/oziaslyz/Documents/onMymemory
        toolTimeoutMs: 60000
        # project: my-project   # declare the current project id (optional)
```

Alternatives: `~/.dsh/cordis.patch.yml` (applies to every profile) or a real
bundle install via `dsh plugin --profile web add` (needs pnpm).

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

### Running & restarting

`npm run dev` is a **stdio** server: no daemon, no port. The MCP client spawns
it as a subprocess when the session starts and kills it with the session, so
there is nothing to start manually — "starting" means connecting from a client
(configs below), and **restarting happens on the client side**:

- **Cursor**: MCP settings → toggle `nexusmemory` off and on (or restart Cursor).
- **Claude Code**: `/mcp` → select `nexusmemory` → reconnect (or start a new session).
- **Windsurf**: restart the server from its MCP settings (or restart Windsurf).
- **DSH plugin**: runs in-process from compiled `dist/src/server/tools.js` —
  after code changes run `npm run build` **first**, then restart
  `dsh web --patch ...`.

MCP mode runs the TypeScript source via `tsx`, so code changes there need only
a client-side restart, no build. All clients share the same `storage/` directory,
so memory written from one client is visible to the others immediately.

### Tool modes: slim facade (default) vs full

To keep the model's context window small, the server registers **6 facade
tools by default** (`NEXUS_TOOL_MODE=facade`); set `NEXUS_TOOL_MODE=full` to
register all 22:

| Facade tool | `action` values |
|---|---|
| `nexus_query` | `search` \| `get` \| `activate` |
| `nexus_remember` | — (settle a fact) |
| `nexus_write` | `create_node` \| `update_node` \| `add_relation` \| `create_anchor` |
| `nexus_review` | `list` \| `decide` \| `create` \| `lint_decay` \| `suggest_anchors` \| `events` |
| `nexus_ingest` | `enqueue` \| `get_job` \| `run_job` \| `retry` |
| `nexus_maintain` | `rebuild` \| `validate` \| `inspect_locks` |

Measured footprint: 6 tools ≈ 68% of the 21-tool definition size they replaced,
and the model only has to pick among 6 names instead of 22. The DSH plugin honours the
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
- CJK recall covers names, aliases and summaries through 2-gram expansion; there is
  still no embedding track, so paraphrase without shared characters is unreachable.
- Scope filtering is SQL `LIKE` on the id column (plus post-FTS row filtering);
  it does not use an index — fine at current data scale, revisit at tens of
  thousands of nodes.
- Source freshness checks only cover files under `storage/raw`; files larger
  than 64 MiB are reported as `unverified` rather than hashed inline. A changed
  source is flagged and downweighted, never silently re-ingested.
