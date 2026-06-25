# NexusMemory

NexusMemory is a local-first MCP memory server built around OKF Markdown files, SQLite topology acceleration, Git-backed audit logs, and dialogue-driven updates.

## Quick Start

```bash
npm install
npm run init-storage
npm test
npm run dev
```

The server stores immutable raw inputs in `storage/raw/`, semantic OKF nodes in `storage/index/`, transient ingest analyses in `storage/ingest/`, extracted assets in `storage/assets/`, and audit proposals in `storage/proposals/`.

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
