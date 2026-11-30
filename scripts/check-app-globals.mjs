import fs from 'node:fs';
import path from 'node:path';
import { stripCode } from './js-code-mask.mjs';

const identifier = /^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u;
const tokenPattern = /[$_\p{ID_Start}][$_\p{ID_Continue}]*|\d[\d._]*(?:[eE][+-]?\d+)?n?|=>|\?\.|\.\.\.|\+\+|--|\?\?=?|&&=?|\|\|=?|[!=]==?|[+\-*/%<>|&^]=|[^\s]/gu;
const reserved = new Set(('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof let new null return super switch this throw true try typeof var void while with yield await').split(' '));
const declarations = new Set(['let', 'const', 'var']);
const control = new Set(['catch', 'for', 'if', 'switch', 'while', 'with']);
const paired = new Map([['(', ')'], ['[', ']'], ['{', '}']]);

// JavaScript built-ins and browser globals used by the page. Third-party globals are tied to their scripts.
const ambient = new Set(('Array ArrayBuffer BigInt Boolean DataView Date Error EvalError Float32Array Float64Array Function Infinity Intl JSON Map Math NaN Number Object Promise Proxy RangeError ReferenceError Reflect RegExp Set String Symbol SyntaxError TextDecoder TextEncoder TypeError URIError Uint8Array Uint32Array URL URLSearchParams WeakMap WeakSet undefined decodeURI decodeURIComponent encodeURI encodeURIComponent escape eval isFinite isNaN parseFloat parseInt unescape AbortController AbortSignal AudioContext AudioWorkletNode Blob BroadcastChannel ClipboardItem CSS CustomEvent DOMException DOMParser DataTransfer Event File FileReader FormData Headers HTMLElement Image IntersectionObserver MutationObserver Node NodeFilter Notification Option PointerEvent ReadableStream Request ResizeObserver Response WebSocket Worker XMLHttpRequest atob btoa addEventListener alert caches cancelAnimationFrame clearInterval clearTimeout close confirm console createImageBitmap crypto devicePixelRatio document fetch getComputedStyle getSelection globalThis history indexedDB innerHeight innerWidth isSecureContext localStorage location matchMedia navigator open performance prompt queueMicrotask removeEventListener requestAnimationFrame screen self sessionStorage setInterval setTimeout visualViewport window').split(' '));
const vendors = new Map([
  ['katex/katex.min.js', ['katex']],
  ['markdown-it/markdown-it-15.0.3.min.js', ['markdownit']],
  ['vendor/xterm.js', ['Terminal']],
]);

// This is a source check for the page's identifier contract, not a JS engine. It
// follows lexical scopes and definite startup calls, not arbitrary runtime flow.
function tokenize(source) {
  const tokens = [...stripCode(source, true).matchAll(tokenPattern)].map(match => ({ text: match[0], at: match.index }));
  const stack = [];
  for (const [i, token] of tokens.entries()) {
    if (paired.has(token.text)) stack.push(i);
    else if (stack.length && paired.get(tokens[stack.at(-1)].text) === token.text) {
      const k = stack.pop();
      tokens[k].pair = i;
      token.pair = k;
    }
  }
  return tokens;
}

function analyze(source) {
  const tokens = tokenize(source);
  const size = tokens.length;
  const value = i => tokens[i]?.text;
  const end = i => tokens[i]?.pair ?? i;
  const aName = i => identifier.test(value(i) ?? '') && !reserved.has(value(i));
  const lineBreak = (left, right) => tokens[left] && tokens[right]
    && source.slice(tokens[left].at + tokens[left].text.length, tokens[right].at).includes('\n');
  const continuation = /^[=+\-*/%~!&|^<>?.:(\[]|^(?:in|instanceof|of|await|yield)$/;
  function expressionEnd(start, boundaries = [',', ';', ')', ']', '}']) {
    let ternaries = 0;
    let i = start;
    for (; i < size; i++) {
      const item = value(i);
      if (!ternaries && boundaries.includes(item)) break;
      if (item === '?' ) ternaries++;
      if (item === ':') {
        if (!ternaries && i > start) break;
        ternaries--;
      }
      if (i > start && !ternaries && lineBreak(i - 1, i)
          && !continuation.test(value(i - 1)) && !continuation.test(item)
          && (aName(i) || reserved.has(item))) break;
      if (paired.has(item)) i = end(i);
    }
    return i;
  }

  function pattern(start, last, add) {
    if (value(start) === '...') start++;
    if (start >= last) return;
    const kind = value(start);
    if (kind !== '{' && kind !== '[') {
      if (aName(start)) add(start);
      return;
    }
    const close = end(start);
    let item = start + 1;
    while (item < close) {
      let next = item;
      for (; next < close && value(next) !== ','; next++) {
        if (paired.has(value(next))) next = end(next);
      }
      let binding = item;
      if (kind === '{') {
        const afterKey = paired.has(value(item)) ? end(item) + 1 : item + 1;
        if (value(afterKey) === ':') binding = afterKey + 1;
      }
      pattern(binding, next, add);
      item = next + 1;
    }
  }

  const root = { start: -1, stop: size + 1, bindings: new Map() };
  const ranges = [root];
  const functions = [];
  const nonRefs = new Set();
  const scopeAt = [];
  const blockScope = new Map();
  const declaration = (scope, index, kind, ready, fn) => {
    nonRefs.add(index);
    const name = value(index);
    const old = scope.bindings.get(name);
    if (!old || old.kind === 'var') scope.bindings.set(name, { index, kind, ready, fn, scope });
  };
  function addFunction({ at, parameters, single, body, stop, name, declarationType, arrow }) {
    const fn = { start: parameters, stop, at, body, name, declarationType, arrow, isFunction: true, bindings: new Map() };
    ranges.push(fn);
    functions.push(fn);
    fn.paramsEnd = single ? parameters + 1 : end(parameters);
    fn.single = single;
    if (value(body) === '{') blockScope.set(body, fn);
    return fn;
  }
  for (let i = 0; i < size; i++) {
    if (value(i) === 'function' && !['.', '?.'].includes(value(i - 1))) {
      let arg = i + 1;
      if (value(arg) === '*') arg++;
      const name = aName(arg) ? arg++ : null;
      if (value(arg) !== '(' || value(end(arg) + 1) !== '{') continue;
      const body = end(arg) + 1;
      const before = value(i - (value(i - 1) === 'async' ? 2 : 1));
      const declarationType = name !== null && (before === undefined || [';', '{', '}'].includes(before)
        || (lineBreak(i - 1, i) && !continuation.test(before) && !['return', 'throw'].includes(before)));
      addFunction({ at: i, parameters: arg, body, stop: end(body) + 1, name, declarationType });
    } else if (value(i) === '=>') {
      const single = value(i - 1) !== ')';
      const parameters = single ? i - 1 : end(i - 1);
      const body = i + 1;
      addFunction({ at: parameters, parameters, single, body, stop: value(body) === '{'
        ? end(body) + 1 : expressionEnd(body), arrow: true });
    }
  }
  const declaredArgs = new Set(functions.map(fn => fn.start));
  for (let i = 0; i < size; i++) {
    const word = value(i);
    if (word === 'for' && ['(', 'await'].includes(value(i + 1))) {
      const start = i + (value(i + 1) === '(' ? 1 : 2);
      const body = end(start) + 1;
      ranges.push({ start, stop: value(body) === '{' ? end(body) + 1 : expressionEnd(body), bindings: new Map() });
    }
    if (word !== '(' || declaredArgs.has(i)) continue;
    const body = end(i) + 1;
    const previous = value(i - 1);
    if (value(body) !== '{' || end(i) === i) continue;
    if (previous === 'catch') {
      const scope = { start: i, stop: end(body) + 1, bindings: new Map() };
      ranges.push(scope);
      blockScope.set(body, scope);
      pattern(i + 1, end(i), k => declaration(scope, k, 'parameter', i));
    } else if ((aName(i - 1) || [']', '§'].includes(previous))
        && !control.has(previous) && !['.', '?.', 'new'].includes(value(i - 2))) {
      if (aName(i - 1)) nonRefs.add(i - 1);
      addFunction({ at: i - 1, parameters: i, body, stop: end(body) + 1 });
    }
  }
  for (let i = 0; i < size; i++) {
    if (value(i) === '{' && !blockScope.has(i) && end(i) > i)
      ranges.push({ start: i, stop: end(i) + 1, bindings: new Map() });
  }
  ranges.sort((a, b) => a.start - b.start || b.stop - a.stop);
  const active = [];
  let next = 0;
  for (let i = 0; i < size; i++) {
    while (active.at(-1)?.stop <= i) active.pop();
    while (ranges[next]?.start <= i) {
      const scope = ranges[next++];
      scope.parent = active.at(-1);
      scope.function = scope.isFunction ? scope : scope.parent?.function;
      active.push(scope);
    }
    scopeAt[i] = active.at(-1);
  }

  for (const fn of functions) {
    if (fn.name !== null && fn.name !== undefined)
      declaration(fn.declarationType ? scopeAt[fn.at] : fn, fn.name, 'function', fn.at, fn);
    if (!fn.arrow) fn.bindings.set('arguments', { kind: 'parameter' });
    if (fn.single) pattern(fn.start, fn.paramsEnd, k => declaration(fn, k, 'parameter', fn.at));
    else {
      let param = fn.start + 1;
      while (param < fn.paramsEnd) {
        const stop = expressionEnd(param);
        pattern(param, Math.min(stop, fn.paramsEnd), k => declaration(fn, k, 'parameter', fn.at));
        param = stop + 1;
      }
    }
  }

  const initializers = new Map(functions.map(fn => [fn.at, fn]));
  const classes = [];
  for (let i = 0; i < size; i++) {
    const word = value(i);
    if (['.', '?.'].includes(value(i - 1))) continue;
    if (word === 'class' && (aName(i + 1) || ['extends', '{'].includes(value(i + 1)))) {
      let opening = i + 1;
      while (opening < size && value(opening) !== '{') {
        opening = paired.has(value(opening)) ? end(opening) + 1 : opening + 1;
      }
      if (opening < size) {
        classes.push(opening);
        if (aName(i + 1)) {
          const expression = ['=', '(', ',', ':', 'return'].includes(value(i - 1));
          if (!expression) declaration(scopeAt[i], i + 1, 'class', end(opening) + 1);
          declaration(scopeAt[opening], i + 1, 'parameter', opening);
        }
      }
    }
    if (word === 'import' && !['(', '.', '§'].includes(value(i + 1))) {
      let member = i + 1;
      while (member < size && value(member) !== 'from' && value(member) !== ';') {
        if (aName(member) && value(member) !== 'as') {
          if (value(member + 1) === 'as') nonRefs.add(member);
          else declaration(root, member, 'parameter', i);
        } else if (value(member) === 'as') nonRefs.add(member);
        member++;
      }
      if (value(member) === 'from') nonRefs.add(member);
    }
    if (!declarations.has(word) || !aName(i + 1) && !['{', '['].includes(value(i + 1))) continue;
    const scope = word === 'var' ? scopeAt[i].function ?? root : scopeAt[i];
    let start = i + 1;
    while (start < size) {
      const afterPattern = paired.has(value(start)) ? end(start) + 1 : start + 1;
      const initializer = value(afterPattern) === '=' ? afterPattern + 1 : null;
      const after = initializer === null ? afterPattern : expressionEnd(initializer, [',', ';', ')', ']', '}', 'in', 'of']);
      const functionStart = value(initializer) === 'async' ? initializer + 1 : initializer;
      const fn = initializers.get(functionStart);
      pattern(start, afterPattern, k => declaration(scope, k, word, after, fn));
      if (value(after) !== ',') break;
      start = after + 1;
    }
  }

  function binding(i) {
    for (let scope = scopeAt[i]; scope; scope = scope.parent) {
      const found = scope.bindings.get(value(i));
      if (found) return found;
    }
    return null;
  }
  function immediateInvocation(fn) {
    if (fn.declarationType) return null;
    let right = fn.stop;
    while (value(right) === ')' && end(right) < fn.at && end(right) >= 0) {
      // Wrapping parentheses may enclose a function; call arguments cannot make it an IIFE.
      const opening = end(right);
      if (opening + 1 !== fn.at && !(value(opening + 1) === 'async' && opening + 2 === fn.at)) break;
      right++;
    }
    return value(right) === '(' ? right : null;
  }
  const immediate = functions.map(fn => ({ fn, at: immediateInvocation(fn) })).filter(row => row.at !== null);
  for (const { fn, at } of immediate) fn.immediateAt = at;

  const conditional = new Uint8Array(size);
  function uncertain(start) {
    const stop = value(start) === '{' ? end(start) + 1 : expressionEnd(start);
    conditional.fill(1, start, stop);
  }
  for (const opening of classes) {
    let member = opening + 1;
    while (member < end(opening)) {
      if (value(member) === ';') { member++; continue; }
      const isStatic = value(member) === 'static' && !['(', '=', ';', '}'].includes(value(member + 1));
      if (isStatic) nonRefs.add(member++);
      if (value(member) === '{') { member = end(member) + 1; continue; }
      if (['get', 'set', 'async'].includes(value(member)) && value(member + 1) !== '(' && aName(member + 1)) nonRefs.add(member++);
      if (value(member) === '*') member++;
      if (value(member) === '#') member++;
      if (aName(member)) nonRefs.add(member);
      member = value(member) === '[' ? end(member) + 1 : member + 1;
      if (value(member) === '(') member = end(end(member) + 1) + 1;
      else if (value(member) === '=') {
        if (!isStatic) uncertain(member + 1);
        member = expressionEnd(member + 1);
      }
    }
  }
  for (let i = 0; i < size; i++) {
    if (['.', '?.'].includes(value(i - 1))) continue;
    const next = i + 1;
    if (['if', 'while', 'switch', 'for', 'catch'].includes(value(i)) && value(next) === '(') {
      if (value(i) !== 'if' || value(next + 1) !== 'true' || end(next) !== next + 2) uncertain(end(next) + 1);
    } else if (['else', '&&', '||', '??', '?'].includes(value(i))) {
      const direct = value(i - 1);
      if (!(direct === 'true' && value(i) === '&&' || direct === 'false' && value(i) === '||' || direct === 'null' && value(i) === '??')) uncertain(next);
    }
  }

  const references = [];
  const exports = [];
  for (let i = 0; i < size; i++) {
    const name = value(i), previous = value(i - 1), following = value(i + 1);
    if (['window', 'globalThis', 'self'].includes(name) && following === '.' && aName(i + 2) && value(i + 3) === '=') {
      let owner = scopeAt[i]?.function;
      while (owner?.immediateAt !== undefined) owner = scopeAt[owner.at - 1]?.function;
      if (!owner) exports.push({ name: value(i + 2), kind: 'property', ready: expressionEnd(i + 4) });
    }
    if (!aName(i) || nonRefs.has(i) || ['.', '?.', '#', 'break', 'continue'].includes(previous)) continue;
    if (following === ':' && (i === 0 || ['{', '}', ',', ';'].includes(previous))) continue;
    if (name === 'of' || name === 'async' && (following === 'function' || following === '(' && value(end(i + 1) + 1) === '=>'
        || aName(i + 1) && ['(', '=>'].includes(value(i + 2)))
        || ['get', 'set', 'static'].includes(name) && nonRefs.has(i + 1)) continue;
    const local = binding(i);
    const call = following === '(' || following === '?.' && value(i + 2) === '(';
    const fn = scopeAt[i]?.function;
    const ref = { i, name, local, fn, call, typeCheck: previous === 'typeof' && !['.', '?.', '['].includes(following) };
    references.push(ref);
  }
  return { tokens, root, references, exports, immediate, conditional, functionAt: i => scopeAt[i]?.function };
}

function attributes(source) {
  return Object.fromEntries([...source.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)]
    .map(match => [match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '']));
}

function loadScripts(root) {
  const index = fs.readFileSync(path.join(root, 'app/index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '));
  const scripts = [];
  const namedElements = new Map();
  for (const match of index.matchAll(/\bid\s*=\s*["']([$_a-zA-Z][\w$]*)["']/gi))
    if (!namedElements.has(match[1])) namedElements.set(match[1], match.index);
  for (const match of index.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = attributes(match[1]);
    const type = attrs.type?.toLowerCase().trim() ?? '';
    if (type && type !== 'module' && !/^(?:text|application)\/(?:java|ecma)script$/.test(type)) continue;
    if ('nomodule' in attrs) continue;
    const file = attrs.src?.split(/[?#]/, 1)[0].replace(/^\.\//, '').replace(/^\//, '');
    const offset = file ? 0 : index.slice(0, match.index + '<script'.length + match[1].length + 1).split('\n').length - 1;
    const phase = (file || type === 'module') && 'async' in attrs ? null
      : (file && 'defer' in attrs || type === 'module') ? 1 : 0;
    let code;
    if (!file) code = match[2];
    else if (file === 'i18n.js' || /^js\/.+\.js$/.test(file)) code = fs.readFileSync(path.join(root, 'app', file), 'utf8');
    else if (!vendors.has(file)) continue;
    scripts.push({ number: scripts.length, phase, at: match.index, file: file ? 'app/' + file : 'app/index.html', offset, code, vendor: vendors.get(file), module: type === 'module' });
  }
  return { scripts, namedElements };
}

export function checkAppGlobals(root) {
  const { scripts, namedElements } = loadScripts(root);
  const errors = new Set();
  const globals = new Map();

  for (const script of scripts) {
    script.model = script.code !== undefined ? analyze(script.code) : null;
    const add = (name, binding) => {
      if (!globals.has(name)) globals.set(name, []);
      globals.get(name).push({ ...binding, script });
    };
    if (script.vendor) for (const name of script.vendor) add(name, { kind: 'vendor' });
    if (!script.model) continue;
    if (!script.module) for (const [name, binding] of script.model.root.bindings) add(name, binding);
    for (const { name, ...binding } of script.model.exports) add(name, binding);
  }

  function report(script, ref, message) {
    const line = script.offset + script.code.slice(0, script.model.tokens[ref.i].at).split('\n').length;
    errors.add(script.file + ':' + line + ' ' + message);
  }
  const compare = (a, b) => a.phase === null || b.phase === null ? null
    : a.phase - b.phase || a.number - b.number;
  const available = (binding, started, use) => {
    if (binding.script && binding.script !== started) {
      const earlier = compare(binding.script, started);
      return earlier === null || earlier < 0;
    }
    if (binding.kind === 'function' || binding.kind === 'parameter' || binding.kind === 'vendor') return true;
    if (binding.kind === 'var' && !use.call) return true;
    return binding.ready <= use.time;
  };
  for (const script of scripts) {
    if (!script.model) continue;
    const visited = new Set();
    const { model } = script;
    const symbols = ref => ref.local ? [ref.local] : globals.get(ref.name) ?? [];
    const lazyVendor = script.file === 'app/js/scanner.js' && /\.src\s*=\s*['"]vendor\/jsQR\.js['"]/.test(script.code)
      && fs.existsSync(path.join(root, 'app/vendor/jsQR.js')) ? 'jsQR' : null;
    for (const ref of model.references) {
      if (!symbols(ref).length && !ambient.has(ref.name) && !namedElements.has(ref.name) && !ref.typeCheck && ref.name !== lazyVendor)
        report(script, ref, '未定义的页面引用 ' + ref.name);
    }
    // Record definite synchronous startup calls. Event callbacks remain deferred.
    const visit = (started, ownerScript, fn, time) => {
      if (fn) {
        const key = ownerScript.number + ':' + fn.start + ':' + time;
        if (visited.has(key)) return;
        visited.add(key);
      }
      const analysis = ownerScript.model;
      const refs = analysis.references.filter(ref => ref.fn === fn);
      let firstAwait = Infinity;
      if (fn && (analysis.tokens[fn.at - 1]?.text === 'async' || analysis.tokens[fn.at]?.text === 'async')) {
        firstAwait = analysis.tokens.findIndex((token, i) => token.text === 'await' && i >= fn.body && i < fn.stop && analysis.functionAt(i) === fn);
        if (firstAwait < 0) firstAwait = Infinity;
      }
      for (const ref of refs) {
        if (ref.i >= firstAwait || ref.typeCheck || analysis.conditional[ref.i]) continue;
        const globalLocal = ref.local?.scope === analysis.root;
        const matches = ref.local ? [globalLocal ? { ...ref.local, script: ownerScript } : ref.local] : globals.get(ref.name) ?? [];
        const position = fn && (!ref.local || globalLocal) ? time : ref.i;
        const visible = matches.filter(def => !def.script && def.scope?.function !== fn
          || available(def, started, { ...ref, time: position }));
        const namedAt = namedElements.get(ref.name);
        const canUseWindow = !ref.local && (ambient.has(ref.name) || namedAt !== undefined && (started.phase !== 0 || namedAt < started.at));
        if (!visible.length && !canUseWindow && (matches.length || namedAt !== undefined)) {
          report(ownerScript, ref, '同步执行早于页面定义 ' + ref.name + '（由 ' + started.file + ' 初始化）');
        }
        if (ref.call) for (const target of visible) {
          if (target.fn) visit(started, target.script ?? ownerScript, target.fn, fn ? time : ref.i);
        }
      }
      for (const { fn: nested, at } of analysis.immediate) {
        if (at < firstAwait && !analysis.conditional[at] && analysis.functionAt(nested.at - 1) === fn)
          visit(started, ownerScript, nested, fn ? time : at);
      }
    };
    visit(script, script, undefined, 0);
  }

  return { files: scripts.filter(script => script.model).length, errors: [...errors] };
}
