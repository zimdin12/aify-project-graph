# The feature map: `.aify-graph/functionality.json`

Three jobs, each with its own evidence standard: build or refresh the whole map, repair anchors after
code moved, and edit one feature.

## Build or refresh the map: what is this repo FOR?

The graph knows every function and every call. It does not know that eleven of them are "checkout"
and that checkout is the thing that must not break. Nobody can derive that from the code, because it
is a claim about intent.

★ THIS FILE IS THE ONLY PLACE THAT CLAIM LIVES, and its entire value is that a HUMAN decided what
is in it. That is also its whole fragility: an invented feature is indistinguishable from a curated
one the moment it is written, and every consumer downstream treats both as somebody's decision.

So propose, show, and let the user cut. Refine what is there rather than replacing it — an existing
entry is user truth, however thin it looks.

**When this is not the job:**

- **one feature changed** → a single-feature edit in this file. A full refresh to add one entry rewrites
  decisions nobody asked you to revisit
- **the code moved and the map did not** → the anchor repair in this file. That is repair against a diff,
  and it has an evidence standard this does not

### Inputs, in order

1. Existing `.aify-graph/functionality.json` — user truth; refine, don’t replace
2. Architecture docs first: `docs/architecture/*`, `docs/contracts/*`, then root `*.md` matching `/architecture|overview|design/i`
3. Repo structure: package/module boundaries, clustered subdirs, framework folders
4. `.aify-graph/brief.json` — subsystems, hubs, entrypoints
5. Recent commit vocabulary (`git log --oneline -30`)

### What to produce

Small set of real features, each with:
- stable `id`
- short `label`
- one-sentence `description`
- a few `anchors` (`symbols`, `files`, optional `routes`, optional `docs`)
- optional `tests` when one shared or monolithic test file covers the feature better than inference will
- optional `depends_on` / `related_to` when architecture docs make those links clear
- `source: "llm"` on new proposals

Prefer 5-10 clear features over 20 tiny ones.

### Working rules

- Pick one taxonomy axis for the project before drafting features and stick to it:
  - subsystem
  - user-capability
  - cross-cutting concern
  - layer
- Let docs lead when they are concrete; use hubs/entrypoints as a fallback, not the first source of truth.
- Prefer folder/package/module boundaries over symbol hubs when they better match the chosen taxonomy axis.
- Preserve existing ids, labels, descriptions, tags, and any `source: "user"` entries.
- Anchor each feature to the few symbols that carry its behaviour, and list the literal file each one lives in.
  Only literal files and the symbols in them are watched for change (see Confirm); a glob such as `src/auth/*`
  still attributes files to the feature but is never watched.
- Only include routes/docs if the repo clearly has them.
- On repos with one shared test entrypoint, prefer explicit feature-level `tests[]` over pretending there is no test anchor.
- Add `depends_on` when one feature cannot work without another; add `related_to` for softer cross-links.
- If the repo is dirty, bias enrichment toward the currently edited seam: read `graph_health()` / `brief.plan.md` for `DIRTY:` / `DIRTY SEAMS:` and make sure those features have explicit `tests[]`, `anchors.docs`, and relationship links before inventing new features elsewhere.
- On large repos, treat overlay richness as part of "done", not polish: a skeletal file/symbol map is not enough if the brief still shows `tests 0/N`, `docs 0/N`, `deps 0/N`, or `related 0/N` for the active seams.
- Validate anchors before proposing them: symbol exists, file glob matches real files.
- Show the diff first. Write only after explicit confirmation.

### Confirm, so the map can say when it may be wrong

After the user accepts a feature, and after you have read its anchored code and checked each claim in its
description, stamp it:

    apg features confirm <id>... --by <your-agent-id>      # or --all

That records who vouched and a hash of each anchored symbol and file. From then on `graph_health` and the
feature's `graph_packet` name every anchored symbol that changed since (`CHANGED SINCE — re-check the
description: changed src/auth.js#login`). The ping is a fact about the code, not a verdict: re-read the
changed code, fix the description if it is wrong, then confirm again to clear it. `apg features status` lists
every feature's state and what it cannot watch.

Never confirm a feature you did not check against the code: the stamp is the claim "someone looked".

Measured before this shipped (docs/evidence/feature-map-pings-2026-09-18/RESULTS-4.md): on a very active repo,
the pings caught 8 of 9 features that really went stale, and about a third of features needed a re-check
each week.

### Do not

- invent features with no code anchors
- silently overwrite user-curated entries
- guess symbols you cannot verify
- turn this into a full repo audit; it is a draft map, not documentation

## Repair anchors: when the map starts lying by omission

Code moved. The feature map did not. Nothing errored.

That is the whole problem, and it does not announce itself. A feature whose `anchors.files`
point at paths that no longer exist does not report an error — **it reports nothing**, and
nothing is exactly what a genuinely unowned file reports. The reader cannot tell the two apart,
so a stale anchor turns into "no feature governs this", which turns into a change nobody
reviewed.

That is why this is worth doing, and it is not tidiness. It is the mechanism by which the
overlay starts producing FALSE ABSENCES.

### When

- a feature or contract list came back emptier than you expected — **suspect this first**
- files or symbols were renamed, moved or deleted
- the brief's trust line mentions stale anchors

### What to read

`.aify-graph/functionality.json` · the trust/features block of `.aify-graph/brief.json` · the
current diff, or a git range the user names.

### What to fix

Renamed symbols in `anchors.symbols`. Moved or deleted files in `anchors.files`. New files that
clearly join an existing glob family.

⛔ **Do not invent features here.** A missing feature is a different job with a different
authority; inventing one silently converts your guess into curated data that later reads as
someone's decision.

⛔ **Do not remove a user-added anchor on weak evidence.** Someone put it there on purpose, and
you cannot see their reason from the diff.

### Evidence standard — every proposed change cites a diff fact

A deleted file. A rename pair. A removed or renamed symbol. A new file matching an existing
family.

**If you cannot cite one, do not propose the change.** An anchor edit with no diff behind it is
a guess written into the layer whose entire value is that it was curated rather than inferred.

### How to act

Show the proposed diff **first**, and wait. Then regenerate the briefs, so the trust line is
re-evaluated against what you actually changed rather than against what you meant to.

⚠ **Preserve feature identity** — `id`, `label`, `description`, `tags`, `source`. An anchor
repair that changes identity is a rewrite wearing a repair's name, and every reference to that
feature elsewhere silently stops matching.

### When this is not the job

- **The feature genuinely does not exist yet.** Then there is nothing to repair, and
  saying so is the answer.
- **The overlay was never maintained here.** Repairing anchors on an abandoned map produces a
  precise description of nothing. `graph_health` tells you whether the overlay is alive before
  you spend an hour on it.
- **You only need to know what a file belongs to right now.** That is one `graph_pull`, not a
  repair session.

## Edit one feature without breaking everyone else

One feature changed — it gained a file, it depends on something it did not before, it turned out
to be two features. You want the map to say so.

★ THE HARD PART IS NOT THE EDIT. It is that a feature id is a REFERENCE HELD ELSEWHERE: by other
features' `depends_on`, by tasks' `features: []`, by anything that reads the overlay. Rename or
merge carelessly and those references do not error — they stop matching, silently, and the feature
they pointed at reads as gone. That is the same false-absence failure a stale anchor produces, with
a different cause.

So every action below validates the references it touches BEFORE writing, shows the diff, and waits.

**When this is not the job:**

- **The whole map is wrong or missing** → the feature-map build in this file. Editing one feature at a
  time into existence is slower and produces a map with no coherent shape.
- **The code moved and the map did not** → the anchor repair in this file. That is repair against a diff,
  not a decision, and it has a different evidence standard.
- **You are not sure the feature should exist** → do not add it here. An invented feature is
  indistinguishable from a curated one once written, and the overlay's entire value is that a human
  decided what is in it.

### Sub-actions

```
add <id> label="<label>" description="<desc>" \
                        symbols="a,b" files="src/x/*" routes="POST /x" \
                        depends_on="other-feature" tags="tag1,tag2"

edit <id> [label=...] [description=...] [tags=...]
link <id> symbols <sym1> <sym2>
link <id> files <glob>
link <id> routes <route>
link <id> docs <path>
link <id> depends_on <other-feature>
link <id> related_to <other-feature>
unlink <id> <bucket> <value>
rename <old-id> to <new-id>
merge <source-id> into <target-id>
remove <id>
```

### Transaction shape (every action follows this)

1. **Parse intent.** Identify action + target + payload.
2. **Load** `.aify-graph/functionality.json` and `.aify-graph/brief.json`.
3. **Validate** (asymmetric per action — see below).
4. **Compute patch.** Produce the exact before/after JSON for the feature(s) touched.
5. **Show diff** to the user. Explicit unified-diff-like preview.
6. **Wait for confirmation.** For `remove` and `merge`, require explicit yes.
7. **Write** `functionality.json`.
8. **Rebuild briefs.** Run `node <CLONE_PATH>/scripts/graph-brief.mjs <REPO_ROOT>` as an explicit final step — not silent. Report new brief sizes + any new TRUST warnings.
9. **Summary:** "wrote feature X; brief.plan.md regenerated, N features valid, M stale."

### Validation rules (dev-specified asymmetry)

**For add / edit / link / merge:**
- Every new `symbols[]` entry should resolve in the graph — run a `graph_lookup` equivalent. Surface unresolved symbols as warnings (not blockers) with a suggestion: "symbol X doesn't resolve yet — confirm or drop it."
- Every new `files[]` glob should match at least one File/Directory node. Same warn-not-block.
- Every `depends_on` / `related_to` target must be an existing feature id. Blocking error if not.
- Warn if the new feature has zero anchors across all buckets — low-coverage features rot fast.

**For rename:**
- `<old-id>` must exist.
- `<new-id>` must not exist.
- Update every `depends_on` / `related_to` reference in other features + every `features: []` reference in `tasks.json`.

**For merge:**
- Both ids must exist.
- Target (`<target-id>`) wins for label, description, tags.
- Source's anchors are UNION'd into target (dedupe).
- Source's `depends_on` / `related_to` are UNION'd into target, minus self-references.
- Every `depends_on` / `related_to` pointing at source gets rewritten to target.
- Every `tasks.json` task's `features: []` pointing at source gets rewritten.
- Source feature is deleted.

**For remove:**
- Warn if any task references this feature (show ids).
- Warn if any other feature depends_on / related_to this one.
- Always require explicit confirmation before write.
- Do NOT silently remove task refs — tell the user the orphaned tasks exist post-delete so they can unlink them (`references/tasks.md`) if they want.

**For unlink:**
- Remove the value from the specified bucket.
- If the bucket ends up empty, **delete the container** (drop `anchors.files: []` rather than keep it). Exception: `anchors.symbols / files / routes / docs` are always present in the schema, so keep them as `[]` only if the schema requires it — check current schema before pruning.

### Provenance

On any write:
- If the feature had `source: "user"`, keep it.
- If it was `source: "llm"` and the user edited it by hand here, upgrade to `source: "user"` (human touched it = human-owned now).
- Preserve `tags` and any unknown fields as-is — don't strip things the user added manually.

### What NOT to do

- Don't batch multiple unrelated edits into one step without showing each. Make one change at a time.
- Don't skip the rebuild-briefs step. The whole point of editing is the new state shows up in briefs.
- Don't auto-fix `depends_on` cycles without asking. If `A depends_on B` and `B depends_on A` after a merge, surface the cycle — let the user decide.
- Don't write if validation had any blocking error. Warnings OK; errors stop.
- Don't guess symbol anchors. If the user said `symbols="doStuff"` and `doStuff` isn't in the graph, warn them — don't silently drop.

### Example run

```
> link auth depends_on sessions

- loading .aify-graph/functionality.json
- feature "auth" exists ✓
- feature "sessions" exists ✓
- not already linked ✓

proposed patch:
  feature "auth":
    depends_on: ["storage"] → ["storage", "sessions"]

apply? (yes / no / edit)
> yes

- wrote functionality.json
- ran graph-brief.mjs
  brief.plan.md: 558 → 571 bytes (+13)
  brief.json: features.valid includes "auth" with deps=[storage,sessions]
  no new trust warnings

done.
```
