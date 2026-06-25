# NexusMemory TODO

## P1: Replace Provider Stubs With Real Capabilities

- Add a PDF text extraction provider.
  - Start with `pdf-parse` or a local CLI-backed parser.
  - Preserve the current rule that raw files are read-only.
  - Store only previews, source locators, and OKF summaries, not full raw text in SQLite.
- Add a Vision description provider for image assets.
  - Generate factual descriptions for `asset/image` nodes.
  - Separate visible facts from model assumptions.
  - Keep `metadata-only` as the fallback provider.
- Add semantic retrieval provider support.
  - Keep FTS/BM25 as the default.
  - Add a configurable embedding provider interface.
  - Support local small models or user-supplied embedding APIs without making vectors the source of truth.

## P2: Strengthen Writes, Review, and Conflict Handling

- Complete proposal actions.
  - Implement full graph reference rewrites for `approve_merge`.
  - Persist `keep_independent` suppression decisions.
  - Add actions for relation review, downgrade, delete, and decay review.
- Upgrade the mutation queue.
  - Add a worker loop.
  - Add retry/backoff for failed mutations.
  - Add recovery for interrupted writes.
- Implement Knowledge Merge.
  - Detect non-auto-mergeable OKF conflicts.
  - Create conflict proposals.
  - Add branch-based conflict storage and human resolution flow.
- Harden Git audit handling.
  - Block new writes when the nested OKF index has unresolved changes.
  - Surface audit failures as actionable errors.

## P3: Testing, Performance, and Production Hardening

- Add MCP integration tests that call the stdio server.
- Add CLI command tests for P0 commands.
- Add concurrent write tests for same-node and different-node mutations.
- Add raw read-only policy tests.
- Add batch ingest tests where one failed file does not stop the batch.
- Add performance tests:
  - 1k-node rebuild.
  - 10k-node search.
  - 10k-node context activation.
- Add fixture-based tests for Markdown image extraction.
- Add larger OKF lint coverage for stale low-confidence edges.

## Deferred Product Work

- Build a graphical human audit panel.
- Add high-fidelity PDF layout parsing, such as MinerU-backed extraction.
- Add video keyframe ingest.
- Add multi-user permissions.
- Add cloud sync only if it can preserve local-first data ownership.
