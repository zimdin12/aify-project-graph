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
import { readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
// ⛔ existsSync is CASE-INSENSITIVE on Windows, so a case-only rename leaves the old spelling
// reading as present and its nodes get rebuilt. path-exists.js has the measurement.
import { existsWithExactCase } from './path-exists.js';
import { extname, join, posix, resolve } from 'node:path';
import { openDb } from '../storage/db.js';
import { RebuildTransaction } from '../storage/rebuild-transaction.js';
import { SCHEMA_VERSION } from '../storage/schema.js';
import { upsertNode, getNodesByFile, countNodes } from '../storage/nodes.js';
import { upsertEdge, countEdges } from '../storage/edges.js';
import { getHeadCommit, getDirtyFileEntries, getChangedFiles } from './git.js';
import { appendAll } from '../util/append-all.js';
import { loadManifest, writeManifest } from './manifest.js';
import { replaceUnresolvedRefs } from '../storage/unresolved-refs.js';
import { bumpGraphGeneration } from '../storage/publication-schema.js';
import { countTrustRelevantDirtyEdges } from './unresolved-metrics.js';
import { withWriteLock } from './lock.js';
import { hasLanguageConfig } from '../ingest/languages/index.js';
import { ExtractionStore } from '../storage/extraction-store.js';
import { readFilesIntoGraph } from './read-files.js';
import { sweepFileKind, sweepFilesystem } from '../ingest/sweep.js';
import {
  IGNORED_DIRS,
  isIgnoredDirName,
  isIgnoreRuleFile,
  ignoreRulesHash,
  loadEffectiveIgnoredDirs,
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
import { countVerifiedLinks, linksMustMove, lostVerifiedLinks, recordOfStanding, restoreVerifiedLinks, standingOfCollections } from './verified-links.js';
import { contentKey } from '../code-intel/collected-from.js';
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
/** What was read from a file holds for this extractor with these parsers only. */
export const EXTRACTION_VERSION = `${EXTRACTOR_VERSION}/${PARSER_BUNDLE_VERSION}`;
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
  // cached result — but only if HEAD hasn't moved since. Without that guard a
  // change committed within the TTL window would be masked by a stale entry. getHeadCommit is one cheap git call, far cheaper than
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
    // ⇒ An unresolvable indexed commit is as good as an absent one: `fullRebuild` below reads everything. That is cheap,
    // because a file whose text was parsed before is not parsed again, and no rule has to guess what changed.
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

      const fullRebuild = (force
        || manifestState.status !== 'ok'
        || !manifest.commit
        // An indexed commit git cannot resolve is no more usable than an absent one, directly above.
        || deltaUnavailable
        || manifest.status === 'indexing'
        || schemaMismatch
        || toolingMismatch);

      const effectiveIgnoredDirs = loadEffectiveIgnoredDirs(repoRoot);
      const waitsForCommit = fullRebuild ? new Set() : new Set(dirtyEntries
        .filter((entry) => shouldDeferUntrackedFreshness(db, entry.path, entry)).map((entry) => entry.path));
      const standing = standingOfCollections(db, { repoRoot, commit });
      const matters = fullRebuild || linksMustMove(standing, manifest.collectionsHold) || await somethingToRead({ db, repoRoot, manifest, changed: initialChanged, waitsForCommit, ignoredDirs: effectiveIgnoredDirs });

      // A restore can clear git status without moving HEAD. Keep this build's dirty inputs
      // for the next delta. A deleted source has no rows, so use the extractor and filesystem sweep's own path rules.
      const indexedDirty = dirtyEntries.filter(({ path }) => !waitsForCommit.has(path)
        && !pathContainsIgnoredDir(path, effectiveIgnoredDirs)
        && (hasLanguageConfig(path) || sweepFileKind(path))).map(entry => entry.path);
      // Taken before anything is read: a file edited after this is read again next time.
      const whatIsRead = {
        ...whatThisBuildReads(effectiveIgnoredDirs),
        dirtyFiles: indexedDirty,
        dirtyContents: Object.fromEntries(indexedDirty.map((path) => [path, contentKey(repoRoot, path)])),
        collectionsHold: recordOfStanding(standing),
      };

      if (!matters) {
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
        };
        // The commit may have moved. Record it, so the next call does not compare the same range again.
        const recorded = { ...manifest, commit: commit ?? manifest.commit, ...whatIsRead, status: 'ok' };
        if (JSON.stringify(recorded) !== JSON.stringify(manifest)) await writeManifest(graphDir, recorded);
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
      // ⭐ A REFRESH IS A BUILD THAT DOES NOT PARSE WHAT IT HAS PARSED. Which links a change can move depends on every
      // name in the project, so none is carried over: a refresh once did, by rules, and lost links for good. The search
      // table goes first: its trigger scans all of it for each node that is deleted.
      const store = ExtractionStore.create(db, EXTRACTION_VERSION);
      if (force) store.clear();
      const verifiedBefore = countVerifiedLinks(db);
      db.exec('DELETE FROM nodes_fts; DELETE FROM edges; DELETE FROM nodes;');

      // One answer from git for the whole run: the sweep and the import resolver must see the same files.
      const gitCandidates = without(getGitCandidateFiles(repoRoot), waitsForCommit);
      const special = await sweepFilesystem({ repoRoot, ignoredDirs: effectiveIgnoredDirs, gitCandidates });
      const specialPlugins = withoutFiles(await applyFrameworkPlugins({
        repoRoot,
        result: { nodes: [], edges: [], refs: [] },
        plugins: FRAMEWORK_PLUGINS,
      }), waitsForCommit);

      // Batch all inserts in a transaction for performance
      const batchInsert = db.transaction(() => {
        for (const node of special.nodes) upsertNode(db, node);
        for (const edge of special.edges) upsertEdge(db, edge);
        for (const node of specialPlugins.nodes) upsertNode(db, node);
        for (const edge of specialPlugins.edges) upsertEdge(db, edge);
      });
      batchInsert();

      const files = (await listRepoFiles(repoRoot, repoRoot, effectiveIgnoredDirs)).filter((path) => !waitsForCommit.has(path));
      const { refs: fileRefs, parsed, skipped } = await readFilesIntoGraph({ db, transaction: rebuildTxn, store, repoRoot, files });
      store.keepOnly(files);
      const refs = [...specialPlugins.refs];
      appendAll(refs, fileRefs);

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

      // The links a language server confirmed went with the rest. A failure here leaves them to the next collection.
      try { restoreVerifiedLinks(db, standing); } catch { /* see above */ }
      const trustSpineDropped = lostVerifiedLinks(verifiedBefore, countVerifiedLinks(db), commit);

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
        ...whatIsRead,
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
      // ⭐ EVERYTHING THE GRAPH CLAIMS ABOUT ITSELF IS WRITTEN BEFORE THE SAME COMMIT.
      // These used to be three separate promotion events — COMMIT the database, WRITE the sidecars
      // best-effort, WRITE the manifest ok — so a failure between any two left an artifact
      // describing a graph that did not exist. They are now one event. There is nothing to keep in
      // sync because there is nothing separate to sync.
      replaceUnresolvedRefs(db, resolved.unresolved);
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
        // The files parsed in this run. A file that was dropped is in skippedFiles and never here.
        processedFiles: parsed,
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

/** Git's files without those that wait for a commit; null stays null where git does not answer. */
const without = (files, waiting) => (files && waiting.size > 0 ? new Set([...files].filter((path) => !waiting.has(path))) : files);

/**
 * What the plugins found, without the files that wait for a commit. Each plugin lists the project's files itself. One node
 * of such a file would count as the graph holding it, and the next refresh would read all of it.
 */
function withoutFiles({ nodes, edges, refs }, waiting) {
  const left = new Set(nodes.filter((node) => waiting.has(node.file_path)).map((node) => node.id));
  return {
    nodes: nodes.filter((node) => !left.has(node.id)),
    edges: edges.filter((edge) => !left.has(edge.from_id) && !left.has(edge.to_id)),
    refs: refs.filter((ref) => !waiting.has(ref.source_file)),
  };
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
async function filesEnterOrLeave({ db, repoRoot, ignoredDirs, waitsForCommit }) {
  const held = new Set(db.all("SELECT file_path FROM nodes WHERE type = 'File'").map((row) => row.file_path));
  if ([...held].some((path) => hasLanguageConfig(path) && pathContainsIgnoredDir(path, ignoredDirs))) return true;
  const files = await listRepoFiles(repoRoot, repoRoot, ignoredDirs);
  return files.some((path) => hasLanguageConfig(path) && !held.has(path) && !waitsForCommit.has(path));
}

/** Whether anything that changed can change the graph. Nothing else decides that a refresh has nothing to do. */
async function somethingToRead({ db, repoRoot, manifest, changed, waitsForCommit, ignoredDirs }) {
  // The graph may already have been built from an edit that is not committed.
  const alreadyRead = (path) => {
    const read = manifest.dirtyContents?.[path];
    return Boolean(read) && read === contentKey(repoRoot, path);
  };
  return changed.some((path) => !waitsForCommit.has(path) && !pathContainsIgnoredDir(path, ignoredDirs) && !alreadyRead(path)
    && !cannotChangeGraph(db, repoRoot, path))
    || (!readsWhatThisBuildReads(manifest, ignoredDirs) && await filesEnterOrLeave({ db, repoRoot, ignoredDirs, waitsForCommit }));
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
    if (!(await stat(absPath).catch(nothingThere))?.isFile()) continue;
    files.push(relPath);
  }

  return files;
}

/** A link to nothing, or a temporary file that went after it was listed: there is no file to read. Anything else is an error. */
function nothingThere(error) {
  if (error?.code !== 'ENOENT') throw error;
  return null;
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
