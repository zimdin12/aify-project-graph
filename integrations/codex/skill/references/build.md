# Build the graph, the briefs and the overlays

Two jobs: the full build for a repo with no `.aify-graph/` (or one that has changed throughout), and
the briefs-only refresh after a hand edit to an overlay.

## Full build: starting from nothing

A repo with no `.aify-graph/` cannot answer anything, and the pieces depend on each other: the
briefs are derived from the graph, the feature map is proposed against the graph, the tasks are
linked to the feature map. Doing them out of order means doing several of them twice.

This runs the whole chain in dependency order, once. Use it on a repo that has never been indexed,
or after a change large enough that everything downstream is stale anyway.

**When a narrower job is enough:**
- Just hand-edited `functionality.json`? → the briefs-only refresh in this file (~2-3s)
- Want to refresh the feature map after a refactor? → the feature-map build (`references/feature-map.md`) (~30-60s, LLM proposal + review)
- Sync open tasks from your tracker? → the task sync (`references/tasks.md`) (~10-60s depending on tracker)
- Source code changed, want fresh code graph only? → call `graph_index(force=true)` via MCP (~100ms-5s if incremental, 5s-3min if full rebuild)
- Feature anchors drifted after rename/move? → the anchor repair (`references/feature-map.md`) (~5-15s)

**Timing of the full build:** 30-90s on first run for a typical repo. On subsequent runs, the code graph is incremental (~100ms if nothing changed, seconds if some files edited), brief generation is ~2-3s, functionality proposal is the bottleneck (~30-60s LLM pass).

### Steps

#### 1. Fix repo hygiene before indexing

Do this before the first `graph_health()` / `graph_index()` call. If you skip
it, local build output can pollute the first graph and force a slow rebuild.

- ensure `<TARGET_REPO>/.gitignore` contains:
  - `.aify-graph/`
- if the repo has local build or scratch trees that should never be indexed, add dirs or path/glob patterns to `<TARGET_REPO>/.aifyignore`
  - examples: `build-linux-techlead`, `scratch`, `tmp-local`, `generated/**`, `*.tmp.cpp`
- only use `.aifyinclude` when a default-ignored dir really contains source code

Do not confuse these:
- `.gitignore` keeps derived graph artifacts out of git
- `.aifyignore` keeps extra scratch dirs or path/glob patterns out of the graph
- `.aifyinclude` opts a default-ignored dir back into the graph

If you add or change `.aifyignore` after a graph already exists, run
`graph_index(force=true)` once so previously indexed scratch nodes disappear.

#### 2. Build the code graph

For the full build, use the explicit indexing verb rather than relying on a
read verb to auto-index:

```
graph_index(force=true)
```

This writes the graph snapshot, initial briefs, and unresolved-edge
categorization from one coherent index pass. Takes 5-60 seconds depending on
repo size, longer on large C++ repos. Confirm `indexed: true` and that
`artifacts.briefs` / `artifacts.unresolvedCategorization` do not contain errors.

If the user only wants a cheap source refresh, use `graph_index(force=false)` or
a narrower job instead; this is the full setup/rebuild path.

If it errored with a `better-sqlite3` native-binary complaint, the MCP server's preflight should have auto-rebuilt it on startup — if you still see this error during a tool call, tell the user to run `npm rebuild better-sqlite3` in the aify-project-graph clone manually and stop here.

#### 3. Verify or regenerate the five briefs

`graph_index(force=true)` normally writes the five brief files already. If any
brief file is missing, if `artifacts.briefs` reported an error, or after later
overlay edits, regenerate them with the repo's own aify-project-graph clone:

```bash
node <AIFY_GRAPH_CLONE>/scripts/graph-brief.mjs <TARGET_REPO>
```

This emits `brief.md`, `brief.agent.md`, `brief.onboard.md`, `brief.plan.md`,
`brief.json`, and `unresolved-categorization.json` under
`<TARGET_REPO>/.aify-graph/`.

If you don't know `<AIFY_GRAPH_CLONE>`, look at the MCP config for the `aify-project-graph` server — the `args` entry contains the path.

#### 4. Propose the functionality overlay

Follow `references/feature-map.md`: read `.aify-graph/brief.json`, draft a set of 5-10 features with `anchors.symbols` and `anchors.files` globs, and fill the overlay fields that make the map actually useful on large repos:
- `tests[]`
- `anchors.docs`
- `depends_on`
- `related_to`

Show the user a diff, write `.aify-graph/functionality.json` on confirmation.

Keep the proposal small. 5-10 clear features beats 20 speculative ones. Preserve any existing entries. Do not stop at a skeletal file/symbol map if the active seams still have no tests/docs/relationships.

#### 5. Regenerate briefs with the overlay populated

```bash
node <AIFY_GRAPH_CLONE>/scripts/graph-brief.mjs <TARGET_REPO>
```

Now `brief.plan.md` has a FEATURES section with `open:` / `tests:` / `load:` per feature. This is what makes plan briefs worth using.

#### 6. Optional C++ code-intel import

If the target repo is C++ heavy and has `compile_commands.json` (or
`build/compile_commands.json`), offer the optional precision import. Skip this
by default on small/Pi hosts or repos without a compile database.

Inside an agent session, call `graph_collect_code_intel(language="cpp", scope="all")`:
it collects and imports in one step. From a shell, collect with clangd, then import
and regenerate briefs:

```bash
node <AIFY_GRAPH_CLONE>/bin/apg.js code-intel collect cpp --project-root <TARGET_REPO> --json > <TARGET_REPO>/.aify-graph/cpp-collection.json
node <AIFY_GRAPH_CLONE>/scripts/import-code-intel.mjs <TARGET_REPO> <TARGET_REPO>/.aify-graph/cpp-collection.json
node <AIFY_GRAPH_CLONE>/scripts/graph-brief.mjs <TARGET_REPO>
```

clangd is not bundled: `node <AIFY_GRAPH_CLONE>/bin/apg.js code-intel doctor cpp`
says whether it was found and how to fix it if not. Imported facts carry
`CODE_INTEL` provenance. They improve C++ routing precision, but the base graph
works without them.

Legacy v0.1 path, a source scan with no compiler behind it. Use it only when
clangd cannot run on this host:

```bash
node <AIFY_GRAPH_CLONE>/tools/code-intel/cpp-clangd/extract.mjs <TARGET_REPO>
node <AIFY_GRAPH_CLONE>/scripts/import-code-intel.mjs <TARGET_REPO> <TARGET_REPO>/.aify-graph/code-intel/cpp-clangd.jsonl
```

#### 7. Offer the task sync when a tracker MCP is present

The task sync (`references/tasks.md`) turns the graph from a static map into a daily-use tool. It activates per-feature open-task lines in `brief.plan.md`, makes the bug walk (`references/walk-bugs.md`) usable, cross-validates feature↔task bindings, and populates the dashboard's task layer.

Task sync is not just about coverage. Ask the writer to preserve attribution quality:
- `link_strength: strong|mixed|broad`
- auditable `evidence` prefixes like `tag:`, `commit:`, `branch:`, `path:`, `title:`, `spec:`

That lets the briefs distinguish hard code-anchored tasks from broad/spec planning links.

Check for a tracker MCP in the active session (names matching `clickup`, `asana`, `linear`, `jira`, or `github`). If one is connected:

> "I can sync your tracker's open tasks into `.aify-graph/tasks.json` now so the plan brief shows per-feature open work. Do it now? (takes 10-60s)"

Proceed on confirmation. Skip silently if no tracker MCP is detected — this stays optional.

#### 8. Done — tell the user how to use it

Short summary:
- "Paste `.aify-graph/brief.agent.md` into session prompts for orient-shaped work."
- "Paste `.aify-graph/brief.plan.md` before change-planning."
- "Use `graph_packet(target='feature:<id>', mode='plan|debug|review|audit')` for a compact workflow-specific context packet."
- "Use `graph_pull(node='...')` for cross-layer context on a specific file, feature, symbol, or task."
- "If `brief.plan.md` still says the overlay is thin, enrich `tests[]`, `anchors.docs`, `depends_on`, `related_to`, and task-link evidence before expecting the map to dominate."
- "Ask for a full graph rebuild whenever the repo changes significantly or you want to refresh the overlay."

### What NOT to do

- Don't create functionality.json entries without anchoring each to something that actually exists in the graph.
- Don't skip step 4 — the plan brief is useless without the overlay populated.
- Don't run graph index in parallel with brief generation (they share a file lock).
- Don't invent tasks.json entries — only use a real task source.

## Briefs only: you changed the overlay and the briefs still say the old thing

The briefs are DERIVED. Nothing recomputes them when you edit `functionality.json` or
`tasks.json` by hand, so the file you just corrected and the summary every agent actually reads
now disagree — and the summary wins, because it is the thing that gets read.

★ THAT IS THE FAILURE THIS PREVENTS, AND IT IS SILENT. A brief regenerated from a stale overlay is
not wrong in any way that shows; it is simply describing the repo as it was before your edit. No
error, no warning, and the next reader trusts it.

Takes 2-5 seconds. No re-indexing, no functionality proposal — it reads what is already there and
recomputes what is derived from it.

**When this is not the job:** the CODE changed, not the overlay → `graph_index`, because the briefs
are downstream of a graph that is itself now stale. And if you are unsure which moved, `graph_health`
answers it in one call.

### When this is right

- User edited `.aify-graph/functionality.json` directly and wants the brief to pick up changes
- User edited `.aify-graph/tasks.json` (e.g. after running the task sync (`references/tasks.md`)) and wants the per-feature task lines in `brief.plan.md` updated
- User just ran `graph_index(force=true)` and wants briefs to match the fresh graph
- Anything where the code graph is already correct but the briefs need a refresh

### When it is a different job

- `.aify-graph/` doesn't exist yet, or `graph.sqlite` is missing → the full build in this file
- Code changed, index may be stale → `graph_index(force=true)` first, then this refresh
- Features are outdated after a refactor → the feature-map build (`references/feature-map.md`) (proposes new content), then this refresh

### Steps

#### 1. Locate the aify-project-graph clone

Look at the MCP config entry for `aify-project-graph` — the `args` entry contains the absolute path to `mcp/stdio/server.js`. The clone root is that path minus `/mcp/stdio/server.js`.

If you cannot find it, ask the user for the install path.

#### 2. Run the brief generator

```bash
node <CLONE_PATH>/scripts/graph-brief.mjs <TARGET_REPO>
```

Output should show five file sizes, one unresolved-category summary line, and `wrote to <TARGET_REPO>/.aify-graph/`. Typical size (post-2026-04-21 Phase 1+3): `brief.agent.md` 300-1100 tokens (TOOLING / COVERS / EXPORTS / INTERNAL_HUBS / PATHS sections — PATHS adds 200-400 tokens when EXPORTS resolve to traceable handlers); `brief.plan.md` 300-600 tokens when functionality.json is populated, ~70 tokens when empty. If `brief.agent.md` exceeds ~1200 tokens the repo likely has an unusually large public API surface (many MCP verbs or routes) — inspect EXPORTS + PATHS sections.

#### 3. Sanity-check the result

Tell the user the new sizes and whether the plan brief picked up changes. Examples:

- "Regenerated briefs. `brief.plan.md` is now 558 tokens (was 310) — per-feature task lines from your tasks.json were added."
- "Regenerated briefs. `brief.plan.md` is 70 tokens — still empty because `functionality.json` has no features yet. Run the feature-map build (`references/feature-map.md`) first."
- "Regenerated briefs. `TRUST` line changed from `ok` to `weak: 2 features with stale anchors (auth, billing)` — run the anchor repair (`references/feature-map.md`) to fix."

### What NOT to do

- Don't run `graph_index(force=true)` here — that's a different scope. If code is stale, tell the user to do it first.
- Don't edit `functionality.json` or `tasks.json` here — those are user-curated.
- Don't regenerate if the previous output already matches what the user wanted — the brief generator is content-hash-guarded and skips unchanged files, but running the command anyway is cheap noise.
