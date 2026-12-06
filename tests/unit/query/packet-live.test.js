// PHASE 0 SLICE 3 — THE ONE PACKET PATH THAT LEAVES THE STATIC SNAPSHOT.
//
// the reviewer's ruling for this slice: "Move withTimeout + enrichLive into packet-live.js;
// inject/import graphConsequences there without importing packet.js. Pin timeout/error/enriched
// output and timer cleanup."
//
// ⛔ AND THE REFACTOR GUARD CANNOT COVER `enrichLive`, which is why this file exists rather than
// another guard route. Every corpus cell calls graphPacket without `live: true`, and that flag
// defaults false — so the byte-comparison corpus cannot reach the function at all. That is the
// same shape as the reviewer's BLOCKER 1 against slice 1 and as the two unreached declarations in slice 2:
// a moved declaration can be live, imported, and covered by a passing corpus while never running.
//
// A live route is not the fix. It would put `LIVE: enriched (147ms)` into the corpus, and dev was
// explicit that elapsed_ms must not be scrubbed generically because "a regex scrub is another way
// to erase a real drift". So the honest split is: the guard covers what it can reach, this file
// covers what it cannot, and the slice reports BOTH numbers rather than one that implies the
// corpus reaches something it does not.
import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { LIVE_BUDGET_MS, DEFAULT_LIVE_BUDGET_MS, withTimeout, enrichLive } from '../../../mcp/stdio/query/verbs/packet-live.js';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';

describe('withTimeout', () => {
  it('★★★ returns the value when the promise wins', async () => {
    await expect(withTimeout(Promise.resolve({ ok: 1 }), 1000)).resolves.toEqual({ ok: 1 });
  });

  it('★★★ resolves to the timeout sentinel when the budget wins', async () => {
    // The sentinel is load-bearing: callers branch on `raw.__timeout` to distinguish "the verb
    // took too long" from "the verb answered nothing". Those are different facts about the graph
    // and collapsing them is the absence-claim defect this project keeps closing.
    const never = new Promise(() => {});
    await expect(withTimeout(never, 5)).resolves.toEqual({ __timeout: true });
  });

  it('★★★ CLEARS THE TIMER on the winning path — the reviewer asked for this by name', async () => {
    // ⚠ A leaked timer keeps the event loop alive. In an MCP server that means a process that
    // will not exit, and the symptom appears far from here — a hung shutdown, blamed on whatever
    // was running last. `clearTimeout` in a `finally` is what makes it unobservable, so the only
    // way to check it is to count the calls.
    const spy = vi.spyOn(globalThis, 'clearTimeout');
    const before = spy.mock.calls.length;
    await withTimeout(Promise.resolve('fast'), 10_000);
    expect(spy.mock.calls.length, 'the pending timer must be cleared, not left to fire')
      .toBeGreaterThan(before);
    spy.mockRestore();
  });

  it('★★★ clears the timer on the TIMEOUT path too', async () => {
    // The path where it is easiest to forget, because the timer has already fired once.
    const spy = vi.spyOn(globalThis, 'clearTimeout');
    const before = spy.mock.calls.length;
    await withTimeout(new Promise(() => {}), 5);
    expect(spy.mock.calls.length).toBeGreaterThan(before);
    spy.mockRestore();
  });

  it('★★★ a REJECTING promise still clears the timer', async () => {
    // ⚠ NEGATIVE-PATH CONTROL. `withTimeout` does not catch, so the rejection propagates — and
    // the `finally` is the only thing standing between a thrown live verb and a leaked timer.
    const spy = vi.spyOn(globalThis, 'clearTimeout');
    const before = spy.mock.calls.length;
    await expect(withTimeout(Promise.reject(new Error('boom')), 10_000)).rejects.toThrow('boom');
    expect(spy.mock.calls.length, 'a throw must not leak the timer').toBeGreaterThan(before);
    spy.mockRestore();
  });
});

describe('enrichLive', () => {
  let repo;
  const cleanup = async () => {
    if (repo) { try { await rm(repo, { recursive: true, force: true }); } catch { /* win lock */ } }
    repo = undefined;
  };

  it('★★★ a live verb that THROWS is "unavailable", not silence', async () => {
    // The three statuses are the whole contract. An agent reading LIVE must be able to tell
    // "the graph says nothing" from "we could not ask" — which is the same distinction the
    // receipt work draws between an empty list and an unasked source.
    repo = await mkdtemp(join(tmpdir(), 'apg-live-'));
    const out = await enrichLive({
      repoRoot: repo, target: 'nothing', kind: 'symbol', value: 'nothing', opts: {},
    });
    expect(['unavailable', 'timeout'], 'a repo with no graph cannot enrich').toContain(out.status);
    expect(out.detail, 'and it must say why, not just fail').toBeTruthy();
    expect(typeof out.elapsed_ms, 'the cost is reported even on the failing path').toBe('number');
    await cleanup();
  }, 30_000);

  it('★★★ a symbol that maps to a feature ENRICHES, and co_consumer_files arrives as a list', async () => {
    // ⛔ THE CRASH THIS PINS: graph_consequences returns co_consumer_files as
    // {items,total,truncated,limit}, and enrichLive called `.slice` on it. graph_packet live=true on
    // any symbol mapped to a feature threw a TypeError instead of returning a packet (reproduced
    // on this repo's own feature map, 2026-09-19). The only earlier test used a repo with no graph,
    // so the parse path was never reached.
    repo = await mappedRepo();
    // ⛔ A GENEROUS BUDGET, PASSED FOR THIS CALL. This test is about the SHAPE of what arrives, not
    // how fast. Under the harness budget (8000ms) it timed out once in a full run that took 2060s
    // (release commit 772f86d2, which changed only CHANGELOG.md and package.json): a load-dependent
    // verdict on a content property. The budget itself is pinned by the 1ms test below.
    const out = await enrichLive({ repoRoot: repo, target: 'shared', kind: 'symbol', value: 'shared', opts: {}, budgetMs: 55_000 });
    expect(out.status, `enrichment must not fail: ${out.detail ?? ''}`).toBe('enriched');
    expect(Array.isArray(out.co_consumer_files), 'the packet renders a LIST').toBe(true);
    await cleanup();
  }, 60_000);

  it('★★★ a per-call budget is HONOURED, and the timeout names the budget it exceeded', async () => {
    // Replaces a test that grepped this module's source for the message template. That proved the
    // text existed, not that it was produced, and it could not see whether a per-call budget reached
    // the race. 1ms cannot hold a graph_consequences lookup, so the timeout branch must fire, and
    // its message must name 1ms rather than the module-wide budget.
    repo = await mappedRepo();
    const out = await enrichLive({ repoRoot: repo, target: 'shared', kind: 'symbol', value: 'shared', opts: {}, budgetMs: 1 });
    expect(out.status, '1ms cannot be met: anything but timeout means the per-call budget was ignored').toBe('timeout');
    expect(out.detail).toBe('live enrichment exceeded 1ms');
    await cleanup();
  }, 60_000);

  /** A committed repo whose feature map anchors `shared`, so a lookup reaches the parse path. */
  async function mappedRepo() {
    const dir = await mkdtemp(join(tmpdir(), 'apg-live-enrich-'));
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, '.aify-graph'), { recursive: true });
    await writeFile(join(dir, 'src', 'a.js'), 'export function shared() { return 1; }\n');
    await writeFile(join(dir, 'src', 'b.js'), "import { shared } from './a.js';\nexport function user() { return shared(); }\n");
    await writeFile(join(dir, '.aify-graph', 'functionality.json'), JSON.stringify({ version: '0.2', features: [
      { id: 'core', anchors: { symbols: ['shared'], files: ['src/a.js'] } },
      { id: 'consumer', anchors: { symbols: ['user'], files: ['src/b.js', 'src/a.js'] } },
    ] }));
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    git('add', 'src');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
    // Indexed explicitly: enrichLive no longer bootstraps an index on a repository with no graph (#24).
    await ensureFresh({ repoRoot: dir });
    return dir;
  }

  it('★★★ the budget is a NAMED constant, not a literal buried in a branch', async () => {
    // ⚠ It is referenced by both this island and the facade's budgeted symbol lookup. A second
    // literal would be a second source of truth for the same budget, and the two would drift —
    // which is why the constant crosses the module boundary rather than being duplicated.
    // ⚠ THE PIN MOVED TO THE DEFAULT, AND THE INTENT IS UNCHANGED. The budget is now resolved from
    // APG_LIVE_BUDGET_MS so the SUITE'S verdict cannot depend on machine load (measured: one
    // unchanged tree ran 680s/2120s/2693s with 0/2/10 failures, all budget-shaped). The harness
    // raises it, so LIVE_BUDGET_MS here is the harness value, not the product's.
    //
    // What this test exists to protect is "ONE named source of truth, not a literal buried in a
    // branch" — so it pins the shipped DEFAULT, which is what the product uses and what a second
    // literal would drift from. `live-budget-is-configurable.test.js` proves the env is actually
    // read, in a child process, because an in-process assertion cannot tell a read env from an
    // ignored one.
    expect(DEFAULT_LIVE_BUDGET_MS, 'the product default must not drift').toBe(2000);
    expect(LIVE_BUDGET_MS, 'the effective budget stays a positive number').toBeGreaterThan(0);
  });
});
