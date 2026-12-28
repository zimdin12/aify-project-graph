# aify-project-graph

Reads a code repository into a small local database, the graph, and answers questions about it: where a name is
declared, who calls it, which files use a file. Coding agents ask through
[aify-dashboard](https://github.com/zimdin12/aify-dashboard), which connects those answers with features, tasks and
documents. The graph has no tools or skills of its own for agents.

## How agents use it

| Question | Ask the dashboard |
|---|---|
| What belongs to this file, and which files use it? | `dashboard_context` |
| Where is this name declared? | `dashboard_code`, `find` or `definitions` |
| Who calls or uses it? | `dashboard_code`, `callers` or `references` |

Behind it, one worker per computer (`apg provide`) answers for every project. It reads the graph, and for C++,
TypeScript, JavaScript and Python it asks a language server (clangd, typescript-language-server, pyright). The calls and
their answers are described by [the answer schema](docs/schemas/provider-answer.v1.schema.json).

**An answer is a list of places found, never proof that there are no others.** It says how old its graph is, whether a
language server is still reading, and what limited it. Before you delete or rename something, search the text too: calls
through callbacks, scripts, generated code and other languages are not followed.

## Set up

[install.md](install.md) has the steps: get the code, point aify-env at it, build a graph for each project, and install
the git hooks that keep it current. If you used an older version, it also says how to remove the tools and skills that
version gave to agents.

## How it works

1. `apg index` parses each source file with tree-sitter and works out which declaration each call, import and
   inheritance means. The result is `.aify-graph/graph.sqlite` in the project, which git ignores.
2. After a commit, a merge, a checkout or a rebase, a git hook refreshes the graph in the background. Only files that
   changed are parsed again; the links between all files are worked out anew each time, so a refresh gives the same graph
   as a full build.
3. `apg code-intel collect <language> --scope all --import` is optional. It stores the calls a language server confirmed. They stay until
   anything but Markdown changes in the repository. A change in a file that git ignores, such as a generated header, is
   not noticed: collect again after it.

`apg` is `node <this folder>/bin/apg.js`; `apg --help` lists its commands.

## Languages

16 languages are extracted by one config-driven walker (`mcp/stdio/ingest/languages/`); which extensions each covers is
in `mcp/stdio/language-registry.js`.

What the graph gets right is asserted per construct in `tests/unit/ingest/language-matrix.test.js`, on the edges the index
writes for a small fixture repository, expected and forbidden. A fixture result covers the constructs it names, in that
fixture. It is not a percentage of real-world code, and the earlier tier percentages here were design goals that were
never measured.

| Language | Asserted on final edges | Not modelled (no edge, rather than a wrong one) |
|---|---|---|
| PHP | classes, interfaces and traits; methods contained by their owner; `extends`, plain and through an aliased `use`; `implements`; `static::` calls, static calls through an aliased class, instance calls on a typed property; a qualified or aliased class name binds to the class; a call two methods could answer binds to neither; a `$variable` or a property read is not a reference to a same-named method; a `Route::get` outside a Laravel repository makes no route | `new X()` as a call to the constructor; a trait `use` is recorded as IMPLEMENTS |
| C++ (tree-sitter alone; clangd adds compiler-verified edges, see Code-Intel) | out-of-class definitions contained by their class; in-class constructor and destructor declarations; a call through `->` or `.` to a method declared in its class and defined out of it binds to the definition, and its callers answer from the declaration too; a base class still binds to the class when its constructors share its name; inheritance; virtual overrides; qualified static calls; free and template function calls; `#include`; a call that two classes' same-named methods could answer, or whose candidates are only declarations, binds to none | constructor calls and `new`; base-class initializers; template specialisations (`Foo<int>::bar`); a call through a base reference stays unresolved rather than guessed |
| Rust (tree-sitter alone; no language server, see #22) | one node per struct, enum and trait; methods in an `impl` contained by their type, also when the `impl` is in another file (bound by the type's name); a trait's required and default methods contained by the trait; `impl Trait for Type`, plain and generic, as IMPLEMENTS; `Type::f()` calls, also through a `use … as` alias, `Self::` and a module path; a free function called through a re-exporting module; `use` items and `mod` files, as `name.rs` or `name/mod.rs`; a method call that several impls could answer binds to none | calls inside macros (`println!`, `vec!`); IMPLEMENTS for an `impl` in a different file from its type (its methods still bind); a blanket `impl<T> Trait for T`, whose methods stay functions of their file with no owner; `extern` function declarations |
| GDScript (Godot 4) | functions, inner classes with their methods, `class_name`, and enums, signals and constants of a script or class. On one game of 913 scripts every function, class, signal, constant and enum the text declares was found, 15,753 in all; 70 scripts have a spot the grammar cannot read, and lost nothing by it | calls, `extends`, member variables; which files use a script, and which lines call a function, is answered from the text and says that nothing checked it |
| Svelte, Astro | the script parts, as TypeScript: functions, types, imports and calls, on their own lines. Measured on a site with 26 Astro files (33 declarations) and an interface with 34 Svelte files (40): every one the text shows was found | the markup, so a call made only there has no caller; what a page is used for by its place in the folder |
| Shell (`.sh`, `.bash`, `.sh.in`) | functions. On two projects with 60 scripts all 214 were found; what looked like three more were JavaScript inside a script | calls: a command's name does not say which script, program or function answers it |
| Python, TypeScript, C | one function, one call to a helper, one import, per tiny fixture | everything else is unmeasured |
| JavaScript, Go, Ruby, Java, GLSL, CSS | unmeasured | a probe for #15 found Go method receivers, Java constructors, `new` and records, and Ruby modules, `def self.` and superclasses not extracted |

Adding a language means writing its config (30 lines for Java, 252 for Rust, 402 for PHP, 620 for C++), its rows in the language
registry, and a fixture in the matrix.

### Not supported yet

These gaps come from [the language registry](mcp/stdio/language-registry.js). The registry test checks this block
against its current rows, so changes cannot silently leave a stale support list here.

<!-- registry-support:start -->
- No live code-intel backend: `astro`, `css`, `gdscript`, `glsl`, `go`, `java`, `kotlin`, `php`, `ruby`, `rust`, `shell`, `svelte`.
- No static symbol extraction for these registered extensions: `.c++`, `.cp`, `.h++`, `.inc`, `.inl`, `.ipp`, `.kt`, `.pyi`.
<!-- registry-support:end -->

The graph says so itself. `apg index` and the git hook's log end with one line that names the languages
in the last commit that nothing reads, or that are read only in part: "Not read: C# (30 files); search their text.
Read in part: CSS (2 files). Support could be added." The dashboard asks the `languages` call for the same list, with what works for each language and whether its language server is installed.
The levels are computed from the tables the lookups run on, and a test compares them with real lookups, in
`tests/unit/query/language-support.test.js`. A web framework that no plugin knows costs only its extra links, such as a
route to its controller; the language itself is still read.

An extension absent from the registry has no registered symbol-extraction or live code-intel support.
Whole-file content watching is separate. An extractor being present does not establish coverage of unmeasured
constructs; use the construct table above for what has been tested.

If you need it, tell the operator or file an issue in [zimdin12/aify-project-graph](https://github.com/zimdin12/aify-project-graph/issues).

## Which files are read

Git decides: what git ignores is not read. Folders such as `node_modules`, `vendor` and `build` are left out as well.
Three files at the top of a repository change that:
- `.gitignore` — add `.aify-graph/` here so derived graph state is not committed
- `.aifyignore` — additional dirs or path/glob patterns to exclude on top of defaults
- `.aifyinclude` — un-exclude from defaults (e.g. `build` or `vendor` when they hold real code); what git ignores stays out

**Framework-specific ignore recipes** (defaults already exclude `node_modules`, `vendor`, `.venv`, `build`, `dist`, etc.):

```sh
# Laravel — paste into .aifyignore at repo root
bootstrap/cache
storage/framework
storage/logs
storage/debugbar
public/build
public/hot
public/storage
_ide_helper.php
_ide_helper_models.php
.phpunit.result.cache

# Django / Python web — paste into .aifyignore
staticfiles
media
.mypy_cache
.ruff_cache

# Next.js — paste into .aifyignore (.next is already default-ignored)
.vercel
out
```

Sample feature overlay for Laravel: `docs/examples/functionality.sample.laravel.json`.

## The viewer

In a repository that has a graph, `node <this folder>/launch-dash.mjs` shows it in a browser, on port 7700.

## More

- [Known limitations](docs/known-limitations.md)
- [Decisions](docs/DECISIONS.md)
- [Changelog](CHANGELOG.md)
- [What was borrowed from other projects](ATTRIBUTION.md)

MIT. See [LICENSE](LICENSE).
