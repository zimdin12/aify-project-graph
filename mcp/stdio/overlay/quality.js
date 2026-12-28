import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { featuresForFile } from './loader.js';

const TASK_LINK_STRENGTHS = new Set(['strong', 'mixed', 'broad']);
const STRONG_TASK_EVIDENCE = /\b(tag|custom[_ -]?field|component|commit|branch|path|file|files?_hint|symbol|anchor|code|diff):/i;
const BROAD_TASK_EVIDENCE = /\b(title|description|fuzzy|spec|future|roadmap|manual|broad):/i;
const STRONG_TASK_EVIDENCE_PHRASES = /\b(explicit task tags?|custom fields?|commit[- ]message|branch[- ]name|file paths? mentioned|files?_hint|code[- ]anchored)\b/i;
const BROAD_TASK_EVIDENCE_PHRASES = /\b(fuzzy title|fuzzy description|future work|broad mapping|manual mapping|spec work|roadmap)\b/i;

export function loadTasksArtifact(repoRoot) {
  const path = join(repoRoot, '.aify-graph', 'tasks.json');
  if (!existsSync(path)) return { tasks: [], source: null, fetched_at: null };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return {
      tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
      source: raw.source || 'unknown',
      fetched_at: raw.fetched_at ?? null,
    };
  } catch {
    return { tasks: [], source: null, fetched_at: null };
  }
}

// Accepted spellings for "which features does this task touch". `features` is
// canonical; the rest are shapes hand-written and imported tasks actually use.
//
// Field report (2026-07-27): a tasks.json written with singular `feature: "auth"`
// produced ZERO feature links and NO warning. Every downstream count read
// "0 linked / N tasks", which is indistinguishable from a genuinely unlinked
// backlog — the user had no way to learn the key was simply misspelled. A schema
// this forgiving to read must be loud about what it ignored.
const TASK_FEATURE_KEYS = ['features', 'related_features', 'feature', 'feature_ids', 'feature_id'];

function asRefList(value) {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

export function taskFeatureRefs(task) {
  for (const key of TASK_FEATURE_KEYS) {
    const refs = asRefList(task?.[key]);
    if (refs.length) return refs;
  }
  return [];
}

export function taskLinkStrength(task) {
  if (taskFeatureRefs(task).length === 0) return 'unlinked';

  const declared = typeof task?.link_strength === 'string' ? task.link_strength.trim().toLowerCase() : '';
  if (TASK_LINK_STRENGTHS.has(declared)) return declared;

  const evidence = typeof task?.evidence === 'string' ? task.evidence.trim() : '';
  const filesHint = Array.isArray(task?.files_hint) ? task.files_hint.filter(Boolean) : [];
  const haystack = `${evidence} ${filesHint.join(' ')}`;
  const hasStrong = filesHint.length > 0 || STRONG_TASK_EVIDENCE.test(haystack) || STRONG_TASK_EVIDENCE_PHRASES.test(haystack);
  const hasBroad = BROAD_TASK_EVIDENCE.test(haystack) || BROAD_TASK_EVIDENCE_PHRASES.test(haystack);

  if (hasStrong && hasBroad) return 'mixed';
  if (hasStrong) return 'strong';
  if (hasBroad) return 'broad';
  if (evidence) return 'mixed';
  return 'mixed';
}

export function taskLinkStrengthCounts(tasks = []) {
  const counts = { strong: 0, mixed: 0, broad: 0 };
  for (const task of tasks) {
    const strength = taskLinkStrength(task);
    if (strength === 'strong' || strength === 'mixed' || strength === 'broad') counts[strength] += 1;
  }
  return counts;
}

export function summarizeOverlayQuality(features = [], tasks = [], db = null) {
  const featureCount = features.length;
  const featuresWithTests = features.filter((f) => (f.tests ?? []).length > 0).length;
  const featuresWithDocs = features.filter((f) => (f.anchors?.docs ?? []).length > 0).length;
  const featuresWithDependsOn = features.filter((f) => (f.depends_on ?? []).length > 0).length;
  const featuresWithRelatedTo = features.filter((f) => (f.related_to ?? []).length > 0).length;
  const tasksTotal = tasks.length;
  const linkedTasksList = tasks.filter((t) => taskFeatureRefs(t).length > 0);
  const linkedTasks = linkedTasksList.length;
  const taskLinkCounts = taskLinkStrengthCounts(linkedTasksList);
  // M4a: featuresWithInferredTests — features that have NO curated tests[]
  // but DO have at least one IMPORTS edge from a test file into one of their
  // anchored files. Lets agents see "the graph found tests for this feature
  // even though overlay didn't curate them" — closes the perception gap from
  // the validation gate (featuresWithTests=0/8 despite 146 test IMPORTS).
  let featuresWithInferredTests = 0;
  if (db) {
    try {
      for (const f of features) {
        if ((f.tests ?? []).length > 0) continue; // already counted in curated
        const fileGlobs = f.anchors?.files ?? [];
        if (fileGlobs.length === 0) continue;
        // Build a GLOB-OR clause; cap to avoid huge SQL on overlay edge cases
        const patterns = fileGlobs.slice(0, 6);
        const where = patterns.map((_, i) => `tn.file_path GLOB $g${i}`).join(' OR ');
        const params = Object.fromEntries(patterns.map((g, i) => [`g${i}`, g]));
        const hit = db.get(
          `SELECT 1 AS hit FROM edges e
             JOIN nodes tn ON tn.id = e.to_id
           WHERE e.relation = 'IMPORTS'
             AND (e.source_file LIKE 'tests/%' OR e.source_file LIKE '%/tests/%' OR e.source_file LIKE '%.test.%' OR e.source_file LIKE '%.spec.%')
             AND (${where})
           LIMIT 1`,
          params,
        );
        if (hit) featuresWithInferredTests += 1;
      }
    } catch { /* defensive — fall back to curated-only count */ }
  }
  return {
    featureCount,
    featuresWithTests,
    featuresWithInferredTests,
    featuresWithDocs,
    featuresWithDependsOn,
    featuresWithRelatedTo,
    tasksTotal,
    linkedTasks,
    strongTaskLinks: taskLinkCounts.strong,
    mixedTaskLinks: taskLinkCounts.mixed,
    broadTaskLinks: taskLinkCounts.broad,
    unlinkedTasks: Math.max(0, tasksTotal - linkedTasks),
  };
}

// Files that look like scratch / build / cache output rather than real
// source/docs the agent should care about. M4a refinement: lets the
// brief's DIRTY line distinguish "20 files in src/" from "20 files in
// build-linux/scratch/" so noise doesn't drown signal.
const SCRATCH_DIR_PATTERNS = [
  /^build[-_]/, /^build\//, /^dist\//, /^out\//, /^target\//,
  /^node_modules\//, /^__pycache__\//, /^\.next\//, /^\.cache\//,
  /^\.codex/, /^\.claude/, /^backup\//, /^saves\//, /^screenshots\//,
  /^test_screenshots\//, /^video\//, /^generated\//, /\.tmp\./,
];

function isScratchPath(file) {
  if (typeof file !== 'string') return false;
  return SCRATCH_DIR_PATTERNS.some((re) => re.test(file));
}

export function summarizeDirtySeams(features = [], dirtyFiles = []) {
  const uniqueDirtyFiles = [...new Set((dirtyFiles || []).filter(Boolean))];
  const byFeature = new Map();
  const orphanFiles = [];
  const scratchFiles = [];

  for (const file of uniqueDirtyFiles) {
    if (isScratchPath(file)) {
      scratchFiles.push(file);
      continue;
    }
    const featureIds = featuresForFile(features, file);
    if (featureIds.length === 0) {
      orphanFiles.push(file);
      continue;
    }
    for (const id of featureIds) {
      if (!byFeature.has(id)) byFeature.set(id, new Set());
      byFeature.get(id).add(file);
    }
  }

  const featureLookup = new Map(features.map((f) => [f.id, f]));
  const featureSeams = [...byFeature.entries()]
    .map(([id, files]) => ({
      id,
      label: featureLookup.get(id)?.label || id,
      file_count: files.size,
      files: [...files].sort(),
    }))
    .sort((a, b) => {
      if (b.file_count !== a.file_count) return b.file_count - a.file_count;
      return a.id.localeCompare(b.id);
    });

  return {
    totalDirtyFiles: uniqueDirtyFiles.length,
    mappedDirtyFiles: featureSeams.reduce((sum, feature) => sum + feature.file_count, 0),
    orphanDirtyFiles: orphanFiles.length,
    scratchDirtyFiles: scratchFiles.length,
    features: featureSeams,
    orphanFilesSample: orphanFiles.slice(0, 5),
  };
}
