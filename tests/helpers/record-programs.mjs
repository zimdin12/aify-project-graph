// Loaded with `node --import` before a script: writes one JSON line per program that script starts to APG_PROGRAMS_FILE.
import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const start = cp[name];
  cp[name] = function recorded(program, ...rest) {
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    const { windowsHide, detached } = rest.find((value) => value && typeof value === 'object' && !Array.isArray(value)) ?? {};
    appendFileSync(process.env.APG_PROGRAMS_FILE, `${JSON.stringify({ program, args, windowsHide: windowsHide === true, detached: detached === true })}\n`);
    return start.call(this, program, ...rest);
  };
}
// Named imports see the wrappers only after this.
syncBuiltinESMExports();
