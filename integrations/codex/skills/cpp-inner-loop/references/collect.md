# Collecting for a whole C++ repo, replay and build targets

Read this before you run `graph_collect_code_intel`, when you read its numbers, when you must answer
without starting clangd, or when you ask about CMake targets.

## Finish a collection

One call has a time budget, so on a large repo it returns `partial`. Call it again: it **continues**.

- Read `index.complete` and `index.remaining`. When all is done the answer says `already_collected` and that a re-run does nothing. Do not wait for some count to reach zero.
- `index.resumedFrom` climbs towards `index.enumeratedTotal`. `filesProcessed` starts again on each call and shows no progress.
- `index.resumeLedger: "active"` means it is continuing. With an explicit `files: [...]` it never continues: it does those files again, as you asked.
- TypeScript and Python collections continue in the same way.
- **A complete collection deletes the previous one of that server.** A partial one does not. If the present one is the only copy of evidence you need, copy `.aify-graph/` first.

## Read its numbers

- **`lspVerifiedPctOfCalls` is a floor, not a rate.** A symbol whose position could not be found is never asked about, but still counts in the total. Read three numbers together: `lspVerifiedPctOfCalls`, `positionGuessSkipped`, `refsTruncatedSymbols`. "Not asked" is no evidence about the code.
- `definitionSource` says where a definition came from: `definition_request` (the normal case) or `split_from_references`.
- "Trust spine empty" in `graph_health` is about the answers from the stored graph: `graph_callers`, `graph_impact`, `graph_pull`, `graph_consequences`. The live `code_intel_*` verbs ask the server and are not affected.

## Throw away a bad collection

Clearing the list of finished files is not enough, because the records stay. Reset the layer:

```bash
node scripts/reset-code-intel.mjs <repoRoot> --dry-run   # read the counts first
node scripts/reset-code-intel.mjs <repoRoot> --yes
```

It turns confirmed links back into the guesses they were and leaves the rest of the graph alone.

## Replay

For a subagent, or anywhere you should not start clangd:

1. The parent session runs `graph_collect_code_intel({ language: "cpp", scope: "all" })` once.
2. The subagent calls `code_intel_replay({ collectionId: "latest", symbol: "Foo::bar", kind: "references" })`, which reads the stored rows.
   Where that verb cannot be reached (only `--toolset=code-intel` lists it), `graph_callers` shows the same links with `[lsp✓]`.

Rows carry `provenance: "CODE_INTEL_REPLAY"` and are as old as the collection: see `codeIntel.collectedAt`
in `graph_health`, and ask the parent to collect again when it is old. They have no `evidence` object and
cannot show that something has no callers.

## Build targets

CMake files are in the graph. `add_executable` and `add_library` become `BuildTarget` nodes, `add_test` a
`BuildTest`, with `LINKS` (`target_link_libraries`, between known targets) and `RUNS` (the test's command).
`graph_callers` or `graph_neighbors` on such a node answers what a target links, what links it, and which
test runs it. If a graph is older than this, run `graph_index(force=true)` once.
