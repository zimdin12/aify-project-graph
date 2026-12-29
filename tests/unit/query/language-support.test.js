// The levels an answer states are compared with what each lookup does, on one real file per language.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { EXTENSION_ROWS } from '../../../mcp/stdio/language-registry.js';
import { liveLanguageFor } from '../../../mcp/stdio/code-intel/backends.js';
import { COVERED_EXTENSIONS } from '../../../mcp/stdio/query/file-uses.js';
import { LANGUAGE_NAMES, languagesIn, NOT_CODE, supportLine, supportOf, unreadLanguagesNotice } from '../../../mcp/stdio/query/language-support.js';
import { readLanguages } from '../../../scripts/lib/provider-languages.mjs';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';
import { providerReaders } from '../../../scripts/lib/provider-readers.mjs';

const cli = fileURLToPath(new URL('../../../bin/apg.js', import.meta.url));
const schema = JSON.parse(readFileSync(new URL('../../../docs/schemas/provider-answer.v1.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv2020({ strict: false }).compile(schema);

// One file per language, each declaring `alpha`, or a class of that name in CSS. Where callers go by name, `beta` calls it.
const FILES = {
  'a.ts': 'export function alpha() { return 1; }\n', 'a.js': 'export function alpha() { return 1; }\n',
  'a.py': 'def alpha():\n    return 1\n', 'a.cpp': 'int alpha() { return 1; }\nint beta() { return alpha(); }\n', 'a.php': '<?php\nfunction alpha() { return 1; }\nfunction beta() { return alpha(); }\n',
  'a.go': 'package main\nfunc alpha() int { return 1 }\nfunc beta() int { return alpha() }\n',
  'a.rs': 'fn alpha() -> i32 { 1 }\nfn beta() -> i32 { alpha() }\n', 'a.rb': 'def alpha\n  1\nend\ndef beta\n  alpha()\nend\n',
  'a.java': 'class A { int alpha() { return 1; }\n int beta() { return alpha(); } }\n', 'a.css': '.alpha { color: red; }\n', 'a.glsl': 'float alpha() { return 1.0; }\nfloat beta() { return alpha(); }\n',
  'a.svelte': '<script>function alpha() {}\nfunction beta() { alpha(); }</script>\n', 'a.gd': 'func alpha():\n\treturn 1\nfunc beta():\n\treturn alpha()\n', 'a.astro': '---\nfunction alpha() {}\nfunction beta() { alpha(); }\n---\n',
  'a.sh': 'alpha() { echo 1; }\n', 'a.cs': 'class A { int alpha() { return 1; } }\n', 'a.pyi': 'def alpha() -> int: ...\n',
};
const NOT_READ = ['C#', 'Python (.pyi)'];

let root;
let head;
let languages;
const ask = (call, args, readers) => answerRequest({ request: { call, args }, ...readers, head });
const rowOf = (file) => languages.value.languages.find(({ name }) => name === supportOf(file).name);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'apg-languages-'));
  const all = Object.entries(FILES).map(([file, text]) => [`${file.slice(2)}/${file}`, text]);
  for (const [path, text] of [...all, ['README.md', '# x\n'], ['LICENSE', 'x\n'], ['odd.zzz', 'x\n'], ['Astro.csproj', '<x/>\n'],
    ['composer.json', '{"require":{"laravel/framework":"^11.0"}}'], ['.gitignore', '.aify-graph/\n']]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'fixture');
  head = git('rev-parse', 'HEAD');
  await ensureFresh({ repoRoot: root });
  languages = await ask('languages', {}, providerReaders({ repoRoot: root, head }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the stated levels are what the lookups do', () => {
  it.each(Object.keys(FILES))('%s', async (file) => {
    const path = `${file.slice(2)}/${file}`;
    const { reads, name, line } = rowOf(file);
    // A language called checked must have a server to ask, and that server is not started here. It is not called so where
    // the server is not installed. For every other language the real live path runs, which must refuse before it starts anything.
    const served = liveLanguageFor({ file }) !== null;
    const invoke = served ? async () => ({ status: 'ok', references: [] }) : undefined;
    const readers = providerReaders({ repoRoot: root, head, invoke });

    const uses = await ask('uses', { file: path }, readers);
    expect(uses.ok, 'uses').toBe(reads.uses);
    if (!uses.ok) expect(uses.value).toMatchObject({ reasonCode: 'language_unsupported', unread: { kind: 'not_read', language: name, line } });

    expect((await ask('find', { symbol: 'alpha', file: path }, readers)).value.matched > 0, 'find').toBe(reads.find);

    const callers = await ask('callers', { symbol: 'alpha', file: path }, readers);
    expect(callers.ok, 'callers').toBe(reads.find);
    if (reads.callers === 'checked') expect(served).toBe(true);
    if (served && reads.find && reads.callers !== 'checked') expect(rowOf(file).server).toBe('missing');
    else if (reads.find && !served) expect(callers.value.checkedBy).toEqual({ languageServer: false, problem: expect.stringContaining('no language server reads') });
    if (reads.find && reads.callers !== 'checked') expect(callers.value.sameName.matched > 0, 'callers by name').toBe(reads.callers === 'by_name');
  });

  it('the languages none of them reads are exactly these', () => {
    expect(languages.value.languages.filter(({ level }) => level === 'none').map(({ name }) => name)).toEqual(NOT_READ);
  });
});

describe('the languages call', () => {
  it('meets the schema through a real worker, which names languages as its refusals do', () => {
    const requests = [{ id: 'l', call: 'languages', args: {}, repoRoot: root }, { id: 'extra', call: 'languages', args: { x: 1 }, repoRoot: root },
      ...['cs/a.cs', 'pyi/a.pyi', 'README.md', 'LICENSE', 'odd.zzz'].map((file) => ({ id: file, call: 'uses', args: { file }, repoRoot: root }))];
    const child = spawnSync(process.execPath, [cli, 'provide'], { cwd: root, input: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`, encoding: 'utf8', timeout: 30000 });
    expect(child.status, child.stderr).toBe(0);
    const [answer, extra, ...refused] = child.stdout.trim().split('\n').map((line) => {
      const { id, ...rest } = JSON.parse(line);
      expect(validate(rest) || validate.errors, id).toBe(true);
      return rest;
    });
    expect(extra).toMatchObject({ ok: false, value: { reasonCode: 'invalid_request' } });
    expect(answer.value.commit).toBe(head);
    expect(answer.value.notJudged).toEqual({ files: 3, types: [{ extension: '', files: 2 }, { extension: '.zzz', files: 1 }] });
    expect(answer.value.notCode.files).toBe(3);
    expect(answer.value.frameworks).toEqual([{ name: 'Laravel', language: 'PHP' }]);
    const names = answer.value.languages.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    const unread = refused.map(({ value }) => value.unread);
    expect(unread.slice(0, 2).every(({ language }) => names.includes(language))).toBe(true);
    expect(unread.map(({ kind, language }) => `${kind} ${language}`)).toEqual(
      ['not_read C#', 'not_read Python (.pyi)', 'not_code .md', 'not_judged no extension', 'not_judged .zzz']);
  });

  it('says that a language server is missing, and lowers the level', async () => {
    const { value } = await readLanguages({ repoRoot: root, head, installed: (family) => family !== 'python' });
    const row = (name) => value.languages.find((language) => language.name === name);
    expect(row('Python')).toMatchObject({ level: 'partly', server: 'missing', reads: { uses: true, find: true, callers: 'by_name' }, line: expect.stringContaining('not on this PC') });
    // The schema's limit holds wherever this checkout stands, so the line has no path in it.
    const limit = schema.$defs.languages.properties.languages.items.properties.line.maxLength;
    const { value: none } = await readLanguages({ repoRoot: root, head, installed: () => false });
    const lines = none.languages.filter((language) => language.server === 'missing').map(({ line }) => line);
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(limit);
      expect(line).not.toContain('bin/apg.js');
    }
    expect(row('TypeScript')).toMatchObject({ level: 'full', server: 'here' });
    expect(row('TypeScript').line).toBeUndefined();
    expect(row('Go').server).toBe('none');
  });

  it('counts every file once', () => {
    const { languages: rows, notCode, notJudged } = languagesIn(['a.ts', 'b.cs', 'c.md', 'd', 'E.CS'], { installed: () => true });
    expect(rows.map(({ name, files }) => [name, files])).toEqual([['C#', 2], ['TypeScript', 1]]);
    expect([notCode.files, notJudged.files]).toEqual([1, 1]);
  });
});

describe('a template', () => {
  it.each([
    ['bin/launch.sh.in', { kind: 'code', name: 'Shell', reads: { uses: true, find: true, callers: 'none' } }], ['bin/run.ps1.in', { kind: 'code', name: 'PowerShell' }], ['config.json.example', { kind: 'not_code' }], ['.env.example', { kind: 'not_code' }],
    ['Dockerfile.in', { kind: 'not_code' }],
    // No lookup reads the template of a file, also where it reads the file.
    ['app.js.tmpl', { kind: 'code', name: 'JavaScript (.js.tmpl)', reads: { uses: false, find: false, callers: 'none' } }],
  ])('%s is judged by the ending before it', (path, expected) => { expect(supportOf(path)).toMatchObject(expected); });
});

describe('the names', () => {
  it('cover every extension a lookup reads, once, and none that is called not code', () => {
    const named = [...LANGUAGE_NAMES.values()].flat();
    expect(new Set(named).size).toBe(named.length);
    const scenes = ['.tscn', '.tres']; // Godot scenes are data; the uses lookup reads them, and nothing is lost by not calling them a language.
    const read = [...EXTENSION_ROWS.map(({ ext }) => ext), ...COVERED_EXTENSIONS].filter((ext) => !scenes.includes(ext));
    expect(read.filter((ext) => !named.includes(ext))).toEqual([]);
    expect(named.filter((ext) => NOT_CODE.has(ext))).toEqual([]);
    expect([...LANGUAGE_NAMES.keys()].filter((name) => EXTENSION_ROWS.some(({ language }) => language === name)), 'a registry language without a name').toEqual([]);
  });

  it('a partly read language is told what works and what does not', () => {
    expect(supportLine(supportOf('a.sh'))).toBe('Shell: partly read. Works: using files, declarations. Missing: callers; search the text for those. Better support for Shell could be added.');
    expect(supportLine(supportOf('a.php'))).toBe('PHP: partly read. Works: using files, declarations, callers. Callers are found by name only, not checked. Better support for PHP could be added.');
  });
});

describe('building a graph', () => {
  const line = 'Not read: C# (1 file), Python (.pyi) (1 file); search their text. Read in part: Astro (1 file), '
    + 'CSS (1 file), GDScript (1 file), GLSL (1 file), Go (1 file), Java (1 file), PHP (1 file), Ruby (1 file), 3 more. Support could be added.';
  it('ends with one line that names the languages not read, and those read in part', () => { expect(unreadLanguagesNotice(root)).toBe(line); });
  it('says so when the commit cannot be read', () => { expect(unreadLanguagesNotice(join(root, 'absent'))).toMatch(/^Languages not checked/u); });
  it('reaches the reader of apg index and of the hook log', async () => {
    expect(spawnSync(process.execPath, [cli, 'index', root], { encoding: 'utf8', timeout: 60000 }).stdout).toContain(line);
    spawnSync(process.execPath, [fileURLToPath(new URL('../../../scripts/reindex.mjs', import.meta.url)), root, 'test'], { timeout: 60000 });
    expect(readFileSync(join(root, '.aify-graph/hook.log'), 'utf8')).toContain(line);
  });
});
