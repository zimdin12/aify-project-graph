import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveAnchor, STAMP_VERSIONS } from '../../../scripts/lib/anchor-resolver.mjs';
import { answerRequest } from '../../../scripts/lib/provider-requests.mjs';
import { makeInstruments } from '../../../scripts/lib/provider-runtime.mjs';

const fixtures = [
  ['ts', 'const CONFIG: number = 311;\nexport function keeper(): number { return CONFIG; }', 'export function removed(): number { return 1; }'],
  ['js', 'const CONFIG = 311;\nexport function keeper() { return CONFIG; }', 'export function removed() { return 1; }'],
  ['py', 'CONFIG = 311\n\ndef keeper():\n    return CONFIG', 'def removed():\n    return 1'],
  ['cpp', 'constexpr int CONFIG = 311;\nint keeper() { return CONFIG; }', 'int removed() { return 1; }'],
];
const refusal = 'symbol_name_unverified';
const head = 'c'.repeat(40);

function withFile(extension, body, check, stem = 'mixed') {
  const repoRoot = mkdtempSync(join(tmpdir(), 'apg-symbol-spelling-'));
  const path = `${stem}.${extension}`;
  const write = (text) => writeFileSync(join(repoRoot, path), `${text}\n`);
  const deps = makeInstruments(repoRoot);
  const anchor = (name) => ({ path, name, kind: 'symbol' });
  const resolveItem = (item) => resolveAnchor({ repoRoot, item, deps });
  const observe = (name, stamp = null) => resolveItem({ watchId: 'w', anchor: anchor(name), stamp });
  const request = (call, ...names) => answerRequest({ request: { call, args: { anchors: names.map(anchor) } }, resolveItem, head });
  try {
    write(body);
    check({ write, observe, request, anchor });
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

it.each(fixtures)('%s: refuses a present constant despite extracting a function', (extension, body) => {
  withFile(extension, body, ({ observe }) => {
    expect(observe('keeper').row.stamp?.stampVersion).toBe(STAMP_VERSIONS.symbol);
    expect(observe('CONFIG')).toMatchObject({ kind: 'unwatched', row: { reasonCode: refusal } });
  });
});

it.each(fixtures)('%s: a removed function still reports gone with a surviving peer', (extension, body, removed) => {
  withFile(extension, `${body}\n\n${removed}`, ({ observe, write }) => {
    const baseline = observe('removed');
    expect(baseline.row.stamp?.stampVersion).toBe(STAMP_VERSIONS.symbol);
    write(body.replaceAll('keeper', 'removedOther'));
    expect(observe('removedOther').row.stamp?.stampVersion).toBe(STAMP_VERSIONS.symbol);
    expect(observe('removed', baseline.row.stamp).row.status).toBe('gone');
    expect(observe('removed').row.status).toBe('gone');
  });
});

it.each([
  ['ts', 'mixed', 'class Foo { keeper() {} removed() {} }', 'class Foo { keeper() {} }'],
  ['py', 'mixed', 'class Foo:\n    def keeper(self): pass\n    def removed(self): pass', 'class Foo:\n    def keeper(self): pass'],
  ['cpp', 'mixed', 'namespace Foo { void keeper() {} void removed() {} }', 'namespace Foo { void keeper() {} }'],
  ['ts', 'mixed..part', 'class Foo { keeper() {} removed() {} }', 'class Foo { keeper() {} }'],
])('%s %s: a clean deletion still reports gone by qualified name', (extension, stem, before, after) => {
  withFile(extension, before, ({ observe, write }) => {
    const name = `${stem}.Foo.removed`;
    const baseline = observe(name);
    expect(baseline.row.stamp?.stampVersion).toBe(STAMP_VERSIONS.symbol);
    write(after);
    expect(observe(`${stem}.Foo.keeper`).row.stamp?.stampVersion).toBe(STAMP_VERSIONS.symbol);
    expect(observe(name, baseline.row.stamp).row.status).toBe('gone');
  }, stem);
});

it('uses the qualified name leaf as a veto and carries it through resolve and stamp', () => {
  withFile('js', fixtures[1][1], ({ request, anchor }) => {
    const name = 'mixed.CONFIG';
    expect(request('resolve', name, 'absent').value.results).toEqual([
      { anchor: anchor(name), status: 'unwatched', reasonCode: refusal },
      { anchor: anchor('absent'), status: 'gone' },
    ]);
    expect(request('stamp', name, 'absent').value.stamps.map(({ refused }) => refused)).toEqual([refusal, 'gone']);
  });
});

it.each([
  ['comment', 'js', '// removed\nfunction keeper() {}', 'removed'],
  ['reference', 'js', 'function keeper() { removed(); }', 'removed'],
  ['escaped identifier', 'js', 'const C\\u004fNFIG = 311;\nfunction keeper() {}', 'CONFIG'],
  ['normalized identifier', 'py', 'ＣＯＮＦＩＧ = 311\ndef keeper():\n    pass', 'CONFIG'],
  ['missing name', 'js', 'function keeper() {}', ''],
  ['unsupported spelling', 'js', 'function keeper() {}', 'operator<<'],
])('%s is not enough to assert deletion', (_case, extension, body, name) => {
  withFile(extension, body, ({ observe }) => {
    expect(observe('keeper').row.stamp?.stampVersion).toBe(STAMP_VERSIONS.symbol);
    expect(observe(name)).toMatchObject({ kind: 'unwatched', row: { reasonCode: refusal } });
  });
});
