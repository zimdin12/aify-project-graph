// #22 (b) changes Rust extraction and bumps EXTRACTOR_VERSION, which rebuilds every graph once. The bump is justified
// only for what changed meaning, so the C++ and PHP matrix fixtures must mint byte-identical node ids before and after.
//
// The baseline (tests/fixtures/ingest/non-rust-node-ids.json) was captured with tests/helpers/fixture-node-ids.js at
// 3ab0c67f, before any Rust change. If a later change alters these ids on purpose, regenerate it with the same helper
// and say so in that change and in the file's `changes` list: the diff of this file is then the list of ids it changed.
// #25 did: two C++ constructor declarations became nodes, added ids only.
import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureNodeIds } from '../../helpers/fixture-node-ids.js';

const FIXTURES = join(process.cwd(), 'tests', 'fixtures', 'ingest');
const baseline = JSON.parse(readFileSync(join(FIXTURES, 'non-rust-node-ids.json'), 'utf8'));

const scratch = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('C++ and PHP node ids change only where a change says so', () => {
  for (const fixture of ['matrix-cpp', 'matrix-php']) {
    it(`★★★ ${fixture}: every node id matches the baseline captured before the change`, () => {
      expect(baseline.fixtures[fixture].length, 'the baseline holds nodes').toBeGreaterThan(0);
      expect(fixtureNodeIds(join(FIXTURES, fixture))).toEqual(baseline.fixtures[fixture]);
    });
  }

  it('★★ CONTROL: one changed byte in a fixture file changes its ids, so the comparison can fail', () => {
    const copy = join(mkdtempSync(join(tmpdir(), 'apg-node-ids-')), 'matrix-cpp');
    scratch.push(join(copy, '..'));
    cpSync(join(FIXTURES, 'matrix-cpp'), copy, { recursive: true });
    const before = readFileSync(join(copy, 'src', 'shape.h'), 'utf8');
    rmSync(join(copy, 'src', 'shape.h'));
    appendFileSync(join(copy, 'src', 'shape.h'), ` ${before}`);
    expect(fixtureNodeIds(copy)).not.toEqual(baseline.fixtures['matrix-cpp']);
  });
});
