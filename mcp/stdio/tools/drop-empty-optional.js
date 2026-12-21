// An empty optional argument means "not given".
//
// ⛔ WHY THIS EXISTS. GPT models fill every optional tool field with "", 0, false, [] or {} instead of
// leaving it out. Measured on 2026-12-20 over all 114 optional fields (docs/evidence/empty-values-2026-12-20/):
// 34 answered differently with no error (a cap of 0 became the call edge's own fallback, "" bypassed a
// default, operations:[] collected nothing) and 2 were refused (acceptEvidenceContractVersion:0). A refused
// call invites a retry loop; on the dashboard one such loop ran ~2,900 times and spent a week's GPT quota.
//
// So at the one edge every MCP call passes through, an optional field holding an empty value is removed
// before anything reads it, and the tool sees exactly what it sees when the field is left out.
//
// The rule is derived from each tool's schema, never from a list of fields: a field is optional when the
// schema declares it and does not require it. Required fields are untouched, so a required "" still reaches
// its tool and is refused there. Fields the schema does not declare are untouched too.
//
// `false` is kept. No APG boolean defaults to true, so false already means the same as omitted; a boolean
// that ever defaults to true must be renamed so its default is false (as `enabled` became `disabled` on the
// dashboard), not special-cased here.

/** Whether a value is one of the empty shapes a GPT model sends for "nothing": "", 0, [], [""] or {}. */
export function isEmptyValue(value) {
  if (value === '' || value === 0) return true;
  // A list of nothing but "" names nothing. Kept, `layers: [""]` searched no layer and answered with no results.
  if (Array.isArray(value)) return value.every((entry) => entry === '');
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === 0;
}

/** A copy of `args` without the optional fields of `schema` that hold an empty value. PURE. */
export function dropEmptyOptionalArgs(args, schema) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args;
  const declared = schema?.properties ?? {};
  const required = new Set(schema?.required ?? []);
  const kept = {};
  for (const [key, value] of Object.entries(args)) {
    if (Object.hasOwn(declared, key) && !required.has(key) && isEmptyValue(value)) continue;
    kept[key] = value;
  }
  return kept;
}
