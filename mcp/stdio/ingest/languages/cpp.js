import { treeSitterExtensions } from '../../language-registry.js';
import Cpp from 'tree-sitter-cpp';
import { blankCommentsAndStrings } from '../../query/dynamic-boundaries.js';

import { nodeText } from '../walker.js';

// Flecs (and other ECS-style libs) register systems via a lambda attached
// to `.each(...)` / `.iter(...)` / `.run(...)` chained off a system query.
// The C++ walker already attributes CALLS inside the lambda body to the
// enclosing free function, but the component types declared as lambda
// parameters (Transform&, CameraTarget&, etc.) are completely invisible.
// This postExtract emits USES_TYPE refs from the enclosing function to each
// component type.
// Common ECS query terminators where a lambda declares the component types.
// - flecs: .each / .iter / .run
// - entt: .view<T...>().each / .for_each
// - EnTT / bevy_ecs ports: .for_each
// The detection fires on method+lambda shape (not library-specific), so
// new ECS libraries with a similar API join automatically.
const ECS_TERMINATOR_FIELDS = new Set(['each', 'iter', 'run', 'for_each']);

function normalizeTypeName(raw) {
  if (!raw) return '';
  const cleaned = raw.replace(/\bconst\b/g, '').replace(/[&*]/g, '').trim();
  if (!cleaned) return '';
  const parts = cleaned.split('::').map((s) => s.trim()).filter(Boolean);
  return parts.at(-1) ?? '';
}

// Strip balanced template-argument lists (`<...>`) from a C++ name spelling so
// templated calls/scopes resolve to their base symbol (`foo<int>` → `foo`,
// `Mgr<int>::tick` → `Mgr::tick`). Operator-aware: an `operator<`, `operator<<`,
// `operator<=>`, `operator>>`, … spelling has `<`/`>` as part of the operator
// NAME, not template args, so those are preserved verbatim. A plain identifier
// that merely CONTAINS the substring "operator" (e.g. `operatorCount<int>`) is
// NOT an operator overload, so its template args ARE stripped — this is the fix
// for the substring-guard under-strip that re-dropped such caller edges.
const OPERATOR_SYMBOL_RE = /^(<=>|<<=?|>>=?|<=|>=|==|!=|&&|\|\||->\*?|\+\+|--|\(\)|\[\]|[-+*/%^&|~!=<>]=?|new\b|delete\b)/u;
function stripTemplateArgs(raw) {
  const s = String(raw ?? '');
  if (!s.includes('<')) return s;
  let out = '';
  let depth = 0;
  let i = 0;
  while (i < s.length) {
    // Preserve an `operator<…>`-style overload spelling verbatim at top level.
    if (depth === 0 && s.startsWith('operator', i) && (i === 0 || !/[A-Za-z0-9_]/u.test(s[i - 1]))) {
      let j = i + 'operator'.length;
      while (j < s.length && s[j] === ' ') j += 1;
      const opMatch = OPERATOR_SYMBOL_RE.exec(s.slice(j));
      if (opMatch) {
        out += s.slice(i, j) + opMatch[0];
        i = j + opMatch[0].length;
        continue;
      }
      // 'operator' is just a substring of an identifier — fall through so its
      // template args get stripped like any other name.
    }
    const ch = s[i];
    if (ch === '<') { depth += 1; i += 1; continue; }
    if (ch === '>') {
      // A `>` only closes a template list when we're inside one. At depth 0 it is
      // the arrow operator's `>` (`->`) or a stray `>`, and must be kept literal —
      // otherwise `p->get<T>` loses its `->` and resolves to garbage.
      if (depth > 0) { depth -= 1; i += 1; continue; }
      out += ch; i += 1; continue;
    }
    if (depth === 0) out += ch;
    i += 1;
  }
  return out;
}

function normalizeCppScope(raw) {
  return stripTemplateArgs(raw)
    .split('::')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('.');
}

function paramTypes(paramList, source) {
  const out = [];
  if (!paramList) return out;
  for (const p of paramList.namedChildren) {
    if (p.type !== 'parameter_declaration') continue;
    const typeNode = p.childForFieldName('type');
    if (!typeNode) continue;
    out.push(normalizeTypeName(nodeText(typeNode, source)));
  }
  return out.filter(Boolean);
}

function findEnclosingFunctionLabel(fnDef, source) {
  let inner = fnDef.childForFieldName('declarator');
  while (inner) {
    if (inner.type === 'identifier' || inner.type === 'field_identifier') {
      return nodeText(inner, source);
    }
    if (inner.type === 'qualified_identifier') {
      const name = inner.childForFieldName('name');
      if (name) return nodeText(name, source);
    }
    inner = inner.childForFieldName?.('declarator') ?? inner.namedChildren?.[0];
  }
  return '';
}

function extractQualifiedScopeSegments(node, source) {
  if (!node) return [];
  if (node.type === 'qualified_identifier') {
    return [
      ...extractQualifiedScopeSegments(node.childForFieldName('scope'), source),
      ...extractQualifiedScopeSegments(node.childForFieldName('name'), source),
    ];
  }
  if (node.type === 'template_type') {
    return extractQualifiedScopeSegments(node.childForFieldName('name'), source);
  }
  const text = nodeText(node, source).trim();
  return text ? [text] : [];
}

// Strip balanced template-argument lists (`<...>`) from a call target spelling
// so templated calls resolve to their base symbol. WHY (eval finding #3, weak
// C++ caller coverage): game code is template-heavy (ECS, containers), and a
// call like `foo<int>()`, `Type::method<T>()` or `World::Mgr<int>::tick()` left
// the leaf name with `<...>` attached — which matches NONE of the parse regexes
// below, so the edge fell through to the verbatim spelling and never resolved to
// the `foo` / `method` / `tick` node. That silently dropped real caller edges.
// Guarded: skip when the spelling contains `operator` (operator<, operator<<,
// operator<=> would be mangled) and bail on unbalanced brackets (never truncate
// a real name). Scope-level template args were already handled by
// normalizeCppScope; this also covers the leaf and bare-function cases.
function normalizeCppCallTarget({ text, owner }) {
  // Drop a `->template` / `.template` / `::template` disambiguator keyword
  // (`p->template get<T>()` spells the function field as `p->template get`), so
  // the leaf `get` survives the whitespace split below instead of yielding
  // garbage like `p-template`. Then strip template args (operator-aware).
  const detemplated = String(text ?? '').trim().replace(/(^|->|\.|::)\s*template\s+/u, '$1');
  const stripped = stripTemplateArgs(detemplated);
  // A leading `::foo` (explicit global scope) carries no scope before `::`, so it
  // would fall through unresolved; drop the leading `::` to recover the base name.
  const raw = (stripped.split(/\s+/u)[0] ?? '').replace(/^::/u, '');
  if (!raw) return '';

  const qualified = raw.match(/^(.+)::(~?[A-Za-z_]\w*)$/u);
  if (qualified) {
    const scope = normalizeCppScope(qualified[1]);
    return scope ? `${scope}.${qualified[2]}` : qualified[2];
  }

  const thisCall = raw.match(/^this(?:->|\.)((?:~)?[A-Za-z_]\w*)$/u);
  if (thisCall) {
    const parentClass = owner?.extra?.parent_class ?? '';
    return parentClass ? `${parentClass}.${thisCall[1]}` : thisCall[1];
  }

  // Keep object.member() calls bare: without type information the receiver
  // could be any class, so class-qualifying would overclaim.
  if (raw.includes('->') || raw.includes('.')) {
    const parts = raw.split(/->|\./u);
    return parts.at(-1) ?? raw;
  }

  const bare = raw.match(/^(~?[A-Za-z_]\w*)$/u);
  return bare?.[1] ?? raw;
}

// `destructor_name` and `operator_name` must be returned WHOLE. Recursing past
// them reaches the inner identifier and silently drops the `~` or the `operator`
// keyword — renaming `~GameHUD` to `GameHUD`, i.e. to its own class.
const CPP_NAME_NODE_TYPES = ['identifier', 'field_identifier', 'qualified_identifier', 'destructor_name', 'operator_name'];

// Declarator text that LOOKS qualified. This is deliberately the same shape as the regex fallback
// that used to CONSUME it, so the refusal covers exactly the population that branch once accepted
// rather than a narrower guess at it.
// ⚠ Exported ONLY so the refusal contract is testable at all. The branch it guards is not
// reachable through `extractFile` in any probed shape, so a test that went through extraction
// could neither exercise the refusal nor kill a mutant that removed it. Testing the predicate
// directly is weaker than testing a route, and is labelled as such where it is used.
export const QUALIFIED_DECLARATOR_TEXT_RE = /(?:^|[\s*&])(?:[A-Za-z_][\w]*::)+~?[A-Za-z_]\w*\s*\(/u;

function findCppNamedDeclarator(node) {
  if (!node) return null;
  if (CPP_NAME_NODE_TYPES.includes(node.type)) return node;
  const direct = node.childForFieldName?.('declarator');
  if (direct) return findCppNamedDeclarator(direct);
  for (const child of node.namedChildren ?? []) {
    const found = findCppNamedDeclarator(child);
    if (found) return found;
  }
  return null;
}

function postExtractCpp({ tree, source, filePath, nodes }) {
  const refs = [];
  const functionsInFile = nodes.filter(
    (n) => (n.type === 'Function' || n.type === 'Method') && n.file_path === filePath,
  );

  function nodeForEnclosing(fnDef) {
    const label = findEnclosingFunctionLabel(fnDef, source);
    if (!label) return null;
    const startLine = fnDef.startPosition.row + 1;
    const candidates = functionsInFile.filter((n) => n.label === label);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    return candidates.reduce((best, n) =>
      Math.abs(n.start_line - startLine) < Math.abs(best.start_line - startLine) ? n : best,
    );
  }

  function walk(node, ancestors = []) {
    if (node.type === 'call_expression') {
      const fnExpr = node.childForFieldName('function');
      if (fnExpr?.type === 'field_expression') {
        const field = fnExpr.childForFieldName('field');
        const fieldName = nodeText(field, source);
        if (ECS_TERMINATOR_FIELDS.has(fieldName)) {
          const args = node.childForFieldName('arguments');
          if (args) {
            for (const argChild of args.namedChildren) {
              if (argChild.type !== 'lambda_expression') continue;
              const lambdaDecl = argChild.childForFieldName('declarator');
              const plist = lambdaDecl?.childForFieldName?.('parameters')
                ?? lambdaDecl?.namedChildren?.find?.((c) => c.type === 'parameter_list');
              const types = paramTypes(plist, source);
              if (types.length === 0) continue;
              let enclosing = null;
              for (let i = ancestors.length - 1; i >= 0; i -= 1) {
                if (ancestors[i].type === 'function_definition') {
                  enclosing = ancestors[i];
                  break;
                }
              }
              if (!enclosing) continue;
              const ownerNode = nodeForEnclosing(enclosing);
              if (!ownerNode) continue;
              for (const t of types) {
                if (t === 'entity') continue;  // flecs entity handle, not a user type
                refs.push({
                  from_id: ownerNode.id,
                  from_label: ownerNode.label,
                  relation: 'USES_TYPE',
                  target: t,
                  source_file: filePath,
                  source_line: argChild.startPosition.row + 1,
                  confidence: 0.7,
                  extractor: 'cpp',
                });
              }
            }
          }
        }
      }
    }
    for (const c of node.namedChildren) walk(c, [...ancestors, node]);
  }

  walk(tree.rootNode);
  return { refs };
}

// Extract a Method symbol from an in-class method *declaration* (no body) —
// `field_declaration` whose declarator is a `function_declarator`. This covers
// pure-virtual interface methods (`virtual T m() const = 0;`), other virtual
// declarations, and ordinary declared-but-defined-elsewhere member functions.
//
// WHY (P0-5): tree-sitter only emits Method nodes for `function_definition`
// (methods with a `{ ... }` body). Game-engine interfaces (echoes `ISimDomain`
// and its 15 pure-virtuals) declare their virtuals with `= 0` and NO body, so
// the base virtuals were invisible to the graph. Without a base Method node,
// the virtual-override synthesizer has nothing to link FROM. Capturing these
// declarations makes base virtuals first-class nodes — which also helps
// hierarchy/search verbs, not just override synthesis.
//
// Returns null for member-variable `field_declaration`s (declarator is a plain
// `field_identifier`, not a `function_declarator`) so we don't turn fields into
// methods. Returns null for declarations that also have a body — those are
// already captured by the function_definition rule (avoids a duplicate node).
function extractCppMethodDeclSymbol({ node, source }) {
  const declarator = node.childForFieldName('declarator');
  if (!declarator || declarator.type !== 'function_declarator') return null;
  // A function_declarator inside a field_declaration is a declaration-only
  // method (interface/virtual/prototype). The name is the field_identifier (or
  // a destructor_name / operator) inside the function_declarator.
  let nameNode = declarator.childForFieldName('declarator');
  if (!nameNode) {
    nameNode = declarator.namedChildren.find((c) =>
      ['field_identifier', 'identifier', 'destructor_name', 'operator_name', 'qualified_identifier'].includes(c.type));
  }
  const name = nameNode ? nodeText(nameNode, source).trim() : '';
  if (!name) return null;
  return { name, type: 'Method' };
}

// Extract a Class/struct symbol ONLY from a real definition (has a body).
// Audit 2026-06-12 (echoes measurement): a forward declaration `class Foo;` is a
// class_specifier with a name but no body. Extracting it as a full Class node
// spawned duplicate same-named classes across headers, which made out-of-line
// method owner resolution ambiguous — 1072 unresolved `CONTAINS "undefined"`
// edges (the single largest non-denylisted bucket). Skip body-less specifiers;
// if the real definition isn't in the repo, the name is honestly external.
function extractCppClassSymbol({ node, source }) {
  const body = node.childForFieldName('body')
    ?? node.namedChildren.find((c) => c.type === 'field_declaration_list');
  if (!body) return null;
  const nameNode = node.childForFieldName('name');
  const name = nameNode ? nodeText(nameNode, source).trim() : '';
  return name ? { name } : null;
}

function extractCppFunctionSymbol({ node, source }) {
  const declarator = node.childForFieldName('declarator');
  const namedDeclarator = findCppNamedDeclarator(declarator);
  if (namedDeclarator?.type === 'qualified_identifier') {
    // ⛔ THE SCOPE SIDE RECURSED AND THE NAME SIDE DID NOT — that asymmetry was the whole defect.
    //
    // This used to read the scope through `extractQualifiedScopeSegments` (which recurses) while
    // taking the name as raw `nodeText`. tree-sitter NESTS a multi-level qualifier, so for
    // `a::W::render` the name field is itself a `qualified_identifier` holding `W::render`. At ONE
    // level that is harmless; at two or more the terminal is never reached and the `::` leaks
    // straight into the qname (`a.W::render`).
    //
    // ⭐ ROUTING THE WHOLE DECLARATOR THROUGH THE RECURSIVE EXTRACTOR FIXES THREE SHAPES AT ONCE,
    // because that function already knows each of them. Measured before the change:
    //   a::W::~W          -> a.W::~W            destructor terminal swallowed
    //   a::W::operator<<  -> a.W::operator<<    operator terminal swallowed
    //   a::W<T>::render   -> a.W<T>::render     template args NOT stripped on the definition side,
    //                                           while the DECLARATION side already stripped them
    // The template case is the tell: `extractQualifiedScopeSegments` has a `template_type` branch,
    // and the definition path simply never reached it. A "split on the last ::" string fix would
    // have needed three special cases and still got `<T>` wrong.
    //
    // ⚠ The SEGMENTS are kept as distinct objects rather than one flattened string: everything
    // before the terminal is the WRITTEN QUALIFIER (evidence: source qualification), and the last
    // is the SEMANTIC TERMINAL. Lexical namespace scope is a separate carrier, so step C can weigh
    // the two evidence sources rather than seeing one indistinguishable blob.
    const segments = extractQualifiedScopeSegments(namedDeclarator, source);
    const name = (segments.at(-1) ?? '').trim();
    const scopeChain = segments.slice(0, -1);
    const parentClass = scopeChain.at(-1) ?? '';
    const parentClassQname = scopeChain.join('.');
    if (name && parentClass) {
      return {
        name,
        parentClass,
        parentClassQname,
        // ⚠ AST-DERIVED CANONICAL SEGMENTS — NOT VERBATIM SOURCE SPELLING.
        // `extractQualifiedScopeSegments` has a `template_type` branch that recurses into the
        // `name` field, so `W<T>::render` yields the segment `W`. The authority below claims the
        // segments came from walking qualified_identifier/template_type nodes; it does NOT claim
        // byte preservation. If a consumer ever needs exact spelling or template arguments, that
        // is a separate per-segment field with its own named normalization, not an inference from
        // this authority.
        writtenQualifier: scopeChain.map((segment) => ({
          segment,
          authority: 'cpp_qualified_identifier_ast',
        })),
        type: 'Method',
        // ⚠ EXACTLY WHAT `name` USED TO BE — the nested `name` field, not the whole declarator.
        // My first attempt passed the full qualified text, which produced `a::W::~W` where the
        // pre-fix label was `W::~W`. "Preserve the label" means byte-identical to its PRIOR value,
        // not merely "some source spelling"; a label that changed from one qualified form to a
        // longer one is still a changed label, and every label consumer would still have moved.
        displayLabel: nodeText(namedDeclarator.childForFieldName('name'), source).trim(),
      };
    }
  }

  // ★ THE AST ALREADY ANSWERED — DO NOT THROW IT AWAY FOR A REGEX.
  //
  // findCppNamedDeclarator walks the real declarator chain and returns the actual
  // function name. When that name is a plain identifier the code fell THROUGH to
  // the text fallback below, which re-parses the declarator's SOURCE TEXT — and
  // that text includes the parameter list, defaults and all.
  //
  // Measured (the field test, 2026-08-02) on:
  //   inline CylindricalPositionId cylindricalIdFromWorldPos(
  //       const glm::vec3& worldPosVoxels, ...,
  //       const glm::vec3& spinAxis = glm::vec3(0, 1, 0), ...)
  // The AST returned `cylindricalIdFromWorldPos`. The fallback regex then matched
  // `glm::vec3(` — from the DEFAULT ARGUMENT — and named the function `vec3` with
  // parent class `glm`, which also flipped its type from Function to Method.
  //
  // ★ AND IT SILENTLY DISABLED A WORKING FEATURE. worldbuf.glsl also defines
  // cylindricalIdFromWorldPos, so this is a C++/GLSL duplicate pair — exactly what
  // the cross-language duplicate detector exists to surface. It could not fire,
  // because the C++ node was not labelled with the shared name. The detector's
  // SILENCE is indistinguishable from "no duplicate exists": a missing label reads
  // as a missing relationship.
  //
  // The text fallback stays for shapes the AST cannot resolve (macro-mangled
  // declarators), but it is now genuinely a FALLBACK rather than an override.
  // ★ A DESTRUCTOR'S NAME IS NOT ITS IDENTIFIER. `~GameHUD()` parses as
  // destructor_name{ "~", identifier "GameHUD" }, so taking the identifier drops
  // the tilde and renames the destructor to its class. Caught by diffing whole-repo
  // extraction before/after this fix: 20 destructors silently lost their `~`.
  //
  // The test that should have caught it did not, and the reason is worth keeping:
  // it used `MyClass::~MyClass`, which is a QUALIFIED name and takes the branch
  // above — so it passed without ever exercising this path. A test that passes for
  // the wrong reason is indistinguishable from one that passes for the right one.
  const AST_NAME_TYPES = new Set(['identifier', 'field_identifier', 'destructor_name', 'operator_name']);
  if (namedDeclarator && AST_NAME_TYPES.has(namedDeclarator.type)) {
    const astName = nodeText(namedDeclarator, source).trim();
    if (astName) return { name: astName };
  }

  const declaratorText = nodeText(declarator, source);

  // ⛔ THE QUALIFIED REGEX FALLBACK IS DELETED, AND THIS REFUSES IN ITS PLACE.
  //
  // There used to be a second producer of qualifier segments here: a regex splitting declarator
  // TEXT on `::`. It was removed because NO INPUT REACHED IT. 28 shapes were probed — plain,
  // templated, destructor, operator, conversion operator, ctor-with-init-list, const/ref-qualified,
  // trailing return, function-pointer and array returns, nested classes, anonymous namespaces,
  // macro-prefixed declarators and several deliberately malformed. Every qualified shape was caught
  // by the AST branch above; every macro-mangled shape produced no qualified symbol at all.
  //
  // A producer no input reaches cannot be killed by mutating it: the mutant that stamped its
  // segments with the AST authority was pre-registered as expected-inert, run, and SURVIVED. So it
  // could never carry a positive path, a discriminating control, or a defensible semantic claim,
  // while still enlarging the authority surface every downstream consumer has to reason about.
  //
  // ⚠ FAIL CLOSED, NOT THROUGH. Text that still LOOKS qualified must not fall through to the
  // unqualified matcher below and quietly become a top-level Function — that would turn
  // `Widget::render` into a free function named `render`, inventing a symbol that does not exist
  // and hiding the extraction gap. Refusing yields no symbol, which is recoverable and visible.
  // If a real input ever needs regex recovery, reintroduce it with that exact reachable fixture,
  // a typed lower authority, and a killable differential — not on the strength of this comment.
  if (QUALIFIED_DECLARATOR_TEXT_RE.test(declaratorText)) return null;

  const nameMatch = declaratorText.match(/(~?[A-Za-z_]\w*)\s*\(/u);
  if (!nameMatch) return null;
  return { name: nameMatch[1] };
}

// A dllexport/visibility macro sitting between `class`/`struct`/`union` and the
// type name — `class MYLIB_API Widget { … }` — makes tree-sitter read the whole
// declaration as something else, and the class AND EVERY MEMBER disappear from
// the graph. Measured 2026-07-26: `class MYLIB_API Widget { void Draw(); };`
// extracts NOTHING, with or without a base-clause and with or without macro
// arguments, while a plain `class Widget` extracts fine. Damage is contained to
// that class (a later class in the same file survives), which is exactly why it
// goes unnoticed — a repo using an export macro silently loses those types, and
// "no callers" on their methods is then false absence.
//
// Fix: blank the macro token with the SAME NUMBER OF SPACES so every byte offset
// (and therefore every reported line/column) is preserved, and let tree-sitter
// see `class           Widget`.
//
// The matcher is structural, not a macro list. Three guards, each added because
// a looser rule was measured corrupting real code:
//
//  1. The declaration must OPEN A BODY (`{`) or a base-clause (`:`), optionally
//     via `final`. `struct RECT r;` is a valid C elaborated-type variable
//     declaration, lexically identical to a class head; without this the rule
//     blanked `RECT` and destroyed a real type reference. A forward declaration
//     `class MYLIB_API W;` is skipped for the same reason — it declares no
//     members, so nothing is lost, while the damage fixed here (class + every
//     member vanishing) only ever happens to a definition with a body.
//  2. The keyword must start a LINE (optionally indented, optionally after a
//     `template<...>` head). Without this, `void f() { struct POINT_T p {1,2}; }`
//     — an elaborated type with brace-init — matched, blanking the type and
//     inventing a phantom class named after the variable.
//  3. Matching runs over comment/string-BLANKED text, so a macro mentioned in a
//     literal or a commented-out declaration cannot fire.
//
// `final` is explicitly allowed between the name and the body: `class API_X W
// final : public B {` is common on exported types, and omitting it left the
// original bug fully intact for that spelling.
const CLASS_HEAD_MACRO_RE = new RegExp(
  '(^|\\n)([ \\t]*)((?:template\\s*<[^>\\n]{0,200}>\\s*)?)'   // line start (+ optional template head)
  + '(class|struct|union)(\\s+)'                              // keyword
  + '([A-Z][A-Z0-9_]{2,})(\\s*\\([^)\\n]{0,200}\\))?'         // the macro (+ optional arg list)
  + '(\\s+)([A-Za-z_]\\w*)'                                   // the real type name
  + '(?=(?:\\s+final)?\\s*[{:])',                             // ...then a body / base-clause
  'g',
);

// `struct POINT_T p {1,2};` — an elaborated type with BRACE INITIALIZATION — is
// still lexically identical to a class head even at line start, and blanking it
// invents a phantom class named after the variable. A brace-INIT body is a flat
// value list: it closes on the same line and contains no `;` (no member
// declarations). A class body either spans lines or declares members. Anything
// we cannot classify is treated as a class head (the rule's whole purpose), so
// this only rejects the unambiguous initializer shape.
// Decide whether `KEYWORD MACRO Name { … }` is a class DEFINITION or a variable
// declaration with brace initialization (`struct POINT_T p {1,2};`). The two are
// lexically identical, so this looks at what the body CONTAINS, using a
// depth-aware scan — the naive "no `;` and no newline" test was wrong in both
// directions: it called `struct TIMESPEC ts {\n0,0\n};` a class (inventing a
// phantom class named after the variable) and `struct H h { [](){ f(); } };` a
// class (the lambda's `;`), while missing real classes.
//
// A class body declares things: it has an access specifier, or a `;` at the
// body's own brace depth. An initializer is a flat value list; a lambda's inner
// `;` sits deeper, so depth is what separates them.
//
// Deliberate bias: anything not positively identified as a class body is left
// ALONE. Failing to blank costs the original bug for that spelling; blanking a
// declaration corrupts working code and fabricates symbols. An EMPTY body is
// therefore also left alone — `T x{}` value-init is common, while an empty class
// has no members to lose.
function looksLikeClassBody(text, fromIndex) {
  const open = text.indexOf('{', fromIndex);
  if (open === -1) return false;
  // A base-clause (`: public B {`) can only be a class head.
  if (text.slice(fromIndex, open).includes(':')) return true;

  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') { depth += 1; continue; }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return false;   // body ended, nothing class-like found
      continue;
    }
    if (depth !== 1) continue;         // only inspect the body's own level
    if (ch === ';') return true;       // a member declaration
    if (ch === ':' && /\b(public|private|protected)\s*$/.test(text.slice(Math.max(0, i - 12), i))) {
      return true;                     // an access specifier
    }
  }
  return false;                        // unbalanced — do not touch
}

export function blankCppClassHeadMacros(source) {
  if (typeof source !== 'string') return source;
  if (!/\b(?:class|struct|union)\b/.test(source)) return source;

  const masked = blankCommentsAndStrings(source, 'cpp');
  // Collect spans first and rebuild ONCE. Splicing per match re-copied the whole
  // file each time: measured 840ms on a 400KB file with 8000 matches, and 73ms
  // on a 950KB file — comparable to the tree-sitter parse it feeds.
  const spans = [];
  for (const m of masked.matchAll(CLASS_HEAD_MACRO_RE)) {
    const [, nl, indent, tmpl, kw, gap1, macro, args] = m;
    if (!looksLikeClassBody(masked, m.index + m[0].length)) continue;
    const start = m.index + nl.length + indent.length + tmpl.length + kw.length + gap1.length;
    spans.push([start, start + macro.length + (args ? args.length : 0)]);
  }
  if (spans.length === 0) return source;

  const parts = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    parts.push(source.slice(cursor, start), ' '.repeat(end - start));
    cursor = end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

export default {
  language: 'cpp',
  parser: Cpp,
  preParse: blankCppClassHeadMacros,
  postExtract: postExtractCpp,
  normalizeCallTarget: normalizeCppCallTarget,
  extensions: treeSitterExtensions('cpp'),
  confidence: {
    node: 0.6,
    import: 0.6,
    call: 0.6,
  },
  symbols: [
    { type: 'Class', nodeTypes: ['class_specifier', 'struct_specifier'], extractSymbolInfo: extractCppClassSymbol, confidence: 0.7 },
    {
      type: 'Function',
      nodeTypes: ['function_definition'],
      extractSymbolInfo: extractCppFunctionSymbol,
      signatureFields: ['declarator'],
      confidence: 0.6,
    },
    { type: 'Method', nodeTypes: ['function_definition'], parentTypes: ['class_specifier', 'struct_specifier', 'field_declaration_list'], descendantTypes: ['identifier'], confidence: 0.6 },
    // P0-5: in-class method *declarations* (pure-virtual + prototypes). Only
    // fires for field_declarations whose declarator is a function_declarator
    // (extractCppMethodDeclSymbol returns null otherwise), so member variables
    // stay out. Lower confidence (0.55) than a defined method — it's a
    // declaration, the definition may live elsewhere.
    // #25: a constructor or destructor declared in the class has no return type, so tree-sitter makes it a
    // `declaration`, not a `field_declaration`. `Window(SDL_Window*, WindowConfig) noexcept;`, `explicit Window(int);`
    // and `~Window() noexcept;` made no node, and `find Window` missed them. Same symbol rule: a declaration whose
    // declarator is not a function stays out.
    {
      type: 'Method',
      nodeTypes: ['field_declaration', 'declaration'],
      parentTypes: ['field_declaration_list'],
      extractSymbolInfo: extractCppMethodDeclSymbol,
      signatureFields: ['declarator'],
      confidence: 0.55,
    },
    { type: 'Type', nodeTypes: ['enum_specifier', 'type_alias_declaration'], field: 'name', confidence: 0.7 },
    { type: 'Module', nodeTypes: ['namespace_definition'], field: 'name', confidence: 0.7 },
  ],

  // ⛔ LEXICAL SCOPE IS OPT-IN PER LANGUAGE, AND DELIBERATELY NOT `parent_class`.
  //
  // A `namespace_definition` already produces a Module node above — but a Module never advances
  // the scope chain in `visit()`, which only advances on Class. So `alpha::W::go` and `beta::W::go`
  // came out byte-identical: the one thing distinguishing them lived in a node the qname never
  // consulted.
  //
  // ⛔ AND ROUTING IT THROUGH `parent_class` WOULD CORRUPT DATA, not merely misname a field.
  // generic.js derives `Function` -> `Method` from `parentClassLabel` being truthy, so every free
  // function inside a namespace would silently become a Method, and that flows on into containment
  // edges, fingerprints and test detection. Hence a separate channel.
  //
  // Only languages that declare this get scope composition; every other language's qnames stay
  // byte-identical. That is a hard acceptance gate, not an aspiration.
  lexicalScope: [
    { nodeTypes: ['namespace_definition'], field: 'name' },
  ],
  refs: {
    imports: [{ nodeTypes: ['preproc_include'], field: 'path', confidence: 0.6 }],
    calls: [{ nodeTypes: ['call_expression'], field: 'function', confidence: 0.6 }],
    extends: [{ nodeTypes: ['base_class_clause'], descendantTypes: ['type_identifier'], confidence: 0.6 }],
    references: [],
  },
};
