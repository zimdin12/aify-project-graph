# Working on aify-project-graph

This repository is **public**: keep credentials and tokens (even truncated), personal emails, user-home paths, machine names, usage figures and screen captures out of every commit and PR. Report a published leak to the lead; history rewrites are the operator's call.

The code graph behind aify-dashboard, which is not public: it reads repositories into a local
SQLite database and answers questions about them. What it does is in [README.md](README.md), how to set it up in
[install.md](install.md). Agents ask through the dashboard; do not add tools or skills of its own for them.

## Where things are

| Path | What |
|---|---|
| `bin/apg.js` | the commands: `index`, `provide`, `code-intel` |
| `scripts/lib/provider-*.mjs` | the worker that answers the dashboard; `docs/schemas/` describes the answers |
| `mcp/stdio/ingest/`, `freshness/`, `storage/` | reading a repository, keeping the graph current, the database |
| `mcp/stdio/code-intel/` | the language servers and what they confirm |
| `mcp/stdio/language-registry.js` | the one table of file extensions and what reads them |
| `mcp/stdio/server.js` | what old settings still start: it says that the agent tools are gone, and fails |
| `mcp/stdio/query/verbs/` | what the worker asks a language server or the graph |

## Changes

- `npm test -- <files>` runs tests, `npm test` all of them. Tests that need clangd are skipped without it.
- An answer must never say more than it knows: "not found" says what was searched, and a language server that is still
  reading is named. No answer proves that something has no callers.
- When the extractors give other nodes or links for the same text, raise `EXTRACTOR_VERSION` in
  `mcp/stdio/freshness/orchestrator.js`. Without that, graphs that exist keep the old ones.
- A refresh must equal a full build. `tests/integration/refresh-is-a-build.test.js` compares random edits; run it after
  any change to `freshness/`, `ingest/` or `storage/`.
- Changes to an answer's shape need the schema, and the dashboard's agreement.
- `node scripts/gated-push.mjs` pushes HEAD to main, only when the full suite passed on that commit; `--check` only tells.
  The log and the verdict stay in `.tmp/suite/`; commit nothing for them.

## If something goes wrong

- **Answers are old.** `node bin/apg.js index <project>`, and check that the project has the refresh hooks.
- **`better-sqlite3` does not load.** It was compiled for another system or Node version: `npm rebuild better-sqlite3`,
  with the Node that aify-env uses.
- **A graph looks wrong after everything else.** Delete the project's `.aify-graph/graph.sqlite` and index again. The
  `functionality.json` and `tasks.json` that some projects have beside it are written by people; keep them.
