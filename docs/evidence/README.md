# Evidence

What is here is still used: a script or a test reads it, or the code, the changelog or a current document points at it.
Everything else was removed on 2026-12-22. The last commit that holds all of it is e78b9a17:

    git show e78b9a17:docs/evidence/<path>
    git ls-tree -r --name-only e78b9a17 docs/evidence

A kept file, an archived document or an old changelog entry that names a file no longer here means the file as it was in
that commit. History still holds everything, so a clone is not smaller; the checkout and searches are.

- The log of a full test run is not here: it stays in the checkout that ran it, in `.tmp/suite/`. Until 2026-12-29 it was
  `suite/latest.log`.
- `doc-refs-*.json` are graded samples. `scripts/verify-doc-ref-grades.mjs` recounts them.

Keep new raw output out of the repository. Write the result, the command that repeats it and the commit it ran on.
