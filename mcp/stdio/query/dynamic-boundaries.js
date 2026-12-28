// Dynamic-dispatch boundary detection (borrowed concept: codegraph #687
// dynamic-boundaries + agent-code-intel comment/string masking, MIT — see
// ATTRIBUTION.md).
//
// When a static trace can't connect two symbols, the break is almost always a
// dynamic-dispatch site: a computed member call, a dynamic import, getattr /
// reflection, a typed message bus, a member-function pointer. Guessing the
// missing edge is rejected (silent beats wrong — a wrong edge poisons the map).
// Instead we ANNOUNCE the boundary honestly: the exact site where the static
// path ends, the dispatch form, and a statically-visible key when one exists.
//
// Detection is deterministic regex over the comment/string-BLANKED body of the
// symbols involved, at QUERY TIME only — the graph is never mutated, and an
// unbroken flow never triggers a scan. Matching runs on blanked text (so
// commented-out / string-embedded code can't fire) while snippets + keys are
// sliced from the ORIGINAL at the same offsets (the blanker preserves offsets).


// Blank the CONTENTS of comments and string literals (quotes preserved, every
// other char/newline preserved so offsets line up with the original). C-family
// uses // and /* */ + ' " ` strings; Python uses # + ' " strings.
export function blankCommentsAndStrings(src, language) {
  const py = language === 'python' || language === 'py';
  if (typeof src !== 'string' || !src) return src || '';
  const out = src.split('');
  const n = src.length;
  const blank = (a, b) => { for (let k = a; k < b && k < n; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (!py && c === '/' && c2 === '/') { let j = i + 2; while (j < n && src[j] !== '\n') j++; blank(i, j); i = j; continue; }
    if (py && c === '#') { let j = i + 1; while (j < n && src[j] !== '\n') j++; blank(i, j); i = j; continue; }
    if (!py && c === '/' && c2 === '*') { let j = i + 2; while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++; j = Math.min(n, j + 2); blank(i, j); i = j; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) break;
        if (q !== '`' && src[j] === '\n') break; // ' and " don't span lines
        j++;
      }
      blank(i + 1, j); // keep the quote chars, blank the contents
      i = (src[j] === q ? j + 1 : j);
      continue;
    }
    i++;
  }
  return out.join('');
}
