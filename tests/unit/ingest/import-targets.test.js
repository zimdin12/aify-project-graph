// An import may only lead to what it can name in its own language. Each source here imports something from outside the
// project whose name something of ours also has, and something of ours. The links come from a real index.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';

const SOURCES = {
  // Ours, with the names of things that are not ours.
  'names.py': 'def vector():\n    pass\n\ndef limits():\n    pass\n\ndef path():\n    pass\n',
  'names.cpp': 'int limits() { return 1; }\nint memory() { return 2; }\nint json() { return 3; }\n',
  'names.js': 'export function path() {}\nexport function json() {}\n',
  'names.css': '.sys { color: red }\n',
  'engine/math/readme.md': '# Math\n',
  'web/server/start.js': 'export const start = 1;\n',
  'web/machine-id.js': 'import { id } from "other-package/client/machine-id";\nexport const own = id;\n',
  'web/svelte.js': 'export const own = 1;\n',

  'src/outside.cpp': '#include <vector>\n#include <limits>\n#include <memory>\nint outside() { return 0; }\n',
  'src/inside.h': 'int inside();\n',
  'src/inside.cpp': '#include "inside.h"\nint inside() { return 0; }\n',

  'web/outside.js': 'import path from "path";\nimport { render } from "svelte/server";\nconst data = require("svelte/package.json");\nexport const used = [path, render, data];\n',
  'web/inside.ts': 'import { start } from "./server/start.js";\nimport "./look.css";\nimport about from "../package.json";\nexport const used = [start, about];\n',
  'web/look.css': '.look { color: red }\n',

  'tool/outside.py': 'import sys\nimport math\nimport json\nfrom html import escape\n',
  'tool/inside.py': 'import beside\nfrom lib.shapes import circle\nimport lib.shapes\n',
  'tool/beside.py': 'def beside():\n    pass\n',
  'lib/shapes.py': 'def circle():\n    pass\n',
  'site/index.html': '<p>x</p>\n',

  'shaders/noise.glsl': 'float grain() { return 1.0; }\n',
  'shaders/main.comp': '#version 450\n#include "noise.glsl"\nvoid main() {}\n',
  'jobs/run.rb': "require 'json'\nrequire_relative 'helper'\n",
  'jobs/helper.rb': 'def helper\nend\n',
  'cmd/main.go': 'package main\n\nimport "image/vector"\n\nfunc main() {}\n',
  'package.json': '{ "name": "ours" }\n',
};

describe('an import leads only to what it can name', () => {
  let root;
  let links;
  let unresolved;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'apg-imports-'));
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    for (const [path, text] of Object.entries(SOURCES)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'sources');
    await ensureFresh({ repoRoot: root });
    const db = openExistingDb(join(root, '.aify-graph', 'graph.sqlite'));
    links = db.all(`SELECT e.source_file AS path, t.type, t.label, t.file_path AS file FROM edges e JOIN nodes t ON t.id = e.to_id
      WHERE e.relation = 'IMPORTS' AND t.type != 'External' ORDER BY 1, 4, 2`);
    unresolved = db.all("SELECT target FROM unresolved_refs WHERE relation = 'IMPORTS'").map(({ target }) => target);
    db.close();
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const from = (path) => links.filter((link) => link.path === path).map(({ type, label, file }) => `${type} ${label} ${file}`);

  it('no C++ system header leads to a function with its name, and a header of ours to its File', () => {
    expect(from('src/outside.cpp')).toEqual([]);
    expect(from('src/inside.cpp')).toEqual(['File inside.h src/inside.h']);
  });

  it('no JavaScript package leads to a function, a folder, a file or the importing file with its name', () => {
    expect(from('web/outside.js')).toEqual([]);
    expect(from('web/machine-id.js')).toEqual([]);
    expect(from('web/inside.ts')).toEqual(['Config package.json package.json', 'File look.css web/look.css', 'File start.js web/server/start.js']);
  });

  it('a named import of ours, which comes a second time with the name, leaves nothing unresolved', () => {
    expect(unresolved, 'control: the packages are').toContain('path');
    expect(unresolved.filter((target) => target.includes('start'))).toEqual([]);
  });

  it('no Python module of the standard library leads to a class, a folder, a function or a page with its name', () => {
    expect(from('tool/outside.py')).toEqual([]);
  });

  it('Python finds a module, a name in it, and a script beside the importing one', () => {
    expect(from('tool/inside.py')).toEqual(['Function circle lib/shapes.py', 'Module lib.shapes lib/shapes.py', 'File beside.py tool/beside.py']);
  });

  it('Ruby finds a file by its name without the ending, and no library leads to a function of another language', () => {
    expect(from('jobs/run.rb')).toEqual(['File helper.rb jobs/helper.rb']);
    expect(from('cmd/main.go')).toEqual([]);
  });

  it('a shader include leads once to the File it names, although two readers report it', () => {
    expect(from('shaders/main.comp')).toEqual(['File noise.glsl shaders/noise.glsl']);
  });
});
