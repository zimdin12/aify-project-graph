import { treeSitterExtensions } from '../../language-registry.js';
import Php from 'tree-sitter-php';

import { nodeText } from '../walker.js';

// Laravel-style facade map. Calls like `Cache::get('key')` are static-looking
// but at runtime resolve to a concrete manager class. We emit a REFERENCES
// edge from the source file to the underlying class so `graph_callers` on
// e.g. CacheManager shows up wherever Cache::* is used. Unresolved facade
// targets surface as External boundary nodes (item 2 / dev's Wave 2.2).
const FACADE_MAP = new Map([
  ['Cache', 'Illuminate\\Cache\\CacheManager'],
  ['DB', 'Illuminate\\Database\\DatabaseManager'],
  ['Log', 'Illuminate\\Log\\LogManager'],
  ['Route', 'Illuminate\\Routing\\Router'],
  ['Auth', 'Illuminate\\Auth\\AuthManager'],
  ['Session', 'Illuminate\\Session\\SessionManager'],
  ['Storage', 'Illuminate\\Filesystem\\FilesystemManager'],
  ['View', 'Illuminate\\View\\Factory'],
  ['Config', 'Illuminate\\Config\\Repository'],
  ['Event', 'Illuminate\\Events\\Dispatcher'],
  ['Queue', 'Illuminate\\Queue\\QueueManager'],
  ['Request', 'Illuminate\\Http\\Request'],
  ['Response', 'Illuminate\\Routing\\ResponseFactory'],
  ['Str', 'Illuminate\\Support\\Str'],
  ['Arr', 'Illuminate\\Support\\Arr'],
  ['Schema', 'Illuminate\\Database\\Schema\\Builder'],
  ['Artisan', 'Illuminate\\Console\\Application'],
  ['Hash', 'Illuminate\\Hashing\\HashManager'],
  ['Gate', 'Illuminate\\Auth\\Access\\Gate'],
  ['Mail', 'Illuminate\\Mail\\Mailer'],
  // Added 2026-04-27 after Laravel-install audit — these 14 facades cover
  // most of the remaining real-world hit rate on a typical 50k LoC app.
  ['Validator', 'Illuminate\\Validation\\Factory'],
  ['Crypt', 'Illuminate\\Encryption\\Encrypter'],
  ['Cookie', 'Illuminate\\Cookie\\CookieJar'],
  ['File', 'Illuminate\\Filesystem\\Filesystem'],
  ['URL', 'Illuminate\\Routing\\UrlGenerator'],
  ['Url', 'Illuminate\\Routing\\UrlGenerator'],
  ['Notification', 'Illuminate\\Notifications\\ChannelManager'],
  ['Bus', 'Illuminate\\Bus\\Dispatcher'],
  ['Broadcast', 'Illuminate\\Broadcasting\\BroadcastManager'],
  ['Date', 'Illuminate\\Support\\DateFactory'],
  ['Lang', 'Illuminate\\Translation\\Translator'],
  ['Password', 'Illuminate\\Auth\\Passwords\\PasswordBrokerManager'],
  ['Redirect', 'Illuminate\\Routing\\Redirector'],
  ['Redis', 'Illuminate\\Redis\\RedisManager'],
  ['Http', 'Illuminate\\Http\\Client\\Factory'],
  ['Process', 'Illuminate\\Process\\Factory'],
]);

// Eloquent relationship methods. When a model method calls `$this->hasMany(Foo::class)`
// the related class is a real cross-model dependency that the resolver was
// missing entirely (showed up as 0% resolved on Laravel audit). Emitting
// USES_TYPE from the owning model class to the related model recovers the
// model-relationship layer of the graph.
const ELOQUENT_RELATIONSHIP_METHODS = new Set([
  'hasOne', 'hasMany', 'belongsTo', 'belongsToMany',
  'hasOneThrough', 'hasManyThrough',
  'morphOne', 'morphMany', 'morphTo', 'morphedByMany', 'morphToMany',
]);

// Eloquent dispatch methods that take a class-string (job/event/notification).
// `Bus::dispatch(SendEmail::class)`, `Event::dispatch(UserCreated::class)`,
// `Notification::send($user, new WelcomeNotification(...))` — all create real
// REFERENCES the graph was missing.
const DISPATCH_METHODS = new Set([
  'dispatch', 'dispatchSync', 'dispatchNow', 'dispatchAfterResponse',
  'fire', 'send', 'broadcast', 'notify',
]);

// Post-extract: adds refs for three Laravel/PHP dynamic-dispatch patterns
// that don't fit the per-node rule system cleanly.
//   (a) app(Foo::class) / resolve(Foo::class) → REFERENCES to Foo
//   (b) Facade::method() where Facade is in FACADE_MAP → REFERENCES to the
//       underlying manager class (noisy if many facades; lets agents still
//       find "what uses Cache?")
//   (c) Constructor injection: public function __construct(UserService $svc)
//       → USES_TYPE from the enclosing class to UserService
// All three are static, conservative, and Laravel-neutral (rules fire on
// pattern shape, not project type — false positives are rare because the
// shapes are specific).
function postExtractPhp({ tree, source, filePath, fileNode, nodes, refs: walkerRefs = [] }) {
  const refs = [];
  // Map class nodes in this file by the class's start line so we can attach
  // constructor-injection USES_TYPE to the right Class.
  const classesInFile = nodes.filter((n) => n.type === 'Class' && n.file_path === filePath);

  function classAtLine(line) {
    // Class whose start_line <= line <= end_line (pick the innermost by
    // tightest range, handles nested class in interface).
    let best = null;
    for (const c of classesInFile) {
      if (c.start_line <= line && line <= c.end_line) {
        if (!best || (c.end_line - c.start_line) < (best.end_line - best.start_line)) {
          best = c;
        }
      }
    }
    return best;
  }

  function extractClassNameFromConstAccess(node) {
    // class_constant_access_expression shape: Foo::class
    // Children: [class, ::, identifier("class")]. Class is either `name` or
    // a qualified_name.
    const scope = node.namedChildren.find((c) => c.type === 'name' || c.type === 'qualified_name');
    if (!scope) return '';
    return nodeText(scope, source).trim();
  }

  function walk(node) {
    // (a) app(Foo::class) or resolve(Foo::class)
    if (node.type === 'function_call_expression') {
      const fnNode = node.childForFieldName('function');
      const fnName = nodeText(fnNode, source).trim();
      if (fnName === 'app' || fnName === 'resolve' || fnName === 'make') {
        const args = node.childForFieldName('arguments');
        if (args) {
          for (const arg of args.namedChildren) {
            // arg is `argument`, inner is the actual expression
            const inner = arg.namedChildren[0] ?? arg;
            if (inner?.type === 'class_constant_access_expression') {
              const target = extractClassNameFromConstAccess(inner);
              if (target) {
                refs.push({
                  from_id: fileNode.id,
                  from_label: fileNode.label,
                  relation: 'REFERENCES',
                  target,
                  source_file: filePath,
                  source_line: node.startPosition.row + 1,
                  confidence: 0.7,
                  extractor: 'php',
                });
              }
            }
          }
        }
      }
    }

    // (a2) Eloquent relationships and dispatch sugar.
    //   $this->hasMany(Token::class)     → USES_TYPE owner → Token
    //   $this->belongsTo(User::class)    → USES_TYPE owner → User
    //   $this->dispatch(SendEmail::class)→ REFERENCES file → SendEmail
    // First class-string argument is what we care about; bare-string targets
    // ('App\Foo') are ignored to avoid false positives on string keys.
    if (node.type === 'member_call_expression' || node.type === 'scoped_call_expression') {
      const nameNode = node.childForFieldName('name');
      const methodName = nodeText(nameNode, source).trim();
      const isRelation = ELOQUENT_RELATIONSHIP_METHODS.has(methodName);
      const isDispatch = DISPATCH_METHODS.has(methodName);
      if (isRelation || isDispatch) {
        const args = node.childForFieldName('arguments');
        if (args && args.namedChildren.length > 0) {
          for (const arg of args.namedChildren) {
            const inner = arg.namedChildren[0] ?? arg;
            if (inner?.type === 'class_constant_access_expression') {
              const target = extractClassNameFromConstAccess(inner);
              if (!target) continue;
              const line = node.startPosition.row + 1;
              if (isRelation) {
                const owner = classAtLine(line);
                if (owner) {
                  refs.push({
                    from_id: owner.id, from_label: owner.label,
                    relation: 'USES_TYPE', target,
                    source_file: filePath, source_line: line,
                    confidence: 0.85, extractor: 'php',
                  });
                }
              } else {
                refs.push({
                  from_id: fileNode.id, from_label: fileNode.label,
                  relation: 'REFERENCES', target,
                  source_file: filePath, source_line: line,
                  confidence: 0.7, extractor: 'php',
                });
              }
              break; // first class arg only
            }
          }
        }
      }
    }

    // (b) Facade::method() — scoped_call_expression with scope matching FACADE_MAP.
    // Strip the leading `\` that tree-sitter-php preserves for root-namespaced
    // facade calls like `\DB::select(...)` and `\Log::error(...)` — work-api
    // writes facades this way consistently and we were missing 481 calls.
    if (node.type === 'scoped_call_expression') {
      const scopeNode = node.childForFieldName('scope');
      const rawScope = nodeText(scopeNode, source).trim();
      const scopeText = rawScope.replace(/^\\+/, '');
      if (FACADE_MAP.has(scopeText)) {
        const realClass = FACADE_MAP.get(scopeText);
        refs.push({
          from_id: fileNode.id,
          from_label: fileNode.label,
          relation: 'REFERENCES',
          target: realClass,
          source_file: filePath,
          source_line: node.startPosition.row + 1,
          confidence: 0.65,
          extractor: 'php',
        });
      }
    }

    // (c) Method parameters with type hints → USES_TYPE from enclosing class.
    // Originally __construct only (classic DI); extended to all methods since
    // typed parameters on any method are real class-level dependencies
    // (e.g. public function store(UserService $svc, Request $req)). Same
    // primitive skip list, same confidence.
    if (node.type === 'method_declaration') {
      const params = node.childForFieldName('parameters');
      const methodLine = node.startPosition.row + 1;
      const ownerClass = classAtLine(methodLine);
      if (params && ownerClass) {
        for (const p of params.namedChildren) {
          // simple_parameter or property_promotion_parameter — both can have a type.
          const typeNode = p.childForFieldName('type');
          if (!typeNode) continue;
          // Named type — can be a union/intersection/simple. Walk for `name` / `qualified_name`.
          const names = [];
          const queue = [typeNode];
          while (queue.length) {
            const cur = queue.shift();
            if (cur.type === 'name' || cur.type === 'qualified_name' || cur.type === 'named_type') {
              if (cur.type === 'named_type') {
                queue.push(...cur.namedChildren);
              } else {
                names.push(nodeText(cur, source).trim());
              }
            } else {
              queue.push(...cur.namedChildren);
            }
          }
          for (const typeName of names) {
            if (!typeName) continue;
            if (['string', 'int', 'float', 'bool', 'array', 'object', 'mixed', 'void', 'null', 'iterable', 'callable', 'self', 'static', 'parent'].includes(typeName.toLowerCase())) continue;
            refs.push({
              from_id: ownerClass.id,
              from_label: ownerClass.label,
              relation: 'USES_TYPE',
              target: typeName,
              source_file: filePath,
              source_line: methodLine,
              confidence: 0.8,
              extractor: 'php',
            });
          }
        }
      }
    }

    for (const child of node.namedChildren) walk(child);
  }

  walk(tree.rootNode);

  // ⛔ A REFERENCE TO AN ALIAS IS A REFERENCE TO WHAT IT IMPORTS (#4). Applied to the walker's refs as well as these,
  // deliberately, because the walker cannot know the file's aliases: `B` in `run(B $b)` or `extends B` is the class
  // `use App\Services\Billing as B` names, and left as `B` it resolves to nothing or to an unrelated class B.
  const aliases = aliasesOf(tree, source);
  if (aliases.size > 0) {
    for (const ref of [...walkerRefs, ...refs]) {
      if (CLASS_NAMING_RELATIONS.has(ref.relation) && aliases.has(ref.target)) ref.target = aliases.get(ref.target);
    }
  }
  return { refs };
}

// Relations whose target is a class name, so an alias in it stands for the imported class.
const CLASS_NAMING_RELATIONS = new Set(['USES_TYPE', 'REFERENCES', 'EXTENDS', 'IMPLEMENTS']);


// PHP's module identity is its `namespace` directive, not its file path. So
// `app/Models/User.php` with `namespace App\Models;` has module qname
// `App.Models.User` — matching what `use App\Models\User;` in another file
// normalizes to. Without this hook the path-based default gives lowercase
// `app.Models.User` and imports never resolve.
function moduleFromAst({ tree, source, filePath, defaultLabel }) {
  const root = tree.rootNode;
  const ns = root.namedChildren.find((c) => c.type === 'namespace_definition');
  if (!ns) return defaultLabel;
  const nameNode = ns.childForFieldName('name') || ns.namedChildren.find((c) => c.type === 'namespace_name');
  if (!nameNode) return defaultLabel;
  const namespace = source.slice(nameNode.startIndex, nameNode.endIndex).trim();
  if (!namespace) return defaultLabel;
  // Take the file's basename (without .php) as the final segment, matching
  // PHP's convention that class Foo lives in Foo.php under the namespace.
  const base = filePath.replace(/\\/g, '/').split('/').pop().replace(/\.php$/i, '');
  return `${namespace.replace(/\\/g, '.')}.${base}`;
}

// One `use` clause as { name, alias }: the imported name (its first named child), and the local name written after
// `as`, or null. `use X as Y` imports X; the clause's whole text "X as Y" names nothing and never resolved (#4).
function useClause(clause, source) {
  const asAt = clause.children.findIndex((child) => child.type === 'as');
  const aliasNode = asAt === -1 ? null : clause.children.slice(asAt + 1).find((child) => child.isNamed);
  return { name: nodeText(clause.namedChildren[0], source).trim(), alias: aliasNode ? nodeText(aliasNode, source).trim() : null };
}

/** Every `use` clause of one declaration, single or grouped (`use App\{A as X, B}`), with its full name. */
function useClausesOf(node, source) {
  const clause = node.namedChildren.find((child) => child.type === 'namespace_use_clause');
  if (clause) return [useClause(clause, source)];
  const baseNode = node.namedChildren.find((child) => child.type === 'namespace_name');
  const groupNode = node.namedChildren.find((child) => child.type === 'namespace_use_group');
  if (!baseNode || !groupNode) return [];
  const base = nodeText(baseNode, source);
  return groupNode.namedChildren
    .filter((child) => child.type === 'namespace_use_clause')
    .map((child) => { const one = useClause(child, source); return { ...one, name: `${base}\\${one.name}` }; });
}

function extractImportTargets({ node, source }) {
  return useClausesOf(node, source).map((clause) => clause.name);
}

/** This file's aliases, local name -> the name it imports. */
function aliasesOf(tree, source) {
  const aliases = new Map();
  for (const node of tree.rootNode.descendantsOfType('namespace_use_declaration')) {
    for (const { name, alias } of useClausesOf(node, source)) if (alias) aliases.set(alias, name);
  }
  return aliases;
}

export default {
  language: 'php',
  parser: Php.php ?? Php,
  extensions: treeSitterExtensions('php'),
  moduleFromAst,
  postExtract: postExtractPhp,
  testDetector: ({ label, resolvedType }) =>
    ['Function', 'Method'].includes(resolvedType) && /^test/u.test(label),
  confidence: {
    node: 0.75,
    import: 0.75,
    call: 0.75,
  },
  symbols: [
    // class, trait, enum all define a named container with methods.
    // Keeping them as type: 'Class' avoids a schema change while still
    // routing methods into them as parentClass via the generic walker.
    {
      type: 'Class',
      nodeTypes: ['class_declaration', 'trait_declaration', 'enum_declaration', 'interface_declaration'],
      field: 'name',
    },
    {
      type: 'Function',
      nodeTypes: ['function_definition', 'method_declaration'],
      field: 'name',
      signatureFields: ['parameters'],
    },
  ],
  refs: {
    imports: [
      {
        nodeTypes: ['namespace_use_declaration'],
        extractTargets: extractImportTargets,
      },
    ],
    calls: [
      { nodeTypes: ['function_call_expression'], field: 'function' },
      // Method call on an object: $obj->method(), $this->service->doThing()
      { nodeTypes: ['member_call_expression'], field: 'name' },
      // Static method / class constant call: Class::method(), Facade::get()
      { nodeTypes: ['scoped_call_expression'], field: 'name' },
      // Nullsafe method call (PHP 8+): $obj?->method()
      { nodeTypes: ['nullsafe_member_call_expression'], field: 'name' },
    ],
    extends: [{ nodeTypes: ['base_clause'], descendantTypes: ['name'] }],
    implements: [
      { nodeTypes: ['class_interface_clause'], descendantTypes: ['name'] },
      // `use SomeTrait;` inside a class body. Semantically this is trait
      // composition (mixin), not interface implementation. We reuse the
      // IMPLEMENTS edge as an intentional approximation to avoid a schema
      // change; if/when we introduce a USES_TRAIT relation, this rule should
      // switch to it. Scoped to parentTypes=['declaration_list'] so we do not
      // catch the top-of-file `namespace_use_declaration` (the import form).
      { nodeTypes: ['use_declaration'], parentTypes: ['declaration_list'], descendantTypes: ['name'] },
    ],
    // The generic default (identifier / type_identifier / name) minus two kinds of name that are not references to a
    // declared symbol (#15, docs/evidence/issue-15-php-final-edges/):
    //   - the `name` inside `$variable` (variable_name > name): every local and parameter became a REFERENCES, and the
    //     resolver bound `$users`, `$editor`, ... to the same-named method;
    //   - a property read's name (`$user->id`, `$x?->path`): bound to whichever class has a method of that name, e.g.
    //     `$user->id` to ExternalBaseSessionGuard::id().
    // Together 2521 REFERENCES edges on BookStack landed on a method this way. A method CALL is unaffected (its name
    // sits under member_call_expression), and so is an Eloquent relation read through a property, which this name-only
    // binding never proved anyway.
    references: [{
      nodeTypes: ['identifier', 'type_identifier', 'name'],
      excludeParentTypes: ['variable_name', 'member_access_expression', 'nullsafe_member_access_expression'],
    }],
  },
};
