// The `documents` call through the real dispatcher and readers, over a real git commit without a code index.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { DOCUMENTS_LIMITS } from '../../../scripts/lib/provider-documents.mjs';
import { providerReaders } from '../../../scripts/lib/provider-readers.mjs';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';

const validate = new Ajv2020({ allErrors: true, strict: false })
  .compile(JSON.parse(readFileSync(new URL('../../../docs/schemas/provider-answer.v1.schema.json', import.meta.url), 'utf8')));

const FILES = {
  'README.md': '\uFEFF# The game\n\nThe Camera follows the craft. A camera zoom.\n',
  'AGENTS.md': 'No heading here. See godot/sim/launch_law.gd for the law.\n',
  'DECISIONS.md': '# Decisions\nThe pendulum was asked for first.\n\nThen the pendulum again, and further down nothing.\n\nThe winch and the pendulum share a barrel.\n\nA barrel.\n',
  'CHANGELOG.md': 'camera: what changed\n',
  '.hidden.md': 'camera\n',
  'docs/CHANGELOG.md': 'the sextant\n',
  'docs/run-7.md': 'nothing\n',
  'docs/run-77.md': 'nothing\n',
  'docs/wide.md': 'room ４２, floor 8０\n',
  'docs/numbers.md': 'At 300 and 230 there is no match.\n\nThe v30 build runs 30fps, 1.30 and 30.\n',
  'src/README.md': 'camera: not at the top level\n',
  'docs/design/camera.md': '---\ntitle: x\n---\n```\n# not a heading\n```\n## How the *camera* moves\n\nzoom, then the camera\nzoom again\n',
  'docs/wrapped.md': '# Wrapped\nThe launch\r\n  law holds.\n',
  'docs/apart.md': '# Apart\nThe launch\n\nlaw, launcher law\n',
  'docs/decisions.tsv': '# date\tcamera\n2026-01-01\tzoom\n',
  'docs/pattern.md': 'a+b (c) [d] --all $HOME *.md .^x|y \\n and a-b/c\n',
  'docs/letters.md': 'Ülemiste KAAMERA 🚀 õhk\n',
  'docs/archive/old.md': 'camera\n',
  'docs/evidence/one.md': 'camera\n',
  'docs/evidence/deep/two.md': 'camera\n',
  'docs/design/evidence/current.md': 'the gyroscope\n',
  'docs/node_modules/x/readme.md': 'camera\n',
  'docs/.hidden/x.md': 'camera\n',
  'docs/.draft.md': 'camera\n',
  'docs/table.md': `# Prices\n| a |\n|${'-'.repeat(80)}|\n| b |\n`,
  'docs/picture.txt': 'camera\n',
};

let root; let head;
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const ask = (args) => {
  const answer = answerRequest({ request: { call: 'documents', args }, ...providerReaders({ repoRoot: root, head }), head });
  expect(validate(answer), JSON.stringify(validate.errors)).toBe(true);
  return answer;
};
const find = (...words) => ask({ words }).value;
const paths = (...words) => find(...words).files.map(({ path }) => path);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'apg-documents-'));
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git('init', '-q', '-b', 'trunk');
  git('config', 'core.autocrlf', 'false');
  git('add', '-A', '-f');
  // A link, whose text in git is the path it leads to. Written into the index, because Windows may refuse to make one.
  const link = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: 'camera/target.md', encoding: 'utf8' }).trim();
  git('update-index', '--add', '--cacheinfo', `120000,${link},docs/link.md`);
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'documents');
  head = git('rev-parse', 'HEAD');
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

describe('which documents hold the words', () => {
  it('lists every current document in order of path, and says what was searched and what was left out', () => {
    expect(find('camera')).toMatchObject({
      commit: head, branch: 'trunk', searched: 16, matched: 3, truncated: false,
      leftOut: [{ path: 'CHANGELOG.md', documents: 1 }, { path: 'docs/archive', documents: 1 }, { path: 'docs/evidence', documents: 2 }],
    });
    expect(paths('camera')).toEqual(['README.md', 'docs/decisions.tsv', 'docs/design/camera.md']);
    expect(paths('gyroscope'), 'a folder named evidence further down is current').toEqual(['docs/design/evidence/current.md']);
  });

  it('reads every document at the top level, and names the change log there as left out', () => {
    expect(paths('pendulum')).toEqual(['DECISIONS.md']);
    expect(paths('sextant'), 'a change log further down is read').toEqual(['docs/CHANGELOG.md']);
  });

  it('takes a number as a whole and every other word also inside a longer one', () => {
    expect(find('30').files.map(({ path, counts, line }) => [path, counts, line])).toEqual([['docs/numbers.md', [4], 3]]);
    expect(find('build', '30').files[0], 'the same rule where the words stand together').toMatchObject({ counts: [1, 4], together: false });
    expect(paths('v3')).toEqual(['docs/numbers.md']);
    expect(paths('23'), 'only inside 230').toEqual([]);
    expect([paths('４'), paths('４２')], 'digits of another script').toEqual([[], ['docs/wide.md']]);
    expect(find('8').files[0], 'beside a wide digit').toBeUndefined();
    expect(paths('7'), 'the same rule in a path').toEqual(['docs/run-7.md']);
  });

  it('wants every word, in any order, without regard to case and inside longer words', () => {
    expect(paths('ZOOM', 'camera')).toEqual(['README.md', 'docs/decisions.tsv', 'docs/design/camera.md']);
    expect(paths('zoom', 'gyroscope')).toEqual([]);
    expect(paths('kaamer', 'ÕHK', '🚀')).toEqual(['docs/letters.md']);
    expect(find('nowhere-at-all')).toMatchObject({ searched: 16, matched: 0, truncated: false, files: [] });
  });

  it('finds a document by its path, alone or together with its text, and says which word stood where', () => {
    const entry = (...words) => find(...words).files.map(({ path, counts, inPath, together, line, text }) => ({ path, counts, inPath, together, line, text }));
    expect(entry('picture'), 'no document by its name').toEqual([]);
    expect(entry('decisions.tsv')).toEqual([{ path: 'docs/decisions.tsv', counts: [0], inPath: [true], together: false, line: null, text: null }]);
    expect(entry('DESIGN', 'zoom')).toMatchObject([{ path: 'docs/design/camera.md', counts: [0, 2], inPath: [true, false], together: false, line: 9, text: expect.stringContaining('zoom, then the camera') }]);
    expect(entry('camera', 'moves')).toMatchObject([{ path: 'docs/design/camera.md', counts: [2, 1], inPath: [true, false], together: true, line: 7 }]);
    expect(entry('zoom', 'gyroscope', 'docs/')).toEqual([]);
  });

  it('counts each word, in the order asked', () => {
    expect(find('zoom', 'camera').files.map(({ path, counts }) => [path, counts])).toEqual([
      ['README.md', [1, 2]], ['docs/decisions.tsv', [1, 1]], ['docs/design/camera.md', [2, 2]],
    ]);
  });

  it('knows whether the words stand together, over a wrapped line but not over an empty one', () => {
    const together = (...words) => Object.fromEntries(find(...words).files.map((file) => [file.path, file.together]));
    expect(together('launch', 'law')).toEqual({ 'AGENTS.md': true, 'docs/apart.md': false, 'docs/wrapped.md': true });
    expect(together('law', 'launch')).toEqual({ 'AGENTS.md': false, 'docs/apart.md': true, 'docs/wrapped.md': false });
    expect(together('gyroscope')).toEqual({ 'docs/design/evidence/current.md': true });
    // Judged as if "-" had not been asked. If it were part of the search in order, five of them would take minutes here.
    expect(together('-', 'prices')['docs/table.md']).toBe(true);
    expect(together('--', '---')['docs/table.md']).toBe(true);
    expect(together('-', '#')['docs/table.md'], 'only punctuation asked: the # stands above the dashes').toBe(true);
  });

  it('shows the first heading and the place where the words stand together', () => {
    const [readme, table, design] = find('camera', 'zoom').files;
    expect(readme).toMatchObject({ heading: 'The game', together: true, line: 3, text: '# The game The Camera follows the craft. A camera zoom.' });
    expect(table).toMatchObject({ path: 'docs/decisions.tsv', heading: null });
    expect(design).toMatchObject({ heading: 'How the *camera* moves', together: true, line: 9 });
    expect(find('law').files[0]).toMatchObject({ path: 'AGENTS.md', heading: null, line: 1 });
  });

  it('shows the shortest stretch with the most different words where they never stand together', () => {
    const [{ together, line, text }] = find('pendulum', 'barrel', 'winch').files;
    expect({ together, line }).toEqual({ together: false, line: 6 });
    expect(text).toContain('The winch and the pendulum share a barrel.');
    expect(find('nothing', 'pendulum').files[0].line, 'the nearer of two').toBe(4);
  });

  it('shows the most words that fit, where no excerpt can show them all', () => {
    writeFileSync(join(root, 'docs/far.md'), `alpha\n${'x '.repeat(150)}\nbeta gamma\n${'x '.repeat(150)}\nalpha beta\n${'x '.repeat(150)}\ngamma, delta and beta\n`);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'far');
    const before = head;
    head = git('rev-parse', 'HEAD');
    try {
      const [{ line, text }] = find('alpha', 'beta', 'gamma', 'delta').files;
      expect(line).toBe(7);
      expect(text).toContain('gamma, delta and beta');
    } finally { head = before; }
  });

  it.each(['a+b (c)', '[d]', '--all', '$HOME', '*.md', '.^x|y', '\\n', 'a-b/c', '../', ':(top)', '-e'])('takes %s as text, never as a pattern, an option or a path', (word) => {
    expect(paths(word)).toEqual(FILES['docs/pattern.md'].includes(word) ? ['docs/pattern.md'] : []);
  });

  it('answers from the commit, not from the working tree, and names no branch when there is none', () => {
    writeFileSync(join(root, 'docs/wrapped.md'), 'uncommittedword\n');
    git('tag', 'trunk');
    expect(find('uncommittedword').branch, 'a tag of the same name').toBe('trunk');
    git('switch', '-q', '--detach');
    try {
      expect(find('uncommittedword')).toMatchObject({ branch: null, matched: 0 });
      expect(paths('law')).toContain('docs/wrapped.md');
    } finally { git('checkout', '-q', '--', 'docs/wrapped.md'); git('switch', '-q', 'trunk'); }
  });
});

describe('limits', () => {
  it('keeps the match in an excerpt of at most 200 characters, also for the longest word', () => {
    const word = 'w'.repeat(DOCUMENTS_LIMITS.wordLength);
    writeFileSync(join(root, 'docs/long.md'), `${'🚀'.repeat(300)}needle${'x '.repeat(400)}\nstart${' '.repeat(734)}${'🚀'.repeat(9)}\n${'y'.repeat(300)}${word}${'y'.repeat(300)}\n`);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'long');
    const before = head;
    head = git('rev-parse', 'HEAD');
    try {
      const { text } = find('needle').files[0];
      expect(text).toMatch(/^….*needle.*…$/u);
      expect(text.length).toBeLessThanOrEqual(200);
      expect(text.isWellFormed()).toBe(true);
      expect(find('start ').files[0].text.isWellFormed()).toBe(true);
      const long = find(word).files[0];
      expect(long.line).toBe(3);
      expect(long.text.length).toBe(200);
      expect(long.text).toContain('w'.repeat(190));
    } finally { head = before; }
  });

  it('shows a word longer than an excerpt where such words never stand in the order asked', () => {
    const [a, b] = ['a', 'b'].map((letter) => letter.repeat(DOCUMENTS_LIMITS.wordLength));
    writeFileSync(join(root, 'docs/longer.md'), `Title\n${b}\n${a}\nEnd\n`);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'longer');
    const before = head;
    head = git('rev-parse', 'HEAD');
    try {
      for (const words of [[a, b], [a.slice(1), b.slice(1)]]) {
        const [{ line, text, together }] = find(...words).files;
        expect({ line, together }).toEqual({ line: 2, together: false });
        expect(text).toContain('b'.repeat(190));
      }
      expect(find(a, 'end').files[0]).toMatchObject({ line: 3, together: true });
      expect(find('end', a).files[0], 'the short one can be shown whole').toMatchObject({ line: 4, together: false });
    } finally { head = before; }
  });

  it('stops before an answer is too large, and says so', () => {
    const documents = 2500;
    for (let i = 0; i < documents; i++) writeFileSync(join(root, 'docs', `many-${String(i).padStart(4, '0')}.md`), `# ${'Õ'.repeat(190)}\n${'õ'.repeat(190)} plenty\n`);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'many');
    const before = head;
    head = git('rev-parse', 'HEAD');
    try {
      const answer = find('plenty');
      expect(answer).toMatchObject({ matched: documents, truncated: true });
      expect(answer.files.length).toBeGreaterThan(500);
      expect(answer.files[0].path).toBe('docs/many-0000.md');
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(DOCUMENTS_LIMITS.bytes + 1000);
    } finally { head = before; }
  }, 60_000);

  it.each([
    [undefined], [[]], [{}], [{ words: 'camera' }], [{ words: [] }], [{ words: Array(13).fill('a') }], [{ words: ['a', ''] }], [{ words: ['  '] }],
    [{ words: ['two\nlines'] }], [{ words: ['nul\0'] }], [{ words: ['a'.repeat(201)] }], [{ words: [7] }], [{ words: ['a'], path: '../x' }],
  ])('refuses %j', (args) => {
    expect(ask(args)).toMatchObject({ ok: false, value: { reasonCode: 'invalid_request' } });
  });
});
