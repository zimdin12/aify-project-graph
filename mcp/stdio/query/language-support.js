// Which lookups work for a file's language, and the words that say so when one does not.
//
// A project in a language nothing here reads used to get no answer and no reason, so nobody noticed. Whether a lookup
// works is computed from the tables the lookups run on (the uses rules, the extension registry, the extractors, the
// language servers), so a language that gains one changes here by itself. Written by hand are only names: what a
// language is called, and which file types are not code. A type in neither list is "not judged": in the repositories
// this was measured on, nearly all such types were not code, and calling them unread code would hide the real gaps.
import { basename, extname } from 'node:path';
import { EXTENSION_ROWS } from '../language-registry.js';
import { LANGUAGE_CONFIGS } from '../ingest/languages/index.js';
import { ruleFor } from './file-uses.js';
import { openCommit } from './commit-text.js';
import { apgCommand } from '../apg-command.js';

const words = (text) => text.trim().split(/\s+/u);

/** What the registry's languages are called. Which extensions they have is the registry's to say. */
const REGISTERED = Object.freeze({
  typescript: 'TypeScript', javascript: 'JavaScript', python: 'Python', c: 'C/C++', cpp: 'C/C++', php: 'PHP', go: 'Go',
  rust: 'Rust', ruby: 'Ruby', java: 'Java', kotlin: 'Kotlin', css: 'CSS', glsl: 'GLSL', gdscript: 'GDScript', svelte: 'Svelte', astro: 'Astro', shell: 'Shell',
});

/** Code the registry has no row for, by name. */
const UNREGISTERED = Object.freeze({
  Kotlin: '.kts',
  HLSL: '.hlsl .hlsli .cginc',
  'Godot shaders': '.gdshader .gdshaderinc',
  Vue: '.vue',
  'C#': '.cs .razor .cshtml .csx',
  'F#': '.fs .fsx .fsi',
  'Visual Basic': '.vb',
  Shell: '.zsh .ksh .fish',
  PowerShell: '.ps1 .psm1',
  Batch: '.bat .cmd',
  AutoHotkey: '.ahk',
  Lua: '.lua',
  Swift: '.swift',
  'Objective-C': '.m .mm',
  Dart: '.dart',
  Scala: '.scala .sc',
  Groovy: '.groovy',
  Perl: '.pl .pm',
  R: '.r',
  Julia: '.jl',
  Elixir: '.ex .exs',
  Erlang: '.erl .hrl',
  Haskell: '.hs',
  OCaml: '.ml .mli',
  Clojure: '.clj .cljs .cljc',
  Zig: '.zig',
  Nim: '.nim',
  Pascal: '.pas',
  Fortran: '.f90 .f95 .f03',
  Assembly: '.asm .s',
  CUDA: '.cu .cuh',
  WGSL: '.wgsl',
  Metal: '.metal',
  Solidity: '.sol',
  CoffeeScript: '.coffee',
  SQL: '.sql',
  'Sass/Less': '.scss .sass .less',
  'Jupyter notebooks': '.ipynb',
  Nix: '.nix',
  Terraform: '.tf',
  'Protocol Buffers': '.proto',
  GraphQL: '.graphql .gql',
  Templates: '.twig .jinja .j2 .mako .erb .ejs .hbs .liquid .haml .pug',
});

/** Every language with a name here, and its extensions, the most usual first. */
export const LANGUAGE_NAMES = new Map();
const nameExtensions = (name, extensions) => LANGUAGE_NAMES.set(name, [...(LANGUAGE_NAMES.get(name) ?? []), ...extensions]);
for (const { ext, language } of EXTENSION_ROWS) nameExtensions(REGISTERED[language] ?? language, [ext]);
for (const [name, extensions] of Object.entries(UNREGISTERED)) nameExtensions(name, words(extensions));

/** File types that are not code: documents, data, project files, scenes, pictures and what a build leaves behind. */
export const NOT_CODE = new Set(words(`
  .md .mdx .rst .txt .adoc .org .tex .bib .bst .sty .cls .pdf .doc .docx .pptx .xlsx .rtf
  .json .jsonc .json5 .jsonl .ndjson .geojson .yaml .yml .toml .ini .cfg .conf .xml .xsd .csv .tsv .properties .plist .env .lock
  .csproj .fsproj .vbproj .vcxproj .sln .slnx .props .targets .gradle .cmake .mod .sum .in .dockerfile .service .typed .cff
  .godot .import .uid .tscn .tres .gdextension .bru .http
  .html .htm .svg .png .jpg .jpeg .gif .webp .avif .ico .icns .bmp .tif .tiff .tga .hdr .exr .psd
  .ttf .otf .woff .woff2 .eot .mp3 .wav .ogg .flac .mp4 .webm .mov
  .glb .gltf .obj .mtl .fbx .blend .stl .ply
  .zip .gz .tar .tgz .7z .whl .jar .exe .dll .so .dylib .a .lib .o .wasm .bin .db .sqlite .pickle .safetensors .onnx .tflite .pt .b64
  .log .out .err .patch .diff .tap .snap .map .example .sample .template .tmpl .tpl .backup .bak .disabled
`));

/** Endings that only mark a template. What such a file holds is said by the ending before it: `launch.sh.in` is Shell. */
const TEMPLATE_ENDINGS = new Set(words('.in .tmpl .tpl .template .example .sample'));

function endingsOf(path) {
  const name = basename(path).toLowerCase();
  const last = extname(name);
  const before = TEMPLATE_ENDINGS.has(last) ? extname(name.slice(0, -last.length)) : '';
  return before === '' ? { extension: last, holds: last } : { extension: `${before}${last}`, holds: before };
}

const NAME_OF = new Map([...LANGUAGE_NAMES].flatMap(([name, extensions]) => extensions.map((ext) => [ext, name])));
const ROW_OF = new Map(EXTENSION_ROWS.map((row) => [row.ext, row]));
/** Calls found by their name: links in the index, or lines of the text where the index reads no calls. */
const NAMES_CALLS = new Set(LANGUAGE_CONFIGS.filter(({ refs, callsInText }) => refs?.calls?.length > 0 || callsInText).flatMap(({ extensions }) => extensions));

/** What works for one extension when its language server, if it has one, is there. */
function readsOf(ext) {
  const { treeSitter = null, lsp = null } = ROW_OF.get(ext) ?? {};
  const callers = treeSitter === null ? 'none' : lsp !== null ? 'checked' : NAMES_CALLS.has(ext) ? 'by_name' : 'none';
  return { uses: ruleFor(ext) !== null, find: treeSitter !== null, callers };
}

const same = (a, b) => a.uses === b.uses && a.find === b.find && a.callers === b.callers;

/**
 * The language of `path`: `{ kind: 'code', name, extension, reads, server }`, or `kind` 'not_code' or 'not_judged' with
 * the extension. `server` is the language server family its callers are checked by, or null.
 */
export function supportOf(path) {
  const { extension, holds } = endingsOf(path);
  if (NOT_CODE.has(holds)) return { kind: 'not_code', extension };
  const language = NAME_OF.get(holds);
  if (!language) return { kind: 'not_judged', extension };
  const reads = readsOf(extension);
  // An extension read differently from its language's usual one is named apart, or its gap would hide in the total.
  const name = same(reads, readsOf(LANGUAGE_NAMES.get(language)[0])) ? language : `${language} (${extension})`;
  return { kind: 'code', name, extension, reads, server: reads.callers === 'checked' ? ROW_OF.get(extension).lsp : null };
}

export const levelOf = ({ uses, find, callers }) => {
  if (uses && find && callers === 'checked') return 'full';
  return uses || find || callers !== 'none' ? 'partly' : 'none';
};

/** What to tell a reader who asked about this language and got nothing or little, or null when every lookup works. */
export function supportLine({ name, reads, serverMissing = false }) {
  const level = levelOf(reads);
  if (level === 'full') return null;
  if (level === 'none') return `${name}: not read. No declarations, callers or using files here; search the text. Support for ${name} could be added.`;
  const lookups = [['using files', reads.uses], ['declarations', reads.find], ['callers', reads.callers !== 'none']];
  const named = (works) => lookups.filter(([, does]) => does === works).map(([lookup]) => lookup).join(', ');
  const remedy = serverMissing
    ? `Its language server is not on this PC, or too old. This says how to install it: ${apgCommand('code-intel doctor')}`
    : `Better support for ${name} could be added.`;
  return [`${name}: partly read. Works: ${named(true)}.`,
    reads.callers === 'by_name' ? 'Callers are found by name only, not checked.' : '',
    named(false) ? `Missing: ${named(false)}; search the text for those.` : '', remedy].filter(Boolean).join(' ');
}

/** The languages among `paths`, most files first, and how many files are not code or not judged. */
export function languagesIn(paths, { installed }) {
  const rows = new Map();
  const unjudged = new Map();
  let notCode = 0;
  for (const path of paths) {
    const support = supportOf(path);
    if (support.kind === 'not_code') notCode += 1;
    else if (support.kind === 'not_judged') unjudged.set(support.extension, (unjudged.get(support.extension) ?? 0) + 1);
    else {
      const row = rows.get(support.name) ?? { ...support, extensions: new Set(), files: 0 };
      row.extensions.add(support.extension);
      row.files += 1;
      rows.set(support.name, row);
    }
  }
  const mostFirst = (a, b) => b.files - a.files || (a.name ?? a.extension).localeCompare(b.name ?? b.extension);
  return {
    languages: [...rows.values()].map(({ name, extensions, files, reads: asBuilt, server: family }) => {
      const serverMissing = family !== null && !installed(family);
      const reads = serverMissing ? { ...asBuilt, callers: 'by_name' } : asBuilt;
      const line = supportLine({ name, reads, serverMissing });
      return { name, extensions: [...extensions].sort(), files, level: levelOf(reads), reads,
        server: family === null ? 'none' : serverMissing ? 'missing' : 'here', ...(line ? { line } : {}) };
    }).sort(mostFirst),
    notCode: { files: notCode },
    notJudged: {
      files: [...unjudged.values()].reduce((sum, files) => sum + files, 0),
      types: [...unjudged].map(([extension, files]) => ({ extension, files })).sort(mostFirst).slice(0, 20),
    },
  };
}

const NAMED_IN_NOTICE = 8;

/** What building a graph for `repoRoot` ends with: the languages in its last commit that are not read, or only in part, or ''. */
export function unreadLanguagesNotice(repoRoot) {
  let paths;
  try { paths = openCommit(repoRoot, 'HEAD').paths(); } catch { return 'Languages not checked: the last commit could not be read.'; }
  const { languages } = languagesIn(paths, { installed: () => true });
  const named = (level) => {
    const rows = languages.filter((row) => row.level === level);
    const names = rows.slice(0, NAMED_IN_NOTICE).map(({ name, files }) => `${name} (${files} file${files === 1 ? '' : 's'})`);
    return [...names, ...(rows.length > NAMED_IN_NOTICE ? [`${rows.length - NAMED_IN_NOTICE} more`] : [])].join(', ');
  };
  const unread = named('none');
  const partly = named('partly');
  if (unread === '' && partly === '') return '';
  return `${unread && `Not read: ${unread}; search their text. `}${partly && `Read in part: ${partly}. `}Support could be added.`;
}

