# Known limitations

What an answer from the graph can't tell you, and what to do about it. Calls and limits per language are in the
[README](../README.md#languages); how an answer states its own limits is in
[the answer schema](schemas/provider-answer.v1.schema.json).

## No answer proves that nothing else exists

An empty list means that this search found nothing. Calls through callbacks, scripts, generated code, data files and
other languages are not followed. Search the text before you delete or rename something.

## Callers and references come from two sources of different weight

A language server ties a call to one declaration. It reads only the files that belong to its project, and until it has
read them its list is short; the answer says so. The index ties a call to a declaration by its name and imports. Where
it can't tell two functions of one name apart, `callers` lists the line under `sameName` and says that nothing checked it.

The language server reads the files as they are on disk now. The index holds the last commit it was built for.

## C++ needs a compile database, and on Windows the headers of Visual Studio

clangd knows how to read a file only from `compile_commands.json`, made on the system clangd runs on. A file that is
missing there is read with guessed settings.

A file that includes a header clangd can't find is not compiled, and its uses are missing from the list. On Windows the
standard headers come from Visual Studio. The graph looks for an installation that has them and passes their folders to
clangd. When a file still did not compile, the answer says so and names the first headers that were missing. Start
aify-env from a Developer Command Prompt if they are the standard ones.

In a large project clangd can know a function's declaration and none of its uses, because it has not read the files that
call it. That is reported as a doubt about the answer, not as "no callers".

## Collected calls last until the next change

`apg code-intel collect ... --import` stores what a language server confirmed at one commit. Any change but one to
Markdown makes those confirmations old, and they are left out until you collect again.

## One graph per folder

`.aify-graph/` belongs to the folder it is in. Everyone who works in that folder shares it. A second clone or a git
worktree has its own, and needs its own `apg index` and refresh hooks.

## Between two commits

The hooks refresh the graph when a commit, merge, checkout or rebase moves HEAD, not when a file is saved. The answer
names the commit the index was built for. Lists that come from the text of the commit do not show unsaved or
uncommitted lines.

## The viewer does not compare two commits

It used to, and refuses now. A stored summary of a commit's structure could hold declarations from files that were
edited but not committed when it was made, so the difference it showed could be one that no commit made.
