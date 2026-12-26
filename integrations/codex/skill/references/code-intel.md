# Language server questions: verbs, evidence, collection, C++ compile databases

Read this when you ask a language server about code, want to know what its evidence means, collect
`[lsp✓]` links for a repo, or a C++ answer names a compile database problem. For editing C++, the
`cpp-inner-loop` skill has the loop.

## Languages

The language follows from the file extension; you do not pass it.

| Language | Server | What limits it |
|---|---|---|
| C++ | clangd, not bundled: install LLVM (on Windows `C:/Program Files/LLVM`), set `APG_CLANGD`, or put it on PATH | the compile database, see below |
| TypeScript, JavaScript | typescript-language-server, bundled | a file outside its nearest `tsconfig.json` / `jsconfig.json` project answers `partial_tsconfig_scope`; a root tsconfig that merely exists is not enough |
| Python | pyright, bundled | duck typing, `getattr` and dynamic dispatch hide callers from it |

In every language the callers a server returns are real and some may be missing.

## One question, one verb

These ask the server live, without a collection, and return 5 to 12 times less than collect plus pull.

- `code_intel_references(file, line, col)`: uses by symbol, not by text. `result_state` is `found` or `not_found_after_retry`.
- `code_intel_hierarchy(symbol, kind="callers"|"callees"|"supertypes"|"subtypes")`: callers through other functions, and overrides. For a call through a base class (`base*->virt()`), ask for the hierarchy of the virtual or its owning class and add the `OVERRIDDEN_BY` links. "index/AST not confirmed ready" means ask again after warm-up, not that the symbol has no hierarchy. For readiness read `indexReady` and the TRUST line. The mark on a node says only whether the live server confirmed that node: `[lsp✓]` can appear before the index is ready, and `[lsp~]` does not mean it was cold.
- `code_intel_definitions(file, line, col)`: definitions in other files.
- `code_intel_hover(file, line, col)`: signature and documentation at a position.
- `code_intel_symbols(file)`: the outline of a file.
- `code_intel_diagnostics(files=[...])`: errors per file without a build.
- `code_intel_analyze(files=[...], mode="clang-tidy"|"compile")`: analyzer or build evidence for named files. TypeScript and Python use their server's own diagnostics (mode `lsp`).

Only `code_intel_references` and `code_intel_hierarchy` are listed by default. `--toolset=code-intel` lists
them all; `full` leaves out `code_intel_analyze` and `code_intel_replay`. On a cold session pass
`waitForReadyMs` (for example `25000`). `partial` or `not_collected` from the analyzer means there is no
evidence for that file. It does not mean the file is clean.

## Reading `evidence`

Branch on `cause`. It names what limited the answer, and it is about the index, not about the code.

- **No answer is complete, whatever its cause says.** The compile database lists the files clangd may index, never the ones it did: a file in it can fail to compile while indexing reports idle. That is why `exhaustive` is withheld, and why no coverage number can bring it back (`capabilities.absenceAuthority` cannot be granted either).
- `index_population_unattested` is the cause when only that limit applies, for example on a normal hit. A more specific cause takes its place.
- Something specific went wrong: `translation_unit_did_not_compile` (that file has no syntax tree), `no_incoming_unconfirmed`, `truncated_to_caps`, `cold_index`, `definition_only`, `stale_index`, `timeout`, `partial_compile_db_coverage`.
- `bounded_mode` is a mode you chose, not a fault.
- `translationUnitFailed` is a true/false field, never a value of `cause`. The headers that were not found are in `evidence.missingHeaders`.
- `degraded` and `operationallyDegraded` are deprecated and say nothing: `degraded` is true on every answer.

`code_intel_references` and `code_intel_hierarchy` accept `acceptEvidenceContractVersion`. Without it you
get contract 1, with the two deprecated fields; `2` leaves them out. An unsupported value is refused.
Check the `contractVersion` in the answer; do not infer it from what you asked for.

## Collecting for a whole repo

`graph_collect_code_intel(language="cpp", scope="all|changed|files", files=[...])` asks the server about
the repo and stores the result, so that `graph_callers`, `graph_pull(layers:["code_intel"])`,
`graph_change_plan` and `graph_packet(mode="verify")` can mark links `[lsp✓]`. It never starts by itself.
A large repo needs several calls, and a complete collection deletes the one before it. The `cpp-inner-loop`
skill's reference on collecting says how to finish one and read its numbers, for every language.

Which one: one question about one symbol → a `code_intel_*` verb. A ranked view of the whole repo → collect,
then the graph verbs. A task or feature → `graph_packet`.

## A C++ compile database that really covers the code

The cause `partial_compile_db_coverage`, or a `toolchain_mismatch` diagnostic, means some real callers are invisible. It happens when
another toolchain made `compile_commands.json` (a Linux or WSL one with `/mnt/c` paths, read by clangd on
Windows) or with a CMake unity build. Until it is fixed, check with `rg` before any delete or rename.

On Windows, make a native one. MSBuild writes none, so configure Ninja with clang-cl only for this:

```bash
cmake -S . -B build-clangd -G Ninja -DCMAKE_C_COMPILER=clang-cl -DCMAKE_CXX_COMPILER=clang-cl -DCMAKE_EXPORT_COMPILE_COMMANDS=ON
```

1. Any folder name works; every folder with a `compile_commands.json` is found.
2. **Check what landed in it.** CMake can fall back to MSVC without an error: one such file held 679 of 679 `cl.exe` commands. Each entry must name `clang-cl`.
3. **clangd needs the MSVC environment too.** Without `INCLUDE` it returns no callers for any file that includes a standard header: 0 uses instead of 2 for files that differ by one `#include <cstddef>`. Start the MCP server from a Developer Command Prompt. `evidence.missingHeaders` names the headers it did not find.
4. If only a WSL build exists, `APG_CLANGD_WSL=1` runs clangd in WSL against it.
