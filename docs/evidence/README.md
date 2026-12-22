# Evidence

What is here is still used: a script or a test reads it, or the code, the changelog or a current document points at it.
Everything else was removed on 2026-12-22. The last commit that holds all of it is e78b9a17:

    git show e78b9a17:docs/evidence/<path>
    git ls-tree -r --name-only e78b9a17 docs/evidence

A kept file, an archived document or an old changelog entry that names a file no longer here means the file as it was in
that commit. History still holds everything, so a clone is not smaller; the checkout and searches are.

- `suite/latest.log` is the last full test run. `scripts/gated-push.mjs` reads the commit it was made for.
- `unresolved-refs-migration/` is the frozen test input for that migration, and most of this folder's size.
- `doc-refs-*.json` are graded samples. `scripts/verify-doc-ref-grades.mjs` recounts them.

Keep new raw output out of the repository. Write the result, the command that repeats it and the commit it ran on.
