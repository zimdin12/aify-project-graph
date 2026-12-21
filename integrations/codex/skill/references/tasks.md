# The task overlay: `.aify-graph/tasks.json`

Two jobs: sync open work from a tracker, and edit one task.

## Sync from a tracker: is anything already in flight on this?

Someone is about to change a feature. The question they cannot answer from the code is whether
somebody else is already working on it — that lives in a tracker, and the tracker does not know
about files.

This joins the two, so "what is in flight on checkout" becomes answerable.

⛔ AND THE ANSWER IS ONLY AS COMPLETE AS THE SYNC. `tasks.json` answers by listing what is
RECORDED, so an unsynced tracker produces "nothing in flight" — which is a clean, confident, wrong
answer, and indistinguishable from a genuinely quiet feature. Say when the sync last ran; it is the
difference between an absence and an ignorance.

**When this is not the job:** one task changed → a single-task edit in this file. A full sync to fix one status
is a job you will repeat tomorrow.

### Preconditions

- `.aify-graph/functionality.json` should exist first
- read `.aify-graph/functionality.json` and `.aify-graph/brief.json` before mapping

### Source order

Use whatever task source is available:
- ClickUp / Asana / Linear / Jira / GitHub Issues
- plaintext file fallback if no task MCP is connected

If multiple sources are available, ask the user which one to use.

### Mapping signals, strongest first

1. explicit task tags / custom fields
2. commit-message references to the task id
3. branch-name references to the task id
4. file paths mentioned in the task
5. fuzzy title/description match to feature names

Every attribution must carry evidence. Weak evidence is okay; hidden guesswork is not.

When you write `evidence`, prefer machine-readable prefixes:
- `tag:physics`
- `commit:CU-123 touched engine/voxel/ChunkManager.cpp`
- `branch:feature/CU-123-gravity`
- `path:engine/rendering/RayTracingPipeline.cpp`
- `title:variable gravity touches planet-body-systems`
- `spec:future networking work spans sim-coordinator + replication`

Also write `link_strength`:
- `strong` — direct code/tracker binding (`tag:`, `commit:`, `branch:`, `path:`)
- `mixed` — several weaker but consistent signals
- `broad` — future/spec/title-only mapping that improves coverage but is not code-anchored

Prefer explicit `broad` over pretending a speculative link is hard evidence.

### Output

Write normalized tasks with:
- `id`, `title`, `status`, `url`, `assignee`, `updated_at`
- `features`
- `files_hint`
- `evidence`
- `link_strength`

Keep unattributed tasks too — `features: []` is better than silent drop.

### Do not

- assume a specific task tracker
- mutate `functionality.json`
- fetch huge backlogs; stick to open / in-progress / recently updated work
- poll continuously; this is snapshot sync, not a daemon

## Edit one task: it moved, and the map still says otherwise

Something changed about one task — it closed, it picked up a second feature, its status no longer
matches the tracker. You want the overlay to say so without touching anything else.

★ THE COST OF GETTING THIS WRONG IS AN ABSENCE, NOT AN ERROR. `tasks.json` is what answers "is
anything in flight on this?" — and it answers by listing what is RECORDED. A task whose `features`
list points at a renamed feature is not an error; it simply stops appearing under that feature, and
the feature then reports no work in progress. The reader sees a clean answer and changes the code.

So a task edit is a claim about what is true RIGHT NOW in a system the reader will trust without
checking. Show the diff, wait, and never quietly drop a reference.

**When this is not the job:**

- **The tracker is the source of truth and has moved on** → the task sync in this file. Hand-editing
  individual tasks to match a tracker is a sync you will have to do again tomorrow.
- **You want the task to exist because it should** → it should exist in the TRACKER first. A task
  recorded only here is invisible to everyone not reading this repo's overlay.
- **The feature it points at is the thing that is wrong** → a single-feature edit (`references/feature-map.md`), and do that
  first: repointing a task at a feature you are about to rename means doing both twice.

### Sub-actions

```
add <id> title="<title>" features="auth,billing" \
                       status=open assignee=alice files_hint="src/auth.php"

edit <id> [title=...] [status=...] [assignee=...] [url=...]
link <id> feature <feature-id>
link <id> file <path>
unlink <id> feature <feature-id>
unlink <id> file <path>
rename <old-id> to <new-id>
remove <id>
```

### Transaction shape (every action)

1. **Parse intent.** Action + target id + payload.
2. **Load** `.aify-graph/tasks.json` and `.aify-graph/functionality.json` (for cross-validation).
3. **Validate** per action rules below.
4. **Compute patch.** Exact before/after JSON for the task(s) touched.
5. **Show diff** to the user.
6. **Wait for confirmation.** Always for `remove`.
7. **Write** `tasks.json`.
8. **Rebuild briefs.** Run `node <CLONE_PATH>/scripts/graph-brief.mjs <REPO_ROOT>` as an explicit final step. Report new `brief.plan.md` size + per-feature task line changes.
9. **Summary:** "wrote task X; brief.plan.md now shows N open task(s) for feature Y."

### Validation rules (asymmetric — tasks are looser than features)

**For add / edit / link:**
- Any referenced `features[]` entries must exist in `functionality.json`. Blocking error on unknown feature id.
- `files_hint[]` entries — no hard requirement (tasks may reference files that don't exist yet, e.g. planning work). Warn only.
- Task id uniqueness — blocking error if adding an id that already exists. Use `edit` or `rename` to modify.
- `status` should be one of: `open`, `in_progress`, `blocked`, `review`, `done`, `closed`. Warn-only if outside.

**For remove:**
- Warn (don't block) if the task has non-trivial content (features + files_hint populated) — user may want to keep the record.
- Always require explicit confirmation.

**For unlink:**
- Remove from the specified bucket.
- If `features: []` or `files_hint: []` becomes empty, **delete the field** (don't keep as `[]`). Same cleanup rule as for features.

**For rename:**
- `<old-id>` must exist.
- `<new-id>` must not exist.
- If commits reference the old id in their messages, warn the user that git history still contains the old id — rename is in the overlay, not in git.

**Local tasks vs external tasks:**
- Task ids like `T-local-*` / `TODO-*` / `PLAN-*` are assumed local — user-authored, not backed by a tracker. Allow freely.
- Task ids matching tracker patterns (`CU-*` ClickUp, `ENG-*` Linear, `#1234` GitHub, etc.) are assumed external — editing status/assignee locally will DIVERGE from the tracker. Warn when editing these: "this looks like an external task; your edit won't sync back to [tracker]."

### Provenance

- If the task has `source: "user"` (local task), keep it.
- If it was written by the task sync in this file with `source: "clickup"` (or other adapter), and the user edits it here, preserve the source but add `locally_edited: true` so future syncs can detect divergence.

### What NOT to do

- Don't silently regenerate `tasks.json` from tracker on edit — that's what the task sync in this file is for.
- Don't batch unrelated task edits. One action at a time keeps diffs small.
- Don't skip rebuild-briefs. `brief.plan.md` only reflects the task change after regen.
- Don't over-validate `files_hint` — tasks can plan for files that don't exist yet (new feature work).
- Don't auto-create features referenced by a task. If user links to unknown feature, error + tell them to add the feature first (`references/feature-map.md`).

### Example run

```
> add T-local-1 title="refactor middleware" features=auth status=open

- loading tasks.json (14 tasks) + functionality.json
- feature "auth" exists ✓
- id "T-local-1" is free ✓
- status "open" valid ✓

proposed patch:
  tasks.json:
    + {
    +   "id": "T-local-1",
    +   "title": "refactor middleware",
    +   "status": "open",
    +   "features": ["auth"],
    +   "source": "user"
    + }

apply? (yes / no / edit)
> yes

- wrote tasks.json (15 tasks)
- ran graph-brief.mjs
  brief.plan.md: 571 → 584 bytes
  auth now shows 2 open tasks (CU-42, T-local-1)

done.
```
