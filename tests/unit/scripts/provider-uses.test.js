// The `uses` call through the real dispatcher and readers, over a real git commit.
//
// Each language's fixture holds lines that use the target beside lines that only look like it. The look-alikes are the
// point: the index this call replaces tied `items.at(-1)` to any function named `at`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';
import { providerReaders } from '../../../scripts/lib/provider-readers.mjs';
import { USES_LIMIT } from '../../../scripts/lib/provider-uses.mjs';

const schema = JSON.parse(readFileSync(new URL('../../../docs/schemas/provider-answer.v1.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);

const FILES = {
  // JavaScript and TypeScript
  'web/src/at.ts': 'export const at = 1;\n',
  'web/src/near.ts': '// import "./at.ts" is only a comment\nimport {\n  at,\n} from "./at.ts";\n',
  'web/src/deep/js-spelling.ts': 'const { at } = await import("../at.js");\n',
  'web/src/bare.ts': "import { at } from './at';\n",
  'web/src/Panel.svelte': '<script>\n  import { at } from "./at.ts";\n</script>\n',
  'web/src/method.ts': 'export const last = [1, 2].at(-1);\n',
  'web/src/other/at.ts': 'export const at = 2;\n',
  'web/src/other/uses-other.ts': 'import { at } from "./at.ts";\n',
  'web/tests/at.test.ts': 'import { at } from "../src/at.ts";\n',
  'tools/far.mjs': 'import { at } from "../web/src/at.ts";\n',
  'web/src/kit/index.ts': 'export const kit = 1;\n',
  'web/src/by-folder.ts': 'import { kit } from "./kit";\n',
  'web/src/kit/by-dot.ts': 'import { kit } from ".";\n',
  'web/src/kit/sibling.ts': 'import { dot } from "./by-dot.ts";\n',
  // C++
  'engine/phys/Body.h': '#pragma once\nstruct Body { void flush(); };\n',
  'engine/phys/Body.cpp': '#include "Body.h"\nvoid Body::flush() {}\n',
  'engine/World.cpp': '#include "engine/phys/Body.h"\n',
  'engine/Log.cpp': '#include <iostream>\nvoid log() { std::cout.flush(); } // Body.h\n',
  'engine/a/Twin.h': '#pragma once\n',
  'engine/b/Twin.h': '#pragma once\n',
  'engine/Unclear.cpp': '#include "Twin.h"\n',
  'engine/Clear.cpp': '#include "a/Twin.h"\n',
  'engine/b/Beside.cpp': '#include "Twin.h"\n',
  // PHP
  'app/Models/Book.php': '<?php\nnamespace App\\Models;\n\nfinal class Book {}\n',
  'app/Models/SameNamespace.php': '<?php\nnamespace App\\Models;\nclass SameNamespace { public Book $book; }\n',
  'app/Models/Library.php': '<?php\nnamespace App\\Models;\nclass Library {\n    use Book;\n}\n',
  'app/Http/Imports.php': '<?php\nnamespace App\\Http;\nuse App\\Models\\Book;\n',
  'app/Http/Renames.php': '<?php\nnamespace App\\Http;\nuse App\\Models\\Book as Volume;\n',
  'app/Http/ShortensNamespace.php': '<?php\nnamespace App\\Http;\nuse App\\Models as M;\nreturn new M\\Book();\n',
  'app/Http/Group.php': '<?php\nnamespace App\\Http;\nuse App\\Models\\{Library, Book};\n',
  'app/Http/InFull.php': "<?php\nnamespace App\\Http;\nreturn ['\\\\App\\\\Models\\\\Book', \\App\\Models\\Book::class];\n",
  'app/Http/QuotedOnly.php': "<?php\nnamespace App\\Http;\nreturn 'App\\Models\\Book';\n",
  'app/Http/OtherBook.php': '<?php\nnamespace App\\Http;\nuse Shop\\Book;\nreturn new Book();\n',
  'app/Http/Method.php': '<?php\nnamespace App\\Http;\n$x->Book();\n$Book = 1;\n// App\\Models\\Book\n',
  'resources/views/books/show.blade.php': '<h1>Book</h1>\n',
  'app/Http/ShowsView.php': "<?php\nreturn view('books.show', []);\n",
  // Godot
  'game/project.godot': '[application]\n',
  'game/sim/flock.gd': 'class_name Flock\nextends Node\n',
  'game/sim/flock.gd.uid': 'uid://abc123flock\n',
  'game/ui/loads.gd': '# preload("res://sim/flock.gd") in a comment\nvar f = preload("res://sim/flock.gd")\n',
  'game/ui/names.gd': 'var f: Flock = null\n',
  'game/ui/talks.gd': 'print("Flock ready") # Flock\nvar x = birds.Flock\n',
  'game/ui/scene.tscn': '[ext_resource type="Script" uid="uid://abc123flock" path="res://moved.gd" id="1"]\n',
  'game/tests/test_flock.gd': 'var f = load("res://sim/flock.gd")\n',
  'lab/project.godot': '[application]\n',
  'lab/loads.gd': 'var f = preload("res://sim/flock.gd")\nvar g: Flock\n',
  // Outside every Godot project: they name what one project has, or what two have.
  'checks/test_flock.gd': 'const F = preload("res://sim/flock.gd")\n',
  'checks/by_name.gd': 'var f: Flock = null\n',
  'checks/run.py': 'args = ["-s", "res://sim/flock.gd"]\n',
  'checks/both.gd': 'const M = preload("res://sim/menu.gd")\nvar m: Menu\n',
  'checks/by_uid.tscn': '[ext_resource type="Script" uid="uid://menu1" path="res://sim/menu.gd" id="1"]\n',
  'checks/own.gd': 'const H = preload("res://checks/helper.gd")\n',
  'checks/helper.gd': 'extends Node\n',
  'checks/top.gd': 'const T = preload("res://sim/top.gd")\n',
  'game/sim/top.gd': 'extends Node\n',
  'sim/top.gd': 'extends Node\n',
  'game/sim/menu.gd': 'class_name Menu\n',
  'game/sim/menu.gd.uid': 'uid://menu1\n',
  'lab/sim/menu.gd': 'class_name Menu\n',
  'game/ui/top.gd': 'const T = preload("res://sim/top.gd")\n',
  // A resource's uid decides, and its path only when nothing has that uid.
  'game/sim/before.gd': 'extends Node\n',
  'lab/sim/after.gd': 'extends Node\n',
  'lab/sim/after.gd.uid': 'uid://after1\n',
  'checks/moved.tscn': '[ext_resource type="Script" uid="uid://after1" path="res://sim/before.gd" id="1"]\n',
  'checks/lost_uid.tscn': '[ext_resource type="Script" uid="uid://nobody" path="res://sim/before.gd" id="1"]\n',
  'game/ui/foreign_uid.tscn': '[ext_resource type="Script" uid="uid://after1" path="res://sim/before.gd" id="1"]\n',
  // Two .uid files whose scripts are gone: they give their uid to nothing.
  'lab/sim/removed.gd.uid': 'uid://menu1\n',
  'game/sim/removed.gd.uid': 'uid://left1\n',
  'checks/left_uid.tscn': '[ext_resource type="Script" uid="uid://left1" path="res://sim/before.gd" id="1"]\n',
  // One file copied into two projects, with its uid; and a script with a class of the same name.
  'game/sim/copy.tscn': '[gd_scene format=3 uid="uid://copy1"]\n',
  'lab/sim/copy.tscn': '[gd_scene format=3 uid="uid://copy1"]\n',
  'checks/copy.gd': 'const C = preload("uid://copy1")\n',
  'checks/third_copy.tscn': '[gd_scene format=3 uid="uid://copy1"]\n',
  'checks/own_menu.gd': 'class_name Menu\nvar m: Menu\n',
  // A project inside another one is its own.
  'game/demo/project.godot': '[application]\n',
  'game/demo/loads.gd': 'var f = preload("res://sim/flock.gd")\n',
  // Python
  'py/pkg/__init__.py': '',
  'py/pkg/core.py': 'VALUE = 1\n',
  'py/pkg/relative.py': 'from .core import VALUE\n',
  'py/pkg/sibling.py': 'from . import core\n',
  'py/run.py': 'from pkg import core\n',
  'py/plain.py': 'import os, pkg.core as c\n',
  'py/words.py': 'from os import path  # core\nimport score\n',
  // Astro
  'web/site/Card.astro': '---\nimport { at } from "../src/at.ts";\n---\n<p/>\n',
  'web/site/pages/index.astro': '---\nimport Card from "../Card.astro";\n---\n<Card/>\n',
  // Shell
  'sh/lib/net.sh': 'ping() { :; }\n',
  'sh/other/net.sh': ':\n',
  'sh/lib/beside.sh': '. "$HERE/net.sh"\n',
  'sh/other/beside.sh': 'source "$HERE/net.sh"\n',
  'sh/run.sh': '# sh/lib/net.sh sets it up\necho "see sh/lib/net.sh"\nbash "$ROOT/lib/net.sh" now\n',
  'sh/in-a-copy.sh': 'exec bash "$MOUNT/app/sh/lib/net.sh" "$@"\n',
  'sh/unclear.sh': 'bash "$ANY/net.sh"\n',
  'sh/subnet.sh': 'bash ./my-net.sh; net.shuffle\n',
  'sh/launch.sh.in': ':\n',
  'tools/start.py': '"""Calls `net.sh`, and sh/lib/net.sh too."""\nrun([ROOT / "sh" / "lib/net.sh"])\n',
  'tools/start.mjs': "// 'sh/lib/net.sh'\nconst says = 'run sh/lib/net.sh first';\nspawn('bash', ['sh/launch.sh.in']);\n",
  'Dockerfile': 'COPY sh/lib/net.sh /net.sh\n',
  'evidence.json': '{"file": "sh/lib/net.sh"}\n',
  // Nothing uses this one, and no rule reads the other
  'web/src/alone.ts': 'export const alone = 1;\n',
  'README.md': '[at](web/src/at.ts)\n',
  // Many files use this one
  'many/base.ts': 'export const base = 1;\n',
  ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`many/user-${i}.ts`, 'import { base } from "./base.ts";\n'])),
};

let repoRoot;
let head;
const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim();
const write = (path, text) => { mkdirSync(dirname(join(repoRoot, path)), { recursive: true }); writeFileSync(join(repoRoot, path), text); };
const ask = (args, at = head) => {
  const answer = answerRequest({ request: { call: 'uses', args }, ...providerReaders({ repoRoot, head: at }), head: at });
  expect(validate(answer), JSON.stringify(validate.errors)).toBe(true);
  return answer;
};
const usersOf = (file) => {
  const answer = ask({ file, limit: 50 });
  expect(answer.ok, answer.problem).toBe(true);
  return answer.value.users.map(({ path, line }) => `${path}:${line}`).sort();
};

beforeAll(() => {
  repoRoot = mkdtempSync(join(tmpdir(), 'apg-provider-uses-'));
  for (const [path, text] of Object.entries(FILES)) write(path, text);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
  head = git('rev-parse', 'HEAD');
  // Uncommitted work the answer must not see.
  write('web/src/uncommitted.ts', 'import { at } from "./at.ts";\n');
});
afterAll(() => { if (repoRoot) rmSync(repoRoot, { recursive: true, force: true }); });

describe('each language names the files that use one, and not the look-alikes', () => {
  it('★★★ JavaScript resolves relative imports, and a method of the same name is not a use', () => {
    expect(usersOf('web/src/at.ts')).toEqual(['tools/far.mjs:1', 'web/src/Panel.svelte:2', 'web/src/bare.ts:1',
      'web/src/deep/js-spelling.ts:1', 'web/src/near.ts:4', 'web/tests/at.test.ts:1', 'web/site/Card.astro:2'].sort());
    expect(usersOf('web/src/other/at.ts')).toEqual(['web/src/other/uses-other.ts:1']);
  });

  it('JavaScript reaches an index file by its folder or by a dot', () => {
    expect(usersOf('web/src/kit/index.ts')).toEqual(['web/src/by-folder.ts:1', 'web/src/kit/by-dot.ts:1']);
  });

  it('C++ follows includes, and a source file is used through its header', () => {
    expect(usersOf('engine/phys/Body.h')).toEqual(['engine/World.cpp:1', 'engine/phys/Body.cpp:1']);
    expect(usersOf('engine/phys/Body.cpp')).toEqual(['engine/World.cpp:1']);
  });

  it('★★★ an include that fits two files is counted as unclear, not given to either', () => {
    const { value } = ask({ file: 'engine/a/Twin.h' });
    expect(value.users.map(({ path }) => path)).toEqual(['engine/Clear.cpp']);
    expect(value.ambiguous).toBe(1);
    expect(usersOf('engine/b/Twin.h'), 'a header beside the including file is the one meant').toEqual(['engine/b/Beside.cpp:1']);
  });

  it('★★★ PHP resolves a class name through each file\'s own namespace and use lines', () => {
    expect(usersOf('app/Models/Book.php')).toEqual(['app/Http/Group.php:3', 'app/Http/Imports.php:3', 'app/Http/InFull.php:3',
      'app/Http/QuotedOnly.php:3', 'app/Http/Renames.php:3', 'app/Http/ShortensNamespace.php:4', 'app/Models/Library.php:4', 'app/Models/SameNamespace.php:3']);
  });

  it('PHP names a Blade view by its dotted name', () => {
    expect(usersOf('resources/views/books/show.blade.php')).toEqual(['app/Http/ShowsView.php:2']);
  });

  it('★★★ Godot reads res:// paths, class names and uids, and a file inside another Godot project never counts', () => {
    expect(usersOf('game/sim/flock.gd').filter((user) => !user.startsWith('checks/'))).toEqual(['game/tests/test_flock.gd:1', 'game/ui/loads.gd:2', 'game/ui/names.gd:1', 'game/ui/scene.tscn:1']);
  });

  it('★★★ Godot files outside every project count for the project that has what they name', () => {
    expect(usersOf('game/sim/flock.gd').filter((user) => user.startsWith('checks/'))).toEqual(['checks/by_name.gd:1', 'checks/run.py:1', 'checks/test_flock.gd:1']);
    expect(usersOf('checks/helper.gd'), 'run from the top of the repository').toEqual(['checks/own.gd:1']);
    const { users, ambiguous } = ask({ file: 'game/sim/menu.gd' }).value;
    expect(users.map(({ path }) => path), 'the uid says which of the two').toEqual(['checks/by_uid.tscn']);
    expect(ambiguous, 'a path and a class name that two projects have').toBe(1);
    expect(ask({ file: 'game/sim/top.gd' }).value, 'the top of the repository has the path too').toMatchObject({ users: [{ path: 'game/ui/top.gd' }], ambiguous: 1 });
  });

  it('★★★ a Godot path, uid or class name goes to the file that owns it', () => {
    expect(usersOf('game/sim/top.gd'), 'a file in a project means its own project').toEqual(['game/ui/top.gd:1']);
    expect(usersOf('sim/top.gd')).toEqual([]);
    expect(usersOf('lab/sim/after.gd'), 'the uid is of this one').toEqual(['checks/moved.tscn:1']);
    expect(usersOf('game/sim/before.gd'), 'the path counts when nothing the scene can see has the uid').toEqual(['checks/left_uid.tscn:1', 'checks/lost_uid.tscn:1', 'game/ui/foreign_uid.tscn:1']);
    expect(ask({ file: 'game/sim/copy.tscn' }).value, 'three files have the uid, and the head that gives it is no use').toMatchObject({ users: [], ambiguous: 1 });
  });

  it('Astro pages and components import like any script', () => {
    expect(usersOf('web/site/Card.astro')).toEqual(['web/site/pages/index.astro:2']);
  });

  it('a shell script is used where it is sourced, started or copied, not where it is spoken of', () => {
    expect(usersOf('sh/lib/net.sh')).toEqual(['Dockerfile:1', 'sh/in-a-copy.sh:1', 'sh/lib/beside.sh:1', 'sh/run.sh:3', 'tools/start.py:2']);
    expect(usersOf('sh/other/net.sh'), 'the one beside the script that names it').toEqual(['sh/other/beside.sh:1']);
    expect(ask({ file: 'sh/lib/net.sh' }).value.ambiguous, 'only a name, in a folder nobody knows').toBe(1);
    expect(usersOf('sh/launch.sh.in')).toEqual(['tools/start.mjs:3']);
  });

  it('Python resolves relative and dotted imports', () => {
    expect(usersOf('py/pkg/core.py')).toEqual(['py/pkg/relative.py:1', 'py/pkg/sibling.py:1', 'py/plain.py:1', 'py/run.py:1']);
  });
});

describe('what the answer says about itself', () => {
  it('★★★ lists product files before tests, nearest first, and keeps the full counts when it is cut', () => {
    const { value } = ask({ file: 'web/src/at.ts', limit: 5 });
    expect(value.users.map(({ path }) => path)).toEqual(['web/src/Panel.svelte', 'web/src/bare.ts', 'web/src/deep/js-spelling.ts', 'web/src/near.ts', 'web/site/Card.astro']);
    expect(value).toMatchObject({ commit: head, language: 'javascript', matched: { product: 6, test: 1 }, truncated: true, ambiguous: 0 });
    expect(value.users[1]).toEqual({ path: 'web/src/bare.ts', line: 1, text: "import { at } from './at';", test: false });
  });

  it('★★★ gives every file when asked for as many as it may, five when nothing is said', () => {
    const all = ask({ file: 'many/base.ts', limit: USES_LIMIT.max }).value;
    expect([all.users.length, all.matched.product, all.truncated]).toEqual([60, 60, false]);
    const short = ask({ file: 'many/base.ts' }).value;
    expect([short.users.length, short.matched.product, short.truncated]).toEqual([5, 60, true]);
    expect(schema.$defs.uses.properties.users.maxItems, 'the schema allows as many as the call').toBe(USES_LIMIT.max);
  });

  it('no user found still says what the search cannot see', () => {
    const { value } = ask({ file: 'web/src/alone.ts' });
    expect(value).toMatchObject({ users: [], matched: { product: 0, test: 0 }, truncated: false });
    expect(value.cannotSee.length).toBeGreaterThan(0);
  });

  it('★★★ a file no rule reads, and a file not in the commit, are refused instead of answered with nothing', () => {
    expect(ask({ file: 'README.md' })).toMatchObject({ ok: false, value: { reasonCode: 'language_unsupported' } });
    expect(ask({ file: 'web/src/uncommitted.ts' })).toMatchObject({ ok: false, value: { reasonCode: 'file_not_in_commit' } });
  });

  it('★★★ a search git could not make is a refusal, never an empty answer', () => {
    expect(ask({ file: 'web/src/at.ts' }, 'f'.repeat(40))).toMatchObject({ ok: false, value: { reasonCode: 'reader_failed' } });
  });

  it('★★★ a file git cannot read makes the whole search fail, though git itself exits as if nothing matched', () => {
    const broken = mkdtempSync(join(tmpdir(), 'apg-provider-uses-broken-'));
    const inBroken = (...args) => execFileSync('git', ['-C', broken, ...args], { encoding: 'utf8' }).trim();
    try {
      writeFileSync(join(broken, 'target.ts'), 'export const t = 1;\n');
      writeFileSync(join(broken, 'user.ts'), 'import { t } from "./target.ts";\n');
      inBroken('init', '-q');
      inBroken('add', '-A');
      inBroken('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
      const at = inBroken('rev-parse', 'HEAD');
      const uses = () => answerRequest({ request: { call: 'uses', args: { file: 'target.ts' } }, ...providerReaders({ repoRoot: broken, head: at }), head: at });
      expect(uses().value.matched.product, 'control: found while the file can be read').toBe(1);
      const blob = inBroken('rev-parse', 'HEAD:user.ts');
      rmSync(join(broken, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
      expect(uses()).toMatchObject({ ok: false, value: { reasonCode: 'reader_failed' } });
    } finally { rmSync(broken, { recursive: true, force: true }); }
  });

  it.each([
    ['no file', {}], ['a path that leaves the repository', { file: '../x.ts' }], ['an unknown field', { file: 'a.ts', symbol: 'x' }],
    ['a limit over the bound', { file: 'a.ts', limit: USES_LIMIT.max + 1 }], ['a limit of null', { file: 'a.ts', limit: null }],
  ])('refuses %s', (_, args) => {
    const answer = ask(args);
    expect(answer.ok).toBe(false);
    expect(['invalid_request', 'path_outside_repository']).toContain(answer.value.reasonCode);
  });
});
