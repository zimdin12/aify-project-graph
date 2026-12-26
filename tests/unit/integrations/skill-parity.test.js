// We ship the SAME skills to four runtimes (claude-code / codex / cursor /
// hermes) as four physical copies. Nothing verified they stayed in sync, and
// they didn't: the 2026-07-11 polish pass found `''` quote-escape corruption
// baked into rendered prose in 3 of the 4 trees, plus CRLF line endings in 6
// files that made every drift check report whole-file differences on identical
// content (hiding the real drift underneath).
//
// These are cheap structural guards so a hand-edit to one tree can't silently
// ship three stale copies. Frontmatter is allowed to differ per runtime
// (quoting style, runtime-specific fields); the BODY is the contract.
//
// ⛔ 2026-08-26 — AND THAT EXEMPTION HID THE ONE FIELD THAT DECIDES ADOPTION.
//
// `description` lives in the frontmatter, and an agent reads it to decide whether to invoke the
// skill AT ALL. Exempting it meant every description improvement stranded in the canonical tree
// while `sync-skills.mjs --check` reported "skills in sync" and exited 0. Measured: 3 of 16 skills
// carried a materially better description in claude-code than in codex/cursor/hermes —
// two of them had been rewritten to name their failure mode, and the
// other three trees still shipped the older generic text.
//
// ⇒ THE BODY IS NOT THE ONLY CONTRACT. The description is the reach surface, so it is asserted
// here too. Genuinely runtime-specific frontmatter stays exempt — measured across all four trees,
// the only keys in use are `name` and `description`.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const INTEGRATIONS = join(REPO_ROOT, 'integrations');
const RUNTIMES = ['claude-code', 'codex', 'cursor', 'hermes'];
// claude-code is the source of truth — it is the tree we author in.
const CANONICAL = 'claude-code';

function readNormalized(path) {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

// Strip YAML frontmatter; the body is what must match across runtimes.
function bodyOf(text) {
  const m = /^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(text);
  return (m ? m[1] : text).trim();
}

function skillNames() {
  return readdirSync(join(INTEGRATIONS, CANONICAL, 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
}

function allShippedMarkdown() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.md')) out.push(p);
    }
  };
  walk(INTEGRATIONS);
  return out;
}

describe('shipped integration skills', () => {
  it('every runtime ships the same set of skills', () => {
    const canonical = skillNames().sort();
    for (const rt of RUNTIMES) {
      const names = readdirSync(join(INTEGRATIONS, rt, 'skills'), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      expect(names, `runtime ${rt} skill set`).toEqual(canonical);
    }
  });

  it('skill BODIES are identical across runtimes (frontmatter may differ)', () => {
    for (const name of skillNames()) {
      const canonicalBody = bodyOf(readNormalized(join(INTEGRATIONS, CANONICAL, 'skills', name, 'SKILL.md')));
      for (const rt of RUNTIMES) {
        if (rt === CANONICAL) continue;
        const file = join(INTEGRATIONS, rt, 'skills', name, 'SKILL.md');
        expect(existsSync(file), `${rt}/${name} exists`).toBe(true);
        expect(bodyOf(readNormalized(file)), `${rt}/skills/${name}/SKILL.md body vs ${CANONICAL}`)
          .toBe(canonicalBody);
      }
    }
  });

  it('the main skill BODY is identical across runtimes', () => {
    const canonicalBody = bodyOf(readNormalized(join(INTEGRATIONS, CANONICAL, 'skill', 'SKILL.md')));
    for (const rt of RUNTIMES) {
      if (rt === CANONICAL) continue;
      expect(bodyOf(readNormalized(join(INTEGRATIONS, rt, 'skill', 'SKILL.md'))), `${rt} main skill body`)
        .toBe(canonicalBody);
    }
  });

  // SKILL.md points into references/, so a stale reference is a stale skill.
  it('every other shipped file is byte-identical across runtimes', () => {
    const others = allShippedMarkdown().map((p) => p.slice(INTEGRATIONS.length + 1).replace(/\\/g, '/'))
      .filter((r) => r.startsWith(`${CANONICAL}/`) && !r.endsWith('/SKILL.md')).map((r) => r.slice(CANONICAL.length + 1));
    expect(others).toContain('skill/references/build.md');
    const drifted = others.flatMap((rel) => RUNTIMES.filter((rt) => {
      const file = join(INTEGRATIONS, rt, rel);
      return !existsSync(file) || readFileSync(file, 'utf8') !== readFileSync(join(INTEGRATIONS, CANONICAL, rel), 'utf8');
    }).map((rt) => `${rt}/${rel}`));
    expect(drifted, 'run: node scripts/sync-skills.mjs').toEqual([]);
  });

  // The Agent Skills standard recommends fewer than 5,000 tokens for SKILL.md, and after a compaction Claude Code keeps
  // only the start of a skill (19,900 characters of a 35,000 character one, read from a real session on 2026-12-27).
  // There is no tokenizer here, so the limit is in characters: these texts measured 2.63 to 3.0 characters per token
  // with a Claude model, so 13,000 characters stay under 5,000 tokens. What does not fit goes into references/.
  it('every SKILL.md stays under the size that survives a compaction', () => {
    const skills = allShippedMarkdown().filter((f) => /[\\/]SKILL\.md$/u.test(f));
    expect(skills.length).toBe(RUNTIMES.length * (skillNames().length + 1));
    const tooLong = skills.map((f) => [f.slice(INTEGRATIONS.length + 1), readFileSync(f, 'utf8').length])
      .filter(([, characters]) => characters > 13_000);
    expect(tooLong, 'move what only some cases need into references/').toEqual([]);
  });

  // Text moved into references/ is lost to an agent when no file of the skill says when to read it.
  it('every reference file is named by its skill, and every named one exists', () => {
    const root = join(INTEGRATIONS, CANONICAL);
    const files = allShippedMarkdown().filter((p) => p.startsWith(join(root, 'skill')))
      .map((p) => p.slice(root.length + 1).replace(/\\/g, '/'));
    const homeOf = (rel) => (rel.startsWith('skill/') ? 'skill' : rel.split('/').slice(0, 2).join('/'));
    const pointers = (rel) => [...readFileSync(join(root, rel), 'utf8').matchAll(/references\/[\w/-]+\.md/gu)].map((m) => m[0]);
    const references = files.filter((rel) => rel.includes('/references/'));
    // A file directly in references/ needs its pointer in SKILL.md; one in a folder below it may be named by a reference.
    const nested = (rel) => rel.split('/references/')[1].includes('/');
    expect(references).toContain('skills/cpp-inner-loop/references/collect.md');
    const unnamed = references.filter((rel) => !files.some((other) => other !== rel && homeOf(other) === homeOf(rel) && (nested(rel) || other.endsWith('/SKILL.md'))
      && pointers(other).includes(rel.slice(homeOf(rel).length + 1))));
    expect(unnamed, 'reference files their SKILL.md does not name').toEqual([]);
    // A workflow skill may also point into the core skill, which ships beside it.
    const dangling = files.flatMap((rel) => pointers(rel).filter((p) => !references.includes(`${homeOf(rel)}/${p}`)
      && !references.includes(`skill/${p}`)).map((p) => `${rel}: ${p}`));
    expect(dangling).toEqual([]);
  });

  // The actual 2026-07-11 defect: a quoting escape leaked into rendered prose,
  // so agents read `it''s` / `can''t` in three of the four trees.
  it('no doubled-apostrophe quote-escape corruption leaks into shipped prose', () => {
    const offenders = allShippedMarkdown()
      .filter((f) => readFileSync(f, 'utf8').includes("''"))
      .map((f) => f.replace(REPO_ROOT, ''));
    expect(offenders, 'files containing "\'\'"').toEqual([]);
  });

  // CRLF made drift checks report false whole-file differences, and these trees
  // get copied verbatim into Linux/WSL runtimes.
  it('shipped markdown uses LF line endings', () => {
    const offenders = allShippedMarkdown()
      .filter((f) => readFileSync(f, 'utf8').includes('\r\n'))
      .map((f) => f.replace(REPO_ROOT, ''));
    expect(offenders, 'files containing CRLF').toEqual([]);
  });

  // The checks above compare `skills/<name>/SKILL.md` across trees, so they
  // only see files that exist in the canonical tree. A file present ONLY in a
  // downstream tree was invisible to all of them: `skill/references/SKILL-full.md`
  // sat in codex/cursor/hermes for months — a full stale copy of the
  // session-start skill, outside `skills/` so the set check missed it, and
  // unreferenced so nothing forced it to be updated. It still carried verb
  // counts that had since changed. Anything sync does not own must not exist.
  it('no runtime ships a markdown file the canonical tree lacks', () => {
    const rel = (p) => p.slice(INTEGRATIONS.length + 1).replace(/\\/g, '/');
    const orphans = [];
    for (const path of allShippedMarkdown()) {
      const r = rel(path);
      const slash = r.indexOf('/');
      const rt = r.slice(0, slash);
      if (rt === CANONICAL || !RUNTIMES.includes(rt)) continue;
      const counterpart = join(INTEGRATIONS, CANONICAL, r.slice(slash + 1));
      if (!existsSync(counterpart)) orphans.push(r);
    }
    expect(orphans, 'files in a runtime tree with no canonical counterpart').toEqual([]);
  });

  it('every skill has non-empty name + description frontmatter', () => {
    for (const rt of RUNTIMES) {
      for (const name of skillNames()) {
        const text = readNormalized(join(INTEGRATIONS, rt, 'skills', name, 'SKILL.md'));
        const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
        expect(fm, `${rt}/${name} has frontmatter`).not.toBeNull();
        expect(fm[1], `${rt}/${name} frontmatter name`).toMatch(/^name:\s*\S+/m);
        expect(fm[1], `${rt}/${name} frontmatter description`).toMatch(/^description:\s*\S+/m);
      }
    }
  });
});

// ⛔ THE REACH SURFACE. See the header: exempting `description` let improvements strand in the
// canonical tree for as long as nobody diffed by hand.
describe('the description is synced too, not just the body', () => {
  // Every shipped doc: the top-level skill plus one per skills/<name>/.
  const shippedDocs = () => ['skill/SKILL.md', ...skillNames().map((n) => `skills/${n}/SKILL.md`)];

  const descriptionOf = (text) => {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    if (!m) return null;
    const line = m[1].split('\n').find((l) => /^description:/.test(l));
    if (!line) return null;
    // Compare the VALUE, not the line: quoting style is a legitimate per-runtime difference and
    // asserting on it would fail for a reason that does not affect a single agent.
    return line.replace(/^description:\s*/, '').replace(/^["']|["']$/g, '').trim();
  };

  it('⭐ POSITIVE CONTROL: every shipped doc HAS a single-line description', () => {
    // Without this the comparison below is satisfied by null === null on every pair.
    let found = 0;
    for (const runtime of RUNTIMES) {
      for (const rel of shippedDocs()) {
        const path = join(INTEGRATIONS, runtime, rel);
        if (!existsSync(path)) continue;
        const d = descriptionOf(readNormalized(path));
        expect(d, `${runtime}/${rel} has no usable description`).toBeTruthy();
        found += 1;
      }
    }
    expect(shippedDocs().length, 'the core skill and at least one other').toBeGreaterThan(1);
    expect(found, 'a runtime is missing a doc').toBe(RUNTIMES.length * shippedDocs().length);
  });

  it('⛔ every runtime ships the SAME description as the canonical tree', () => {
    const drifted = [];
    for (const rel of shippedDocs()) {
      const canon = descriptionOf(readNormalized(join(INTEGRATIONS, CANONICAL, rel)));
      for (const runtime of RUNTIMES) {
        if (runtime === CANONICAL) continue;
        const path = join(INTEGRATIONS, runtime, rel);
        if (!existsSync(path)) continue;
        if (descriptionOf(readNormalized(path)) !== canon) drifted.push(`${runtime}/${rel}`);
      }
    }
    expect(drifted, 'an agent decides whether to invoke a skill from its description, so a stale '
      + 'one is a stale feature. Run: node scripts/sync-skills.mjs').toEqual([]);
  });

  it('⛔ QUOTING STYLE IS STILL ALLOWED TO DIFFER — the value is the contract', () => {
    // Guards the fix from over-reaching. Asserting on the raw LINE would fail on quoting, which no
    // agent can observe, and would make this test noisy for a difference that is not a difference.
    const quoted = 'description: "a b c"';
    const bare = 'description: a b c';
    const value = (l) => l.replace(/^description:\s*/, '').replace(/^["']|["']$/g, '').trim();
    expect(value(quoted)).toBe(value(bare));
  });
});
