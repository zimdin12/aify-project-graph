// Setup for every test file in both tiers (vitest.config.js): turn the worker's event loop once before each test (#10).
//
// vitest runs a file's synchronous tests back to back without returning to the event loop, so a file of many
// synchronous tests holds its worker for the sum of them. unresolved-refs-parity held one for 12.4 s alone and 20 s
// in a full run. A worker that does not answer vitest's onTaskUpdate call within 60 s fails the whole run with
// "Timeout calling onTaskUpdate", though every test passed. One turn per test bounds a stall by the slowest single
// test instead of the whole file.
//
// setImmediate is captured when this file loads, before any test can install fake timers, so a faked setImmediate
// cannot stop the turn.
import { beforeEach } from 'vitest';

const turn = globalThis.setImmediate;
beforeEach(() => new Promise((resolve) => { turn(resolve); }));
