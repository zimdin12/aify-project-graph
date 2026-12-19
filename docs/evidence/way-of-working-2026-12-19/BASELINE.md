# aify-project-graph baseline for the way-of-working run

Taken 2026-12-19/20 by graph-tech-lead for the cross-team way-of-working proposal (planetary_golf
`docs/plans/way-of-working.md`). Each number has the command that reproduces it.

## Numbers

| Measure | Value | Command |
|---|---|---|
| Files changed, 2026-11-19 to 2026-12-19 | 122 distinct files in 32 commits: 54 outside `docs/` and `tests/` (mcp 27, scripts 14, integrations 8, five others), 60 tests, 8 docs | `git log --since=2026-11-19 --until=2026-12-20 --name-only --format= \| sort -u` |
| Full gate on 7783b6b8 (18 Dec) | 405 s; 582 test files; 4,690 passed, 4 skipped | `node scripts/gate-receipt.mjs`, receipt kept outside the repo |
| Served MCP instructions, before the cut | 16,361 bytes (14,334 static text plus this repo's seed) | `node scripts/surface-receipts.mjs`, at efc23062 |
| Served MCP instructions, after the cut | 5,424 bytes (3,396 static text plus seed) | same command, on the cut commit |
| tools/list, default profile (unchanged) | 25,809 bytes, 16 verbs | same command |
| tools/list, lean profile (Codex, OpenCode) | 11,762 bytes, 6 verbs | same command |
| graph-* skills used since 2026-09-20 | 0 Skill-tool calls and 0 typed slash commands, across 873 Claude Code transcripts on this PC. Controls in the same scan: stevens-way-code 329 calls, blast-radius 8, aify-project-graph 8; typed /color 798, /unslop 3 | grep over `~/.claude/projects/**/*.jsonl` newer than 2026-09-20 for `"name":"Skill","input":{"skill":"…"` and `<command-name>/…</command-name>` |

Not seen: Codex, Hermes and OpenCode sessions keep no transcripts here, so skill use on those hosts is not counted.
How a host bills the served bytes is the host's business: Claude Code injects the instructions into every session and
defers the tool descriptions behind ToolSearch, so on that host the instructions are the always-loaded part.

## What would prove the change wrong

After a couple of days of work under the new rules:
- APG's share of product files changed does not rise above 54 of 122 over a comparable span; or
- an agent misreads an answer that the removed instruction text would have prevented: an absence claim from a
  FLOOR, a missed `ToolSearch "graph"`, or a stale "not found" treated as gone. The replaced text is in
  `docs/server-instructions-long-form.md`, so the revert is one file; or
- the served instructions grow back past 4,096 bytes of static text (`tests/unit/server-instructions.test.js` fails
  first).
