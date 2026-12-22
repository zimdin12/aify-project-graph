import { treeSitterExtensions } from '../../language-registry.js';
import typescript from './typescript.js';

// Svelte and Astro components: the script parts, read as TypeScript, which every script in one also is. The markup is
// not read, so a call made only there, such as `onclick={() => save()}`, is not seen.

// An HTML comment, or a script with its attributes and its text. Whichever starts first wins, so a script inside a
// comment is no script.
const PARTS = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu;
/** What an Astro file opens with, between two lines of dashes. */
const FRONTMATTER = /^(\s*---\r?\n)([\s\S]*?)\r?\n---/u;
/** `<script type="application/ld+json">` holds data. */
const isCode = (attributes) => !/\btype\s*=/iu.test(attributes) || /\btype\s*=\s*["']?(?:module|text\/(?:java|type)script)\b/iu.test(attributes);

/** The same text with everything but the code blanked, so every line and column stays where it was. */
export function scriptsOnly(source) {
  const kept = [];
  const frontmatter = FRONTMATTER.exec(source);
  if (frontmatter) kept.push([frontmatter[1].length, frontmatter[2]]);
  const markupFrom = frontmatter ? frontmatter[0].length : 0;
  for (const { index, 1: attributes, 2: code } of source.slice(markupFrom).matchAll(PARTS)) {
    if (code !== undefined && isCode(attributes)) kept.push([markupFrom + index + `<script${attributes}>`.length, code]);
  }
  let out = '';
  for (const [start, code] of kept) out += `${blank(source.slice(out.length, start))}${code}`;
  return out + blank(source.slice(out.length));
}

/** Spaces for text, and a `;` first, so the code before it ends there. */
const blank = (text) => text.replace(/[^\r\n]/gu, (char) => ' '.repeat(char.length)).replace(/^ /u, ';');

export default {
  ...typescript,
  // Its name in the registry's treeSitter column; what it reads is TypeScript, and its nodes say so.
  treeSitter: 'component',
  extensions: treeSitterExtensions('component'),
  preParse: scriptsOnly,
  // An edit of the markup is not in what is read here (scripts/lib/anchor-resolver.mjs).
  watchedAsText: true,
};
