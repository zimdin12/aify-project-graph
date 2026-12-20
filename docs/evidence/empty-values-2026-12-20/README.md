# Empty values in optional MCP arguments

GPT models fill every optional tool field with `""`, `0`, `false`, `[]` or `{}` instead of leaving it out.
This measures, for all 114 optional fields of aify-project-graph's 43 tools, whether that changes the answer,
and records the fix.

## Result before the fix

| Verdict | Fields | Meaning |
|---|---:|---|
| same | 78 | the empty value answers as if the field were left out |
| silent | 34 | no error, a different answer |
| refused | 2 | an error where leaving the field out works |

Refused: `acceptEvidenceContractVersion: 0` on `code_intel_references` and `code_intel_hierarchy` ("must be one of
1, 2"). A refused call invites a retry loop.

The silent cases, by cause:

- every `top_k`, `limit` and `depth` of 0: the call edge (`mcp/stdio/server.js`) clamped 0 to its own fallback
  (10, 20 or 1), not the tool's default. `graph_impact` depth 0 ran depth 1, not 3;
- strings that bypass a default: `graph_path.direction`, `graph_onboard.path`, `code_intel_replay.collectionId`
  and `kind`, `graph_collect_code_intel.scope` (an empty scope collects nothing);
- waits and timeouts of 0: `diagnosticsWaitMs`, `warmupMs`, hierarchy `waitForReadyMs`, and `code_intel_analyze`
  `timeoutMs`, where 0 became a 1 ms timeout; `graph_watch.debounceMs` 0 started a watcher with no debounce;
- `col` 0 on a one-based column;
- `graph_collect_code_intel.operations: []` runs no operations;
- `graph_watch.enable: false` STOPPED a running watcher, where leaving `enable` out reads its state.

## How each field was decided

**82 fields by the probe** (`probe.mjs`, results in `results-before.json`). It speaks MCP over stdio to a real
`mcp/stdio/server.js --toolset=full` in an indexed checkout and calls each tool twice: once without the field,
once with its empty value. Each tool's base call runs twice to catch run-to-run variation. In the same run, a
value known to change the answer (`graph_search` with `limit: 1` on a broad query) must read as different, and
`graph_find.fresh: false` (its default) must read as same. The target is a symbol with 265 callers, so caps
actually bind. On a symbol with one hit, a cap of 0 and the default look the same.

**32 fields by reading the code**, because the probe could not decide them:

- 22 fields of the live language-server tools answer differently between two identical calls (`unstable` in
  `results-before.json`):
  - same: `language` "" on diagnostics, references, hover, analyze and hierarchy (`liveLanguageFor` and the
    analyze path use `language || inferLanguage(file)`); `warmupFiles` [] on references and hover (default
    `[]`); `waitForReadyMs` 0 on references and hover (default 0); hierarchy `symbol` "" when a position is
    given, `breadthCap` 0 and `totalCap` 0 (`Number(x) || DEFAULT`);
  - silent: `diagnosticsWaitMs` 0 and `warmupMs` 0 (`Number.isFinite(0)` accepts 0, so no wait),
    `code_intel_analyze.mode` "" (only `undefined` takes the `clang-tidy` default, so C++ ran the compile
    check), `code_intel_analyze.timeoutMs` 0 (bounded to 1 ms), hierarchy `depth` 0 (edge clamp to 1, default
    2), hierarchy `waitForReadyMs` 0 (default is the index wait);
  - refused: `acceptEvidenceContractVersion` 0 on references and hierarchy (`negotiateEvidenceContract`).
- 10 fields of the four tools the probe does not call, because they write, start a long job or open a port:
  - same: `graph_index.force` false (default false); `graph_dashboard.port` 0 (`port || 0`);
    `graph_collect_code_intel` `language` "" (inferred when falsy), `files` [] (treated as none), `budgetMs` 0
    (`splitCollectBudget` treats `<= 0` as unbounded, like omitted), `since` "" (no collector reads it; ASSUMED);
  - silent: `graph_watch.enable` false (stops the watcher, shown below), `graph_watch.debounceMs` 0,
    `graph_collect_code_intel.scope` "" (only `undefined` defaults to `changed`; neither collector branch matches
    "", so no files), `operations` [] (`operations || DEFAULT` keeps the empty list).

One probe verdict was overridden by the code: `code_intel_definitions.warmupFiles: []` read silent, but the
parameter defaults to `[]`. The difference was language-server variation that the two base calls happened not
to show. It is counted as same.

Observed on the old handler, not only read: started a watcher with `{enable: true}`, then sent `{enable: false}`
as a status check. The watcher stopped.

## Fix

1. `mcp/stdio/tools/drop-empty-optional.js`, wired at the one `tools/call` edge in `server.js`: before anything
   reads the arguments, an optional field (declared in the tool's schema and not required) holding `""`, `0`,
   `[]` or `{}` is removed. Required fields and undeclared fields are untouched. `false` is kept, because no APG
   boolean defaults to true; a unit test fails if one ever does. No exceptions are needed: in all 114 fields the
   empty value is either the default or noise. The cost: "0 = do not wait" on three wait fields is gone; a
   caller who wants it passes 1.
2. `graph_watch` takes `action: status | start | stop` (default `status`). Stopping needs the word, and an empty
   action reads the state.

## Result after the fix

`results-after.json` is the same probe on the fixed server, with both controls passing: 79 same, 0 refused,
22 unstable, 10 not called, and 3 silent. Every field of every tool that does not drive a language server reads
as same. The 3 silent (`code_intel_references.col`, `code_intel_hierarchy.col`,
`code_intel_definitions.warmupMs`) are on the live language-server tools. After the fix both calls send
byte-identical arguments, because the edge removes the 0. So the difference can only be the run-to-run variation
that marks the other 22 as unstable; the two base calls happened to agree. They, and
the 10 fields of uncalled tools, are covered by construction: a unit test derives every optional field from the
shipped schemas, fills each with its empty value, and requires the edge to remove all of them except `false`
booleans.

Tests: `tests/unit/tools/drop-empty-optional.test.js`, `tests/unit/query/graph-watch.test.js` (an empty action
leaves a running watcher running), `tests/integration/empty-optional-args.test.js` (through stdio). The stdio
test was seen failing with the edge unwired: `debounceMs: 0` started the watcher with debounce 0.

## Reproduce

From an indexed checkout of this repository:

    node docs/evidence/empty-values-2026-12-20/probe.mjs > results.json

The probe exits 1 if either control fails.
