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

Review proposals:

```bash
npm run list-proposals
npm run list-proposals -- pending
npm run decide-proposal -- <proposal_id> alias_absorb
```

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
