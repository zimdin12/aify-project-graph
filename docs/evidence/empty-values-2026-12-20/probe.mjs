// Does an EMPTY value ("" / 0 / false / []) in an optional field change what an aify-project-graph tool
// answers, compared with leaving the field out? GPT models fill every optional field this way.
//
// It speaks MCP over stdio to a real `mcp/stdio/server.js --toolset=full`, run from an indexed checkout,
// so the answer includes whatever the call edge in server.js does before the handler sees the args.
//
//   node docs/evidence/empty-values-2026-12-20/probe.mjs [--only=tool,tool] > results.json
//
// For each optional field F of each probed tool:  A = base args without F,  B = base args with F empty.
// Verdict per field:
//   same     A and B answer the same text (after the run-to-run normalisation below)
//   refused  A answered and B is an error (JSON-RPC error, isError, or an ERROR/refused text)
//   silent   both answered, with different text
//   unstable A itself differs between two identical calls, so the comparison cannot decide
//   n/a      A is itself an error, so there is nothing to compare against
// Controls: every tool's base call runs twice (unstable = a broken instrument, never "same"). The
// comparison itself is checked both ways in the same run: a field value known to change the answer
// (graph_search limit 1 on a broad query) must read silent, and graph_find.fresh=false (its default)
// must read same. A run where either control fails exits 1.
//
// Tools that write, spawn a long job or open a port are NOT called: graph_index, graph_watch,
// graph_collect_code_intel, graph_dashboard. They are classified by reading their code (see README).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { TOOLS } = await import(pathToFileURL(join(REPO, 'mcp/stdio/tools/schema.js')).href);
const NOT_CALLED = new Set(['graph_index', 'graph_watch', 'graph_collect_code_intel', 'graph_dashboard']);

// A real high-fan-in symbol in this repository (265 callers when written), so caps such as limit,
// top_k and depth actually bind: on a symbol with one hit, a cap of 0 and the default look the same.
const FILE = 'mcp/stdio/storage/db.js';
const SYMBOL = 'openDb';
const QUERY = 'open';
const lineText = readFileSync(join(REPO, FILE), 'utf8').split('\n');
const LINE = lineText.findIndex((l) => l.startsWith(`export function ${SYMBOL}(`)) + 1;
if (LINE < 1) throw new Error(`${SYMBOL} not found in ${FILE}; pick another target`);
const COL = lineText[LINE - 1].indexOf(SYMBOL) + 1;
const pos = { file: FILE, line: LINE, col: COL };

const BASE = {
  graph_packet: { target: SYMBOL },
  code_intel_diagnostics: { files: [FILE] },
  code_intel_references: pos, code_intel_definitions: pos, code_intel_hover: pos,
  code_intel_analyze: { files: [FILE] },
  code_intel_symbols: { file: FILE },
  code_intel_hierarchy: { kind: 'callers', ...pos },
  graph_consequences: { target: SYMBOL },
  graph_lookup: { symbol: SYMBOL }, graph_search: { query: QUERY }, graph_whereis: { symbol: SYMBOL },
  graph_file: { path: FILE }, graph_change_plan: { symbol: SYMBOL },
  graph_callers: { symbol: SYMBOL }, graph_callees: { symbol: SYMBOL }, graph_neighbors: { symbol: SYMBOL },
  graph_impact: { symbol: SYMBOL }, graph_path: { symbol: SYMBOL },
  graph_trace: { from: 'graphStatus', to: SYMBOL }, graph_explore: { symbols: [SYMBOL] },
  graph_pull: { node: SYMBOL }, graph_find: { query: QUERY },
};

const EMPTY = { string: '', integer: 0, number: 0, boolean: false, array: [], object: {} };
function typeOf(spec) {
  if (spec.type) return Array.isArray(spec.type) ? spec.type.find((t) => t !== 'null') : spec.type;
  const alt = (spec.anyOf ?? spec.oneOf ?? []).map((s) => s.type).find(Boolean);
  return alt ?? (spec.enum ? 'string' : 'unknown');
}

// Run-to-run noise only: clock readings, durations and temp/scratch paths. Everything else must match.
function normalise(text) {
  return text
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<ts>')
    .replace(/\b\d+(\.\d+)?\s?(ms|s)\b/g, '<dur>')
    .replace(/"(elapsedMs|durationMs|tookMs|wallMs|ms|startedAt|finishedAt|at)":\s*[\d."A-Z:T-]+/g, '"$1":<x>')
    .replace(/apg-[\w-]*\d{6,}[\w-]*/g, '<tmp>');
}

class Client {
  constructor() {
    this.child = spawn(process.execPath, [join(REPO, 'mcp/stdio/server.js'), '--toolset=full'], { cwd: REPO, stdio: ['pipe', 'pipe', 'ignore'] });
    this.buf = ''; this.next = 1; this.waiting = new Map();
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        const w = this.waiting.get(msg.id); if (w) { this.waiting.delete(msg.id); w(msg); }
      }
    });
  }
  call(method, params, ms = 180000) {
    const id = this.next++;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((res) => {
      const t = setTimeout(() => { this.waiting.delete(id); res({ timeout: true }); }, ms);
      this.waiting.set(id, (m) => { clearTimeout(t); res(m); });
    });
  }
  close() { this.child.stdin.end(); this.child.kill(); }
}

function outcome(msg) {
  if (msg.timeout) return { kind: 'error', text: 'TIMEOUT' };
  if (msg.error) return { kind: 'error', text: `RPC ${msg.error.code} ${msg.error.message}` };
  const text = (msg.result?.content ?? []).map((c) => c.text ?? '').join('\n');
  const isErr = msg.result?.isError === true || /^\s*(ERROR|Error|REFUSED|refused)\b/.test(text)
    || /"(ok)":\s*false/.test(text.slice(0, 400));
  return { kind: isErr ? 'error' : 'ok', text: normalise(text) };
}

const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const client = new Client();
await client.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'empty-probe', version: '1' } });

const rows = [];
for (const tool of TOOLS) {
  if (only && !only.includes(tool.name)) continue;
  const props = tool.schema?.properties ?? {};
  const required = new Set(tool.schema?.required ?? []);
  const optional = Object.keys(props).filter((k) => !required.has(k));
  if (optional.length === 0) continue;
  if (NOT_CALLED.has(tool.name)) {
    for (const f of optional) rows.push({ tool: tool.name, field: f, type: typeOf(props[f]), verdict: 'not-called' });
    continue;
  }
  const base = BASE[tool.name] ?? {};
  const a1 = outcome(await client.call('tools/call', { name: tool.name, arguments: base }));
  const a2 = outcome(await client.call('tools/call', { name: tool.name, arguments: base }));
  for (const f of optional) {
    const type = typeOf(props[f]);
    const empty = EMPTY[type];
    const without = { ...base }; delete without[f];
    const a = f in base ? outcome(await client.call('tools/call', { name: tool.name, arguments: without })) : a1;
    const b = outcome(await client.call('tools/call', { name: tool.name, arguments: { ...without, [f]: empty } }));
    let verdict;
    if (!(f in base) && (a1.kind !== a2.kind || a1.text !== a2.text)) verdict = 'unstable';
    else if (a.kind === 'error') verdict = b.kind === 'error' && a.text === b.text ? 'same' : 'n/a';
    else if (b.kind === 'error') verdict = 'refused';
    else verdict = a.text === b.text ? 'same' : 'silent';
    rows.push({ tool: tool.name, field: f, type, empty, default: props[f].default, verdict,
      detail: verdict === 'same' ? undefined : { omitted: a.text.slice(0, 300), empty: b.text.slice(0, 300) } });
    process.stderr.write(`${tool.name}.${f} ${verdict}\n`);
  }
}
client.close();

const known = new Client();
await known.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'empty-probe-control', version: '1' } });
const k0 = outcome(await known.call('tools/call', { name: 'graph_search', arguments: { query: QUERY } }));
const k1 = outcome(await known.call('tools/call', { name: 'graph_search', arguments: { query: QUERY, limit: 1 } }));
known.close();
const controls = {
  knownDifferenceDetected: k0.kind === 'ok' && k1.kind === 'ok' && k0.text !== k1.text,
  findFreshDefaultSame: only ? null : rows.find((r) => r.tool === 'graph_find' && r.field === 'fresh')?.verdict === 'same',
};
const counts = rows.reduce((m, r) => ({ ...m, [r.verdict]: (m[r.verdict] ?? 0) + 1 }), {});
process.stdout.write(`${JSON.stringify({ target: { file: FILE, symbol: SYMBOL, line: LINE, col: COL }, counts, controls, rows }, null, 2)}\n`);
if (!controls.knownDifferenceDetected || controls.findFreshDefaultSame === false) process.exit(1);
