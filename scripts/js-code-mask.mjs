// Comments and string/template contents are blanked (${ } keeps its code), so literals can
// neither fake a call nor hide one. Positions are preserved.
export function stripCode(src, keepLiterals = false) {
  const out = src.split('');
  const blank = i => { if (out[i] !== '\n') out[i] = ' '; };
  const scanStr = (i, q) => {
    blank(i);
    if (keepLiterals) out[i] = '§';
    i++;
    while (i < src.length) {
      if (src[i] === '\\') { blank(i++); if (i < src.length) blank(i++); continue; }
      if (src[i] === q) { blank(i++); return i; }
      if (q === '`' && src[i] === '$' && src[i + 1] === '{') {
        if (keepLiterals) {
          blank(i);
          out[i + 1] = '(';
        }
        i = scan(i + 2, '}');
        if (keepLiterals) out[i - 1] = ')';
        continue;
      }
      blank(i++);
    }
    return i;
  };
  const scanRegex = i => {
    blank(i);
    if (keepLiterals) out[i] = '§';
    i++;
    let bracket = false;
    while (i < src.length) {
      const c = src[i];
      blank(i++);
      if (c === '\\') { if (i < src.length) blank(i++); continue; }
      if (c === '[') bracket = true;
      else if (c === ']') bracket = false;
      else if (c === '/' && !bracket) break;
    }
    while (/[a-z]/i.test(src[i] || '') && i < src.length) blank(i++);
    return i;
  };
  const scan = (i, end) => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i], c2 = src[i + 1];
      if (end && depth === 0 && c === end) return i + 1;
      if (c === '{') depth++;
      else if (c === '}') depth--;
      if (c === '/' && c2 === '/') { while (i < src.length && src[i] !== '\n') blank(i++); continue; }
      if (c === '/' && c2 === '*') {
        blank(i); blank(i + 1); i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) blank(i++);
        blank(i); if (i + 1 < src.length) blank(i + 1); i += 2;
        continue;
      }
      if (c === '/') {
        const before = src.slice(0, i).trimEnd();
        if (!before || /[=(:,\[!&|?{};>]$/.test(before) || /\b(?:return|case|throw|yield|void|typeof|delete|in|of)$/.test(before)) {
          i = scanRegex(i); continue;
        }
      }
      if (c === "'" || c === '"' || c === '`') { i = scanStr(i, c); continue; }
      i++;
    }
    return i;
  };
  scan(0, null);
  return out.join('');
}

