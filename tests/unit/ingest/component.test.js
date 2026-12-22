// Svelte and Astro: what the script parts declare, call and import, on the lines of the file itself.
import { describe, expect, it } from 'vitest';
import { extractFile } from '../../../mcp/stdio/ingest/extractors/generic.js';
import { getLanguageConfig } from '../../../mcp/stdio/ingest/languages/index.js';
import { scriptsOnly } from '../../../mcp/stdio/ingest/languages/component.js';

const extract = (filePath, source) => extractFile({ filePath, source, config: getLanguageConfig(filePath) });
const declared = ({ nodes }) => nodes.filter(({ type }) => !['File', 'Module'].includes(type)).map(({ type, label, start_line: line }) => `${line} ${type} ${label}`);
const refsOf = ({ refs }, relation) => refs.filter((ref) => ref.relation === relation).map((ref) => `${ref.source_line} ${ref.from_label} ${ref.target}`);

const SVELTE = `<!-- Not a script: <script>function never() {}</script> -->
<script lang="ts" module>
  export interface Row { id: string }
</script>
<script lang="ts">
  import { load } from "../load.ts";
  let { rows }: { rows: Row[] } = $props();
  const total = $derived(rows.length);
  const save = async () => { await load(total); };
  function reset(): void { save(); }
</script>
<button onclick={() => reset()}>Zurück ü</button>
<style>.function { color: red }</style>
`;
const ASTRO = `---
import Layout from '../layouts/Layout.astro';
import { headline } from '../lib/headline';
export async function getStaticPaths() { return headline(); }
const { slug } = Astro.params;
if (!slug) return Astro.redirect('/404');
---
<Layout><p>function no() {}</p></Layout>
<script type="application/ld+json">{"a": 1}</script>
<script>
  import { start } from '../lib/start';
  function boot() { start(); }
</script>
`;

describe('a component', () => {
  it('Svelte: both scripts, on their own lines, and nothing from comment, markup or style', () => {
    const extracted = extract('src/lib/Panel.svelte', SVELTE);
    expect(extracted.coverage.parseHadError).toBe(false);
    expect(declared(extracted)).toEqual(['3 Type Row', '9 Function save', '10 Function reset']);
    expect(refsOf(extracted, 'CALLS')).toEqual(expect.arrayContaining(['9 save load', '10 reset save']));
    expect(refsOf(extracted, 'IMPORTS')).toEqual(expect.arrayContaining(['6 Panel.svelte src/load.ts']));
  });

  it('Astro: the part between the dashes and the browser script, not its data', () => {
    const extracted = extract('src/pages/index.astro', ASTRO);
    expect(extracted.coverage.parseHadError).toBe(false);
    expect(declared(extracted)).toEqual(['4 Function getStaticPaths', '12 Function boot']);
    expect(refsOf(extracted, 'CALLS')).toEqual(expect.arrayContaining(['4 getStaticPaths headline', '12 boot start']));
    expect(refsOf(extracted, 'IMPORTS')).toEqual(expect.arrayContaining(['2 index.astro src/layouts/Layout.astro']));
  });

  it.each([['Svelte', SVELTE], ['Astro', ASTRO], ['Windows line endings', ASTRO.replaceAll('\n', '\r\n')], ['no script', '<p>x</p>\n'], ['empty', '']])(
    'keeps every line and column: %s', (_, source) => {
      const kept = scriptsOnly(source);
      expect(kept.length).toBe(source.length);
      for (let i = 0; i < source.length; i += 1) if (kept[i] !== source[i]) expect([' ', ';']).toContain(kept[i]);
      expect(kept.replace(/[^\r\n]/gu, '')).toBe(source.replace(/[^\r\n]/gu, ''));
    });
});
