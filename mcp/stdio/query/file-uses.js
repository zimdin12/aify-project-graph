// Which files use one file, from the text of a commit. One rule per language, chosen by the file's extension.
//
// Text and not the index, because the index ties a call to any project function of the same name: on one TypeScript
// project it named 289 using files where 78 exist. A rule here never matches a bare name on its own. It reads a line
// that spells out a file (an import, an include, a res:// path) or a class name, and resolves it to a path in the commit.
//
// A rule is { language, extensions, cannotSee, find(context) }, and find returns [{ path, line, text, verdict }] with
// verdict 'uses' or 'ambiguous'. `context` is { file, source, paths, grep }: `paths` is the Set of every path in the
// commit, and grep(literals, globs) returns the commit's lines containing any of those literal texts. Git does no pattern
// matching here on purpose: the same questions as git regular expressions took several times as long.
import { posix } from 'node:path';

const { basename, dirname, join } = posix;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const stemOf = (path) => basename(path).replace(/\.[^.]+$/u, '');
const globsOf = (extensions) => extensions.map((extension) => `*${extension}`);
const isCommentLine = (text) => /^(?:\/\/|\/\*|\*(?!\/))/u.test(text);

/** 'uses' when `spelled`, the tail of a path, fits only this file; 'ambiguous' when it fits others too; else null. */
function byPathTail(spelled, file, paths) {
  const fits = (path) => path === spelled || path.endsWith(`/${spelled}`);
  if (!fits(file)) return null;
  for (const path of paths) if (path !== file && fits(path)) return 'ambiguous';
  return 'uses';
}

/** The strongest verdict among several readings of one line. */
const strongest = (verdicts) => (verdicts.includes('uses') ? 'uses' : verdicts.includes('ambiguous') ? 'ambiguous' : null);

/** Keep the lines `read` recognises, with its verdict. */
const judged = (lines, read) => lines.flatMap((line) => {
  const verdict = read(line);
  return verdict === null ? [] : [{ ...line, verdict }];
});

// ── JavaScript and TypeScript: a quoted relative path, resolved as the module system resolves it.

const JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.svelte', '.vue', '.astro'];
const TS_FOR_JS = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

function resolveModule(from, specifier, paths) {
  const target = join(dirname(from), specifier.replace(/[?#].*$/u, '')).replace(/\/$/u, '');
  const extension = posix.extname(target);
  const written = (TS_FOR_JS[extension] ?? []).map((ts) => target.slice(0, -extension.length) + ts);
  const candidates = [target, ...written,
    ...JS_EXTENSIONS.map((added) => target + added), `${target}.d.ts`,
    ...JS_EXTENSIONS.map((added) => join(target, `index${added}`))];
  return candidates.find((candidate) => paths.has(candidate)) ?? null;
}

function javascriptUses({ file, paths, grep }) {
  const stem = basename(file).replace(/(?:\.d)?\.[^.]+$/u, '');
  const names = stem === 'index' ? ['index', basename(dirname(file))] : [stem];
  // An index file is also reached by its folder's name, or by dots alone.
  const dots = stem === 'index' ? ["'.", '".'] : [];
  return judged(grep([...names, ...dots], [...globsOf(JS_EXTENSIONS), '*.html']), ({ path, text }) => {
    if (isCommentLine(text)) return null;
    const specifiers = [...text.matchAll(/(['"`])(\.\.?(?:\/[^'"`]*)?)\1/gu)].map((match) => match[2]);
    return specifiers.some((specifier) => resolveModule(path, specifier, paths) === file) ? 'uses' : null;
  });
}

// ── C, C++ and shaders: an #include. A source file is reached through its header.

const HEADERS = ['.h', '.hpp', '.hh', '.hxx', '.inl', '.ipp'];
const C_SOURCES = ['.c', '.cc', '.cpp', '.cxx'];
const SHADERS = ['.glsl', '.vert', '.frag', '.comp', '.geom', '.tesc', '.tese', '.hlsl'];

/** The headers a C or C++ source file implements: same name, beside it or, failing that, anywhere. */
function headersOf(file, paths) {
  const named = [...paths].filter((path) => HEADERS.includes(posix.extname(path)) && stemOf(path) === stemOf(file));
  const beside = named.filter((path) => dirname(path) === dirname(file));
  return beside.length > 0 ? beside : named.length === 1 ? named : [];
}

function includeUses({ file, paths, grep }) {
  const isSource = C_SOURCES.includes(posix.extname(file));
  const included = isSource ? [file, ...headersOf(file, paths)] : [file];
  const lines = grep(included.map((path) => basename(path)), globsOf([...HEADERS, ...C_SOURCES, ...SHADERS]));
  return judged(lines, ({ path, text }) => {
    const spelled = /^#\s*include\s*[<"]([^>"]+)[>"]/u.exec(text)?.[1];
    if (!spelled) return null;
    const beside = join(dirname(path), spelled);
    if (paths.has(beside)) return included.includes(beside) ? 'uses' : null;
    const tail = spelled.replace(/^(?:\.\.?\/)+/u, '');
    return strongest(included.map((target) => byPathTail(tail, target, paths)));
  });
}

// ── PHP: a class by its full name, or a required file, or a Blade view by its dotted name.

/** How each PHP file shortens class names: its namespace and its `use` lines. */
function phpNames(lines) {
  const files = new Map();
  for (const { path, text, indented } of lines) {
    // An indented `use` is a class taking in a trait, not an import.
    if (indented || !/^(?:namespace|use)\s/u.test(text)) continue;
    if (!files.has(path)) files.set(path, { namespace: '', aliases: new Map() });
    const names = files.get(path);
    const namespace = /^namespace\s+([\w\\]+)/u.exec(text);
    if (namespace) { names.namespace = namespace[1]; continue; }
    for (const [full, alias] of importedNames(text)) names.aliases.set(alias, full);
  }
  return (path) => files.get(path) ?? { namespace: '', aliases: new Map() };
}

/** [full name, short name] for each class or namespace one `use` line imports, groups included. */
function importedNames(text) {
  const statement = /^use\s+(?!function\b|const\b)([^;]+)/u.exec(text)?.[1] ?? '';
  const group = /^([\w\\]+)\\\{([^}]*)/u.exec(statement);
  const [prefix, list] = group ? [`${group[1]}\\`, group[2]] : ['', statement];
  return list.split(',').flatMap((part) => {
    const [, name, alias] = /^\s*\\?([\w\\]+)(?:\s+as\s+(\w+))?\s*$/u.exec(part) ?? [];
    return name ? [[prefix + name, alias ?? name.split('\\').pop()]] : [];
  });
}

function phpClassLines(className, fullName, lines) {
  const namesIn = phpNames(lines);
  const written = /(?<![\w$\\>:])\\{0,2}(?:\w+\\{1,2})*\w+/gu;
  const resolve = (name, path, text) => {
    if (name.startsWith('\\')) return name.replace(/^\\+/u, '');
    const { namespace, aliases } = namesIn(path);
    const [first, ...rest] = name.split('\\');
    if (aliases.has(first)) return [aliases.get(first), ...rest].join('\\');
    // A name inside quotes is always written in full.
    if (rest.length > 0 && new RegExp(`['"]${escape(name).replaceAll('\\\\', '\\\\{1,2}')}\\b`, 'u').test(text)) return name;
    return namespace === '' ? name : `${namespace}\\${name}`;
  };
  // A file that renamed the class uses the new name, so its `use` line is what is found.
  return judged(lines, ({ path, text, indented }) => {
    if (isCommentLine(text) || /^#(?!\[)/u.test(text)) return null;
    if (!indented && /^use\s/u.test(text) && importedNames(text).some(([full]) => full === fullName)) return 'uses';
    const names = [...text.matchAll(written)].map((match) => match[0].replaceAll('\\\\', '\\'));
    return names.some((name) => name.split('\\').pop() === className && resolve(name, path, text) === fullName) ? 'uses' : null;
  });
}

function phpUses({ file, source, paths, grep }) {
  const view = /(?:^|\/)views\/(.+)\.blade\.php$/u.exec(file)?.[1].replaceAll('/', '.');
  const className = /^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+(\w+)/mu.exec(source)?.[1];
  // One search for everything this rule reads, because each start of git costs more than the reading.
  const lines = grep([basename(file), ...(view ? [view] : className ? [className, 'namespace ', 'use '] : [])], ['*.php']);
  const required = judged(lines, ({ text }) => (isCommentLine(text) ? null
    : strongest([...text.matchAll(/(['"])([^'"]+)\1/gu)].map((match) =>
      byPathTail(match[2].replace(/^(?:\.{0,2}\/)+/u, ''), file, paths)))));
  if (view) {
    const named = new RegExp(`(['"])(?:[\\w-]+::)?${escape(view)}\\1`, 'u');
    return [...required, ...judged(lines, ({ text }) => (named.test(text) ? 'uses' : null))];
  }
  if (!className) return required;
  const namespace = /^\s*namespace\s+([\w\\]+)\s*[;{]/mu.exec(source)?.[1];
  return [...required, ...phpClassLines(className, namespace ? `${namespace}\\${className}` : className, lines)];
}

// ── Godot: a res:// path, a script's class_name, or the file's uid.

const GODOT = ['.gd', '.tscn', '.tres', '.gdshader', '.gdshaderinc'];

/** The folder of the Godot project that `path` lies in, or null when it lies in none. A project inside another is its own. */
function godotProjectOf(path, paths) {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    if (paths.has(join(folder, 'project.godot'))) return folder;
    if (folder === '.') return null;
  }
}

/** A line that gives a file its uid: the .uid file beside a script, or the head of a scene or resource. */
const givesUid = ({ path, text }) => path.endsWith('.uid') || /^\[gd_(?:scene|resource)\b/u.test(text);

function godotUses({ file, source, paths, grep, read }) {
  const projectOf = (path) => godotProjectOf(path, paths);
  const project = projectOf(file);
  const root = project ?? '.';
  const inRoot = root === '.' ? file : file.slice(root.length + 1);
  const uid = /uid:\/\/\w+/u.exec(paths.has(`${file}.uid`) ? read(`${file}.uid`) : source.split('\n', 1)[0])?.[0];
  const className = file.endsWith('.gd') ? /^class_name\s+(\w+)/mu.exec(source)?.[1] : undefined;
  const naming = (literal) => literal && new RegExp(`${escape(literal)}(?![\\w.])`, 'u');
  const [byPath, byUid] = [`res://${inRoot}`, uid].map(naming);
  const byClass = className && new RegExp(`(?<![\\w.])${className}\\b`, 'u');
  const declares = className && new RegExp(`^class_name\\s+${className}\\b`, 'u');
  /** The file that a line gives its uid, or null. A .uid file that was left behind gives it to nothing. */
  const uidOwner = (line) => {
    if (!givesUid(line)) return null;
    const owner = line.path.replace(/\.uid$/u, '');
    return paths.has(owner) ? owner : null;
  };
  const lines = grep([`res://${inRoot}`, uid, className].filter(Boolean), [...globsOf(GODOT), '*.godot', '*.cfg', '*.py', '*.uid'])
    .filter(({ path }) => path !== file && path !== `${file}.uid`);

  // A file in a project means its own project's files. Tests and tools often lie beside the project and are run inside
  // it: such a file means the one project that has what it names, and when more have it, nothing in the file says which.
  const roots = new Set(['.', ...[...paths].filter((path) => basename(path) === 'project.godot').map(dirname)]);
  const pathElsewhere = [...roots].some((folder) => folder !== root && paths.has(join(folder, inRoot)));
  const uidElsewhere = lines.some((line) => byUid?.test(line.text) && uidOwner(line) !== null && projectOf(line.path) !== project);
  const declaring = new Set(declares ? lines.filter(({ text }) => declares.test(text)).map(({ path }) => path) : []);
  const classElsewhere = [...declaring].some((path) => projectOf(path) !== project);

  // The engine follows a resource's uid and takes its path only when nothing has that uid.
  const otherUid = ({ text }) => (/^\[ext_resource\b/u.test(text) && byPath.test(text) && !byUid?.test(text) ? /uid:\/\/\w+/u.exec(text)?.[0] : undefined);
  const asked = [...new Set(lines.map(otherUid).filter(Boolean))];
  const givers = (asked.length ? grep(asked, ['*.uid', '*.tscn', '*.tres']) : []).filter((line) => uidOwner(line) !== null);
  const meansAnother = (line, home) => {
    const other = otherUid(line);
    return other !== undefined && givers.some(({ path, text }) => naming(other).test(text) && (home === null || projectOf(path) === home));
  };

  return judged(lines, (line) => {
    const { path, text } = line;
    const home = projectOf(path);
    if (home !== null && home !== project) return null;
    const unless = (elsewhere) => (home === null && elsewhere ? 'ambiguous' : 'uses');
    if (!givesUid(line) && byUid?.test(text)) return text.startsWith('#') ? null : unless(uidElsewhere);
    if (byPath.test(text)) return text.startsWith('#') || meansAnother(line, home) ? null : unless(pathElsewhere);
    // A class name counts in code only, not inside a comment or a string, and not in a script that declares its own.
    if (!className || !path.endsWith('.gd') || declaring.has(path)) return null;
    return byClass.test(text.replace(/"[^"]*"|'[^']*'/gu, '""').replace(/#.*$/u, '')) ? unless(classElsewhere) : null;
  });
}

// ── Python: an import, resolved from the importing file or by the tail of the module's path.

function pythonUses({ file, paths, grep }) {
  const module = file.replace(/\/__init__\.py$/u, '').replace(/\.py$/u, '');
  const lines = grep([basename(module), 'from .'], ['*.py']);
  const moduleFiles = (path) => [`${path}.py`, `${path}/__init__.py`];
  return judged(lines, ({ path, text }) => {
    const from = /^from\s+(\.*)([\w.]*)\s+import\s+(.+)/u.exec(text);
    const names = (list) => list.replace(/[()#].*$|[()]/gu, '').split(',').map((part) => part.trim().split(/\s+/u)[0]).filter(Boolean);
    if (from) {
      const [, dots, dotted, list] = from;
      const written = [dotted, ...names(list).map((name) => (dotted ? `${dotted}.${name}` : name))].filter(Boolean).map((name) => name.replaceAll('.', '/'));
      if (dots) {
        const base = join(dirname(path), ...Array(dots.length - 1).fill('..'));
        return [base, ...written.map((name) => join(base, name))].slice(dotted ? 1 : 0).some((name) => moduleFiles(name).includes(file)) ? 'uses' : null;
      }
      return strongest(written.flatMap(moduleFiles).map((name) => byPathTail(name, file, paths)));
    }
    const imported = /^import\s+(.+)/u.exec(text)?.[1] ?? '';
    return strongest(names(imported).flatMap((name) => moduleFiles(name.replaceAll('.', '/'))).map((name) => byPathTail(name, file, paths)));
  });
}

// ── Shell: a path in a command or in quotes that ends in the script's name.

const SHELL = ['.sh', '.bash', '.sh.in'];
/** Where a script is sourced, started or copied from. Documents name scripts too, and use none. */
const STARTS_SCRIPTS = [...globsOf(SHELL), ...globsOf(JS_EXTENSIONS), '*.py', '*.ps1', '*.cmd', '*.bat', '*package.json', '*hooks*.json',
  '*.yml', '*.yaml', '*.toml', '*Dockerfile*', '*Makefile', '*.mk'];

function shellUses({ file, paths, grep }) {
  const name = basename(file);
  // What stands before the name: a quote or a gap, then the path as written, with any variable in it.
  const written = new RegExp(`(^|["'\`\\s=(:,])([^\\s"'\`=(,;|&<>]*)${escape(name)}(?=(["'\`]?)(?:[\\s"'\`;|&),\\]]|$))`, 'gu');
  return judged(grep([name], STARTS_SCRIPTS), ({ path, text }) => {
    if (isCommentLine(text) || /^(?:#|rem\b|::)/iu.test(text)) return null;
    const hash = /\.(?:py|ya?ml|toml|mk|sh|bash|in)$|(?:Dockerfile|Makefile)[^/]*$/u.test(path);
    const code = hash ? text.replace(/(^|\s)#.*$/u, '') : text;
    // What a script says about another one is not a use of it.
    if (SHELL.some((extension) => path.endsWith(extension)) && /^(?:echo|printf)\b/u.test(code)) return null;
    return strongest([...code.matchAll(written)].map(({ index, 1: gap, 2: before, 3: closing }) => {
      // In a Python docstring, backticks only set a name off from the prose.
      const quoted = (path.endsWith('.py') ? /["']/u : /["'`]/u).test(gap) && gap === closing;
      const started = /(?:^|[\s;&|(!"'`])(?:source|\.|bash|sh|exec|command)\s+["']?$/u.test(code.slice(0, index + gap.length));
      // Where code is not itself commands, a bare path is prose.
      if (!quoted && !started && (/\.(?:py|json|[cm]?[jt]sx?|svelte|vue|astro)$/u.test(path) || !before.includes('/'))) return null;
      // `$HERE/lib/x.sh` says `lib/x.sh` of a folder only the running script knows.
      const said = before.replace(/^.*[$@{}%][^/]*\//u, '');
      const tail = `${said.replace(/^(?:\.{1,2}\/)+/u, '')}${name}`;
      const beside = join(dirname(path), tail);
      const known = paths.has(beside) ? beside : paths.has(tail) ? tail : null;
      if (known !== null) return known === file ? 'uses' : null;
      // The unknown folder may itself hold a copy of this repository: `$MOUNT/app/scripts/x.sh` for `scripts/x.sh`.
      const inCopy = said !== before && tail.endsWith(`/${file}`) && file.includes('/');
      return inCopy ? 'uses' : byPathTail(tail, file, paths);
    }));
  });
}

const RULES = [
  { language: 'javascript', extensions: JS_EXTENSIONS, find: javascriptUses,
    cannotSee: ['imports through a package name or a path alias', 'a file name put together while the program runs',
      'pages a web framework serves by their place'] },
  { language: 'c', extensions: [...HEADERS, ...C_SOURCES, ...SHADERS], find: includeUses,
    cannotSee: ['files that reach it through another header', 'a declaration written out instead of included'] },
  { language: 'php', extensions: ['.php'], find: phpUses,
    cannotSee: ['methods called on an object another call returned', 'files the framework loads by their place, such as migrations and translations',
      'classes named in configuration or put together while the program runs'] },
  { language: 'godot', extensions: GODOT, find: godotUses,
    cannotSee: ['a resource path put together while the game runs', 'functions called by name, by signal or through a group'] },
  { language: 'python', extensions: ['.py'], find: pythonUses,
    cannotSee: ['modules imported by a name put together while the program runs', 'names listed over several lines of one import'] },
  { language: 'shell', extensions: SHELL, find: shellUses,
    cannotSee: ['a path put together while the script runs', 'a script started by its installed name, or from a program without a file ending'] },
];

/** The rule for this file, or null when no language here covers it. */
export const ruleFor = (file) => RULES.find(({ extensions }) => extensions.some((extension) => file.endsWith(extension))) ?? null;

/** Every extension a rule covers, for a refusal that says what would have worked. */
export const COVERED_EXTENSIONS = Object.freeze(RULES.flatMap(({ extensions }) => extensions));
