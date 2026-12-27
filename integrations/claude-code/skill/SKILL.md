---
name: aify-project-graph
description: Use for code-structure questions in a repo that has `.aify-graph/` — the precomputed briefs answer orientation questions and often avoid 2-5 shell calls. Also use when planning changes, tracing execution, or pulling cross-layer context. Prefer static briefs first; use live verbs only for precision queries the brief cannot answer. Also has the steps to generate project graphs (when `.aify-graph/` is missing), refresh briefs, build or edit the feature map and task overlay, walk bugs in dependency order, and open the graph dashboard.
---

# aify-project-graph

The graph is a **map**, not the source of truth. Use it to choose which files to read, then read them before you change code.

## Rules that prevent a wrong deletion

- **No answer from this graph proves that nothing uses something.** `evidence.exhaustive` is withheld on every call, and no other field licenses "no callers", "dead code" or "safe to delete". An empty result is not proof.
- **Before a deletion, a rename or a signature change, search the text too** (`rg`), and for a deletion follow the `safe-to-delete` skill. A text search covers only the files it searched: look by hand for callers through strings, generated code and other languages.
- **`graph_impact` and `graph_callers` list candidates, and can be wrong both ways.** Links without `[lsp✓]` are matched by name. They *miss* dynamic calls: C++ virtual and cross-file calls, PHP traits and Eloquent builders, registries, callbacks. In one bench `graph_impact` returned 2 callers where grep found about 65, and the agent wrongly said "go". They *add* calls to another function of the same name: a symbol called `has` collects every `Map.has`. Read the CONFIDENCE footer on a short list and on a long one.
- **Only locations from a language server are a floor:** `code_intel_references`, and links marked `[lsp✓]`. Each one is real, and some may be missing.
- **`[lsp✓]` / `LSP_VERIFIED` is about one link.** A language server confirmed it, so do not grep it again. It says nothing about missing links, nor whether the index was ready.
- **A stale "not found" is not proof that a symbol is gone.** Run `graph_index()` and ask again.
- **An empty feature or task list** means nobody recorded one, not that there is none.
- **Read `evidence.cause`** to see what limited an answer. Ignore `degraded` and `operationallyDegraded`: they are set on nearly every answer. `references/code-intel.md` explains the causes.
- **Read a line before you cite it.** Verbs print line numbers with confidence even when the index is weak. Otherwise write `file.ext:~42 (unverified)`.

## Read the brief before exploring the code

When you need the shape of this code, check whether the repo has a graph before exploring with shell:

```bash
ls .aify-graph/brief.agent.md 2>/dev/null
```

- To get to know the repo: `brief.agent.md` (300-1100 tokens: entry points, exports, subsystems, features, execution paths, tests, trust) or the shorter `brief.onboard.md`.
- To plan a change: `brief.plan.md` (`open:` / `tests:` / `load:` per feature).

A brief states its own age. One that says `STALE` describes older code.

## Jobs with their own steps

Read the file for the job before starting it. Paths are relative to this skill's folder.

| The job | Read |
|---|---|
| `.aify-graph/` is missing, or the user says "generate project graphs" or "rebuild everything" | `references/build.md` |
| An overlay was edited by hand and the briefs need to catch up | `references/build.md`, "Briefs only" |
| Build or refresh the feature map, repair anchors after a rename or move, or add, link, rename, merge or remove one feature | `references/feature-map.md` |
| Sync open tasks from a tracker, or change one task in the overlay | `references/tasks.md` |
| Fix open bugs in feature dependency order | `references/walk-bugs.md` |
| A person wants to see the graph | `references/dashboard.md` |
| Add LLM-written file summaries and architecture layers (costs LLM calls; only on request) | `references/intelligence.md` |
| Ask a language server (`code_intel_*`), read its evidence, collect `[lsp✓]` links, or fix a C++ compile database | `references/code-intel.md` |
| How a verb's output is built, a planning, debug or review loop, what else is attached to a file, or handing a claim to another agent | `references/workflow.md` |

## Which tool for which question

Use the graph for what is *connected*. Use Read and Grep for what the code *says*. Change tool when the question changes shape.

| The question | Use |
|---|---|
| First context for a feature or task | `graph_packet(target, mode="orient\|plan\|debug\|review\|audit")`: cheap and coarse |
| Check files after an edit | `graph_packet(mode="verify", files=[...])` |
| What breaks if I change X | `graph_consequences(target)`: contracts, features, tasks, tests, risks |
| Blast radius of a symbol, for any plan across features | `graph_impact(symbol)` |
| What else is attached to X | `graph_pull(node)`: code, features, tasks, activity |
| Who calls X, with call sites | `code_intel_references(file, line, col)` |
| Who calls X through other functions, or overrides it | `code_intel_hierarchy(symbol, kind)` |
| The path from A to B | `graph_trace(from, to)` |
| Where X is defined | `graph_whereis(symbol)` |
| Code by part of a name, or by meaning | `graph_search(query)`, `mode="semantic"` |
| Every place X is mentioned, one line's text, a signature, one file you know | Grep and Read |
| A line-by-line audit | Grep and Read only, in several passes |

- `graph_whereis` returns definitions, not mentions. When it says `SHOWING 5 OF 12`, ask again with `limit=12`.
- `graph_callers` and `graph_impact` print the line where the calling function starts, not the call. Their row count is not a number of callers.
- Search with one strong word, not several (`graph_search`, `graph_find`).
- "Find every X" needs several targeted searches. One grep in an audit missed 80% of the hits.
- Verify in the source before you act on any answer.

**Limit for a planning task: one brief and at most 3 live calls.** None is often right after the brief. Seven calls in one bench cost 52% more tokens than no graph at all. If the first one or two come back thin, use Grep; do not rephrase and retry. Make graph calls one at a time, and load their schemas only when you will use them.

**Listed is not the same as reachable.** `tools/list` shows part of the verbs. Some hosts can call the others by name. A host that finds MCP tools through a search step can reach only the listed ones: if the search finds nothing, do not retry. Use a listed verb, or have the server started with the toolset that lists it. A toolset replaces the list, so no single one has them all:

| Not listed by default | Listed with |
|---|---|
| `graph_path`, `graph_find`, `graph_file`, `graph_neighbors`, `graph_callees`, `graph_shader`, `graph_tour` | `--toolset=full` |
| `graph_change_plan` | `--toolset=lean` |
| `code_intel_definitions`, `code_intel_symbols`, `code_intel_hover`, `code_intel_diagnostics`, `code_intel_analyze`, `code_intel_replay` | `--toolset=code-intel` |
| `graph_preflight` | none; use `graph_impact` |

## Can I trust the graph now?

Ask `graph_health()` once before you rely on answers. It gives trust, staleness, overlay state and `nextActions`.

- **`TRUST ok`:** the caller, impact and lookup verbs are worth using. **`TRUST weak`:** prefer briefs, `graph_pull` and Grep, treat `graph_consequences` as advice, and read more source.
- **`refreshMechanism`** says whether the graph will *stay* behind. `ok`: git hooks refresh it. `unconfigured`: nothing does; run `node <apg>/scripts/install-graph-hook.mjs <repoRoot>`, once per clone. `degraded`: the hooks are there but not shown to work; `consequence` says why.
- **To refresh now:** `graph_index()`, or `fresh:true` on the one call that matters. You wait for both. `APG_AUTO_REINDEX=1` does it on every call; keep it for repos without hooks.
- **`rebuild-incomplete`:** stop asking live verbs. Run `graph_index(force=true)`, or use briefs and source until it is done.
- **A dirty working tree or a `DIRTY SEAMS` line on your target:** trust the source and the diff over the graph.
- **After a change to the code, collect again.** The `[lsp✓]` links stay only while nothing in the repository but Markdown differs from what was collected; the first refresh after another change removes them, and so does `graph_index(force=true)`. A change to a file git ignores, such as a generated header, is not noticed: collect again after it, because `graph_index` does not help. On `trustSpineDropped` or "trust spine EMPTY", run `graph_collect_code_intel` before you rely on caller lists.
- **No graph yet:** the first read may build one. `graph_packet` never does; it answers "not indexed", and `graph_index` builds it.

Links carry their origin as `prov=`. `EXTRACTED` comes from the syntax tree and `CODE_INTEL` from a language server. `INFERRED` is a guess by rule, and `AMBIGUOUS` had several possible targets: use those two to choose what to read, never as proof.

## Before something risky

| About to | Ask first |
|---|---|
| Delete a file | `graph_pull(node="path/to/file.ext", layers=["code","functionality","tasks","relations"])`, then the rules at the top |
| Rename or move a symbol | `graph_impact(symbol="X")` and `rg` |
| Remove a route or endpoint | `graph_impact(symbol="handler")` and grep the route table |
| Merge two features | `graph_pull` on both, and compare |
| Split a file or extract a module | `graph_pull(node="src/file.ext", layers=["relations","code"])` |
| Bump or remove a dependency | `graph_pull(node="dep-name")` for its importers |
| Edit a symbol with many callers | `graph_preflight(symbol="X")`, and follow its SAFE / REVIEW / CONFIRM; where it is not reachable, `graph_impact` |
| Review a pull request | `graph_pull(node="file")` for each touched file |

## Planning with the feature map

- Open the feature in `functionality.json` or `brief.json`. Read each document in its `contracts[]`, its tasks, and its `depends_on` and `related_to`. Plans often skip these links.
- If the map feels thin after a clean rebuild, the fix is more map data, not more queries: `tests[]`, `depends_on`, `related_to`, `anchors.docs`. With one shared test file, name it in `tests[]`, because the guess is weak there.
