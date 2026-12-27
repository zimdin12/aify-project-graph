// MCP `initialize` server-instructions — P1-1.
//
// MCP clients (Claude Code, Hermes, Cursor) inject a server's `instructions`
// string into the agent's system prompt ONCE per session. It is the one
// channel that reaches every host identically, so it carries what an agent
// must know before its first call: how to reach the verbs, which verb fits
// which question, when to doubt an answer, and when the graph is stale.
//
// ⛔ BUDGET. Every session on every host pays for this text whether or not it
// calls a verb. On 2026-12-19 it was 14.3 KB (16.4 KB served with the repo
// seed) and was cut to this form; the replaced text is kept verbatim in
// docs/server-instructions-long-form.md. Parameter detail, examples and
// long explanations belong in the skills, which load only when used.
// Always-loaded text must not grow without a measured trade: an addition here
// names what it replaces (tests/unit/server-instructions.test.js pins the cap).
export const SERVER_INSTRUCTIONS = `aify-project-graph: symbol-aware code intelligence for this repo.

DISCOVERABILITY: if no graph_* / code_intel_* tools are visible, they are deferred, not missing. Run ToolSearch with query "graph". select: needs the FULL name mcp__aify-project-graph__<verb>; a bare select:graph_callers returns "No matching deferred tools found". tools/list shows a FOCUSED default (16 verbs); unlisted verbs (graph_onboard, graph_tour, graph_shader, …) need --toolset=full in hosts that defer tools.

PICK THE VERB BY THE QUESTION:
- still orienting ("what is X") → graph_packet {target, mode}, the first move; or read .aify-graph/brief.agent.md / brief.plan.md
- can I trust the graph right now → graph_health, once, before relying on answers
- who calls X → code_intel_references or graph_callers; transitive or overrides → code_intel_hierarchy
- what breaks if I change X → graph_consequences / graph_impact
- everything about X across code, features, tasks and docs → graph_pull
- find a symbol → graph_search / graph_whereis
Skills hold parameter detail: aify-project-graph (orientation, rules), cpp-inner-loop (the code_intel_* loop).

TRUST:
- Edges marked [lsp✓] (provenance LSP_VERIFIED) are compiler-resolved; do not re-grep those locations.
- The SET is a FLOOR. evidence.exhaustive is never true today, so no answer licenses "no callers / dead code / safe to delete". For absence, use rg.
- evidence.cause names why a set is incomplete: coverage_unknown (not proven; fail-closed), index_population_unattested (the language server's indexed files are unreported), coverage_census_stale (census from cache; retry), partial_compile_db_coverage (foreign, unity or dependency-only compile DB), partial_tsconfig_scope (file outside its tsconfig project), python_dynamic_dispatch (Python is never exhaustive), truncated_to_caps (raise breadthCap/totalCap), cold_index (index warming; retry), index_readiness_unknown (no readiness signal; raise APG_CLANGD_INDEX_SETTLE_MS), stale_index (index behind the tree; retry), timeout (raise waitForReadyMs), no_compile_db (generate compile_commands.json), definition_only (definition found, no call sites; not "no callers"), no_incoming_unconfirmed (empty hierarchy; not proof), bounded_mode (never exhaustive by design), unknown (no readiness signal).
- graph_consequences scope causes: no_code_intel_collection (run graph_collect_code_intel), partial_spine_coverage (re-collect scope:"all"), coverage_unrecorded (coverage unknown), no_feature_anchors_this_target (region unmapped, not unaffected), overlay_empty / no_overlay (no feature map).
- graph_callers prints the caller function's line, not the call site. OVERRIDDEN_BY and INFERRED edges are guesses. generated:true marks codegen stubs.

KNOWN LIMITS: dynamic dispatch (function pointers, std::function, script callbacks, registries) is not resolved, and cross-language links stop at the C++↔GLSL bridge (graph_shader). Read the code for those.

FRESHNESS:
- "graph stale" → run graph_index. graph_health.refreshMechanism: unconfigured = no hook refreshes this repo; degraded = staleness will recur.
- A stale "not found" is not proof a symbol is gone.
- The first refresh after any change but to Markdown drops the [lsp✓] edges. A changed file that git ignores (a generated header) goes unnoticed: collect again. When graph_index returns trustSpineDropped or graph_health says "trust spine EMPTY", run graph_collect_code_intel before any absence claim.`;
