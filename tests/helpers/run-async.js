// Async stand-ins for spawnSync and execFileSync, for tests in the parallel unit tier (#10).
//
// A synchronous child call blocks its vitest worker's event loop. A test that chains them (git clone, git commit,
// node scripts/run-suite.mjs, ...) held its worker for 18-36 s on a moderately loaded host, and on a slower host past
// the 60 s vitest allows for a worker to answer onTaskUpdate. The run then failed with "Timeout calling
// onTaskUpdate" though every test passed. Awaiting each child keeps the worker answering between calls. Same command,
// arguments, order and result shape; only the waiting changes.
import { spawn } from 'node:child_process';

/** Like spawnSync: resolves { status, signal, stdout, stderr, error } and never rejects. */
export function run(command, args = [], { input, encoding = 'utf8', timeout, ...options } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { ...options, timeout, windowsHide: true });
    } catch (error) {
      resolve({ status: null, signal: null, stdout: '', stderr: '', error });
      return;
    }
    const out = [];
    const err = [];
    let spawnError;
    child.stdout?.on('data', (chunk) => out.push(chunk));
    child.stderr?.on('data', (chunk) => err.push(chunk));
    child.once('error', (error) => { spawnError = error; });
    child.once('close', (status, signal) => {
      const text = (chunks) => (encoding === 'buffer' ? Buffer.concat(chunks) : Buffer.concat(chunks).toString(encoding));
      resolve({ status, signal, stdout: text(out), stderr: text(err), error: spawnError });
    });
    if (child.stdin) {
      child.stdin.on('error', () => { /* the child may exit before reading its input */ });
      child.stdin.end(input ?? undefined);
    }
  });
}

/** Like execFileSync: resolves stdout, and rejects with the exit status and stderr when the command fails. */
export async function exec(command, args = [], options = {}) {
  const result = await run(command, args, options);
  if (result.error || result.status !== 0) {
    const error = new Error(`Command failed: ${command} ${args.join(' ')}\n${result.stderr}`);
    Object.assign(error, result);
    throw error;
  }
  return result.stdout;
}
