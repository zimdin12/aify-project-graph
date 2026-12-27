// ⛔⛔ FRESHNESS COMPARISONS ARE EQUALITY. A DIFFERENCE IN EITHER DIRECTION REBUILDS.
//
// This file never asks WHICH SIDE IS NEWER. It asks whether the stored value differs from the live
// one, and any difference — forwards, backwards, or unresolvable — means MORE work, never a skip.
// `manifest.commit === commit`, `schemaVersion !== SCHEMA_VERSION`, `extractorVersion !== …` so a
// downgrade rebuilds too, the changed set from a git diff of two named commits, and an indexed commit
// git cannot resolve falling through to a full rebuild.
//
// ⚠ DO NOT "OPTIMISE" ANY OF THOSE INTO AN ORDERING TEST. `(manifest.schemaVersion ?? 1) >= X` reads
// as "we are already at or past this, nothing to do" and is the bug: the moment the stored value can
// be HIGHER than the live one — an older commit, a fresh clone whose counters restart, a checkout
// backwards — the index goes QUIET. It keeps answering and stops learning, which is worse than
// answering wrongly because nothing is observably broken. aify-dashboard shipped this exact shape on
// 2026-09-26 (`revision <= known` against a counter that resets on restart): the connection chip said
// live, the refetch returned 200, and the page ignored every update from that moment on.
//
// ⭐ THE INVARIANT HAS BEEN OBSERVED HOLDING, not merely argued: on 2026-09-25 a disposable worktree
// full-indexed to `generation: 1` while this repo's own graph sat at `generation: 548` at the SAME
// commit, and nothing compared them, because `generation` appears in no comparison anywhere.
//
// `tests/unit/freshness/freshness-comparisons-are-equality.test.js` fails if an ordering comparison
// against a stored freshness field appears in this file. It guards the place the decision is made; it
// cannot see one added in a module this file calls.
import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
// ⛔ existsSync is CASE-INSENSITIVE on Windows, so a case-only rename leaves the old spelling
// reading as present and its nodes get rebuilt. path-exists.js has the measurement.
import { existsWithExactCase } from './path-exists.js';
import { extname, join, posix, resolve } from 'node:path';
import { openDb } from '../storage/db.js';
import { RebuildTransaction } from '../storage/rebuild-transaction.js';
import { SCHEMA_VERSION } from '../storage/schema.js';
import { upsertNode, getNodesByFile, deleteNode, countNodes } from '../storage/nodes.js';
import { upsertEdge, deleteEdgesByFile, countEdges } from '../storage/edges.js';
import { getHeadCommit, getDirtyFileEntries, getChangedFiles } from './git.js';
import { appendAll } from '../util/append-all.js';
import { loadManifest, writeManifest } from './manifest.js';
import {
  readUnresolvedRefs, replaceUnresolvedRefs,
  readStructuralFingerprints, replaceStructuralFingerprints,
} from '../storage/unresolved-refs.js';
import { bumpGraphGeneration } from '../storage/publication-schema.js';
import {
  readLegacyUnresolvedSidecar, readManifestAsMigrationSource, chooseCarryForwardSource,
} from './legacy-unresolved-bridge.js';
import { fileStructuralFingerprint } from '../ingest/fingerprint.js';
import { countTrustRelevantDirtyEdges } from './unresolved-metrics.js';
import { withWriteLock } from './lock.js';
import { getLanguageConfig, hasLanguageConfig } from '../ingest/languages/index.js';
import { extractFile } from '../ingest/extractors/generic.js';
import { SWEEP_EXTRACTOR, sweepFileKind, sweepFilesystem } from '../ingest/sweep.js';
import {
  IGNORED_DIRS,
  isIgnoredDirName,
  isIgnoreRuleFile,
  ignoreRulesHash,
  loadEffectiveIgnoredDirs,
  normalizeRepoRelativePath,
  pathContainsIgnoredDir,
} from '../ingest/ignored-dirs.js';
import { applyFrameworkPlugins } from '../ingest/extractors/base.js';
import { FRAMEWORK_PLUGINS } from '../ingest/frameworks/_registry.js';
import { isCmakeFile } from '../ingest/frameworks/cmake.js';
import { EXTRACTED_EXTENSIONS, languageOfExtension } from '../language-registry.js';
import { resolveRefs } from '../ingest/resolver.js';
import { getGitCandidateFiles } from '../ingest/git-candidates.js';
import { buildImportContext } from '../ingest/import-resolution.js';
import { synthesizeVirtualOverrides } from '../ingest/frameworks/virtual_overrides.js';
import { resynthesizeLspEdgesFromCollection } from '../ingest/code-intel/importer.js';
import { getLatestCollection } from '../code-intel/query.js';
import { detectCommunities } from '../analysis/communities.js';
import { detectDocRefs } from '../analysis/doc-refs.js';
import { detectDocLinks } from '../analysis/doc-links.js';
import { writeDocLinkMissSidecar } from './doc-link-miss-sidecar.js';

// 0.2.0 (audit Wave 3): NodeNext .js→.ts import rewrite, arrow/function-expression
// const symbols + TS enum/abstract-class, import-evidence-before-label resolver
// ordering, and `new Foo()` instantiation edges.
// 0.2.1 (echoes measurement): skip C++ forward-declaration class nodes — they
// spawned duplicate same-named classes and made out-of-line method owner
// resolution ambiguous (1072 unresolved CONTAINS).
// 0.2.2: reverse-CONTAINS owner resolution prefers a type/namespace over a
// same-named constructor Method (echoes Engine god-class).
// 0.2.3: extract TS/JS class arrow-FIELDS (handleSubmit = () => {}) as methods.
// 0.3.0 (doc foundation, Phase 1 slice 1): Document→File LINKS_TO edges, admitted only for an
// authored Markdown link or a path-shaped inline-code span that resolves to exactly one indexed
// file, and stored with the line it appears on. Minor bump rather than patch because it adds a
// relation to the taxonomy. Bumping is what makes deployed graphs actually GAIN the edges — a
// graph indexed under 0.2.3 would otherwise never re-derive documents that had not changed, and
// the new layer would be missing on precisely the long-lived repos it was built for.
// Bumping forces deployed graphs to re-extract/re-resolve once.
//
// ── 0.4.0 — DOCUMENT HEADINGS ────────────────────────────────────────────────────────────────
// `extractDocumentMeta` now stores `headings` on every Document node, and graph_search queries
// them. Over ten topics this repo discusses, name|title reached 3 documents and headings reach 52.
//
// ⛔ AND THE PARAGRAPH DIRECTLY ABOVE THIS ONE ALREADY SAID WHY THIS BUMP IS REQUIRED — I shipped
// the feature without it anyway. Measured immediately afterwards, on the three vendored corpora:
//
//     graphify                    363 documents,   0 with headings
//     agent-understand-anything   118 documents,   0 with headings
//     codegraph                    80 documents,   0 with headings
//
// A shipped feature, inert on every existing installation, because an unchanged file is never
// re-extracted and its `extra` keeps the old shape. That is the same failure the 0.3.0 note
// describes in its own words — correct, prominent, adjacent knowledge that did not stop the
// defect it described. The remedy for that is never a better comment; it is that the version and
// the extractor's OUTPUT SHAPE must move together, which is what this constant is for.
//
// ⚠ The cost is one full rebuild per repository on upgrade. That is the honest price of the
// change; the alternative is a feature that reports success and does nothing.
// 0.5.0 — code symbol SITE identity. Every extracted occurrence gets its own id derived from its
// exact byte span, so a second symbol spelled like the first is no longer deleted. Old and new
// identities must not coexist in one attested generation, and a drift here already forces a clean
// full rebuild below.
// 0.6.0 — calls with no enclosing function (JS/Python/Ruby/... module-level calls, calls inside
// module-level callbacks) are CALLS from the File node in every language, not only C/C++. Before,
// they were dropped, and graph_callers answered 0 for `main` in bin/apg.js. Unchanged files keep the
// old, incomplete edges until re-extracted, so this must force the rebuild.
// 0.7.0 — Rust (#22): an `impl` block is no longer a type node, a trait's required method is a node, `impl Trait for
// Type` is IMPLEMENTS, `Type::f()` keeps its type, a `use` line imports its items and `mod` its file, and a `mod.rs`
// module is named for its directory. Rust node ids change; C++ and PHP ids are pinned unchanged
// (tests/unit/ingest/non-rust-node-ids-unchanged.test.js). Unchanged Rust files must re-extract, so this forces the rebuild.
// 0.8.0 — C++ (#25, #26): an in-class constructor or destructor declaration is a node, and a call to a method declared
// in its class and defined out of it binds to the definition instead of External. C++ ids are added, none changed
// (tests/fixtures/ingest/non-rust-node-ids.json `changes`). Unchanged C++ files must re-extract, so this forces the rebuild.
// 0.9.0: impact requires per-file parse coverage, including unchanged files in older indexes.
export const EXTRACTOR_VERSION = '0.9.0';
export const PARSER_BUNDLE_VERSION = '2026.04.16';
// Plugin-emitted node types that the per-file extraction loop must NOT reap.
// They're attributed to non-source files (a Route to routes/web.php, a
// BuildTarget to CMakeLists.txt) that the loop would otherwise delete-then-not-
// re-extract; clearSpecialNodes rebuilds the whole set each full index instead.
// ⚠ EXPORTED so a gate can observe the RUNTIME OBJECT rather than a regex approximation of this
// line's spelling. the reviewer: a source parse is intentionally weaker than structural
// ownership — a rename makes the parse vacuous and the test goes quietly green.
//
// These are the FILE-INDEPENDENT node types: a per-file delete must not touch them (they are not
// owned by any one file), and a full clear must remove them (nothing else will).
export const SPECIAL_TYPES = ['Directory', 'Document', 'Config', 'Route', 'Entrypoint', 'Schema', 'ShaderBinding', 'BuildTarget', 'BuildTest'];
const EXTRACTION_CHUNK_SIZE = 500;

// TTL cache: skip git checks if the graph was confirmed fresh within the last 5 seconds
const freshCache = new Map(); // repoRoot → { ts, result }
const FRESH_TTL_MS = 5000;

function buildDeferredPartialResumeResult({ db, manifest, commit }) {
  return {
    indexed: true,
    commit,
    indexedAt: manifest.indexedAt,
    schemaVersion: SCHEMA_VERSION,
    extractorVersion: EXTRACTOR_VERSION,
    parserBundleVersion: PARSER_BUNDLE_VERSION,
    dirtyFiles: [],
    dirtyEdgeCount: manifest.dirtyEdgeCount ?? (manifest.dirtyEdges ?? []).length,
    trustDirtyEdgeCount: manifest.trustDirtyEdgeCount
      ?? (manifest.dirtyEdgeCount ?? (manifest.dirtyEdges ?? []).length),
    unresolvedEdges: manifest.dirtyEdgeCount ?? (manifest.dirtyEdges ?? []).length,
    nodes: countNodes(db),
    edges: countEdges(db),
    processedFiles: [],
    resumedFromPartial: false,
    partialResumeDeferred: true,
    alreadyProcessedFiles: db.all(`SELECT DISTINCT file_path FROM nodes WHERE type = 'File'`).length,
    pendingFiles: null,
  };
}

// Line splitter for git plumbing output. Built from a character code so the pattern never has
// to survive a shell heredoc — five separate 0x08 incidents this session came from exactly that.
import { execFileSync } from 'node:child_process';

/**
 * Which of a collection's files still have valid evidence after HEAD moved.
 *
 * ⛔ FAILS CLOSED ON AN UNKNOWN CHANGE SET. `changedFiles` of null means the diff could not be
 * computed, and an unknown change set is NOT an empty one — returning everything there would
 * re-stamp evidence as compiler-verified on the strength of a failed command. Empty set, and the
 * caller reports `unavailable_diff_failed_closed` rather than salvaging silently.
 *
 * @param {string[]} collectionFiles  files the collection holds records for
 * @param {Set<string>|null} changedFiles  files git says changed between the two commits
 */
export function salvageableFiles(collectionFiles, changedFiles) {
  if (!changedFiles) return new Set();
  return new Set((collectionFiles ?? []).filter((f) => f && !changedFiles.has(f)));
}

const NEWLINE_RE = new RegExp(String.fromCharCode(92) + 'r?' + String.fromCharCode(92) + 'n');

// A readable generation can still predate the extraction rules. Readers disclose the same
// differences that require a full rebuild here, without running a refresh themselves.
export function indexVersionDrift(manifest) {
  const reasons = [];
  if ((manifest.extractorVersion ?? '0.0.0') !== EXTRACTOR_VERSION) reasons.push('extractor_version');
  if ((manifest.parserBundleVersion ?? '0.0.0') !== PARSER_BUNDLE_VERSION) reasons.push('parser_bundle_version');
  return { schemaMismatch: (manifest.schemaVersion ?? 1) !== SCHEMA_VERSION, reasons };
}

export async function ensureFresh({
  repoRoot: repoRootArg,
  graphDir: graphDirArg,
  force = false,
  allowLargePartialResume = true,
  partialResumeLimit = 250,
}) {
  // A RELATIVE repoRoot silently produced a near-empty graph. normalizeRelativePath
  // derives repo-relative paths with `absPath.slice(repoRoot.length + 1)`, so
  // repoRoot='.' (length 1) chopped the first TWO characters off every path
  // ('mcp/stdio/x.js' -> 'c/stdio/x.js'). Nothing matched a language config, every
  // file was skipped, and the rebuild "succeeded" with only Directory/Config nodes:
  // measured 3603 nodes / 398 files with an absolute root vs 562 nodes / 0 files
  // with '.'. Silent, total, and reported as success — so resolve it here, once,
  // at the entry point rather than trusting every caller.
  const repoRoot = resolve(repoRootArg ?? '.');
  const graphDir = graphDirArg ?? join(repoRoot, '.aify-graph');
  // Fast path: if we confirmed freshness recently and no force, return the
  // cached result — but only if HEAD hasn't moved since. P1-6 makes cosmetic
  // (body-only) edits resolve to a cached noop; without the commit guard, a
  // real structural change committed within the TTL window would be masked by
  // a stale cache entry. getHeadCommit is one cheap git call, far cheaper than
  // the dirty-scan + extraction it short-circuits.
  if (!force) {
    const cached = freshCache.get(repoRoot);
    if (cached && Date.now() - cached.ts < FRESH_TTL_MS) {
      const headNow = await getHeadCommit(repoRoot).catch(() => undefined);
      if (headNow === undefined || cached.commit === undefined || headNow === cached.commit) {
        return cached.result;
      }
    }
  }

  // Read-like callers should not queue behind a large/stuck rebuild just to
  // discover that the graph is partial. Do the cheap manifest/DB check before
  // taking the write lock and fail fast with a degraded-mode result.
  if (!force && !allowLargePartialResume) {
    const manifestState = await loadManifest(graphDir);
    const manifest = manifestState.manifest;
    const commit = await getHeadCommit(repoRoot).catch(() => null);
    const dbPath = join(graphDir, 'graph.sqlite');
    if (
      manifest.status === 'indexing'
      && manifest.commit
      && manifest.commit === commit
      && (manifest.schemaVersion ?? 1) === SCHEMA_VERSION
      && existsSync(dbPath)
      // NB: tooling-version drift is intentionally NOT gated here. This is the
      // transient "another process is mid-rebuild, don't block read callers"
      // fast path; once that rebuild flips status to 'ok', the next ensureFresh
      // hits the main decision which forces a full rebuild on toolingMismatch.
    ) {
      const db = openDb(dbPath);
      try {
        if (countNodes(db) > 0) {
          const deferredResult = buildDeferredPartialResumeResult({ db, manifest, commit });
          freshCache.set(repoRoot, { ts: Date.now(), commit: commit ?? undefined, result: deferredResult });
          return deferredResult;
        }
      } finally {
        db.close();
      }
    }
  }

  return withWriteLock(repoRoot, async () => {
    const manifestState = await loadManifest(graphDir);
    const manifest = manifestState.manifest;
    const commit = await getHeadCommit(repoRoot);

    // Double-check cache inside lock (another call may have populated it) —
    // but only trust it if it was recorded at the current HEAD.
    if (!force) {
      const cached = freshCache.get(repoRoot);
      if (cached && Date.now() - cached.ts < FRESH_TTL_MS
        && (cached.commit === undefined || cached.commit === commit)) {
        return cached.result;
      }
    }

    const dirtyEntries = await getDirtyFileEntries(repoRoot);
    const dirtyFiles = [...new Set([
      ...dirtyEntries.map((entry) => entry.path),
      ...(manifest.dirtyFiles ?? []),
    ])];
    // ⛔ THE `: []` IS LOAD-BEARING — DO NOT "TIDY" IT TO null FOR CONSISTENCY.
    //
    // This else covers the ORDINARY paths: force, no indexed commit, or the commit already matching.
    // `[]` there means "no delta was needed", which is true. `null` would mean "the delta could not
    // be computed", and since that forces a full rebuild below, EVERY ORDINARY RUN WOULD REBUILD.
    //
    // Flagged in field testing reviewing 9c94586: correct, but silently so. A reader making the two
    // branches "consistent" would introduce the exact over-correction the fix was written to avoid.
    const changedFromCommit = !force && manifest.commit && manifest.commit !== commit
      ? await getChangedFiles(repoRoot, manifest.commit, commit)
      : [];
    // ⛔ null MEANS THE DELTA COULD NOT BE COMPUTED — the indexed commit is no longer resolvable
    // (rebase, branch reset, force-push, a gc that pruned it, a shallow-clone boundary). Reading
    // that as "nothing changed" advanced the manifest over code that was never read.
    //
    // ⇒ An unresolvable indexed commit is morally identical to an ABSENT one, and `!manifest.commit`
    // ALREADY forces a full rebuild. So this folds one term into that existing, tested decision
    // rather than adding a new path — see `fullRebuild` below.
    // ⚠ WHY THE ANSWER IS A FULL REBUILD AND NOT SOMETHING CHEAPER. The next person to see a full
    // rebuild in a hot path will reach for file mtimes — the signal is free and already used as a
    // freshness basis elsewhere. It fails in the UNSAFE direction: a checkout or rebase does not
    // update mtime on every file whose content the graph now disagrees with, and archive extraction
    // or a restore carries old mtimes forward. Missing a changed file is silent incompleteness —
    // the exact class this code exists to eliminate.
    //
    // A content-addressed delta would be the honest cheap answer and IS NOT AVAILABLE: there is no
    // per-file hash in the manifest or the schema. `structural_fp` is per NODE and computable only
    // by re-parsing, so it cannot tell you WHICH files to re-parse. That is a schema addition, not
    // a tweak, and it must not ride along on a correctness fix.
    //
    // ⇒ Full rebuild is right here because nothing cheaper can currently be TRUSTED TO BE COMPLETE.
    const deltaUnavailable = changedFromCommit === null;
    const initialChanged = [...new Set([...dirtyFiles, ...(changedFromCommit ?? [])])];

    const db = openDb(join(graphDir, 'graph.sqlite'));
    try {
      const { schemaMismatch, reasons } = indexVersionDrift(manifest);
      const toolingMismatch = reasons.length > 0;

      // ⛔ PARTIAL RESUME IS DEAD, AND ITS PREMISE DIED WITH THE CHUNKED COMMITS.
      //
      // This used to read: "the chunked-commit code has already preserved some nodes in SQLite. We
      // can resume from that partial state instead of wiping and starting over." That was true while
      // the rebuild committed every 500 files. Since the rebuild became ONE transaction, a killed
      // run rolls back to the COMPLETE OLD GRAPH — there is no partial state to resume, and the old
      // graph's File rows are not "already processed chunks".
      //
      // Reviewer executed the consequence on the atomic build: recovery treated every old File row
      // as done, filtered them all out, and returned indexed:true with processedFiles:[] while the
      // manifest stayed `indexing` forever — a repository that can never re-index itself, reporting
      // success.
      //
      //     source now: newFn | DB after simulated killed atomic rebuild: oldFn
      //     recovery log: 1 files already indexed, 0 pending
      //     result: indexed:true, processedFiles:[]   manifest: still indexing
      //
      // ⇒ A `status: indexing` manifest now means exactly one thing: the last run did not finish,
      // so whatever is in the database is the PREVIOUS complete graph and the rebuild must be redone
      // from source. The clause is already in `fullRebuild` below; deleting the resume path is what
      // lets it fire.

      // ⭐ THE CARRY-FORWARD SOURCE IS DECIDED BEFORE THE REBUILD MODE, not discovered halfway
      // through it. An unreadable legacy authority is a REASON to rebuild from source: by the time
      // the old code reached its sidecar read, extraction had already begun and the only available
      // move was to continue with whatever could be read — which is how a failed read became a
      // smaller, confident answer.
      //
      // ⚠ The legacy file is read ONLY when the table is absent. It is 11.3 MB on this repository
      // and re-reading it on every rebuild forever would be a permanent cost for a one-time ramp.
      // ⛔ THE DELIBERATE CATCH THE STORAGE LAYER'S OWN DOCSTRING DEMANDS, AND WHICH I DID NOT WRITE.
      //
      // readUnresolvedRefs now THROWS when the table exists but cannot be read, so a corrupt row
      // stops masquerading as a legacy graph. Its docstring says "a caller that wants to survive
      // this must catch it deliberately" — and this caller did not, so the throw propagated out of
      // ensureFresh and EVERY rebuild failed. Measured on a real graph with one corrupted
      // import_map_json:
      //
      //     incremental rebuild -> THREW
      //     force: true rebuild -> THREW
      //
      // A graph that can never self-heal is worse than the defect the throw fixed, and the rebuild
      // is precisely the repair: replaceUnresolvedRefs DELETEs and re-INSERTs the whole table.
      //
      // ⇒ Unreadable is a REASON TO REBUILD FROM SOURCE, not a reason to abort. The throw still does
      // its job — it stops the failure being read as "legacy, carry the sidecar forward" — and this
      // catch converts it into the one action that fixes it.
      let tableRefs = null;
      let tableUnreadable = null;
      try {
        tableRefs = readUnresolvedRefs(db);
      } catch (err) {
        tableUnreadable = String(err?.message ?? err);
      }
      const legacySource = tableRefs === null
        ? await readLegacyUnresolvedSidecar(graphDir)
        : { state: 'absent' };
      const manifestSource = tableRefs === null
        // ⛔ THE RAW PARSE, NOT THE DEFAULTED MANIFEST. defaultManifest() supplies dirtyEdgeCount:0
        // and dirtyEdges:[], so a legacy manifest that never recorded a population reads as
        // "provably complete and empty" — a zero nobody measured. Only the parsed object still
        // distinguishes an absent field from a recorded zero.
        ? readManifestAsMigrationSource(manifestState.parsed)
        : { state: 'absent' };
      const carrySource = tableUnreadable !== null
        ? {
          tier: 'force-full',
          rows: null,
          reason: `the unresolved_refs table exists but could not be read (${tableUnreadable}) — `
            + 'its population is unknown, and a full rebuild replaces the table outright',
        }
        : chooseCarryForwardSource({
        tableRefs, legacy: legacySource, manifestSource,
        // ⛔ "NOTHING ANYWHERE" MEANS DIFFERENT THINGS ON A NEW GRAPH AND AN EXISTING ONE. A first
        // index has no unresolved history because none has been built; a legacy install predating
        // dirtyEdgeCount has an indexed graph, a real population, and no surviving record of it.
        // Reporting the second as an authoritative zero is false absence reached by running out of
        // places to look. The manifest's own commit is the discriminator: a graph that has been
        // indexed has one.
          graphIndexed: Boolean(manifest?.commit),
        });

      const fullRebuild = (force
        || manifestState.status !== 'ok'
        || !manifest.commit
        // An indexed commit git cannot resolve is no more usable than an absent one, directly above.
        || deltaUnavailable
        || manifest.status === 'indexing'
        || schemaMismatch
        || toolingMismatch
        // ⛔ AN UNREADABLE UNRESOLVED POPULATION FORCES A REBUILD FROM SOURCE. Continuing
        // incrementally would silently drop every ref the corrupt artifact was holding, and the
        // resulting count looks like convergence rather than loss.
        || carrySource.tier === 'force-full');

      const effectiveIgnoredDirs = loadEffectiveIgnoredDirs(repoRoot);
      let filesToProcess;
      // Set when a full rebuild wiped the LSP trust spine and the stored
      // collection was too stale to restore — the agent must re-collect.
      let trustSpineDropped = null;
      // P1-6: files whose content changed but whose STRUCTURAL shape did not
      // (body/comment/whitespace/literal edits). These keep their existing
      // nodes/edges and are skipped from re-extraction + re-resolution.
      let cosmeticSkippedFiles = [];
      // Carry-forward fp map: stored structural fingerprints for files we did
      // NOT re-extract this run (cosmetic skips + untouched files), so the
      // fingerprint table stays complete after an incremental run.
      let preservedFingerprints = null;
      if (fullRebuild) {
        filesToProcess = await listRepoFiles(repoRoot, repoRoot, effectiveIgnoredDirs);
      } else {
        // P1-6 tiered rebuild: classify each DIRECTLY-changed file as
        // cosmetic (structural fingerprint unchanged → keep nodes/edges, skip
        // re-resolution) or structural (re-extract + re-resolve as today). The
        // content/mtime "did it change at all" decision already happened
        // upstream (git dirty/changed); this is the SECOND tier between
        // "unchanged" and "structurally changed".
        //
        // CONSERVATIVE by construction: we only mark a file cosmetic when we
        // have a STORED fingerprint to compare against AND the freshly-computed
        // one matches exactly. New files (no stored fp), deleted/missing files,
        // unparseable files, or any error → treated as structural (full handle).
        // ⛔ A MISSING MAP DISABLES THE FAST PATH; A STALE VALID ONE LIES. The sidecar this replaces
        // could be restored from a backup and believed: reviewer produced cosmeticSkipped:1,
        // processedFiles:[], source shapeA, DB shapeB. Read from the table it cannot be stale,
        // because it commits and rolls back with the graph it describes. null is a legacy graph,
        // and an empty map merely costs a re-extraction — conservative, and self-healing.
        // ⚠ NO CATCH HERE, AND THAT IS MEASURED RATHER THAN ASSUMED. I added one by symmetry with the
        // refs above, then could not construct a case where it helps. This read is a plain SELECT
        // with no parsing, so bad DATA cannot make it throw; only SCHEMA damage can — and schema
        // damage breaks replaceStructuralFingerprints on the write side moments later, which
        // ensurePublicationTables cannot repair because CREATE TABLE IF NOT EXISTS does not add
        // columns to an existing table.
        //
        // So the catch could swallow the read and the rebuild would die anyway. A guard that cannot
        // rescue the state it guards is decoration, and the same reasoning retired an explicit
        // ROLLBACK in storage/db.js earlier: unprovable defensive code goes, with the measurement
        // written where it stood.
        const storedFps = readStructuralFingerprints(db) ?? new Map();
        const dirtyEntryMap = new Map(dirtyEntries.map((entry) => [entry.path, entry]));
        const structuralChanged = [];
        const cosmetic = [];
        const { entered, left } = readsWhatThisBuildReads(manifest, effectiveIgnoredDirs) ? { entered: [], left: [] }
          : await filesEnteringAndLeaving({ db, repoRoot, ignoredDirs: effectiveIgnoredDirs });
        for (const relPath of new Set([...initialChanged, ...entered])) {
          if (pathContainsIgnoredDir(relPath, effectiveIgnoredDirs)) continue;
          if (shouldDeferUntrackedFreshness(db, relPath, dirtyEntryMap.get(relPath))) continue;
          if (cannotChangeGraph(db, repoRoot, relPath)) continue;
          const classification = await classifyChangedFile({
            db, repoRoot, relPath, storedFp: storedFps.get(relPath),
          });
          if (classification === 'cosmetic') {
            cosmetic.push(relPath);
          } else {
            structuralChanged.push(relPath);
          }
        }
        cosmeticSkippedFiles = cosmetic;

        // Only structural changes pull in their callers for re-resolution — a
        // cosmetic edit can't have altered any edge, so dependents are safe.
        filesToProcess = await expandAffectedFiles(db, repoRoot, [...structuralChanged, ...left]);
        // A cosmetic file may have been re-added as a caller of a structural
        // file; if so it must be re-resolved (its calls into the structural
        // file matter), so drop it from the cosmetic set in that case.
        const toProcessSet = new Set(filesToProcess);
        cosmeticSkippedFiles = cosmetic.filter((p) => !toProcessSet.has(p));
        filesToProcess = filesToProcess
          .filter((filePath) => !pathContainsIgnoredDir(filePath, effectiveIgnoredDirs))
          .filter((filePath) => {
            const entry = dirtyEntryMap.get(filePath);
            return !shouldDeferUntrackedFreshness(db, filePath, entry);
          })
          .concat(left);

        // Preserve stored fingerprints for the cosmetic-skipped files so the
        // rewritten table stays complete (they keep their old, still-correct
        // structural fp).
        preservedFingerprints = storedFps;
      }

      // A restore can clear git status without moving HEAD. Keep this build's dirty inputs
      // for the next delta. A deleted source has no rows, and filesToProcess also includes
      // unsupported files, so use the extractor and filesystem sweep's own path rules.
      const selected = dirtyEntries.some(entry => entry.untracked)
        ? new Set([...filesToProcess, ...cosmeticSkippedFiles]) : null;
      const indexedDirty = dirtyEntries.filter(({ path, untracked }) =>
        (!untracked || selected.has(path)) && !pathContainsIgnoredDir(path, effectiveIgnoredDirs)
        && (hasLanguageConfig(path) || sweepFileKind(path))).map(entry => entry.path);

      // Noop path: if no files to process and not a full rebuild, return early.
      // This now also covers the all-cosmetic case: every changed file was a
      // body-only edit, so there is nothing to re-extract or re-resolve — we
      // just report how many we skipped.
      if (!fullRebuild && filesToProcess.length === 0) {
        const trustDirtyEdgeCount = manifest.trustDirtyEdgeCount
          ?? (manifest.dirtyEdgeCount ?? (manifest.dirtyEdges ?? []).length);
        const noopResult = {
          indexed: true, commit, indexedAt: manifest.indexedAt,
          schemaVersion: SCHEMA_VERSION, extractorVersion: EXTRACTOR_VERSION,
          parserBundleVersion: PARSER_BUNDLE_VERSION,
          dirtyFiles: indexedDirty,
          // Prefer authoritative dirtyEdgeCount (unchanged by the 500-row
          // manifest sample cap); fall back to sample length for older
          // graphs written before dirtyEdgeCount existed.
          dirtyEdgeCount: manifest.dirtyEdgeCount ?? (manifest.dirtyEdges ?? []).length,
          trustDirtyEdgeCount,
          unresolvedEdges: manifest.dirtyEdgeCount ?? (manifest.dirtyEdges ?? []).length,
          nodes: manifest.nodes ?? 0, edges: manifest.edges ?? 0,
          processedFiles: [],
          cosmeticSkipped: cosmeticSkippedFiles.length,
        };
        // Commit may advance on a pure body-edit (HEAD moved). Refresh the
        // manifest commit so we don't re-diff the same range next call, but
        // leave node/edge state and fingerprints untouched.
        if ((commit && manifest.commit !== commit) || JSON.stringify(manifest.dirtyFiles) !== JSON.stringify(indexedDirty)
          || !readsWhatThisBuildReads(manifest, effectiveIgnoredDirs)) {
          await writeManifest(graphDir, { ...manifest, commit, dirtyFiles: indexedDirty, ...whatThisBuildReads(effectiveIgnoredDirs), status: 'ok' });
        }
        if (!indexedDirty.length) freshCache.set(repoRoot, { ts: Date.now(), commit: commit ?? undefined, result: noopResult });
        return noopResult;
      }

      // ⭐ ONE TRANSACTION FOR THE WHOLE REBUILD. Everything from here to the commit near the end
      // is unpublished: a concurrent reader keeps seeing the complete PREVIOUS graph under WAL
      // snapshot isolation, and sees the complete new one the instant this commits. The wipe used to
      // autocommit here, which is what let a reader observe zero edges and a verb report zero
      // callers. Applies to incremental runs too — a partially-reprocessed file set is just as wrong
      // to publish as a partially-rebuilt one, and one path is easier to keep honest than two.
      //
      // ⛔ ACQUIRE THE TRANSACTION BEFORE MARKING THE MANIFEST, AND BEGIN INSIDE THE TRY.
      // The manifest used to be written `indexing` first, with `begin()` outside the guarded block.
      // A BUSY or I/O failure on BEGIN then left the complete old database beside an `indexing`
      // manifest — a state nothing ever cleared, which fed straight into the stale-serving and
      // recovery paths. Nothing may claim a rebuild is under way until one actually is, and if
      // marking the manifest fails the transaction must not stay open.
      const rebuildTxn = new RebuildTransaction(db);
      try {
        rebuildTxn.begin();
        // Mark manifest as indexing only once the write lock is genuinely held — crash safety.
        await writeManifest(graphDir, { ...manifest, status: 'indexing' });
      if (fullRebuild) {
        db.exec('DELETE FROM edges; DELETE FROM nodes;');
      }

      clearSpecialNodes(db);

      // One answer from git for the whole run: the sweep and the import resolver must see the same files.
      const gitCandidates = getGitCandidateFiles(repoRoot);
      const special = await sweepFilesystem({ repoRoot, ignoredDirs: effectiveIgnoredDirs, gitCandidates });
      const specialPlugins = await applyFrameworkPlugins({
        repoRoot,
        result: { nodes: [], edges: [], refs: [] },
        plugins: FRAMEWORK_PLUGINS,
      });

      // Batch all inserts in a transaction for performance
      const batchInsert = db.transaction(() => {
        for (const node of special.nodes) upsertNode(db, node);
        for (const edge of special.edges) upsertEdge(db, edge);
        for (const node of specialPlugins.nodes) upsertNode(db, node);
        for (const edge of specialPlugins.edges) upsertEdge(db, edge);
      });
      batchInsert();

      // Carry forward unresolved edges from the previous incremental run so
      // resolution can retry them. Full rebuilds intentionally start from
      // source truth only. Also drop stale refs whose source file is ignored,
      // missing, or being reprocessed in this run.
      // The tier was chosen before the rebuild mode; `force-full` already turned fullRebuild on, so
      // rows is never null here. `?? []` is a guard, not a fallback with an opinion.
      const carryForward = fullRebuild
        ? []
        : refsToCarryForward(carrySource.rows ?? [], repoRoot, effectiveIgnoredDirs, filesToProcess);
      const refs = [...specialPlugins.refs, ...carryForward];
      const existingFiles = [];
      // P1-6: structural fingerprints computed for files we (re-)extract this
      // run. Merged with preserved fingerprints (cosmetic + untouched files)
      // and written inside the rebuild transaction.
      const computedFingerprints = new Map();
      // Files this run DELETED from the graph and then failed to re-extract. Not an
      // error log — a corpus attestation. See the comment at the read/parse catches.
      const skipped = [];

      // ★ TRANSACTION-LOCAL STATE. See the rollback catch below for why these exist.
      //
      // Anything derived from rows written inside the open transaction must live here
      // until COMMIT, because ROLLBACK unwinds SQL and leaves JavaScript untouched. The
      // rule that generalises past this loop: DURABLE STATE AND THE DATABASE MUST BE
      // PROMOTED BY THE SAME EVENT, or they can disagree and nothing will notice.
      let pendingRefs = [];
      let pendingFingerprints = new Map();
      let pendingFiles = [];
      const commitPending = () => {
        // ⛔ appendAll, NOT push(...). pendingRefs holds every unresolved reference from a whole
        // extraction chunk, so its length scales with the corpus. On reference/graphify it went
        // past the engine's ~125k argument limit and the entire index died with "Maximum call
        // stack size exceeded" — a message naming the stack, in code with no recursion in it.
        appendAll(refs, pendingRefs);
        for (const [f, fp] of pendingFingerprints) computedFingerprints.set(f, fp);
        pendingRefs = [];
        pendingFingerprints = new Map();
        pendingFiles = [];
      };
      const discardPending = () => {
        pendingRefs = [];
        pendingFingerprints = new Map();
        pendingFiles = [];
      };

      // Extract in bounded chunks so a mid-run failure only loses the current chunk.
      let chunkSize = 0;
      rebuildTxn.beginChunk();
      try {
      for (const relPath of filesToProcess) {
        try {
          const absPath = join(repoRoot, relPath);
          // ⛔ EXACT CASE, NOT existsSync. After `git mv -f src/middle.js src/Middle.js` the old
          // spelling still reads as present on Windows, so this branch was skipped and the loop
          // below REBUILT src/middle.js's nodes from Middle.js's bytes — one file on disk, two File
          // nodes in the graph. Measured; see path-exists.js.
          if (!existsWithExactCase(repoRoot, relPath) || pathContainsIgnoredDir(relPath, effectiveIgnoredDirs)) {
            deleteNodesForFile(db, relPath);
            continue;
          }

          const config = maybeGetLanguageConfig(relPath);
          if (!config) {
            deleteNodesForFile(db, relPath);
            continue;
          }

          existingFiles.push(relPath);

          const fileStat = await stat(absPath);
          if (fileStat.size > 1_000_000) {
            // ★ A DELIBERATE SKIP IS STILL A HOLE. Found while building a fixture for
            // the read/parse failures below — this branch deletes the file's nodes and
            // continues, exactly like a failure, and it was the only one of the three
            // that looked intentional enough not to question.
            //
            // Intent does not change what the consumer sees. A 1.2 MB generated source
            // is absent from the graph, so "who calls X" returns nothing from it, and
            // that reads as a true negative. The cap is a reasonable engineering choice;
            // hiding it is not.
            deleteNodesForFile(db, relPath);
            skipped.push({
              file: relPath,
              phase: 'too_large',
              reason: `${Math.round(fileStat.size / 1024)} KB exceeds the 1000 KB per-file extraction cap`,
            });
            continue;
          }

          deleteNodesForFile(db, relPath);

          // ★ THE DELETE ABOVE ALREADY HAPPENED. A `continue` HERE IS NOT A SKIP.
          //
          // `deleteNodesForFile` runs before the read, so bailing out now does not leave
          // the file's previous graph state in place — it leaves the file ABSENT from the
          // graph, having been present a moment ago. "Skip files that fail to parse —
          // non-fatal" described the intent and not the effect.
          //
          // Combined with a success envelope that reports `indexed: true`, that is the
          // upstream failure the reviewer named from four separate projects
          // (codegraph #1502 "complete" with 0 files · #1361 lock failure → "up to date" ·
          // Understand #628 dropped cross-batch edges · graphify #2520 parse holes with
          // exit 0), and the generalisation is theirs: SUCCESS MUST ATTEST CORPUS AND
          // SCOPE. An index that cannot say what it failed to read is not reporting
          // success, it is reporting that it finished.
          //
          // Not made fatal: one unreadable file should not abandon a whole reindex, and a
          // partial graph is genuinely better than none. What must not happen is the
          // partiality being INVISIBLE — so every skip is now counted, named and carried
          // out to the manifest, where graph_health reads it.
          let source;
          try {
            source = await readFile(absPath, 'utf8');
          } catch (err) {
            skipped.push({ file: relPath, phase: 'read', reason: String(err?.code ?? err?.message ?? err).slice(0, 120) });
            continue;
          }

          let extracted;
          try {
            extracted = extractFile({ filePath: relPath, source, config });
          } catch (err) {
            // ⛔ THE TYPE MUST SURVIVE THE BOUNDARY. This used to persist only
            // `{phase:'parse', reason}`, dropping `err.code` — so an extractor REFUSAL
            // (a duplicate symbol site, which is a defect we must see) was indistinguishable
            // from a syntax error in a vendored file, which is routine. A typed error whose
            // type is discarded one frame later is not a typed contract; the test that
            // asserted the code at the throw site was true and irrelevant.
            skipped.push({
              file: relPath,
              phase: 'extract',
              code: err?.code ?? 'EXTRACTION_FAILED',
              reason: String(err?.message ?? err).slice(0, 120),
            });
            continue;
          }

          for (const node of extracted.nodes) upsertNode(db, node);
          for (const edge of extracted.edges) upsertEdge(db, edge);
          // Transaction-local. Promoted to `refs` by commitPending() only after the
          // COMMIT that makes the matching nodes real — otherwise a rollback leaves refs
          // that resolve into edges pointing at nodes which no longer exist.
          // Same reason: one generated or vendored file can carry an enormous ref list.
          appendAll(pendingRefs, extracted.refs);
          pendingFiles.push(relPath);
          pendingFingerprints.set(relPath, fileStructuralFingerprint(extracted));
          chunkSize += 1;
          if (chunkSize >= EXTRACTION_CHUNK_SIZE) {
            // Releasing a savepoint keeps the rows without publishing them. commitPending() still
            // promotes the JS-side refs/fingerprints at the same event as the SQL, preserving the
            // invariant that durable state and the database cannot disagree.
            rebuildTxn.commitChunk();
            commitPending();
            rebuildTxn.beginChunk();
            chunkSize = 0;
          }
        } catch (err) {
          // ★ A ROLLBACK UNDOES SQL. IT DOES NOT UNDO JAVASCRIPT.
          //
          // the reviewer, executable probe with a SQLite trigger, 2026-08-11. The
          // old code rolled back the transaction and then kept the JS-side `refs`,
          // `computedFingerprints` and `existingFiles` accumulated inside it. Three
          // consequences, in ascending order of seriousness:
          //
          //   1. `skipped` recorded ONE entry — the file that threw — while the rollback
          //      had removed every file in the chunk. Health then reported "1 file
          //      deleted" over a corpus missing all three of three.
          //   2. `structural-fp.json` asserted current fingerprints for files with no
          //      rows in the DB, which can keep absent state alive through later
          //      cosmetic-fast-path decisions.
          //   3. ★ Retained `refs` from rolled-back files could later resolve into a
          //      CALLS edge whose `from_id` names no node. That is not a bad manifest —
          //      it is a STRUCTURALLY INCONSISTENT COMMITTED GRAPH.
          //
          // So all three are now transaction-local and merge only after COMMIT succeeds.
          // The durable state and the database can no longer disagree, because the same
          // event promotes both.
          //
          // ⚠ AND THE ATTESTATION NOW NAMES EVERY AFFECTED FILE, not just the thrower.
          // `skippedFileCount` counts impacted FILES, not caught exceptions — the
          // distinction that made the old count wrong by a factor of the chunk size.
          const reason = String(err?.message ?? err).slice(0, 120);
          for (const lost of pendingFiles) {
            skipped.push({
              file: lost,
              phase: 'chunk_rollback',
              reason: lost === relPath
                ? reason
                : `rolled back with the chunk containing ${relPath ?? '(unknown)'}: ${reason}`,
            });
          }
          if (!pendingFiles.includes(relPath) && relPath) {
            skipped.push({ file: relPath, phase: 'chunk_rollback', reason });
          }
          // ROLLBACK TO discards THIS CHUNK only; the rest of the rebuild survives, which is what
          // the old COMMIT/BEGIN pair bought at the price of publishing every 500 files.
          rebuildTxn.rollbackChunk();
          discardPending();
          rebuildTxn.beginChunk();
          chunkSize = 0;
        }
      }

      rebuildTxn.commitChunk();
      commitPending();
      } catch (err) {
        rebuildTxn.rollback();
        throw err;
      }

      // P3-1/P3-2: build the JS/TS import-resolution context (candidate fileset
      // + tsconfig path-aliases). Prefer git's gitignore-aware candidate set;
      // fall back to the File nodes already in the graph so extension-probe and
      // alias resolution still work in non-git checkouts. Best-effort — a
      // failure here just means the import-evidence passes are skipped.
      let importContext = null;
      try {
        let fileSet = gitCandidates;
        if (!fileSet) {
          fileSet = new Set(
            db.all(`SELECT DISTINCT file_path FROM nodes WHERE type = 'File' AND file_path != ''`)
              .map((row) => String(row.file_path).replace(/\\/g, '/')),
          );
        }
        importContext = buildImportContext({ repoRoot, fileSet });
      } catch {
        importContext = null;
      }

      let resolved = { edges: [], unresolved: [] };
      try {
        resolved = resolveRefs({ db, refs, importContext });
        const batchResolvedGraph = db.transaction(() => {
          for (const node of resolved.nodes ?? []) upsertNode(db, node);
          for (const edge of resolved.edges) upsertEdge(db, edge);
        });
        batchResolvedGraph();
        cleanupOrphanExternalNodes(db);
      } catch (err) {
        // Resolution failed on large graph — proceed with partial edges
        resolved = { nodes: [], edges: [], unresolved: refs };
      }

      // P0-5: synthesize C++ virtual-override edges (OVERRIDDEN_BY, INFERRED)
      // from the now-resolved graph (Method nodes + EXTENDS/IMPLEMENTS edges).
      // Runs every index, fully rebuilds its own edge set (idempotent), and
      // tags edges source_file='' so per-file reindex deletes don't reap them.
      // Non-fatal: a synthesis failure must never block the index.
      try {
        synthesizeVirtualOverrides(db, { upsertEdge });
      } catch (err) {
        // Virtual-override synthesis failed — non-fatal, skip silently.
      }

      // A — restore the LSP-verified trust spine after a full rebuild wiped it
      // (the `DELETE FROM edges` above). The clangd records persist in
      // code_intel_records, so when the rebuild was triggered by TOOLING (an
      // extractor-version bump, schema change, or forced reindex) and NOT by a
      // code change, the stored evidence is still exactly valid — re-synthesize
      // the identical LSP edges instead of forcing an expensive re-collect.
      //
      // HONESTY GATE: only when the latest collection's indexedCommit equals the
      // current HEAD (code unchanged since collection). If the commit moved, the
      // clangd line numbers could resolve onto shifted code, so we must NOT
      // re-stamp them LSP_VERIFIED — the user re-collects instead. Non-fatal.
      if (fullRebuild && commit) {
        try {
          const latest = getLatestCollection(db);
          if (latest && latest.indexedCommit && latest.indexedCommit === commit) {
            const r = resynthesizeLspEdgesFromCollection(db, { collectionId: latest.collectionId });
            if (r.edgesCreated > 0) {
              console.warn(`[aify-project-graph] restored ${r.edgesCreated} LSP-verified edge(s) from commit-current collection ${latest.collectionId} (rebuild preserved the trust spine)`);
            }
          } else if (latest && latest.indexedCommit) {
            // ⛔ ALL-OR-NOTHING DROPPED EVIDENCE THAT WAS STILL TRUE.
            //
            // The gate above is right about WHY — line numbers from an older commit can resolve
            // onto shifted code — and wrong about the GRANULARITY. A record is stale only if ITS
            // OWN file changed. On a repo that commits often, requiring HEAD to equal the
            // collection's commit means the spine dies on the next commit, every time, which is
            // why LSP_VERIFIED read 0 here for the life of the repo while collections had
            // genuinely run. That zero was produced by the workflow, not by an omission.
            //
            // ⇒ Salvage per file: restore evidence for files git says did not change between the
            // collection's commit and HEAD, drop the rest. More honest than dropping everything,
            // because dropping true evidence is also a wrong answer — it just fails in the
            // direction that looks careful.
            //
            // ⚠ FAILS CLOSED. If the diff cannot be computed we do NOT salvage: an unknown change
            // set is not an empty one, and guessing here re-stamps evidence as compiler-verified.
            let changed = null;
            try {
              const out = execFileSync('git', ['-C', repoRoot, 'diff', '--name-only',
                `${latest.indexedCommit}..${commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
              changed = new Set(out.split(NEWLINE_RE).map((l) => l.trim()).filter(Boolean));
            } catch { changed = null; }

            let salvaged = null;
            if (changed) {
              const files = db.all(
                'SELECT DISTINCT file FROM code_intel_records WHERE collection_id = $cid',
                { cid: latest.collectionId },
              ).map((r) => r.file).filter(Boolean);
              const unchanged = salvageableFiles(files, changed);
              if (unchanged.size > 0) {
                salvaged = resynthesizeLspEdgesFromCollection(db, {
                  collectionId: latest.collectionId, onlyFiles: unchanged,
                });
                if (salvaged.edgesCreated > 0) {
                  console.warn(`[aify-project-graph] salvaged ${salvaged.edgesCreated} LSP-verified edge(s) from `
                    + `${unchanged.size} of ${files.length} file(s) unchanged since ${String(latest.indexedCommit).slice(0, 7)}; `
                    + `evidence for ${files.length - unchanged.size} changed file(s) was NOT re-stamped`);
                }
              }
            }
            trustSpineDropped = {
              collectionId: latest.collectionId,
              collectedAt: latest.collectedAt ?? null,
              indexedCommit: latest.indexedCommit ?? null,
              currentCommit: commit,
              // ⚠ PARTIAL, and named as such. A salvage that reported "restored" would let a
              // reader infer the spine is whole; one that reported nothing would hide that most
              // of it survived. Both numbers, always.
              salvagedEdges: salvaged?.edgesCreated ?? 0,
              salvageBasis: changed ? 'per_file_diff' : 'unavailable_diff_failed_closed',
              hint: salvaged?.edgesCreated
                ? 'evidence for files that changed since the collection was NOT re-stamped — run graph_collect_code_intel to cover them; until then those symbols are heuristic-only'
                : 'run graph_collect_code_intel to rebuild the [lsp✓] trust spine — until then caller sets are heuristic-only and cannot attest exhaustiveness',
            };
          } else if (latest) {
            // The honesty gate correctly refused to re-stamp stale evidence — but
            // refusing SILENTLY is how a repo ends up running at 0% trust spine
            // without anyone noticing. Measured on a real project: a reindex after
            // HEAD moved left 0 LSP_VERIFIED edges of 17544 CALLS, so every
            // "who calls X" answer fell back to the heuristic layer and the tool's
            // whole differentiator was gone. Say it, and say the one command back.
            trustSpineDropped = {
              collectionId: latest.collectionId,
              collectedAt: latest.collectedAt ?? null,
              indexedCommit: latest.indexedCommit ?? null,
              currentCommit: commit,
              hint: 'run graph_collect_code_intel to rebuild the [lsp✓] trust spine — until then caller sets are heuristic-only and cannot attest exhaustiveness',
            };
            console.warn('[aify-project-graph] this rebuild DROPPED the LSP-verified trust spine: '
              + `the stored collection was indexed at ${String(latest.indexedCommit ?? '?').slice(0, 7)} but HEAD is ${commit.slice(0, 7)}, `
              + 'so its evidence cannot be re-stamped as verified. Run graph_collect_code_intel to restore it — '
              + 'until then caller sets are heuristic-only.');
          }
        } catch {
          // Re-synthesis is best-effort; a failure just leaves the spine to a
          // manual re-collect, never blocks the index.
        }
      }

      // Post-indexing analysis (skip on very large graphs to avoid OOM)
      const nodeCount0 = countNodes(db);

      // ⭐ DOC→FILE LINKS RUN OUTSIDE THE 20k GATE, ON PURPOSE. The gate exists because
      // detectMentions builds a map of every symbol label in the graph; doc-links indexes File
      // nodes only, which are orders of magnitude fewer, and scans documents. Putting it under
      // the same gate would make the doc layer VANISH SILENTLY on exactly the large repos where
      // "where is the design doc?" is hardest to answer by hand — an absence produced by a
      // resource guard and reported as if the repo had no doc links.
      //
      // ⚠ AND THE OUTCOME IS RECORDED RATHER THAN SWALLOWED. The catch below keeps a failure
      // non-fatal, but a caught-and-forgotten failure is indistinguishable from a repo with no
      // documents. The stats reach the manifest so the absence has a stated cause.
      let pendingDocLinkMisses = null;
      let docLinkResult = { added: 0, documents: 0 };
      try {
        const r = await detectDocLinks(db, repoRoot);
        // ⛔ THE FULL LEDGER NEVER ENTERS THE MANIFEST. ~1,200 miss records on this repo would
        // balloon a file that every verb reads on every call — the same reason `dirtyEdges` is
        // capped with an UNCAPPED count beside it. Full list to a sidecar, a small sample and the
        // true total to the manifest, so the cap can never make the loss look smaller than it is.
        const { misses, ...counts } = r;
        // ⛔ DEFERRED PAST THE COMMIT. Written here it would describe doc links that a rollback
        // later discards — a durable file asserting a state the database never reached. The
        // database and the artifacts beside it must be promoted by the SAME event.
        pendingDocLinkMisses = misses;
        docLinkResult = {
          ...counts,
          missCount: misses.length,
          missSample: misses.slice(0, 25),
          missLedger: '.aify-graph/doc-link-misses.json',
        };
      } catch (err) {
        docLinkResult = { added: 0, documents: 0, failed: String(err?.message ?? err) };
      }

      // ⭐ DOC->SYMBOL REFERENCES ALSO RUN OUTSIDE THE 20k GATE, AND THE REASON IS THE DELETE.
      //
      // The legacy `mentions` extractor ran INSIDE the gate. Rule 2 replaces it, and its first act
      // is to remove every edge that extractor ever wrote. If that retirement stayed gated, a repo
      // over 20k nodes would keep its 2,533 line-0 word-collision edges FOREVER: the rule that
      // would delete them is the rule that never runs there. A cleanup conditioned on the same
      // resource limit as the thing it cleans up is not a cleanup.
      //
      // The cost objection that justified the gate does not transfer. detectMentions built a map
      // of every symbol label in the graph; buildSymbolIndex is capped at MAX_CHAIN_SEGMENTS
      // suffixes per symbol, so it is O(symbols) with a small constant.
      let docRefResult = { added: 0, documents: 0 };
      try {
        const r = await detectDocRefs(db, repoRoot);
        const { misses, ...counts } = r;
        docRefResult = {
          ...counts,
          missCount: misses.length,
          missSample: misses.slice(0, 25),
        };
      } catch (err) {
        docRefResult = { added: 0, documents: 0, failed: String(err?.message ?? err) };
      }

      let communityResult = { communities: 0 };
      if (nodeCount0 <= 20000) {
        try {
          communityResult = detectCommunities(db);
        } catch (err) {
          // Community detection failed (OOM on large graphs) — non-fatal
        }
      }

      const nodeCount = countNodes(db);
      const edgeCount = countEdges(db);
      const trustDirtyEdgeCount = countTrustRelevantDirtyEdges(resolved.unresolved);

      const skippedPaths = new Set(skipped.map((s) => s.file));
      const nextManifest = {
        // ⚠ 'ok' MEANS THE RUN FINISHED, NOT THAT THE CORPUS IS COMPLETE. Deliberate,
        // and the field test flagged it as arguable: a status that goes non-ok on any skip
        // would make one 4 MB vendored header look like a failed rebuild, and callers
        // would learn to ignore it. The completeness signal is skippedFileCount, which
        // is precise, and graph_health leads with it. Revisit if 'ok' is ever read as
        // "complete" by something that cannot see the count.
        status: 'ok',  // Clear the 'indexing' marker — rebuild succeeded
        commit,
        indexedAt: new Date().toISOString(),
        nodes: nodeCount,
        edges: edgeCount,
        schemaVersion: SCHEMA_VERSION,
        extractorVersion: EXTRACTOR_VERSION,
        parserBundleVersion: PARSER_BUNDLE_VERSION,
        ...whatThisBuildReads(effectiveIgnoredDirs),
        dirtyFiles: indexedDirty,
        // Manifest keeps a 500-row SAMPLE for breakdown queries (status/health).
        // ⚠ THE FULL AUTHORITATIVE LIST IS IN THE unresolved_refs TABLE, published by the same
        // commit as the graph. This comment used to say "the sidecar below" and there is no
        // sidecar below — a present-tense pointer at deleted code, sitting directly above the
        // field it describes, which is the worst place for one. The cap still exists for the same
        // reason: the manifest is read by every verb on every call and must not balloon.
        dirtyEdges: resolved.unresolved.length > 500
          ? resolved.unresolved.slice(0, 500)
          : resolved.unresolved,
        dirtyEdgeCount: resolved.unresolved.length,
        trustDirtyEdgeCount,
        // ★ SUCCESS MUST ATTEST CORPUS AND SCOPE. `status: 'ok'` above says the run
        // finished; these say what it finished WITHOUT. Zero-length is the normal case
        // and costs 2 fields — the cost is paid only by indexes that actually lost
        // files, which are exactly the ones where it changes what an agent should do.
        //
        // Capped at 50 for the same reason dirtyEdges is capped: a pathological repo
        // must not balloon the manifest. The COUNT is uncapped, so the cap can never
        // make the loss look smaller than it is — the failure mode that made
        // `dirtyEdgeCount` necessary next to `dirtyEdges` in the first place.
        skippedFileCount: skipped.length,
        skippedFiles: skipped.slice(0, 50),
        // ⭐ THE CORPUS DENOMINATOR, FROM THE CODE THAT OWNS THE DECISION.
        // the field test measured 52.7% of this repo's markdown never becoming a Document node — by
        // running `git ls-files` from OUTSIDE, because the sweep published no number. Their
        // caveat is why this comes from here rather than from their instrument: the sweep's
        // candidate set is git candidates layered over the ignore parser, minus binary and minus
        // the size cap, which is NOT the same set as `git ls-files`. Two instruments disagreeing
        // by an unattributable amount is how a measurement becomes an argument.
        // `seen` is the input, so `admitted` + `declined` reconcile against it or the gap is a
        // finding in its own right.
        sweepCounts: special.counts ?? null,
        // ⚠ `unresolved` IS A REPO-SHAPED PATH WE COULD NOT RESOLVE — a real gap, and the
        // number worth acting on. `external` is a deliberate link out of the repo and is NOT a
        // gap. They are reported separately because one figure covering both can only be read as
        // the wrong one, and the wrong reading hides real misses inside expected noise.
        docLinks: docLinkResult,
        docRefs: docRefResult,
      };
      // ⭐ CLEARED BEFORE the manifest says 'ok', not after. A reader that sees a finished manifest
      // must never then be refused by a marker still standing; the opposite order — refusing for a
      // few extra milliseconds after the graph is whole — is the safe one to get wrong.
      // A rebuild that THREW leaves the marker set on purpose: the graph really is half-built, and
      // the refusal names graph_index(force=true) as the way out.
      // ⭐ THE ONLY MOMENT THE NEW GRAPH BECOMES VISIBLE. Everything above was unpublished, so a
      // reader was seeing the complete previous graph the whole time rather than a torn one.
      // Ordered before the manifest and the sidecars deliberately: durable file state must never
      // describe a graph the database has not committed, and a rollback below writes neither.
      // P1-6: the per-file structural fingerprints. On a full rebuild the freshly-computed set is
      // authoritative. On an incremental run we start from the preserved (stored) map — keeping
      // fingerprints for cosmetic-skipped and untouched files — and overlay the files we just
      // re-extracted, pruning any that were deleted this run.
      //
      // ⛔ THE `catch {}` THAT WRAPPED THIS IS GONE, AND ITS REMOVAL IS THE POINT. As a sidecar the
      // write was best-effort: a failure merely disabled the cosmetic fast path next run, which was
      // conservative because an ABSENT map makes every file structural. Inside the transaction that
      // reasoning inverts — swallowing a failure would COMMIT a graph whose fingerprint table is
      // half-written, and a half-written map is not absent. A rebuild that cannot write its own
      // fingerprints has a real database problem, and rolling the whole thing back is now the safe
      // direction precisely because one commit publishes everything.
      const nextFingerprints = preservedFingerprints
        ? new Map(preservedFingerprints)
        : new Map();
      for (const [filePath, fp] of computedFingerprints) {
        nextFingerprints.set(filePath, fp);
      }
      if (!fullRebuild) {
        // Drop fingerprints for files that no longer have a File node (the loop deletes nodes for
        // missing/ignored files as it goes).
        const liveFiles = new Set(
          db.all(`SELECT DISTINCT file_path FROM nodes WHERE type = 'File' AND file_path != ''`)
            .map((row) => row.file_path),
        );
        for (const filePath of [...nextFingerprints.keys()]) {
          if (!liveFiles.has(filePath)) nextFingerprints.delete(filePath);
        }
      }

      // ⭐ EVERYTHING THE GRAPH CLAIMS ABOUT ITSELF IS WRITTEN BEFORE THE SAME COMMIT.
      // These used to be three separate promotion events — COMMIT the database, WRITE the sidecars
      // best-effort, WRITE the manifest ok — so a failure between any two left an artifact
      // describing a graph that did not exist. They are now one event. There is nothing to keep in
      // sync because there is nothing separate to sync.
      replaceUnresolvedRefs(db, resolved.unresolved);
      replaceStructuralFingerprints(db, nextFingerprints);
      // ⚠ THIS DESCRIBED A CAPTURE THAT NO LONGER HAPPENS. It said one digest per indexed commit is
      // written inside this transaction — true when written, and contradicted by the very next
      // paragraph since the withdrawal. Kept only as the reason the table exists at all: every other
      // structural table is replace-on-write, so nothing else could ever answer "how did the shape
      // change since commit X".
      // ⛔⛔ NO DIGEST IS CAPTURED WHILE THE COMMIT-COMPARISON CLAIM IS WITHDRAWN.
      //
      // The guard that stood here checked the working tree at the start and end of the run and
      // treated a clean pair of endpoints as attribution. It is not. This function reprocesses only
      // the files it believes changed and CARRIES THE REST FORWARD, so a row parsed from an earlier
      // dirty index survives into a later clean one and would be published under a commit that never
      // contained it — tree clean at both ends, HEAD unmoved. `--assume-unchanged` hides a modified
      // file from porcelain entirely and defeats the check outright.
      //
      // ⇒ Capturing an unattributable observation and refusing to compare it later would leave rows
      // whose only purpose is to look like history. The capture stops at the source; see
      // storage/delta-between.js for the boundary refusal and the reasoning.
      //
      // ⚠ EXISTING ROWS ARE LEFT ALONE — not deleted, not relabelled, not promoted. They were
      // written under the old claim and stay as the record of it.
      //
      // ⚠ THIS IS NOT A DISABLED FEATURE WEARING A FLAG. Restoring it needs a source-attribution
      // path — observations derived from immutable committed inputs — which is a new input and
      // publication path, not a smaller guard.

      // ⭐ THE AGGREGATES ARE PUBLISHED BY THE SAME COMMIT AS THE ROWS THEY COUNT.
      // The manifest keeps a copy below and ten call sites read it, three of them with no
      // attestation gate at all — so the copy cannot be the authority. This row is, and it is
      // written from the SAME array that replaceUnresolvedRefs just wrote.
      const generation = bumpGraphGeneration(db, {
        unresolvedCount: resolved.unresolved.length,
        trustUnresolvedCount: trustDirtyEdgeCount,
      });

      // ⭐ THE ONLY MOMENT THE NEW GRAPH BECOMES VISIBLE. Everything above was unpublished, so a
      // reader saw the complete previous graph the whole time rather than a torn one.
      rebuildTxn.commit();
      // A force build bypasses the cache but can replace the graph at the very same HEAD.
      freshCache.delete(repoRoot);

      if (pendingDocLinkMisses !== null) await writeDocLinkMissSidecar(graphDir, pendingDocLinkMisses);
      // ⚠ THE MANIFEST IS WRITTEN LAST AND NAMES THE GENERATION THAT COMMITTED.
      // If the process dies in this window the database is at N+1 while the manifest still says N,
      // a reader sees the mismatch and refuses: the graph is whole but unattested, which is
      // recoverable and loses nothing. The reverse order would publish a claim about a graph that
      // had not committed, which is the defect this whole unit exists to make unconstructible.
      await writeManifest(graphDir, { ...nextManifest, generation });

      const result = {
        indexed: true,
        commit,
        indexedAt: nextManifest.indexedAt,
        schemaVersion: SCHEMA_VERSION,
        extractorVersion: EXTRACTOR_VERSION,
        parserBundleVersion: PARSER_BUNDLE_VERSION,
        dirtyFiles: indexedDirty,
        dirtyEdgeCount: resolved.unresolved.length,
        trustDirtyEdgeCount,
        unresolvedEdges: resolved.unresolved.length,
        nodes: nodeCount,
        edges: edgeCount,
        // ★ A DROPPED FILE MUST NOT BE NAMED AS PROCESSED.
        //
        // `existingFiles` is populated BEFORE the size/read/parse checks, so
        // `processedFiles` was listing files the run had deleted and failed to
        // re-extract. Found in field testing on a 4.1 MB miniaudio.h, 2026-08-11: the file
        // appeared in processedFiles, `graph_whereis("ma_device_init")` returned NO
        // MATCH, and the response carried no disclosure at all.
        //
        // That is worse than an omission. `graph_health` had the attestation and was
        // correct — but this is the response the REINDEXING agent reads, at the exact
        // moment it learns what the index did, and it affirmatively asserted the
        // opposite. A caller who checks the thing designed to be checked was misled.
        processedFiles: existingFiles.filter((f) => !skippedPaths.has(f)),
        // The same attestation the manifest carries, at the call site that needs it.
        // Success must attest corpus AND SCOPE — the manifest was the scope half; this
        // is the half a caller sees without being told to go look somewhere else.
        skippedFileCount: skipped.length,
        skippedFiles: skipped.slice(0, 50),
        sweepCounts: special.counts ?? null,
        docLinks: docLinkResult,
        docRefs: docRefResult,
        // Always false: partial resume was removed when the rebuild became atomic.
        resumedFromPartial: false,
        trustSpineDropped,
        cosmeticSkipped: cosmeticSkippedFiles.length,
      };
      return result;
      } catch (err) {
        // A rebuild that throws publishes NOTHING: the previous graph survives intact, and no
        // manifest or sidecar is written to claim otherwise. rollback() is a no-op once committed,
        // so a failure in a post-commit step still propagates without discarding the new graph.
        rebuildTxn.rollback();
        throw err;
      }
    } finally {
      db.close();
    }
  });
}

/**
 * The unresolved refs whose source file is still there and is not being re-read by this run.
 *
 * Decided once per FILE. The answer depends on nothing else, and the existence check lists every folder on the path:
 * asked once per ref, it was 32,000 times over a few hundred files, and the largest single cost of a refresh.
 */
function refsToCarryForward(rows, repoRoot, ignoredDirs, filesToProcess) {
  const reprocessed = new Set(filesToProcess);
  const kept = new Map();
  return rows.filter((ref) => {
    const sourceFile = normalizeRepoRelativePath(ref?.source_file);
    if (!sourceFile) return false;
    if (!kept.has(sourceFile)) {
      kept.set(sourceFile, !reprocessed.has(sourceFile)
        && !pathContainsIgnoredDir(sourceFile, ignoredDirs)
        // Exact case: carrying forward refs owned by a spelling that no longer exists re-attaches them
        // to a phantom source file.
        && existsWithExactCase(repoRoot, sourceFile));
    }
    return kept.get(sourceFile);
  });
}

/** Whether indexing reads this file's text, or takes its rules from it. Anything not certain counts as read. */
function indexReads(relPath) {
  return hasLanguageConfig(relPath) || sweepFileKind(relPath) !== null
    // Framework plugins read languages no extractor covers (Kotlin), and CMake files.
    || languageOfExtension(extname(relPath)) !== null || isCmakeFile(relPath)
    || isIgnoreRuleFile(relPath);
}

/**
 * Whether a changed file cannot affect the graph, so a commit of only such files needs no rebuild.
 *
 * ⛔ "NO EXTRACTOR FOR IT" IS NOT ENOUGH. Every file git lists gives its FOLDER a node, whatever its type, so a file
 * nothing reads still matters when it is new in a folder, or when it is gone and may have been the last one there.
 */
function cannotChangeGraph(db, repoRoot, relPath) {
  if (indexReads(relPath) || getNodesByFile(db, relPath).length > 0) return false;
  if (!existsWithExactCase(repoRoot, relPath)) return false;
  return getNodesByFile(db, posix.dirname(relPath)).some((node) => node.type === 'Directory');
}

// ⛔ DEFER A BRAND-NEW UNTRACKED FILE, NEVER ONE THE GRAPH ALREADY HOLDS.
//
// The point of the deferral (00169db, "avoid untracked refresh churn") is to keep scratch files,
// build output and half-written experiments out of the graph. It was NEVER to freeze a file the
// graph is already answering questions about.
//
// ⚠ REGRESSION, introduced in a665e99 and restored here. The body had become
// `return Boolean(entry?.untracked)`, which defers EVERY untracked file — and the two unused
// parameters were the fingerprint of the lost condition. Measured before the fix: a file indexed by a
// full rebuild, then edited while still untracked, never picked the edit up; `regrAfterEdit` was
// absent while `regrOriginal` remained. The graph kept answering with content that no longer existed
// on disk, and every freshness signal stayed green.
//
// So: no nodes yet → this file is not ours, leave it alone until it is committed. Nodes already
// present → we are on the hook for it being right, and a stale answer is worse than a churny one.
function shouldDeferUntrackedFreshness(db, filePath, entry) {
  if (!entry?.untracked) return false;
  return getNodesByFile(db, filePath).length === 0;
}

function clearSpecialNodes(db) {
  const placeholders = SPECIAL_TYPES.map((_, index) => `$type${index}`);
  const params = Object.fromEntries(SPECIAL_TYPES.map((type, index) => [`type${index}`, type]));

  db.run(
    `DELETE FROM edges
     WHERE from_id IN (SELECT id FROM nodes WHERE type IN (${placeholders.join(', ')}))
        OR to_id IN (SELECT id FROM nodes WHERE type IN (${placeholders.join(', ')}))`,
    params,
  );
  db.run(`DELETE FROM nodes WHERE type IN (${placeholders.join(', ')})`, params);
}

function deleteNodesForFile(db, filePath) {
  // ⛔ NOT THE SWEEP'S EDGES. This run already cleared and rewrote them, before any file was processed. Deleted here,
  // each document lost the link from its folder on every full rebuild and every edit, until some later run restored it.
  deleteEdgesByFile(db, filePath, { except: SWEEP_EXTRACTOR });
  const existing = getNodesByFile(db, filePath);
  for (const node of existing) {
    if (SPECIAL_TYPES.includes(node.type)) continue;
    deleteNode(db, node.id);
  }
}

function maybeGetLanguageConfig(filePath) {
  try {
    return getLanguageConfig(filePath);
  } catch {
    return null;
  }
}

// P1-6: classify a directly-changed file as 'cosmetic' or 'structural'.
// Returns 'cosmetic' ONLY when we have a stored fingerprint AND the file still
// parses to the identical structural shape (signatures + members + imports +
// the full outgoing call/ref target set). Everything else — no stored fp (new
// file), missing/oversize/unparseable file, or any mismatch — is 'structural',
// the safe default. The file must also already exist in the graph for a skip
// to be meaningful (otherwise there are no existing nodes/edges to keep).
async function classifyChangedFile({ db, repoRoot, relPath, storedFp }) {
  if (!storedFp) return 'structural';

  const absPath = join(repoRoot, relPath);
  // Exact case: a case-renamed-away path whose CONTENT is unchanged would otherwise fingerprint
  // as 'cosmetic' and be skipped entirely, leaving its stale nodes untouched.
  if (!existsWithExactCase(repoRoot, relPath)) return 'structural'; // deleted → full handle

  const config = maybeGetLanguageConfig(relPath);
  if (!config) return 'structural';

  // The file must already be in the graph for a cosmetic skip to preserve
  // anything; if it isn't (somehow), re-extract it.
  const priorNodes = getNodesByFile(db, relPath);
  const priorFile = priorNodes.find(node => node.type === 'File');
  if (!priorFile) return 'structural';

  let fileStat;
  try {
    fileStat = await stat(absPath);
  } catch {
    return 'structural';
  }
  if (fileStat.size > 1_000_000) return 'structural';

  let source;
  try {
    source = await readFile(absPath, 'utf8');
  } catch {
    return 'structural';
  }

  let extracted;
  try {
    extracted = extractFile({ filePath: relPath, source, config });
  } catch {
    return 'structural';
  }

  // Coverage can change while every declaration and call stays identical. Keep it out of
  // the public stamp fingerprint, but never carry parse evidence across that transition.
  const currentFile = extracted.nodes.find(node => node.type === 'File');
  if (currentFile?.extra?.parseComplete !== JSON.parse(priorFile.extra ?? '{}')?.parseComplete) return 'structural';
  if (fileStructuralFingerprint(extracted) !== storedFp) return 'structural';
  // The fingerprint leaves lines out, but answers give them: an edit that only moves declarations must still be read.
  // Stored nodes may hold more, such as a framework plugin's routes, so only the extracted ones are looked up.
  const placed = ({ type, label, start_line: start, end_line: end }) => `${start}-${end} ${type} ${label}`;
  const prior = new Set(priorNodes.map(placed));
  const declarations = extracted.nodes.filter(({ type }) => type !== 'File' && type !== 'Module');
  return declarations.every((node) => prior.has(placed(node))) ? 'cosmetic' : 'structural';
}

// ⛔⛔ THE EXPANSION MUST BE DELETION-CLOSED, NOT ONE LEVEL DEEP.
//
// This function decides which files get re-extracted, by reading the edges that point INTO the
// changed file. `deleteNodesForFile` → `deleteNode` then runs
// `DELETE FROM edges WHERE from_id = $id OR to_id = $id` on every file it re-extracts. So the set
// this function returns is also the set whose incoming edges are about to be destroyed, and every
// file it returns needs ITS owners re-extracted too — otherwise their edges are deleted and nothing
// rebuilds them.
//
// One level was not enough, and the failure is ordinary rather than exotic. outer → middle → inner:
// change `inner.js`, the expansion names `middle.js`, re-extracting `middle.js` destroys the three
// `outer` files' IMPORTS and CALLS into it, and the outer files were never named. Measured before
// this fix: 3 IMPORTS + 3 CALLS silently gone, no `unresolved_refs` row, and a forced rebuild of the
// same history holding all of them. On this repository the residue was 9 missing IMPORTS edges, two
// target files having lost 100% of their incoming ones.
//
// ⚠ AND THE LOSS CONCEALED ITSELF: once the edges were gone this function could no longer see the
// dependency, so the owner was never named again and nothing regenerated the edge unless that file
// changed for its own reasons. A single miss was permanent.
//
// So: a FIXED POINT over the OLD graph, computed before the first deletion. `mcp/stdio/storage/nodes.js`
// keeps the `to_id` half of the cascade — dropping it would leave edges pointing at deleted nodes,
// which is a worse failure than a missing edge.
//
// Mechanism and measurements: docs/evidence/ref-conservation-2026-09-25/MECHANISM.md
// Closure correction: graph-dev's review, 2026-09-26 — pre-deletion capture of only the
// originally-changed files is what the one-level version already did.
async function expandAffectedFiles(db, repoRoot, changedFiles) {
  const affected = new Set();
  // A worklist rather than a single pass. Bounded by the number of files in the graph, because a
  // file is enqueued only on the transition into `affected` and `affected` never shrinks.
  const queue = [];
  const enqueue = (filePath) => {
    if (affected.has(filePath)) return;
    affected.add(filePath);
    queue.push(filePath);
  };

  for (const filePath of changedFiles) enqueue(filePath);

  while (queue.length > 0) {
    const filePath = queue.shift();

    const existingNodes = getNodesByFile(db, filePath);
    if (existingNodes.length === 0) {
      continue;
    }

    const ids = existingNodes.map((node) => node.id);
    const placeholders = ids.map((_, index) => `$id${index}`);
    const params = Object.fromEntries(ids.map((id, index) => [`id${index}`, id]));
    const callers = db.all(
      `SELECT DISTINCT source_file
       FROM edges
       WHERE to_id IN (${placeholders.join(', ')})
         AND source_file != ''`,
      params,
    );

    for (const caller of callers) {
      if (caller.source_file && existsWithExactCase(repoRoot, caller.source_file)) {
        // enqueue, not add: this owner's own incoming edges are about to be destroyed too.
        enqueue(caller.source_file);
      }
    }
  }

  return [...affected];
}

/** What decides which files a build reads, besides the files themselves. The manifest keeps it for the next refresh. */
const whatThisBuildReads = (ignoredDirs) => ({ extractedExtensions: EXTRACTED_EXTENSIONS, ignoreRules: ignoreRulesHash(ignoredDirs, hasLanguageConfig) });

/** Whether the graph was built with today's languages and ignore rules. A graph that did not record them was not. */
function readsWhatThisBuildReads(manifest, ignoredDirs) {
  return manifest.ignoreRules === ignoreRulesHash(ignoredDirs, hasLanguageConfig)
    && EXTRACTED_EXTENSIONS.every((ext) => manifest.extractedExtensions?.includes(ext));
}

/**
 * The files a new language or a changed ignore rule makes readable, and those of the graph that a rule now leaves out.
 * Nothing about them changed in git, so no delta names them: the graph would answer "not found" for the first, and keep
 * answering from the second, until its next full rebuild.
 */
async function filesEnteringAndLeaving({ db, repoRoot, ignoredDirs }) {
  const held = new Set(db.all("SELECT file_path FROM nodes WHERE type = 'File'").map((row) => row.file_path));
  const files = await listRepoFiles(repoRoot, repoRoot, ignoredDirs);
  return {
    entered: files.filter((path) => hasLanguageConfig(path) && !held.has(path)),
    left: [...held].filter((path) => hasLanguageConfig(path) && pathContainsIgnoredDir(path, ignoredDirs)),
  };
}

async function listRepoFiles(repoRoot, currentDir = repoRoot, ignoredDirs = IGNORED_DIRS) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const relPath = normalizeRelativePath(repoRoot, join(currentDir, entry.name));
      if (isIgnoredDirName(entry.name, ignoredDirs) || pathContainsIgnoredDir(relPath, ignoredDirs)) continue;
      // ⚠ THE RECURSIVE ONE, AND THE WORST SHAPE OF THE THREE: each directory spreads its ENTIRE
      // subtree into an argument list, so the deepest node is fine and the ROOT is what breaks.
      // It has not fired in the field, which is exactly why it is fixed here rather than after.
      appendAll(files, await listRepoFiles(repoRoot, join(currentDir, entry.name), ignoredDirs));
      continue;
    }

    const absPath = join(currentDir, entry.name);
    const relPath = normalizeRelativePath(repoRoot, absPath);
    if (pathContainsIgnoredDir(relPath, ignoredDirs)) continue;
    const fileStat = await stat(absPath);
    if (!fileStat.isFile()) continue;
    files.push(relPath);
  }

  return files;
}

function normalizeRelativePath(repoRoot, absPath) {
  return absPath
    .slice(repoRoot.length + 1)
    .replace(/\\/g, '/');
}

function cleanupOrphanExternalNodes(db) {
  db.run(`
    DELETE FROM nodes
    WHERE type = 'External'
      AND id NOT IN (
        SELECT from_id FROM edges
        UNION
        SELECT to_id FROM edges
      )
  `);
}
