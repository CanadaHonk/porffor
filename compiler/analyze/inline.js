// builtins written in javascript, a copy for each call so types stay known
import parse from '../syntax/parse.js';
import resolve from '../syntax/scope.js';
import { known } from './index.js';
import { children } from '../syntax/walk.js';
import { CALLING } from '../library/names.js';
import { O, NUM, NZ, NIL, U, isTyped, withFlags } from './value.js';

const list = (n, name) => Array.from({ length: n }, (_, i) => name + i);
const each = (n, body) => list(n, 'x').map(body).join(' ');
const calls = argc => argc > 1 ? (x, i) => `f.call(t, ${x}, ${i}, this)` : (x, i) => `f(${x}, ${i}, this)`;
const loop = body => `const n = this.length; for (let i = 0; i < n && i < this.length; i++) { const x = AT(this, i); ${body} }`;
// goes on past the end when the array gets shorter
const seek = body => loop(body).replace('i < n && i < this.length', 'i < n').replace('const x = AT(this, i);', 'const x = i < this.length ? AT(this, i) : undefined;');
const gap = 'if (x === undefined && !(i in this))';
const inner = l => `for (let j = 0; j < ${l}.length; j++) { const z = AT(${l}, j); if (z === undefined && !(j in ${l})) continue; r.push(z); }`;
const set = body => loop(`${gap} continue; ${body}`);
const back = body => `for (let i = this.length - 1; i >= 0; i--) { const x = i < this.length ? AT(this, i) : undefined; ${body} }`;
const setBack = body => back(`${gap} continue; ${body}`);
const from = 'let i = s === undefined ? 0 : Math.trunc(s) || 0; if (i < 0) i = Math.max(n + i, 0);';
const over = (own, body) => `for (const k in ${own}) ${body}`; // own keys only

const callback = make => argc => `(f, t) { ${make(calls(argc))} }`;
const ARRAY = {
  map: callback(f => `const r = []; ${loop(`${gap} { r.length = i + 1; continue; } r.push(${f('x', 'i')});`)} if (r.length < n) r.length = n; return r;`),
  filter: callback(f => `const r = []; ${set(`if (${f('x', 'i')}) r.push(x);`)} return r;`),
  forEach: callback(f => set(`${f('x', 'i')};`)),
  some: callback(f => `${set(`if (${f('x', 'i')}) return true;`)} return false;`),
  every: callback(f => `${set(`if (!${f('x', 'i')}) return false;`)} return true;`),
  find: callback(f => seek(`if (${f('x', 'i')}) return x;`)),
  findIndex: callback(f => `${seek(`if (${f('x', 'i')}) return i;`)} return -1;`),
  findLast: callback(f => back(`if (${f('x', 'i')}) return x;`)),
  findLastIndex: callback(f => `${back(`if (${f('x', 'i')}) return i;`)} return -1;`),
  flatMap: callback(f => `const r = []; ${set(`const y = ${f('x', 'i')}; if (Array.isArray(y)) { ${inner('y')} } else r.push(y);`)} return r;`),
  reduce: argc => argc > 1 ? `(f, r) { ${set('r = f(r, x, i, this);')} return r; }` :
    `(f) { let s = 0; while (s < this.length && AT(this, s) === undefined && !(s in this)) s++; if (s >= this.length) throw new TypeError('Reduce of empty array with no initial value'); let r = AT(this, s); const n = this.length; for (let i = s + 1; i < n && i < this.length; i++) { const x = AT(this, i); ${gap} continue; r = f(r, x, i, this); } return r; }`,
  reduceRight: argc => argc > 1 ? `(f, r) { ${setBack('r = f(r, x, i, this);')} return r; }` : null,
  includes: () => `(v, s) { const n = this.length; ${from} for (; i < n; i++) { const x = AT(this, i); if (x === v || x !== x && v !== v) return true; } return false; }`,
  indexOf: () => `(v, s) { const n = this.length; ${from} for (; i < n; i++) if (AT(this, i) === v && (v !== undefined || i in this)) return i; return -1; }`,
  lastIndexOf: argc => argc > 1 ? null : `(v) { ${back('if (x === v && (v !== undefined || i in this)) return i;')} return -1; }`,
  at: () => `(s) { let i = Math.trunc(s) || 0; if (i < 0) i += this.length; return i >= 0 && i < this.length ? AT(this, i) : undefined; }`,
  concat: argc => `(${list(argc, 'x')}) { const r = this.slice(); ${each(argc, x => `if (Array.isArray(${x})) { for (let i = 0; i < ${x}.length; i++) r.push(AT(${x}, i)); } else r.push(${x});`)} return r; }`,
  flat: argc => argc ? null : `() { const r = []; ${set('if (Array.isArray(x)) { ' + inner('x') + ' } else r.push(x);')} return r; }`,
  fill: argc => argc === 1 ? '(v) { for (let i = 0; i < this.length; i++) PUT(this, i, v); return this; }' : null,
  reverse: () => '() { for (let i = 0, j = this.length - 1; i < j; i++, j--) { const x = AT(this, i); PUT(this, i, AT(this, j)); PUT(this, j, x); } return this; }',
  toReversed: () => '() { const r = []; for (let i = this.length - 1; i >= 0; i--) r.push(AT(this, i)); return r; }',
  shift: () => '() { const n = this.length; if (n === 0) return undefined; const v = AT(this, 0); for (let i = 1; i < n; i++) PUT(this, i - 1, AT(this, i)); this.pop(); return v; }',
  unshift: argc => argc ? `(${list(argc, 'x')}) { const n = this.length; ${each(argc, x => `this.push(${x});`)} for (let i = n - 1; i >= 0; i--) PUT(this, i + ${argc}, AT(this, i)); ${list(argc, 'x').map((x, i) => `PUT(this, ${i}, ${x});`).join(' ')} return n + ${argc}; }` : null,
  splice: argc => {
    const k = Math.max(argc - 2, 0);
    return `(s, d${list(k, 'x').map(x => ', ' + x).join('')}) { const n = this.length; s = Math.trunc(s) || 0; s = s < 0 ? Math.max(n + s, 0) : Math.min(s, n);
      d = ${argc === 0 ? '0' : argc === 1 ? 'n - s' : 'Math.min(Math.max(Math.trunc(d) || 0, 0), n - s)'};
      const r = []; for (let i = 0; i < d; i++) { const x = AT(this, s + i); if (x === undefined && !(s + i in this)) r.length++; else r.push(x); }
      if (d > ${k}) { for (let i = s + d; i < n; i++) PUT(this, i - d + ${k}, AT(this, i)); for (let i = d - ${k}; i > 0; i--) this.pop(); }
      ${k ? `else if (d < ${k}) { for (let i = ${k} - d; i > 0; i--) this.push(x0); for (let i = n - 1; i >= s + d; i--) PUT(this, i - d + ${k}, AT(this, i)); }
      ${list(k, 'x').map((x, i) => `PUT(this, s + ${i}, ${x});`).join(' ')}` : ''} return r; }`;
  },
  // runs of 8 sorted in copies, then merged. the function can change the array
  sort: argc => {
    const after = argc ? (x, y) => `f(${x}, ${y}) > 0` : (x, y) => `(typeof ${x} === 'string' && typeof ${y} === 'string' ? ${x} > ${y} : String(${x}) > String(${y}))`;
    return `(f) { const l = this.length;
      let a = [], u = 0, h = 0;
      for (let i = 0; i < l; i++) { const x = AT(this, i); if (x !== undefined) a.push(x); else if (i in this) u++; else h++; }
      const n = a.length;
      for (let s = 0; s < n; s += 8) { const e = Math.min(s + 8, n); for (let i = s + 1; i < e; i++) { const x = AT(a, i); let j = i - 1; while (j >= s) { const y = AT(a, j); if (!(${after('y', 'x')})) break; PUT(a, j + 1, y); j--; } PUT(a, j + 1, x); } }
      if (n > 8) { let b = a.slice(); for (let w = 8; w < n; w *= 2) {
        for (let s = 0; s < n; s += 2 * w) { const m = Math.min(s + w, n), e = Math.min(m + w, n); let i = s, j = m; for (let k = s; k < e; k++) {
          if (i < m) { const x = AT(a, i); if (j < e) { const y = AT(a, j); if (${after('x', 'y')}) { PUT(b, k, y); j++; } else { PUT(b, k, x); i++; } } else { PUT(b, k, x); i++; } } else { PUT(b, k, AT(a, j)); j++; } } }
        const t = a; a = b; b = t;
      } }
      for (let i = 0; i < n; i++) if (i < this.length) PUT(this, i, AT(a, i)); else this.push(AT(a, i));
      if (u) for (let i = n; i < n + u; i++) if (i < this.length) PUT(this, i, undefined); else this.push(undefined);
      if (h) { this.length = n + u; this.length = l; }
      return this; }`;
  },
  toSorted: argc => `(f) { const r = []; for (let i = 0; i < this.length; i++) r.push(AT(this, i)); return r.sort(${argc ? 'f' : ''}); }`
};
const some = `if (o === null || o === undefined) throw new TypeError('Cannot convert undefined or null to object');`;
const OBJECT = {
  keys: () => `(o) { ${some} const r = []; ${over('o', 'r.push(k);')} return r; }`,
  getOwnPropertyNames: () => `(o) { ${some} const r = []; ${over('o', 'r.push(k);')} return r; }`,
  values: () => `(o) { ${some} const r = []; ${over('o', 'r.push(o[k]);')} return r; }`,
  entries: () => `(o) { ${some} const r = []; ${over('o', 'r.push([ k, o[k] ]);')} return r; }`,
  assign: argc => `(o${list(argc - 1, 'x').map(x => ', ' + x).join('')}) { ${some} ${each(argc - 1, x => over(x, `o[k] = ${x}[k];`))} return o; }`,
  spread: () => `(o, x) { ${over('x', 'o[k] = x[k];')} }`
};

const fill = (type, add) => () => `(x) { const r = new ${type}(); if (x !== undefined && x !== null) for (const v of x) ${add} return r; }`;
const pair = `{ if ((typeof v !== 'object' || v === null) && typeof v !== 'function') throw new TypeError('Iterator contains non-object'); r.set(v[0], v[1]); }`;
const NEW = { Set: fill('Set', 'r.add(v);'), WeakSet: fill('WeakSet', 'r.add(v);'), Map: fill('Map', pair), WeakMap: fill('WeakMap', pair) };
const from_ = (argc, x, i) => argc > 2 ? `f.call(t, ${x}, ${i})` : argc > 1 ? `f(${x}, ${i})` : x;
const FROM = {
  __proto__: null,
  'Array.from over': argc => argc < 1 ? null : `(x, f, t) { const r = []; let i = 0; for (const v of x) { r.push(${from_(argc, 'v', 'i')}); i++; } return r; }`,
  'Array.from length': argc => argc < 1 ? null : `(x, f, t) { const r = [], n = Math.trunc(x.length); for (let i = 0; i < n; i++) r.push(${from_(argc, 'undefined', 'i')}); return r; }`
};
const within = (argc, store) => { const args = list(argc, 'x').join(', '); return `(${store}f${args && ', ' + args}) { const outer = __Porffor_promise_getContext(); this.enterWith(${store ? 's' : 'undefined'}); try { return f(${args}); } finally { __Porffor_promise_setContext(outer); } }`; };
const CONTEXT = { run: argc => argc < 2 ? null : within(argc - 2, 's, '), exit: argc => argc < 1 ? null : within(argc - 1, '') };
const IN_CONTEXT = '__Porffor_AsyncLocalStorage.prototype.';
export const COLLECTIONS = new Set(Object.keys(NEW));

// without the program seeing it
const goneOver = v => !v.f && v.o.length > 0 && v.o.every(x => x.kind === 'array' ? known(x) : x.kind === 'host' && !x.leaked && (x.gives || (x.type === 'Set' || x.type === 'Map') && !x.loose));
const justLength = (a, x) => isTyped(x) && x.kind === 'object' && a.listing(x) && !x.extra && !x.accessors && !x.insts.some(o => o.props.size > 1) && [ ...x.fields.values() ].every(f => !f.exists || f.name === 'length') && !a.has(x, a.ITERATOR) && !a.finds(x, a.ITERATOR) &&
  (l => (l.f & NUM) !== 0 && !(l.f & ~(NUM | NZ)) && !l.o.length)(a.lookup(x, 'length'));
const typed = (v, kinds) => v.o.every(x => isTyped(x) && kinds.includes(x.kind));
const callable = (a, f) => f !== undefined && !f.f && f.o.length > 0 && !a.callsAny(f) && f.o.every(x => x.kind === 'func' || x.kind === 'native');
// these only look at the array, the same for arrays of the general form
const LOOKS = /^(map|filter|forEach|some|every|find\w*|reduce\w*|includes|indexOf|at)$/;
const MAKES = /^(map|filter|slice|splice|concat|flat|flatMap)$/;
// symbols are copied too, but not found by for in
const plain = (v, kinds = [ 'object' ]) => typed(v, kinds) && !v.o.some(x => x.symbols);

export const covers = (a, name, thisv, args) => {
  if (name.startsWith('Array.prototype.')) {
    const key = name.slice(16);
    if (!Object.hasOwn(ARRAY, key) || thisv.f || !thisv.o.length || !typed(thisv, [ 'array' ]) && !(LOOKS.test(key) && a.above.length === 0 && thisv.o.every(x => x.kind === 'array' && known(x)))) return false;
    if (MAKES.test(key) && thisv.o.some(x => { const f = a.field(x, 'constructor'); a.read(f); return f.exists; })) return false;
    if (CALLING.has(key)) return callable(a, args[0]);
    switch (key) {
      case 'sort': case 'toSorted': return !args.length || callable(a, args[0]);
      case 'includes': case 'indexOf': case 'lastIndexOf': case 'at': case 'splice': return args.every((x, i) => !(i < 2 && key === 'splice' || i > 0 || key === 'at') || !(x.f & ~(NUM | U)) && !x.o.length);
      case 'concat': return [ thisv, ...args ].every(x => !(x.f & O) && x.o.every(isTyped) && !a.spreads(x));
    }
    return true;
  }
  if (COLLECTIONS.has(name)) return args.length === 1 && a.lookup(a.clsOf(a.realm[name + 'Prototype']), name.endsWith('Map') ? 'set' : 'add').o[0]?.native !== undefined && !a.gotten(a.clsOf(a.realm[name + 'Prototype']), name.endsWith('Map') ? 'set' : 'add') && !(args[0].f & ~NIL) && goneOver(withFlags(args[0], 0));
  if (name === 'Array.from') {
    if (thisv.f || !thisv.o.length || !args.length || thisv.o.some(x => x !== a.clsOf(a.realm.globals.get('Array'))) || args.length > 1 && !callable(a, args[1])) return false;
    return goneOver(args[0]) ? 'Array.from over' : !args[0].f && args[0].o.length > 0 && args[0].o.every(x => justLength(a, x)) && 'Array.from length';
  }
  if (name.startsWith(IN_CONTEXT)) return Object.hasOwn(CONTEXT, name.slice(IN_CONTEXT.length)) && !thisv.f && thisv.o.length > 0 && thisv.o.every(x => x.type === '__Porffor_AsyncLocalStorage' && !x.loose) && callable(a, args[name.endsWith('run') ? 1 : 0]);
  if (name === 'spread') return !args[0].f && plain(args[0]) && !(args[1].f & ~(NIL | NUM)) && plain(args[1]);
  if (!name.startsWith('Object.') || !Object.hasOwn(OBJECT, name.slice(7)) || !args.length || args[0].f & ~NIL || !args[0].o.length || !plain(args[0])) return false;
  return name !== 'Object.assign' || args.slice(1).every(x => !(x.f & ~(NIL | NUM)) && plain(x));
};

const texts = new Map();
export const instance = (name, argc, unit) => {
  const key = `${name} ${argc}`;
  let ast = texts.get(key);
  if (ast === undefined) {
    const short = name.slice(name.lastIndexOf('.') + 1).split(' ')[0], make = Object.hasOwn(FROM, name) ? FROM[name](argc) : (name.startsWith('Array.') ? ARRAY : COLLECTIONS.has(name) ? NEW : name.startsWith(IN_CONTEXT) ? CONTEXT : OBJECT)[short](argc);
    texts.set(key, ast = make === null ? null : parse(`(function ${COLLECTIONS.has(name) ? '' : short}${make});`));
  }
  if (!ast) return null;
  ast = structuredClone(ast);
  const mark = node => {
    children(node, mark);
    if (node.type === 'ForInStatement') node._own = name === 'Object.getOwnPropertyNames' ? 'all' : true;
    // AT(a, i), PUT(a, i, x): an element that is there
    if (node.type === 'CallExpression' && (node.callee.name === 'AT' || node.callee.name === 'PUT')) {
      const [ object, property, right ] = node.arguments, element = { type: 'MemberExpression', computed: true, optional: false, object, property, _sure: true };
      delete node.callee;
      delete node.arguments;
      Object.assign(node, right ? { type: 'AssignmentExpression', operator: '=', left: element, right } : element);
    }
  };
  mark(ast);
  resolve(ast, { module: true });
  const fn = ast.body[0].expression._f;
  fn.unit = unit;
  fn.goesOver = COLLECTIONS.has(name) || name === 'Array.from over' || name.startsWith('Array.prototype.') && LOOKS.test(name.slice(16));
  return fn;
};
