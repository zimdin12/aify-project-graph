import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import { ensureFresh } from '../../../mcp/stdio/freshness/orchestrator.js';
import { openExistingDb } from '../../../mcp/stdio/storage/db.js';
import { answerProviderRequest } from '../../../scripts/lib/provider-worker.mjs';

const validate = new Ajv({ strict: false }).compile(JSON.parse(readFileSync(new URL('../../../docs/schemas/provider-answer.v1.schema.json', import.meta.url))));
const root = mkdtempSync(join(tmpdir(), 'impact-'));
const dbPath = join(root, '.aify-graph/graph.sqlite');
const manifestPath = join(root, '.aify-graph/manifest.json');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const file = path => ({ project: basename(root), kind: 'file', path, name: basename(path) });
const method = parentClass => ({ ...file('views.js'), kind: 'method', name: 'render', parentClass });
const change = (anchor, changeId = 'c') => ({ changeId, operation: 'modified', anchor });
const watch = (anchor, watchId = 'w') => ({ watchId, anchor });
let head, original, before;
const request = patch => ({ expectedHead: head, watchRevision: 'rev', changes: [change(file('source.js'))], watches: [watch(file('caller.js'))], ...patch });
async function ask(patch = {}) {
  const out = await answerProviderRequest({ id: 'one', call: 'impact', repoRoot: root, args: request(patch) });
  expect(out.provenance.exhaustive).toBe(false);
  expect(validate(out), JSON.stringify(validate.errors)).toBe(true);
  return out;
}
async function value(patch) {
  const out = await ask(patch);
  expect(out.ok, out.problem).toBe(true);
  return out.value;
}
beforeAll(async () => {
  const write = (p, s) => writeFileSync(join(root, p), s);
  write('.gitignore', '.aify-graph/\n');
  write('source.js', 'export function first() {}\nexport function leaf() { return 1; }\n');
  write('bridge.js', "import { leaf } from './source.js';\nexport function middle() { return leaf(); }\n");
  write('caller.js', "import { middle } from './bridge.js';\nexport function caller() { return middle(); }\n");
  write('views.js', 'export class Header { render() {} }\nexport class Footer { render() {} }\n');
  write('same.js', 'export function same() { return 1; }');
  write('client.js', "import { same } from './same.js';\nexport function client() { return same(); }");
  write('legacy.js', 'export function legacy() {}');
  write('wide.js', 'export function seed() {}');
  write('broken.js', 'export function broken( {\n');
  write('base.js', 'export function base() {}');
  write('other.js', 'export function other() {}');
  write('check.test.js', "import { leaf } from './source.js';\nexport function check() {}\nexport { leaf };\n");
  // Links that rest on a name: assert.match() is not Router.match, and a local variable is not a function elsewhere.
  write('router.js', 'export class Router { match() { return 1; } }\nexport function rows() { return []; }\n');
  write('uses-router.js', "import { Router } from './router.js';\nexport function served() { return new Router().match(); }\n");
  write('unrelated.js', "import assert from 'node:assert';\nexport function checked(a) { const rows = a; assert.match(a, /x/); return rows; }\n");
  // C++: the link points at the .cpp file, and the caller includes the header.
  write('pump.h', '#pragma once\nclass Pump {\npublic:\n  int start(int a);\n  static int stop();\n};\nint drain(\n  int a);\n');
  write('pump.cpp', '#include "pump.h"\nint Pump::start(int a) { return a; }\nint drain(int a) { return a; }\n');
  write('more.cpp', '#include "pump.h"\nint Pump::stop() { return 0; }\n');
  write('includes.cpp', '#include "pump.h"\nint includes(Pump& p) { return p.start(1) + drain(2) + Pump::stop(); }\n');
  write('elsewhere.cpp', 'int elsewhere() { return drain(3); }\n');
  // The class of a method has to be a class: utility.h has a function with that name.
  write('reactor.h', '#pragma once\nstruct Reactor { static int coolant(); };\n');
  write('utility.h', '#pragma once\nnamespace factory { inline int Reactor() { return 8; } }\n');
  write('pieces.cpp', '#include "reactor.h"\n#include "utility.h"\nint Reactor::coolant() { return factory::Reactor(); }\n');
  write('real.cpp', '#include "reactor.h"\nint real() { return Reactor::coolant(); }\n');
  write('client.cpp', '#include "utility.h"\nint client() { return coolant(); }\n');
  // PHP and Go see what is declared in their own namespace without an import. A method of the same name is still only a name.
  mkdirSync(join(root, 'models')); mkdirSync(join(root, 'pkg')); mkdirSync(join(root, 'cmd'));
  write('models/Owner.php', '<?php\nnamespace Models;\nclass Owner { public function label() { return 1; } }\n');
  write('models/Boat.php', '<?php\nnamespace Models;\nclass Boat { public function owner() { return $this->belongsTo(Owner::class); } }\n');
  write('models/Dinghy.php', '<?php\nnamespace Models;\nclass Dinghy { public function sign() { return (new Owner())->label(); } }\n');
  write('models/Pirate.php', '<?php\nnamespace Other;\nclass Pirate { public function owner() { return Owner::class; } }\n');
  write('models/Guest.php', '<?php\nnamespace Other;\nuse Models\\Owner;\nclass Guest { public function owner() { return Owner::class; } }\n');
  write('cmd/Mate.php', '<?php\nnamespace Models;\nclass Mate { public function owner() { return Owner::class; } }\n');
  write('models/Buoy.php', '<?php\nnamespace Models;\nclass Buoy { public function text($x) { return $x->label(); } }\n');
  write('cmd/Notice.php', '<?php\nnamespace Cmd;\nfunction notice() { return Owner::class; }\n');
  write('pkg/tide.go', 'package pkg\n\nfunc Tide() int { return 1 }\n');
  write('pkg/moon.go', 'package pkg\n\nfunc Moon() int { return Tide() }\n');
  // An index.go or index file has its folder's name in the index. A PHP file without a namespace has the name of its path.
  mkdirSync(join(root, 'Dock')); mkdirSync(join(root, 'far'));
  write('pkg/index.go', 'package pkg\n\nfunc Index() int { return Tide() }\n');
  write('far/index.go', 'package far\n\nfunc Level() int { return 1 }\n');
  write('cmd/index.go', 'package cmd\n\nfunc Reads() int { return Level() }\n');
  write('far/Crane.php', '<?php\nnamespace Dock;\nclass Crane {}\n');
  write('Dock/globals.php', '<?php\nfunction globals() { return Crane::class; }\n');
  write('cmd/run.go', 'package cmd\n\nfunc Run() int { return Tide() }\n');
  git('init','-q'); git('add','-A'); git('-c','user.name=t','-c','user.email=t@t','commit','-qm','fixture');
  head = git('rev-parse','HEAD');
  const none = await ask();
  expect(none.value?.reasonCode, none.problem).toBe('no_index');
  expect(existsSync(join(root,'.aify-graph'))).toBe(false);
  await ensureFresh({ repoRoot: root });
  original = readFileSync(manifestPath);
  // Deliberately plant a dispatch fork and test edge. The two-hop JavaScript calls are real extraction.
  const db = openExistingDb(dbPath, { readonly: false });
  try {
    const id = name => db.get("SELECT id FROM nodes WHERE label = $name AND type='Function'", { name }).id;
    // A prior extractor wrote no coverage field. A large file tests the seed budget, not fan-out.
    db.run(`UPDATE nodes SET extra=json_remove(extra,'$.parseComplete') WHERE type='File' AND file_path='legacy.js'`);
    db.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<2100)
      INSERT INTO nodes (id,type,label,file_path) SELECT 'wide-'||i,'Function','wide-'||i,'wide.js' FROM seq`);
    function edge(from, to, relation) {
      db.run("INSERT INTO edges (from_id,to_id,relation,confidence,provenance) VALUES ($from,$to,$relation,1,'INFERRED')", { from: id(from), to: id(to), relation });
    }
    edge('base','leaf','OVERRIDDEN_BY'); edge('base','other','OVERRIDDEN_BY'); edge('check','leaf','TESTS');
  } finally { db.close(); }
  before = readFileSync(dbPath);
});
afterAll(() => rmSync(root, { force: true, recursive: true }));

it('seeds beyond the first symbol, joins file watches and preserves step orientation without writing', async () => {
  const out = await value({ watches: ['source.js','caller.js','check.test.js','other.js'].map(p => watch(file(p),p)) });
  expect(out).toMatchObject({ head, indexCommit: head, generation: JSON.parse(original).generation, watchRevision: 'rev', status:'bounded', stale:false });
  expect(out.reached.map(h => h.watchId).sort()).toEqual(['caller.js','check.test.js','source.js']);
  const [literal,caller,test] = ['source.js','caller.js','check.test.js'].map(p => out.reached.find(h => h.watchId === p));
  expect(literal.nodes).toHaveLength(1); expect(literal.steps).toEqual([]);
  expect(caller.nodes.map(n => n.name)).toEqual(['leaf','middle','caller']);
  expect(caller.steps).toHaveLength(2);
  caller.steps.forEach((s,i) => expect(s).toMatchObject({ direction:'reverse', type:'CALLS', from:caller.nodes[i+1].id,to:caller.nodes[i].id }));
  expect(test.steps[0].type).toBe('TESTS');
  expect(readFileSync(dbPath).equals(before)).toBe(true);
  expect(readFileSync(manifestPath).equals(original)).toBe(true);
});
it('crosses an override to the caller but never climbs and descends into a sibling', async () => {
  const out = await value({ changes:[change(file('base.js'))] });
  expect(out.reached[0].steps.map(s => [s.direction,s.type])).toEqual([['forward','OVERRIDDEN_BY'],['reverse','CALLS'],['reverse','CALLS']]);
  expect(out.reached[0].steps[0].provenance).toBe('INFERRED');
});
it('preserves a real module-targeted call without inventing a function edge', async () => {
  const out = await value({changes:[change(file('same.js'))], watches:[watch(file('client.js'))]});
  expect(out.reached).toHaveLength(1);
  expect(out.reached[0].nodes.map(n=>n.kind)).toEqual(['Module','Function']);
});
it('★★★ follows a link the calling file has an import for, and counts one that only shares a name', async () => {
  const out = await value({ changes:[change(file('router.js'))], watches:['uses-router.js','unrelated.js'].map(p => watch(file(p),p)) });
  expect(out.reached.map(h => h.watchId)).toEqual(['uses-router.js']);
  expect(out).toMatchObject({ status: 'bounded', unresolved: [] });
  expect(out.nameOnly, 'CONTROL: the index has the other links').toBeGreaterThan(0);
  expect((await value()).nameOnly).toBe(0);
});
it('★★★ takes the header of a C++ definition for its declaration', async () => {
  const out = await value({ changes:[change(file('pump.cpp'))], watches:['includes.cpp','elsewhere.cpp'].map(p => watch(file(p),p)) });
  expect(out.reached.map(h => h.watchId)).toEqual(['includes.cpp']);
  expect(out).toMatchObject({ status: 'bounded', unresolved: [] });
  expect(out.nameOnly, 'CONTROL: the index has a link from the other file').toBeGreaterThan(0);
  const elsewhere = await value({ changes:[change(file('more.cpp'))], watches:[watch(file('includes.cpp'))] });
  expect(elsewhere.reached, 'a method defined in a file with another name than its header').toHaveLength(1);
});
it('takes only a class for the class of a C++ method', async () => {
  const out = await value({ changes:[change(file('pieces.cpp'))], watches:['real.cpp','client.cpp'].map(p => watch(file(p),p)) });
  expect(out).toMatchObject({ status: 'bounded', unresolved: [] });
  expect(out.reached.map(h => h.watchId)).toEqual(['real.cpp']);
  expect(out.nameOnly, 'CONTROL: the index has a link from the other file').toBeGreaterThan(0);
});
it('★★★ follows a link inside a namespace, where nobody writes an import', async () => {
  const reached = async (changed, paths) => {
    const out = await value({ changes:[change(file(changed))], watches: paths.map(p => watch(file(p),p)) });
    expect(out).toMatchObject({ status: 'bounded', unresolved: [] });
    expect(out.nameOnly, 'CONTROL: the index has the other links').toBeGreaterThan(0);
    return out.reached.map(h => h.watchId);
  };
  expect(await reached('models/Owner.php', ['models/Boat.php','models/Buoy.php','models/Pirate.php','models/Guest.php','cmd/Notice.php','cmd/Mate.php']),
    'in the folder but another namespace: Pirate; with an import: Guest; in another folder but the same namespace: Mate').toEqual(expect.arrayContaining(['models/Boat.php','models/Guest.php','cmd/Mate.php']));
  expect(await reached('models/Owner.php', ['models/Buoy.php','models/Pirate.php','cmd/Notice.php'])).toEqual([]);
  const label = { ...file('models/Owner.php'), kind: 'method', name: 'label', parentClass: 'Owner' };
  const named = await value({ changes:[change(label)], watches:['models/Dinghy.php','models/Buoy.php'].map(p => watch(file(p),p)) });
  expect(named.reached.map(h => h.watchId), 'a method of a class that the file uses').toEqual(['models/Dinghy.php']);
  expect((await reached('pkg/tide.go', ['pkg/moon.go','pkg/index.go','cmd/run.go'])).sort()).toEqual(['pkg/index.go','pkg/moon.go']);
  expect(await reached('far/index.go', ['cmd/index.go'])).toEqual([]);
  expect(await reached('far/Crane.php', ['Dock/globals.php']), 'a file that declares no namespace').toEqual([]);
});
it('follows what a language server confirmed without an import', async () => {
  const db = openExistingDb(dbPath, { readonly: false });
  const where = "WHERE from_id IN (SELECT id FROM nodes WHERE file_path='elsewhere.cpp') AND relation='CALLS'";
  db.run(`UPDATE edges SET provenance='LSP_VERIFIED' ${where}`); db.close();
  try {
    expect((await value({ changes:[change(file('pump.cpp'))], watches:[watch(file('elsewhere.cpp'))] })).reached).toHaveLength(1);
  } finally { writeFileSync(dbPath, before); }
});
it('does not lose attribution when two changes converge', async () => {
  const out = await value({ changes:[change(file('source.js')),change(file('bridge.js'),'m')] });
  expect(out.reached.map(h => [h.changeId,h.steps.length]).sort()).toEqual([['c',2],['m',1]]);
});
it('uses parent and qualified name together on both sides, never a labels-only fallback', async () => {
  const selected = method('Header');
  const one = await value({ changes:[change(selected)], watches:[watch(selected),watch(method('Footer'),'other')] });
  expect(one.reached.map(h => h.watchId)).toEqual(['w']);
  const qname = one.reached[0].nodes[0].qname;
  expect(qname).toContain('Header');
  const out = await value({ changes:[change({...selected,qname})], watches:[watch({...selected,qname}),watch({...method('Footer'),qname},'wrong'),watch({...selected,parentClass:undefined,kind:'symbol'},'amb'),watch({...selected,scope:'future'},'new')] });
  expect(out.status).toBe('partial'); expect(out.reached.map(h => h.watchId)).toEqual(['w']);
  expect(out.unresolved).toEqual(expect.arrayContaining([{side:'watch',id:'amb',reason:'ambiguous'},{side:'watch',id:'wrong',reason:'missing'},{side:'watch',id:'new',reason:'unsupported'}]));
});
it('reports deleted, renamed, missing coverage and failed parses, never inferring prior reach', async () => {
  const out = await value({changes:[{...change(file('source.js')),operation:'deleted'},{...change(file('source.js'),'r'),operation:'renamed',from:file('old.js')}],watches:[watch(file('broken.js')),watch(file('absent.js'),'missing'),watch(file('caller.js'),'reachable')]});
  expect(out.reached).toEqual([]); expect(out.status).toBe('partial');
  expect(out.unresolved).toEqual(expect.arrayContaining([{side:'change',id:'r',reason:'renamed'},{side:'change',id:'c',reason:'deleted'},{side:'watch',id:'w',reason:'unsupported'},{side:'watch',id:'missing',reason:'unsupported'}]));
});
it.each(['missing from','unsafe from','unexpected from','wrong project','wrong head','duplicate','unsafe watch','oversize','empty'])('refuses %s', async which => {
  const args=request(); const c=args.changes[0];
  if(which==='missing from') c.operation='renamed';
  if(which==='unsafe from') Object.assign(c,{operation:'renamed',from:file('../x')});
  if(which==='unexpected from') c.from=file('x');
  if(which==='wrong project') c.anchor.project='foreign';
  if(which==='wrong head') args.expectedHead='b'.repeat(40);
  if(which==='duplicate') args.watches.push(watch(file('source.js')));
  if(which==='unsafe watch') args.watches[0].anchor=file('../outside.js');
  if(which==='oversize') args.watches=Array.from({length:1001},(_,i)=>watch(file('caller.js'),String(i)));
  if(which==='empty') args.changes=[];
  const out=await ask(args);expect(out.ok).toBe(false);expect(out.value.reasonCode).toBe(which==='wrong head'?'head_mismatch':'invalid_request');
});
it('does not trust legacy File rows that lack a parse witness', async () => {
  const out = await value({changes:[change(file('legacy.js'))], watches:[watch(file('legacy.js'))]});
  expect(out.reached).toEqual([]);
  expect(out.unresolved).toEqual([{side:'watch',id:'w',reason:'unsupported'},{side:'change',id:'c',reason:'unsupported'}]);
});
it('charges the file fan-out against the visit budget', async () => {
  const out = await value({changes:[change(file('wide.js'))], watches:[watch(file('wide.js'))]});
  expect(out.reached).toHaveLength(1);
  expect(out).toMatchObject({status:'partial',truncated:true,cutBy:['visitedNodes']});
});
it.each(['changeId','watchId'])('does not admit a %s too long to echo',async key=>{
  const args = request();
  const item = key === 'changeId' ? args.changes[0] : args.watches[0];
  item[key]='x'.repeat(256);
  expect((await value(args)).reached[0][key]).toBe(item[key]);
  item[key]+='x';
  expect(await ask(args)).toMatchObject({ok:false,value:{reasonCode:'invalid_request'}});
});
it('bounds wire bytes even for large multibyte ids', async () => {
  const out = await ask({watches:Array.from({length:500},(_,i)=>watch(file('absent.js'),'猫'.repeat(250)+i))});
  expect(out.value).toMatchObject({status:'partial',truncated:true,cutBy:['bytes']});
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(out.value.limits.bytes);
});
it('reports a real result cap rather than a bounded miss',async()=>{
  const out=await value({watches:Array.from({length:1000},(_,i)=>watch(file('caller.js'),String(i)))});
  expect(out).toMatchObject({status:'partial',truncated:true,cutBy:['paths']}); expect(out.reached).toHaveLength(out.limits.paths);
});
it.each(['commit','dirtyFiles','generation','extractorVersion','parserBundleVersion'])('refuses or withholds links for drift in %s',async key=>{
  const manifest=JSON.parse(original);
  manifest[key]={commit:'f'.repeat(40),dirtyFiles:['source.js'],generation:manifest.generation+1,extractorVersion:'0.8.0',parserBundleVersion:'old'}[key];
  writeFileSync(manifestPath,JSON.stringify(manifest));
  try {
    if(key==='generation')expect((await ask()).value.reasonCode).toBe('index_not_attested');
    else expect(await value()).toMatchObject({stale:true,status:'unknown',reached:[]});
  } finally { writeFileSync(manifestPath,original); }
});

it('does not preserve successful parse evidence across a broken body with identical declarations', async () => {
  const path = 'other.js';
  const advance = async source => {
    writeFileSync(join(root,path),source);
    git('add',path); git('-c','user.name=t','-c','user.email=t@t','commit','-qm','coverage transition');
    head = git('rev-parse','HEAD');
    await ensureFresh({ repoRoot: root });
    return value({changes:[change(file(path))], watches:[watch(file(path))]});
  };
  const good = await advance('export function other() { const n = 2; }');
  expect(good.reached).toHaveLength(1);
  const broken = await advance('export function other() { const n = ; }');
  const repaired = await advance('export function other() { const n = 1; }');
  expect(broken.reached).toEqual([]);
  expect(broken.unresolved).toContainEqual({side:'watch',id:'w',reason:'unsupported'});
  expect(repaired.reached).toHaveLength(1);
});
