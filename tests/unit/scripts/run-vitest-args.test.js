// `npm test -- <args>` must mean what vitest's own CLI means by the same arguments.
//
// scripts/run-vitest.mjs handed every argument to vitest as a file filter, so `npm test -- --project unit` did not
// select the unit project: it ran the files whose path contains "unit" in both tiers (550 at 956b0d12, against the
// unit project's 563). The run passed and looked like the tier.
//
// Which files an argument list selects is asked of vitest itself, in a child process: creating a vitest instance
// evaluates vitest.config.js, which rewrites the environment this worker's own setup depends on.
import { describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from '../../helpers/run-async.js';
import { vitestRequest } from '../../../scripts/run-vitest.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const RUNNER = pathToFileURL(fileURLToPath(new URL('../../../scripts/run-vitest.mjs', import.meta.url))).href;
const PROBE = `
import { createVitest } from 'vitest/node';
import { relative } from 'node:path';
const { vitestRequest } = await import(process.argv[1]);
const { filters, options } = vitestRequest(JSON.parse(process.argv[2]));
const vitest = await createVitest('test', { ...options, run: true, watch: false });
try {
  const specs = await vitest.globTestSpecifications(filters);
  console.log(JSON.stringify(specs.map((s) => ({ file: relative(process.cwd(), s.moduleId).split('\\\\').join('/'), project: s.project.name }))));
} finally { await vitest.close(); }
`;

async function selected(argv) {
  const out = await run(process.execPath, ['--input-type=module', '-e', PROBE, RUNNER, JSON.stringify(argv)],
    { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
  expect(out.status, out.stderr).toBe(0);
  return JSON.parse(out.stdout.trim().split('\n').at(-1));
}

describe('npm test -- <args> passes options to vitest as options', () => {
  it('★★★ --project unit selects exactly the unit project, not files whose path says "unit"', async () => {
    const all = await selected([]);
    const unit = await selected(['--project', 'unit']);
    const expected = all.filter((s) => s.project === 'unit').map((s) => s.file).sort();
    expect(expected.length, 'the full selection must contain a unit project').toBeGreaterThan(0);
    expect(all.some((s) => s.project !== 'unit'), 'and another tier, or the comparison proves nothing').toBe(true);
    expect(unit.map((s) => s.file).sort()).toEqual(expected);
    expect(new Set(unit.map((s) => s.project))).toEqual(new Set(['unit']));
  }, 180_000);

  it('★★ a path argument is still a file filter', async () => {
    const file = 'tests/unit/scripts/run-vitest-args.test.js';
    expect((await selected([file])).map((s) => s.file)).toEqual([file]);
  }, 120_000);

  it('★★ --watch selects watch mode and leaves the filters alone', () => {
    const request = vitestRequest(['tests/unit/a.test.js', '--watch']);
    expect(request.mode).toBe('watch');
    expect(request.filters).toEqual(['tests/unit/a.test.js']);
    expect(vitestRequest(['tests/unit/a.test.js']).mode).toBe('test');
  });
});
