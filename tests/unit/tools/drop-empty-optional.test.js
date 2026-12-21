// An optional MCP argument holding "", 0, [], [""] or {} is treated as left out (tools/drop-empty-optional.js).
// GPT models send those shapes for every optional field they do not mean to set; measured on 2026-12-20,
// 34 of APG's 114 optional fields answered differently and 2 were refused (docs/evidence/empty-values-2026-12-20/).
import { describe, it, expect } from 'vitest';
import { dropEmptyOptionalArgs, isEmptyValue } from '../../../mcp/stdio/tools/drop-empty-optional.js';
import { TOOLS } from '../../../mcp/stdio/tools/schema.js';

const schema = {
  type: 'object',
  properties: {
    query: { type: 'string' }, text: { type: 'string' }, limit: { type: 'integer' }, files: { type: 'array' },
    opts: { type: 'object' }, fresh: { type: 'boolean' },
  },
  required: ['query'],
};

describe('dropEmptyOptionalArgs — one case per class', () => {
  it('drops each empty shape from an optional field: "" 0 [] {}', () => {
    expect(dropEmptyOptionalArgs({ query: 'q', text: '', limit: 0, files: [], opts: {} }, schema)).toEqual({ query: 'q' });
    expect(dropEmptyOptionalArgs({ query: 'q', files: [''] }, schema), 'a list of one empty string').toEqual({ query: 'q' });
    expect(dropEmptyOptionalArgs({ query: 'q', files: ['', 'a.js'] }, schema), 'control: it names something').toEqual({ query: 'q', files: ['', 'a.js'] });
  });

  it('keeps false, because no APG boolean defaults to true', () => {
    expect(dropEmptyOptionalArgs({ query: 'q', fresh: false }, schema)).toEqual({ query: 'q', fresh: false });
  });

  it('leaves a required field alone even when empty, so the tool still refuses it', () => {
    expect(dropEmptyOptionalArgs({ query: '' }, schema)).toEqual({ query: '' });
  });

  it('keeps non-empty values and fields the schema does not declare', () => {
    const args = { query: 'q', text: 'x', limit: 3, files: ['a'], opts: { k: 1 }, repo: '' };
    expect(dropEmptyOptionalArgs(args, schema)).toEqual(args);
  });

  it('does not mutate its input', () => {
    const args = { query: 'q', limit: 0 };
    dropEmptyOptionalArgs(args, schema);
    expect(args).toEqual({ query: 'q', limit: 0 });
  });

  it('passes a missing or non-object argument list through unchanged', () => {
    expect(dropEmptyOptionalArgs(undefined, schema)).toBeUndefined();
    expect(dropEmptyOptionalArgs(null, schema)).toBeNull();
  });

  it('counts only plain empty objects and arrays as empty', () => {
    expect(isEmptyValue(new Date(0))).toBe(false);
    expect(isEmptyValue([0])).toBe(false);
    expect(isEmptyValue(false)).toBe(false);
    expect(isEmptyValue(null)).toBe(false);
  });
});

// The population is DERIVED from the shipped schemas, never listed: a field added tomorrow is covered the day
// it is declared. For every tool, filling every optional field with its type's empty value must leave only
// the false booleans, which is what a GPT model sends when it means to set nothing.
describe('every shipped optional field, filled the way GPT fills it, reads as left out', () => {
  const EMPTY = { string: '', integer: 0, number: 0, array: [], object: {}, boolean: false };
  const optional = TOOLS.flatMap((tool) => {
    const props = tool.schema?.properties ?? {};
    const required = new Set(tool.schema?.required ?? []);
    return Object.keys(props).filter((k) => !required.has(k)).map((field) => ({ tool, field, type: props[field].type }));
  });

  it('finds the optional fields to check (guards the derivation itself)', () => {
    expect(optional.length).toBeGreaterThan(100);
    expect(optional.every(({ type }) => type in EMPTY)).toBe(true);
  });

  it.each(TOOLS.filter((t) => Object.keys(t.schema?.properties ?? {}).length > 0).map((t) => [t.name, t]))('%s', (_name, tool) => {
    const fields = optional.filter((o) => o.tool === tool);
    const filled = Object.fromEntries(fields.map(({ field, type }) => [field, EMPTY[type]]));
    const falses = Object.fromEntries(fields.filter(({ type }) => type === 'boolean').map(({ field }) => [field, false]));
    expect(dropEmptyOptionalArgs(filled, tool.schema)).toEqual(falses);
  });

  it('declares no optional boolean that defaults to true (false must mean the same as omitted)', () => {
    const defaultTrue = optional.filter(({ tool, field, type }) => type === 'boolean' && tool.schema.properties[field].default === true);
    expect(defaultTrue.map(({ tool, field }) => `${tool.name}.${field}`)).toEqual([]);
  });
});
