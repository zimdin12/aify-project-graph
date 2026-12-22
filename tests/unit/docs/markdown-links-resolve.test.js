// Every relative link in a tracked markdown file points at a tracked file, and at a heading that exists in it.
//
// On 2026-12-22 the README had seven dead links: six to reports that were never committed, because their folder is
// gitignored, so they worked only on the machine that wrote them. That is why this asks git, not the disk.
// docs/evidence is left out: its README says that what it names may live in an older commit.
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const tracked = execFileSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
const known = new Set(tracked);
for (const file of tracked) for (let folder = posix.dirname(file); folder !== '.'; folder = posix.dirname(folder)) known.add(folder);

/** GitHub's anchor for a heading. */
const anchorOf = (heading) => heading.trim().toLowerCase().replace(/[`*]/gu, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/gu, '-');
const headingsOf = (text) => new Set([...text.matchAll(/^#+\s+(.*)$/gmu)].map((match) => anchorOf(match[1])));
const withoutCode = (text) => text.replace(/```[\s\S]*?```/gu, '').replace(/`[^`\n]*`/gu, '');
const read = (file) => readFileSync(`${REPO}/${file}`, 'utf8');

function brokenLinks(file, text) {
  return [...withoutCode(text).matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)].map((match) => match[1]).filter((link) => {
    if (/^[a-z]+:/iu.test(link)) return false;
    const [path, anchor] = link.split('#');
    const target = path === '' ? file : posix.join(posix.dirname(file), decodeURIComponent(path)).replace(/\/$/u, '');
    if (path !== '' && target !== '.' && !known.has(target)) return true;
    return Boolean(anchor) && target.endsWith('.md') && !headingsOf(target === file ? text : read(target)).has(anchor.toLowerCase());
  });
}

it('CONTROL: a missing file and a missing heading are found, and good links are not', () => {
  const text = '# One thing\n[a](docs/nope.md) [b](README.md) [c](#one-thing) [d](#two) [e](https://x.example/y) `[f](no.md)` [g](docs)\n';
  expect(brokenLinks('sample.md', text)).toEqual(['docs/nope.md', '#two']);
});

it('★★★ no tracked document has a broken relative link', () => {
  const documents = tracked.filter((file) => file.endsWith('.md') && !file.startsWith('docs/evidence/'));
  expect(documents.length).toBeGreaterThan(20);
  expect(documents.flatMap((file) => brokenLinks(file, read(file)).map((link) => `${file}: ${link}`))).toEqual([]);
});
