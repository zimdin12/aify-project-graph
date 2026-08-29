# Phase 3b — the fire rate, measured before the hook was written

The roadmap sets the exit criterion and it is a number, not a judgement:

> **Exit criterion: a measured fire rate.** Fire on more than a small fraction of edits and it is
> slop by definition, however clever.

So this was measured first. Population: the last 120 commits on `main`, of which **83 touched at
least one JavaScript source file** — that 83 is what a `PostToolUse` hook would actually see.

## The verdict

| candidate rule | fires on | verdict |
|---|---|---|
| **A** — "callers in files you have not opened", approximated as *callers outside this edit* | **71 / 83 = 85.5%**, mean **14.8** outside caller files | ⛔ **DEAD.** Slop by the criterion. |
| **B** — *deleted an exported declaration* (upper bound on "deleting a symbol that has callers") | **4 / 83 = 4.8%** | ✅ **VIABLE** |

⇒ Rule A is not a tuning problem. Nearly every edit to a connected codebase has callers elsewhere,
so "here are the callers" is the definition of a signal that adds data without contradicting
anything — and our own measured finding is that **behaviour changes only when a field CONTRADICTS
the agent's confidence**. At 85.5% and ~15 files a time it is a per-edit token cost agents would
learn to ignore, and a frequent signal later disproved teaches them to ignore it permanently.

⇒ Rule B is what a contradiction looks like: you removed something, and something still needs it.

## ⛔ THE INSTRUMENT WAS WRONG FIRST, AND IT MATTERED BY A FACTOR OF THREE

The first version counted every `-const X` / `-function X` line as a deletion. That is wrong: a
**modified** declaration is a `-`/`+` pair on the same name. Changing `EXTRACTOR_VERSION` from
`'0.3.0'` to `'0.4.0'` — a version bump, deleting nothing — was being counted as removing a symbol
that has callers.

    removed an EXPORTED declaration    13 / 83 = 15.7%    ← before the correction
    genuinely removed one               4 / 83 =  4.8%    ← after

⇒ **15.7% reads as "marginal, probably too noisy"; 4.8% reads as "viable".** The instrument would
have killed a viable rule. A name counts as deleted only if it does not come back as an added
declaration in the same commit.

## What these numbers are NOT

⚠ **Rule B's figure is an UPPER BOUND, not its fire rate.** The real rule also requires the deleted
symbol to *have callers*. That cannot be measured now: a symbol deleted at commit X does not exist
in the HEAD graph, so its callers cannot be looked up, and measuring it properly needs a graph
rebuilt at each historical commit. The bound is what the exit criterion needs — a rule cannot fire
more often than its precondition — but nobody should quote 4.8% as the rate.

⚠ **Rule A's figure is inflated, deliberately in the safe direction.** The graph reflects HEAD, so a
file that gained callers since a commit looks like it had them then. For a "does this fire too
often" question, an upward bias is the safe one: 85.5% is an over-estimate of an already
disqualifying number, so the conclusion holds regardless.

⚠ **One repository, 120 commits, one language.** APG is densely connected JavaScript. A repo of
loosely-coupled modules would give Rule A a lower rate. The 85.5% is about *this* codebase, and the
argument that generalises is structural rather than numeric: **"X has callers" is true of almost
every edit anywhere, so it cannot be a contradiction signal.**

## The two candidates not measured, and why

- **"a signature change with callers in TUs the compile DB does not cover"** — needs a per-commit
  compile database. Not measurable from git history alone.
- **"editing a file an open task marks as another lane's"** — needs the task overlay's state *at
  each commit*, which is not versioned alongside the code.

Both are named rather than silently dropped: a table with two rows in it reads as "we evaluated the
candidates", and we evaluated two of four.

## Recommendation

**Build Rule B only.** Do not ship Rule A in any form — not down-ranked, not summarised, not
"only when there are more than N callers", because the count is not what makes it noise; the
universality is.

⏳ Placement (a Claude Code hook versus the `aify-wrapper` contract) remains the owner's call. This
measurement does not depend on it, and it removes the part of the decision that was guesswork:
whichever surface it lands on, one of the two candidate contents is disqualified and the other has
a fire rate that clears the bar.

---

# ADDENDUM — rule B is correct and INERT, and the reason outranks the hook

Written after implementing rule B and testing it against the **real** graph rather than fixtures.

## The fire rate was never the binding constraint

Resolving the deleted symbol by identity — the node declared in the file the diff removed it from —
was not enough, because **the edges are resolved by label too**:

    deleting `writeFile`   (declared in a TEST file, spelled like Node's fs function)  → 70 "callers"
    deleting `has`         (a Map/Set method name)                                     → 193 "callers"

Every `x.has(y)` in the corpus had been attributed by the extractor to one node labelled `has`.

    whole-graph CALLS / REFERENCES / IMPORTS provenance
        EXTRACTED     12024     tree-sitter heuristic, resolved by label
        AMBIGUOUS      1028
        LSP_VERIFIED     19     compiler-resolved

⛔ **A hook is unbidden and cannot be cheaply checked, so it may only claim what its evidence
supports.** "You removed X and it has 70 callers" built on heuristic label matches would be the most
confident-sounding sentence in the product resting on its least reliable data — and one false alarm
gets a hook muted permanently.

⇒ **This is the defect this repository deleted a doc rule for in the same week.** `doc_ref:shaped`
died at 0.9311 because *existence and uniqueness in the index are not evidence of reference*. I
rebuilt it inside a hook, and the fixtures could not see it: they contained only the edges I had
written, all of them true by construction. **Only the real graph exposed it.**

## Where that leaves 3b

| rule | status |
|---|---|
| A — callers of what you edited | ⛔ **DEAD.** 85.5% fire rate; not a contradiction signal at any rate. |
| B — deleted something with callers | ✅ **built, correct, and INERT** — gated to `LSP_VERIFIED`, of which this graph has **19**. |

⇒ **The hook is not shippable today, and the blocker is not the hook.** It is that call edges are
predominantly heuristic. Rule B becomes useful exactly as code-intel collection coverage grows, and
not one commit before.

⚠ **The alternative — shipping on `EXTRACTED` edges — is not a weaker version of this feature. It is
a different and worse one**, and it would have been indistinguishable from success in every test I
wrote before running it against real data.

## What this changes about the placement question

Nothing, and that is now a smaller decision than it was. Whichever surface a hook lands on, there is
no content to put in it yet. ⏳ Placement remains the owner's call; **the prerequisite is verified call
edges, which is a code-intel coverage question, not a hook question.**

---

⚠ **RE-MEASURED 2026-08-30 — the "19 verified edges" premise above is FALSIFIED.** The same graph now
carries 981 `LSP_VERIFIED` CALLS edges, giving Rule B a real protectable population of 71 callable
declarations (38 with two or more verified callers). Rule B is no longer inert.

But the risk moved. Rule B still cannot cry wolf, and that was never the exposure: at **2.77% of
2,566 callable declarations**, its SILENCE is uninformative 97.23% of the time and will be learned as
"no warning, safe to delete" — a false absence delivered while someone is deleting code. And the
reach is not stable: the verified spine decays with commits since collection, 1943 → 1054 in one
reindex. ⇒ The hook's prerequisite and the spine's decay are the same item, and the remedy is a
re-collect policy. See docs/2026-08-30-the-hook-prerequisite-changed-and-so-did-the-risk.md.
