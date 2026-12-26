---
name: cpp-inner-loop
description: Use when working on C++ code — editing, refactor blast-radius, build-error diagnosis. Bounded code_intel_* verbs return PRECISE compiler-resolved locations. NOT a basis for "no callers" / "dead code" / "safe to delete" — the exhaustiveness contract is currently unreachable (see the reachability section); use rg for absence claims.
---

# cpp-inner-loop

<!-- APG-SAFETY-CONTRACT: 2026-08-19-exhaustive-withheld -->

For work inside C++ files, ask clangd live with the `code_intel_*` verbs before you reach for `graph_packet` or a collection. They need no import step and return exact locations.

## Rules that prevent a wrong deletion

- **These verbs find callers. They cannot show that there are none.** `evidence.exhaustive` is withheld on every call, whatever `cause` says. An empty list, a `ready: true` or a `fresh` state changes nothing about that. The older rule, to trust an empty list when the flag is true, is withdrawn.
- **Why:** the compile database lists the files clangd may index, never the ones it did. A file in it can fail to compile, and its callers are then missing while indexing reports idle. That happened with real clangd: one caller of two came back, with high confidence.
- **For "is this dead" or "safe to delete", follow the `safe-to-delete` skill** and search with `rg`. A text search covers only the files it searched: callers through tables, strings, generated code and other languages need reading.
- **Each returned location is real.** `precision: "compiler_resolved"` and `[lsp✓]` / `LSP_VERIFIED` need no second check with grep. `completeness: "floor"` is about the set: some may be missing. Links in `graph_callers` or `graph_impact` without that mark are matched by name and can be wrong in both directions.
- **Read `evidence.cause` and `evidence.fallback`, not `degraded`,** which is true on every answer. `previouslyDegraded` means an earlier answer in this session may have been short: ask that one again.
- **An old server can still issue the withdrawn flag.** Update the server and the skills together.

## Check that you can reach the verbs

By default the server lists only two of the verbs below, `code_intel_references` and `code_intel_hierarchy`, plus `graph_packet`, `graph_trace`, `graph_callers` and `graph_collect_code_intel`.

A host that finds MCP tools through a search step, such as a managed Claude Code session, cannot reach an unlisted verb at all. If the search finds nothing, do not retry. Use the listed two and read the file for the rest, or have the server started with the toolset that lists the verb. A toolset replaces the list, so no single one has them all:

| Not listed by default | Listed with |
|---|---|
| `code_intel_definitions`, `code_intel_symbols`, `code_intel_hover`, `code_intel_diagnostics`, `code_intel_analyze`, `code_intel_replay` | `--toolset=code-intel` |
| `graph_shader`, `graph_neighbors` | `--toolset=full` |
| `graph_change_plan` | `--toolset=lean` |

## The loop

1. **See what is in a file:**

   ```
   code_intel_symbols({ file: "src/foo.cpp" })
   ```

2. **Find the callers of a symbol:**

   ```
   code_intel_references({ file: "src/foo.cpp", line: 12, col: 6 })
   ```

   - `referenceLocations[]` holds the uses and `definitionLocations[]` the definitions. They never overlap, so do not add them up.
   - A cold session opens up to 15 related files by itself first. For callers in other components, name files in `warmupFiles[]`: known callers, headers, files with the virtual tables. Your list replaces the automatic one.
   - Raise `waitForReadyMs` when `cause` is `cold_index`, `stale_index` or `timeout`.

3. **Follow callers level by level:** the uses of X, then the uses of each caller. Check each level with `rg` as well. One short level makes everything above it short too.

4. **Read a type or signature** without opening the header:

   ```
   code_intel_hover({ file: "src/bar.cpp", line: 5, col: 12 })
   ```

5. **Go to a definition** in another file. It may not be the only one:

   ```
   code_intel_definitions({ file: "src/bar.cpp", line: 5, col: 12 })
   ```

6. **Check for errors after an edit**, without a build:

   ```
   code_intel_diagnostics({ files: ["src/foo.cpp"] })
   ```

   `noValueAdded: true` on every file means the server was stale or timed out. That is not a clean result.

7. **Ask the analyzer or the compiler** about named files:

   ```
   code_intel_analyze({ files: ["src/foo.cpp"], mode: "clang-tidy" })
   code_intel_analyze({ files: ["src/foo.cpp"], mode: "compile" })
   ```

   `partial` or `not_collected` means there is no evidence for that file, **not** that it is clean.

8. **Check a larger change as a whole:**

   ```
   graph_packet({ mode: "verify", files: ["src/foo.cpp", "src/bar.cpp"], audited: false })
   ```

   `audited: true` is for safety-critical code: the answer then says `SOURCE_REQUIRED` even when all is fresh. `analyze: true, analyzeMode: "clang-tidy"|"compile"` adds step 7.

## Questions beyond one file

- **Who calls this through other functions, or overrides it:** `code_intel_hierarchy({ symbol, kind })`. For `base*->virt()`, clangd resolves to the declared type's method. To see the overrides, ask for the hierarchy of the virtual or its owning class and add the `OVERRIDDEN_BY` links. For readiness read `indexReady` and the TRUST line, not the mark on a node: `[lsp✓]` can appear before the index is ready, and `[lsp~]` says only that the live server did not confirm that node.
- **The whole path from A to B:** `graph_trace({ from, to })`. It prints each function on the way with the calling line. Without a path it prints both ends with their callers and callees.
- **A ranked caller list for the repo:** `graph_collect_code_intel({ language: "cpp", scope: "all" })`, then `graph_callers`. Read `references/collect.md` first: a large repo needs several calls, and a complete collection deletes the one before it.
- **Which code declares or loads a shader binding:** `graph_shader()`. No language server crosses from C++ to GLSL.
- **What a CMake target links, or which test runs it:** `graph_callers` or `graph_neighbors` on the `BuildTarget` or `BuildTest` node; `references/collect.md`, "Build targets".
- **You are a subagent and must not start clangd:** `code_intel_replay`, listed only with `--toolset=code-intel`; `references/collect.md`, "Replay". Without it, read the `[lsp✓]` links in `graph_callers`.

## How warm the server is

`navigationFreshness` is `cold` (no file opened yet), `stale` (indexing now: wait, or pass `waitForReadyMs`), `fresh` (ready, with files open) or `unknown` (this server cannot say). `fresh` makes you surer of the callers you got. It does not make the list complete.

## Before you start

- clangd must be installed. `apg code-intel doctor cpp` says what is missing and how to fix it.
- Put a `compile_commands.json` at the project root or in a build folder. Without it, callers in other files are mostly missing (`cause: cold_index`).
- `partial_compile_db_coverage`, a `toolchain_mismatch` diagnostic or `translationUnitFailed: true`: the database does not fit this clangd, or a header is missing (`missingHeaders`). The steps are in the `aify-project-graph` skill's `references/code-intel.md`.

## Use something else for

- Planning, orientation or a feature review: `graph_packet({ mode: "plan"|"orient"|"review"|"audit" })`.
- Ranked affected files for the whole repo: a collection, then `graph_change_plan`.
- Renaming a string or finding comments: Grep.
- An audit or a safety claim: read the source. These verbs are the strongest hint before that, not the final word.
