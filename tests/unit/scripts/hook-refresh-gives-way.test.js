// A refresh that a git hook started runs below normal priority; one that somebody waits for does not.
import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { constants, getPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const reindex = fileURLToPath(new URL('../../../scripts/reindex.mjs', import.meta.url));

/** Every priority the process was seen at while it refreshed a folder that holds only a graph. */
async function prioritiesOf(...trigger) {
  const root = mkdtempSync(join(tmpdir(), 'apg-priority-'));
  mkdirSync(join(root, '.aify-graph'));
  writeFileSync(join(root, '.aify-graph', 'graph.sqlite'), '');
  const seen = new Set();
  try {
    const child = spawn(process.execPath, [reindex, root, ...trigger], { stdio: 'ignore', windowsHide: true });
    const ended = new Promise((done) => { child.once('exit', done); });
    let running = true;
    ended.then(() => { running = false; });
    while (running) {
      try { seen.add(getPriority(child.pid)); } catch { /* it ended between the check and the question */ }
      await new Promise((next) => { setTimeout(next, 5); });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
  return seen;
}

const BELOW = constants.priority.PRIORITY_BELOW_NORMAL;
it('a git hook\'s refresh gives way to other work', async () => { expect(await prioritiesOf('post-commit')).toContain(BELOW); });
it('a refresh by hand does not', async () => { expect(await prioritiesOf()).not.toContain(BELOW); });
