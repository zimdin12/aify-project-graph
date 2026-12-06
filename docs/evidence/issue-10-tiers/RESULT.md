# Issue #10: unit and LSP tiers, a hermetic unit tier, source-text ratchet

Measured commit: `b55ac931` (tree `8cedfe07`), nine commits on `23f2eb08`. Every run below is in a fresh clone from
GitHub with no built graph, no local git hooks and no instrumentation. Counts and commands only: native runner logs
carry local paths and are not committed.

## Reproduce

```bash
git clone https://github.com/zimdin12/aify-project-graph.git apg && cd apg && npm ci
node scripts/run-suite.mjs                      # the governing gate: both tiers, 575 files
npx vitest run --project unit                   # the parallel unit tier alone, 563 files; run three times
```

Run the unit tier with `npx vitest run --project unit`. `npm test -- --project unit` does not select it:
`scripts/run-vitest.mjs` passes its arguments to vitest as file filters, so that command runs the 550 files whose path
contains "unit" in both tiers. It includes 3 lsp-tier files and leaves out the 16 unit-tier files under
`tests/integration/`. That command also passed at `b55ac931` in an independent clone (550/550 files, 4459 passed,
4 skipped, 336 s), but it is not the tier.

Planted reader control: add `tests/unit/zz-planted-reader.test.js` that calls
`readFileSync(new URL('../../mcp/stdio/server.js', import.meta.url), 'utf8')`, run
`npx vitest run --project unit tests/unit/zz-planted-reader.test.js`, then delete the file.

## Results at b55ac931

| Run (command) | Exit | Wall | Files | Tests |
|---|---|---|---|---|
| Full gate (`node scripts/run-suite.mjs`) | 0, `VITEST_EXIT=0` | 341 s | 575/575 | 4602 passed, 4 skipped |
| Unit tier, run 1 (`npx vitest run --project unit`) | 0 | 345 s | 563/563 | 4556 passed, 4 skipped |
| Unit tier, run 2 (same) | 0 | 354 s | 563/563 | 4556 passed, 4 skipped |
| Unit tier, run 3 (same) | 0 | 359 s | 563/563 | 4556 passed, 4 skipped |
| Planted unlisted reader (`npx vitest run --project unit <file>`) | 1 (expected) | | | its test passes; the run names the file and `mcp/stdio/server.js` |
| Independent gate (`npm test`, separate clone) | 0 | 401 s | 575/575 | 4602 passed, 4 skipped |

- Source-text ratchet: 57 test files read product source, 57 on the list; no unlisted reader and no stale entry.
- After the gate and after each unit run, `.aify-graph/` held only the tracked `functionality.json`.
- No worker RPC timeouts in any of the four runs.

## What failed before, and why

Repeated unit-tier runs were red at every earlier tip of this series, and every failure was budget-shaped: worker
`Timeout calling "onTaskUpdate"` errors, 20 s and 180 s test timeouts, packet lookups past the suite's 8000 ms budget.
At `31b94baa`: 3 of 3 red (1044, 1632, 344 s). At `75d7826e`: 2 of 3 red. At `c6d354f4` four runs were green, and
then a gate on the same code failed with one `onTaskUpdate` timeout and the lsp tier unreported. A green run did not
show the class was gone.

Two causes were measured and fixed.

**Git processes per packet call.** A sampler beside the unit runs measured one fixture `graph_packet` call every 10 s:

| | median | p90 | max | git processes per call |
|---|---|---|---|---|
| `75d7826e` (176 samples) | 4784 ms | 10594 ms | 17264 ms | 9 |
| `b55ac931` (117 samples) | 1266 ms | 3832 ms | 7631 ms | 5 to 7 |

99% of a call's time was in synchronous git child processes. One packet call read `HEAD` three times and ran
`git status` twice; it now takes one `WorktreeState` and passes it to the SNAPSHOT line, `graph_consequences`, the
freshness check and the receipt pins. The host was less loaded during the second set (a single `git rev-parse` took a
median 158 ms against 376 ms), so only the drop in processes per call is attributed to the code.

**Workers that stopped answering vitest.** vitest gives a worker 60 s to answer `onTaskUpdate`. An event-loop stall
tracer in a full run found no single synchronous call over 15 s, but five test files that held their worker for
20-36 s: four with chains of synchronous git and node child processes, and one with in-process synchronous work across
33 back-to-back synchronous tests (vitest does not return to the event loop between synchronous tests). Red runs ran
1.3-4.7x slower, which puts those stalls past 60 s. The four now await their child processes
(`tests/helpers/run-async.js`), and every test file now turns the event loop once before each test
(`tests/helpers/worker-yields.setup.js`). Traced again: no stall over 15 s anywhere in a full run, and the worst
file's stall fell from 12.4 s to the 3.2 s of its slowest single test. No timeout was raised.

Also fixed in this series:

- Three tests ran against the checkout instead of a fixture. `hidden-verbs-still-answer` started the MCP server in the
  checkout, which indexed the whole checkout; `packet-snapshot-line` and `packet-seal` called `graphPacket` on
  `process.cwd()`. In `packet-seal` the lookup's budget stopped the wait but not the index it had started, which wrote
  `.aify-graph/graph.sqlite` into the checkout during full runs (named by a lock trace). That product behaviour is #24.
- Two `repo-root-wiring` cases depended on finishing inside the dashboard teardown's 2000 ms budget; they now pass
  their own budget and are ordered by releasing the held close.
- `append-all`'s control measured a stack-depth-dependent limit in one place and asserted it in another; it now
  measures and checks with one probe from one frame.
- The suite inherited `GIT_DIR` and `GIT_INDEX_FILE` from a git hook in a linked worktree, and fixture git commands then
  acted on the real repository. `vitest.config.js` now removes every `GIT_` variable.
- The plan-citation gate failed in any checkout without a built graph; it no longer requires citations inside
  generated directories to resolve.

## Acceptance criteria

1. `tests/unit/scripts/provider-worker.test.js` drives `runProvide` with in-memory streams; process-level lifecycle
   tests remain. Deleting `server.js`'s source-text tests belongs to #8 step 5.
2. `unit` runs in parallel and `lsp` serially after it (`vitest.config.js`). Three repeated unit runs are green
   above, with their wall times next to the full run.
3. The runtime ratchet (`tests/helpers/source-text-reads.js`) prints the readers it counted, fails on an unlisted
   reader (watched with the planted file above), and now also fails when a listed file ran and read nothing.

## Receipt format change

`repo_commit` in `graph_consequences` and `graph_pull` receipts is now the full `HEAD`, not `git rev-parse --short`.
A receipt pinned before this change reads as drifted once against a new one.
