// ★ The parameter-list normalizer, tested against the two failures it exists for.
//
// Preregistered at docs/evidence/m1b-overloads/PREREGISTRATION-param-list-key.md. The DISCRIMINATION
// control there is the load-bearing pair: the normalizer must SEPARATE `(int value)` from
// `(double value)` — otherwise overloads stay merged and the change buys nothing — and must MERGE
// `(int value)` with `(int v)` — otherwise a C++ decl/def pair forks and `6372aae` is undone.
// A normalizer that only did one of those would pass a weaker test and be useless or harmful.
import { describe, it, expect } from 'vitest';
import { normalizedParamList, paramListSubKeys } from '../../../mcp/stdio/query/param-signature.js';

describe('normalizedParamList — parameter identity, not parameter text', () => {
  it('★ DISCRIMINATION: separates overloads that differ by parameter TYPE', () => {
    // The exact pair from tests/fixtures/identity-hostile that M1b is open on.
    expect(normalizedParamList('clamp(int value)'))
      .not.toBe(normalizedParamList('clamp(double value)'));
  });

  it('★ DISCRIMINATION: merges a decl/def pair that differs only by parameter NAME', () => {
    expect(normalizedParamList('int clamp(int value)')).toBe(normalizedParamList('clamp(int v)'));
  });

  it('★ REGRESSION GUARD: the qualifier prefix does not reach the result', () => {
    // `Widget::render()` (definition) vs `render()` (declaration) — the divergence that makes the
    // FULL signature unusable as identity. Measured on tests/fixtures/identity-callers.
    expect(normalizedParamList('Widget::render()')).toBe(normalizedParamList('render()'));
    expect(normalizedParamList('Widget::render()')).toBe('()');
  });

  it('⛔ an unnamed builtin tail is NOT stripped — f(unsigned int) must not become "unsigned"', () => {
    // Without the builtin guard this is the wrong-fork case: a declaration written `f(unsigned int)`
    // and a definition written `f(unsigned int x)` would normalize differently.
    expect(normalizedParamList('f(unsigned int)')).toBe('(unsigned int)');
    expect(normalizedParamList('f(unsigned int x)')).toBe('(unsigned int)');
  });

  it('a single unnamed parameter keeps its type', () => {
    expect(normalizedParamList('f(int)')).toBe('(int)');
    expect(normalizedParamList('f(int)')).toBe(normalizedParamList('f(int n)'));
  });

  it('a template argument comma does not split one parameter into two', () => {
    // `std::map<int, string> m` is ONE parameter. A naive split(',') reads it as two and would
    // produce a different arity than the same signature written with a typedef.
    expect(normalizedParamList('f(std::map<int, string> m)')).toBe('(std::map<int, string>)');
  });

  it('a default argument is not identity', () => {
    expect(normalizedParamList('f(int flags = 0)')).toBe(normalizedParamList('f(int flags)'));
  });

  it('reference and pointer types survive with their name removed', () => {
    expect(normalizedParamList('f(const std::vector<int>& items)')).toBe('(const std::vector<int>&)');
    expect(normalizedParamList('f(char* name)')).toBe('(char*)');
  });

  it('★ a top-level const on a by-value parameter is not identity; const on what a reference or pointer refers to is', () => {
    // [dcl.fct]: the declaration `pan_by(double dx)` and the definition `Camera::pan_by(const double dx)` are one function.
    expect(normalizedParamList('Camera::pan_by(const double dx, const double dy)')).toBe(normalizedParamList('pan_by(double dx, double dy)'));
    expect(normalizedParamList('f(const int)')).toBe('(int)');
    // unnamed, ending in `>`: the same rule, so it matches the named form
    expect(normalizedParamList('f(const std::vector<int>)')).toBe(normalizedParamList('f(std::vector<int> v)'));
    expect(normalizedParamList('f(const int& a)')).toBe('(const int&)');
    expect(normalizedParamList('f(const int& a)') === normalizedParamList('f(int& a)')).toBe(false);
    expect(normalizedParamList('f(const char* s)') === normalizedParamList('f(char* s)')).toBe(false);
    // an array parameter decays to a pointer, so its const is the element's: two overloads
    expect(normalizedParamList('f(const int a[])') === normalizedParamList('f(int a[])')).toBe(false);
    // control: the overload pair still separates
    expect(normalizedParamList('f(const int a)') === normalizedParamList('f(const double a)')).toBe(false);
  });

  it('★ a comment in the list is not identity, and its parentheses and commas are not the list', () => {
    expect(normalizedParamList('Mode::on_setup(const Config& /*config*/)')).toBe(normalizedParamList('on_setup(const Config& config)'));
    expect(normalizedParamList('f(int a, // count (of items), see below\n double b)')).toBe('(int,double)');
    expect(normalizedParamList('f(int a /* (unused, x) */)')).toBe('(int)');
  });

  it('⛔ NO SIGNATURE YIELDS null — absence must contribute nothing to a key', () => {
    // If absence produced a value, every unsignatured symbol would form its own group and the
    // change would fork far more than it fixes.
    expect(normalizedParamList(undefined)).toBeNull();
    expect(normalizedParamList(null)).toBeNull();
    expect(normalizedParamList('render')).toBeNull();
    expect(normalizedParamList('')).toBeNull();
  });

  it('arity alone still separates when types are absent (JS-shaped signatures)', () => {
    expect(normalizedParamList('handler(a, b)')).not.toBe(normalizedParamList('handler(a)'));
  });
});

describe('paramListSubKeys — a group subdivides only when every member states its parameters', () => {
  it('★ splits the overload pair — the property M1b is open on', () => {
    expect(paramListSubKeys(['clamp(int value)', 'clamp(double value)'])).toEqual(['(int)', '(double)']);
  });

  it('⛔ PARTIAL COVERAGE NEVER SPLITS — one missing signature keeps the group whole', () => {
    // The measured shape: our extractor signs `function writeDb(rel, entries)` and leaves
    // `const writeDb = (rel, entries) => {}` empty. In C++ the same asymmetry across a decl/def
    // pair would fork one real symbol.
    expect(paramListSubKeys(['(rel, entries)', ''])).toBeNull();
    expect(paramListSubKeys(['(rel, entries)', null])).toBeNull();
    expect(paramListSubKeys(['(rel, entries)', undefined])).toBeNull();
  });

  it('a group whose members all agree is not subdivided', () => {
    // `Widget::render()` / `render()` — the decl/def pair. Both normalize to `()`.
    expect(paramListSubKeys(['Widget::render()', 'render()'])).toBeNull();
  });

  it('a group of one is never subdivided', () => {
    expect(paramListSubKeys(['clamp(int value)'])).toBeNull();
    expect(paramListSubKeys([])).toBeNull();
    expect(paramListSubKeys(null)).toBeNull();
  });
});
