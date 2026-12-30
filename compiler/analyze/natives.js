// what builtins return and do to the abstract heap
import { SHARED } from '../syntax/scope.js';
import { ERRORS } from './realm.js';
import { hasNames } from '../emit/regex.js';
import * as V from './value.js';
import { effects, iterator, pairs, converts, arr, CUSTOM, refuses } from './effects.js';
import { gives, resultOf, isHost } from './returns.js';
import { MUTATING } from '../library/names.js';
import { AV, ARGS, BOT, U, N, S, I, D, NAN, NZ, O, BIG, SYM, NUM, ANY, OBJECT, UNDEF, NULL, STRING, NUMBER, BOOLEAN, LENGTH, join, objOf, constAV, constOf, int } from './value.js';

// left to the general implementation
const GENERAL = { general: true };
const bail = () => { throw GENERAL; };

const n = (args, i) => V.toNumber(args[i] ?? UNDEF);
const fits = x => (x.f & (I | D)) !== 0;
const rounded = fn => (a, c, i, t, args) => {
  const x = n(args, 0);
  if (!fits(x)) return x;
  if (!(x.f & D)) return x;
  return new AV(x.f & ~D | I | NZ, fn(x.lo), fn(x.hi));
};
const extreme = (most, none) => (a, c, i, t, args) => {
  if (!args.length) return constAV(none);
  let r = n(args, 0);
  for (let k = 1; k < args.length; k++) {
    const x = n(args, k);
    if (!fits(r) || !fits(x)) return join(r, x);
    r = new AV(r.f | x.f, most(r.lo, x.lo), most(r.hi, x.hi));
  }
  return r;
};

// up to 8.64e15 of them
const TIME = new AV(I | NAN, -V.MAX_INT, V.MAX_INT);
const pure = {
  __proto__: null,
  'Math.floor': rounded(x => Math.floor(x)), 'Math.ceil': rounded(x => Math.ceil(x)), 'Math.round': rounded(x => Math.round(x)), 'Math.trunc': rounded(x => Math.trunc(x)),
  'Math.clz32': (a, c, i, t, args) => { const x = n(args, 0); return !(x.f & (D | NAN)) && x.lo >= 0 && x.hi < 2 ** 32 ? int(Math.clz32(x.hi), Math.clz32(x.lo)) : int(0, 32); },
  'Math.max': extreme((x, y) => Math.max(x, y), -Infinity), 'Math.min': extreme((x, y) => Math.min(x, y), Infinity),
  'Math.abs': (a, c, i, t, args) => {
    const x = n(args, 0);
    if (!fits(x)) return x;
    const m = Math.max(Math.abs(x.lo), Math.abs(x.hi));
    return new AV(x.f & ~NZ, x.lo > 0 ? x.lo : x.hi < 0 ? -x.hi : 0, m);
  },
  'Math.pow': (a, c, i, t, args) => { const x = constOf(n(args, 0)), y = constOf(n(args, 1)); return x && y && Number.isSafeInteger(x.v ** y.v) ? constAV(x.v ** y.v) : NUMBER; },
  'Math.random': () => new AV(I | D, 0, 1),
  'Math.imul': () => V.INT32,
  'Math.sin': () => new AV(I | D | NAN | NZ, -1, 1), 'Math.cos': () => new AV(I | D | NAN, -1, 1),
  'Math.sqrt': (a, c, i, t, args) => { const x = n(args, 0); return new AV(I | D | NZ | (x.f & NAN || !(x.lo >= 0) ? NAN : 0), 0, Infinity); },
  'Date.now': () => int(0, V.MAX_INT), 'performance.now': () => new AV(I | D, 0, V.MAX_INT),
  'Date.prototype.getTime': () => TIME, 'Date.prototype.valueOf': () => TIME,
  'String.prototype.charCodeAt': () => new AV(I | NAN, 0, 65535),
  'String.prototype.codePointAt': () => join(UNDEF, int(0, 0x10ffff)),
  'String.prototype.indexOf': () => int(-1, 2 ** 30), 'String.prototype.lastIndexOf': () => int(-1, 2 ** 30),
  'parseInt': () => new AV(I | NAN | NZ, -Infinity, Infinity), 'parseFloat': () => NUMBER,
  'Number': (a, c, i, t, args) => !args.length ? constAV(0) : args[0].f & (BIG | O) || args[0].o.length ? NUMBER : n(args, 0),
  'String': (a, c, i, t, args) => args[0]?.f === S && !args[0].o.length ? args[0] : STRING,
  'Boolean': (a, c, i, t, args) => !args.length || !V.mayTrue(args[0]) ? V.FALSE : V.mayFalse(args[0]) ? BOOLEAN : V.TRUE,
  'console.log': () => UNDEF,
  'Array.prototype.join': (a, c, i, t) => {
    const e = elems(a, t);
    if (e.f & BIG) bail();
    if (e.f & (O | SYM) || e.o.some(x => !V.isTyped(x))) a.unknown();
    const outer = a.joining, seen = a.joining ??= new Set();
    try {
      // not again for a class while its method is the same
      const known = a.now && !outer ? a.now.strung ??= new Map() : null;
      for (const x of e.o) if (V.isTyped(x) && !seen.has(x)) {
        seen.add(x);
        x.strung = true;
        const f = known && a.lookup(x, 'toString', c, i), of = f && !f.f && f.o.length === 1 ? f.o[0] : null, was = of && known.get(x);
        if (was && was.of === of && was.at === a.retirals) continue;
        a.toPrim(c, i, x, 'string');
        if (of) known.set(x, { of, at: a.retirals });
      }
    } finally { a.joining = outer; }
    return STRING;
  },
  'Array.prototype.indexOf': () => int(-1, 2 ** 30),
  'Object.prototype.valueOf': (a, c, i, t) => t.f ? bail() : t,
  'Function.prototype.toString': (a, c, i, t) => t.f || t.o.some(x => x.kind !== 'func') ? bail() : STRING,
  'Object.prototype.toString': (a, c, i, t) => {
    for (const x of t.o) if (V.isTyped(x) && a.has(x, a.TAG)) bail();
    return STRING;
  }
};
for (const x of [ 'exp', 'log', 'tan', 'atan', 'atan2', 'asin', 'acos', 'sinh', 'cosh', 'tanh', 'cbrt', 'log2', 'log10', 'hypot', 'sign', 'fround' ]) pure['Math.' + x] = () => NUMBER;
for (const x of [ 'charAt', 'substring', 'substr', 'slice', 'toLowerCase', 'toUpperCase', 'trim', 'concat', 'repeat', 'replace' ]) pure['String.prototype.' + x] = () => STRING;
for (const x of [ 'String.fromCharCode', 'Number.prototype.toString', 'Number.prototype.toFixed', 'Number.prototype.toPrecision', 'Boolean.prototype.toString', 'RegExp.prototype.toString', 'Array.prototype.toString' ]) pure[x] = () => STRING;
pure['Error.prototype.toString'] = (a, c, i, t) => { converts(a, t); return STRING; };
for (const x of [ 'startsWith', 'endsWith', 'includes' ]) pure['String.prototype.' + x] = () => BOOLEAN;
for (const x of [ 'isNaN', 'isFinite', 'Number.isInteger', 'Number.isNaN', 'Number.isFinite' ]) pure[x] = () => BOOLEAN;
pure['Array.isArray'] = (a, c, i, t, [ x ]) => {
  if (!x) return V.FALSE;
  if (x.f & O || x.o.some(y => y.realm || y.kind === 'object' && y.loose)) return BOOLEAN;
  const list = x.o.filter(y => y.kind === 'array');
  return !list.length ? V.FALSE : !(x.f & ~ARGS) && list.length === x.o.length && !x.f ? V.TRUE : BOOLEAN;
};
pure['Array.prototype.toString'] = pure['Array.prototype.join'];
for (const [ x, f ] of [ [ 'String.prototype.toString', S ], [ 'String.prototype.valueOf', S ], [ 'Number.prototype.valueOf', NUM | NZ ], [ 'Boolean.prototype.valueOf', V.BOOL ] ]) pure[x] = (a, c, i, t) => t.o.length || t.f & ~f ? bail() : t;

const arrays = t => t.f & ~V.NIL || t.o.some(x => x.kind !== 'array') ? bail('array method on something else') : t.o;
const elems = (a, t) => {
  let e = BOT;
  for (const x of arrays(t)) e = join(e, a.read(x.elem));
  return e;
};
const matchArray = (a, i, v) => {
  if (v.o.some(o => regexOf(o).flags.includes('d'))) bail('where groups are');
  const c = a.arrayAt(i.x.node, 'match');
  if (!c.named && v.o.some(o => hasNames(regexOf(o).source))) { c.named = true; for (const n of c.unnamed ?? []) a.push(n); }
  a.write(c.elem, STRING);
  a.write(c.elem, UNDEF);
  c.match = true;
  return objOf(c);
};

export const regexOf = o => {
  const r = o.single ?? o;
  return o.kind === 'regexp' && r.source !== undefined ? r : bail('a regular expression method on something else');
};
const matching = (a, v, reads) => {
  if (v.f & ~V.NIL || !v.o.length) bail('a regular expression method on something else');
  for (const o of v.o) {
    const f = a.lookup(o, 'exec');
    if (f.f || f.o.length !== 1 || f.o[0].native !== 'RegExp.prototype.exec') { a.loosen(o); bail(); }
  }
  if (v.o.some(o => /[gy]/.test(regexOf(o).flags) !== /[gy]/.test(regexOf(v.o[0]).flags))) bail('expressions with and without g');
  for (const o of v.o) {
    const at = a.read(a.field(o, 'lastIndex'));
    if (at.o.length || at.f & (O | SYM | BIG)) { a.loosen(o); bail('something else for where to start'); }
    if (!/[gy]/.test(regexOf(o).flags)) continue;
    a.writeField(a.field(o, 'lastIndex'), LENGTH);
    if (reads) { a.read(a.field(o, 'lastIndex')); a.lastIndexes.add(o); }
  }
};

const owning = (a, o, k = UNDEF) => {
  // the program's variables are not on the global object yet
  if (a.watched && o.o.includes(a.watched)) { const n = constOf(k); if (!n || a.it.watched.has(String(n.v))) throw SHARED; }
  if (!o.o.length || o.f || k.o.length || k.f & (O | SYM | BIG) || o.o.some(x => x.realm || x.kind !== 'object' && x.kind !== 'array')) bail('hasOwnProperty');
  const name = constOf(k);
  for (const x of o.o) {
    if (a.now && !a.frozen) (x.enumerated ??= new Set()).add(a.now);
    a.anyKey(x);
    for (const p of x.insts) for (const n of p.props.keys()) a.field(x, n);
    for (const f of x.fields.values()) if (f.exists && f.absent && (!name || String(name.v) === f.name)) { a.loosen(x); bail(); }
  }
  return BOOLEAN;
};
const stores = t => t.f || t.o.some(x => x.type !== '__Porffor_AsyncLocalStorage') ? bail('AsyncLocalStorage method') : t.o;
const heap = {
  __proto__: null,
  'Object.hasOwn': (a, c, i, t, args) => owning(a, args[0] ?? UNDEF, args[1]),
  'Object.prototype.hasOwnProperty': (a, c, i, t, args) => owning(a, t, args[0]),
  // run is in inline.js
  __Porffor_AsyncLocalStorage: (a, c, i, t, args, isNew) => {
    if (!isNew || args.length && (args[0].f !== U || args[0].o.length)) bail('with options');
    return objOf(a.collection(i.x.node, '__Porffor_AsyncLocalStorage'));
  },
  '__Porffor_AsyncLocalStorage.prototype.getStore': (a, c, i, t) => stores(t).reduce((r, x) => join(r, a.read(x.kept)), UNDEF),
  '__Porffor_AsyncLocalStorage.prototype.enterWith': (a, c, i, t, args) => { for (const x of stores(t)) a.write(x.kept, args[0] ?? UNDEF); return UNDEF; },
  '__Porffor_AsyncLocalStorage.prototype.disable': (a, c, i, t) => { for (const x of stores(t)) a.write(x.kept, UNDEF); return UNDEF; },
  'Array': (a, c, i, t, args) => {
    const r = a.arrayAt(i.x.node);
    if (args.length === 1) {
      if (args[0].f & NUM) a.write(r.elem, UNDEF);
      if (args[0].f & ~NUM || args[0].o.length) a.write(r.elem, V.without(args[0], NUM | NZ));
    } else for (const x of args) a.write(r.elem, x);
    return objOf(r);
  },
  'Object': (a, c, i, t, args) => {
    if (args.length && (args[0].f & ~(U | N))) bail('Object(primitive)');
    let r = args[0]?.o.length ? V.withFlags(args[0], 0) : BOT;
    if (!args.length || args[0].f) {
      const cls = a.siteCls('object', i.x.node, a.realm.ObjectPrototype);
      cls.keys ??= [];
      r = join(r, objOf(cls));
    }
    return r;
  },
  'Array.prototype.push': (a, c, i, t, args) => {
    for (const x of arrays(t)) for (const v of args) a.write(x.elem, v);
    return LENGTH;
  },
  'Array.prototype.unshift': (a, c, i, t, args) => heap['Array.prototype.push'](a, c, i, t, args),
  'Array.prototype.pop': (a, c, i, t) => join(elems(a, t), UNDEF),
  'Array.prototype.shift': (a, c, i, t) => join(elems(a, t), UNDEF),
  'Array.prototype.reverse': (a, c, i, t) => t,
  'Array.prototype.slice': (a, c, i, t) => {
    const r = a.arrayAt(i.x.node, 'slice');
    a.write(r.elem, elems(a, t));
    return objOf(r);
  },
  'Array.prototype.concat': (a, c, i, t, args) => {
    if ([ t, ...args ].some(x => a.spreads(x))) bail();
    const r = a.arrayAt(i.x.node, 'concat');
    a.write(r.elem, elems(a, t));
    for (const x of args) {
      if (x.f) a.write(r.elem, V.withFlags(x, -1, []));
      for (const o of x.o) a.write(r.elem, o.kind === 'array' ? a.read(o.elem) : objOf(o));
    }
    return objOf(r);
  },
  'Array.prototype.sort': (a, c, i, t, args) => {
    if (args.length) bail();
    return t;
  },
  'String.prototype.split': (a, c, i, t, args) => {
    if (args.length > 1) bail('split with a limit');
    const r = a.arrayAt(i.x.node, 'split');
    if (args[0]?.o.length) { matching(a, args[0]); a.write(r.elem, UNDEF); }
    a.write(r.elem, STRING);
    return objOf(r);
  },
  'String.prototype.match': (a, c, i, t, args) => {
    if (!args[0]?.o.length || args[0].o.some(o => /y/.test(regexOf(o).flags))) bail('match');
    matching(a, args[0]);
    // all matches with g, else the first. undefined has no flags
    if (args[0].f && args[0].o.some(o => regexOf(o).flags.includes('g'))) bail('match');
    if (args[0].o.some(o => regexOf(o).flags.includes('g'))) {
      const c = a.arrayAt(i.x.node, 'matches');
      a.write(c.elem, STRING);
      return join(NULL, objOf(c));
    }
    return join(NULL, matchArray(a, i, args[0]));
  },
  'String.prototype.replace': (a, c, i, t, args) => {
    if (args[0]?.o.some(o => /y/.test(regexOf(o).flags))) bail('sticky');
    if (args[0]?.o.length) matching(a, args[0]);
    return STRING;
  },
  'String.prototype.search': (a, c, i, t, args) => { if (!args[0]?.o.length) bail('search'); matching(a, args[0]); return int(-1, 2 ** 30); },
  'RegExp.prototype.exec': (a, c, i, t) => { matching(a, t, true); return join(NULL, matchArray(a, i, t)); },
  'RegExp.prototype.test': (a, c, i, t) => { matching(a, t, true); return BOOLEAN; },
  'Date': (a, c, i, t, args, isNew) => { for (const y of args) a.escape(y); return isNew ? objOf(a.host('Date')) : STRING; }
};
for (const type of [ 'Map', 'Set', 'WeakMap', 'WeakSet' ]) {
  const map = type.endsWith('Map'), held = t => { if (t.f || t.o.some(x => x.kind !== 'host' || x.type !== type)) bail(type + ' method'); return t.o; };
  const all = [
    [ type, (a, c, i, t, args, isNew) => {
      if (!isNew || args.length && args[0].f !== U || args[0]?.o.length) bail('from something');
      return objOf(a.collection(i.x.node, type));
    } ],
    [ type + '.prototype.has', (a, c, i, t) => { held(t); return BOOLEAN; } ],
    [ type + '.prototype.delete', (a, c, i, t) => { held(t); return BOOLEAN; } ],
    [ type + (map ? '.prototype.set' : '.prototype.add'), (a, c, i, t, args) => {
      if (type.startsWith('Weak') && args[0]) for (const x of args[0].o) a.expose(x); // checked to be objects
      for (const x of held(t)) { a.write(x.held, args[0] ?? UNDEF); a.write(x.kept, args[map ? 1 : 0] ?? UNDEF); }
      return t;
    } ]
  ];
  if (map) all.push([ type + '.prototype.get', (a, c, i, t) => held(t).reduce((r, x) => join(r, a.read(x.kept)), UNDEF) ]);
  if (!type.startsWith('Weak')) {
    const keys = (a, t) => held(t).reduce((r, x) => join(r, a.read(x.held)), BOT), values = (a, t) => held(t).reduce((r, x) => join(r, a.read(x.kept)), BOT);
    all.push([ type + '.prototype.clear', (a, c, i, t) => { held(t); return UNDEF; } ],
      [ type + '.prototype.forEach', (a, c, i, t, args) => { if (!args.length) bail(); a.callBack(args[0], args[1] ?? UNDEF, [ values(a, t), keys(a, t), t ]); a.unknown(); return UNDEF; } ],
      [ type + '.prototype.keys', (a, c, i, t) => iterator(a, i, keys(a, t)) ], [ type + '.prototype.values', (a, c, i, t) => iterator(a, i, values(a, t)) ], [ type + '.prototype.entries', (a, c, i, t) => iterator(a, i, pairs(a, i.x.node, keys(a, t), values(a, t))) ]);
  }
  for (const [ name, f ] of all) heap[name] = f;
}
for (const x of ERRORS) heap[x] = (a, c, i, t, args) => effects(a, c, i, x, t, args);

export const hintOf = (name, k) => /^Number\.is/.test(name) ? null : k > 0 && /^(String|Array)\.prototype\.(indexOf|lastIndexOf|includes|startsWith|endsWith|fill)$/.test(name) ? 'number' : /^Math\.|^Number|charCodeAt|charAt|substr|String.prototype.slice|isNaN|isFinite|fromCharCode/.test(name) ? 'number' :
  /^Array\.prototype\.(slice|splice|flat|with|at)$/.test(name) && k < (/slice?$/.test(name) ? 2 : 1) ? 'number' : name === 'Array.prototype.join' && k === 0 ||
  name === 'String' || name === 'parseFloat' || name === 'parseInt' && k === 0 || name === 'Object.hasOwn' && k === 1 || k === 0 && /^Object\.prototype\.hasOwnProperty$|^RegExp\.prototype\.(test|exec)$|^String\.prototype\.(startsWith|endsWith|includes)$/.test(name) || /indexOf|String.prototype.concat/.test(name) && !name.startsWith('Array') ? 'string' : null;

export const SPREADS = new Set([ 'Array.prototype.push', 'Array.prototype.unshift', 'Math.max', 'Math.min', 'String.fromCharCode' ]);

// more than their annotations say
const RETURNS = [
  [ /^Array\.(of|from)$/, (a, name, thisv) => thisv.f || thisv.o.some(x => x.native !== 'Array') ? ANY : null ],
  [ /^\w+Array\.(of|from)$/, (a, name, thisv) => { const x = name.slice(0, name.indexOf('.')); return isHost(x) && !thisv.f && thisv.o.every(o => o.native === x) ? objOf(a.host(x)) : null; } ],
  [ /^Promise\.prototype\.(then|catch|finally)$/, (a, name, thisv) => a.customizes(thisv, 'species') ? ANY : null ],
  [ /^\w+Array\.prototype\.(subarray|slice|map|filter|with|toReversed|toSorted)$/, (a, name, thisv) => {
    if (/(subarray|slice|map|filter)$/.test(name) && thisv.o.some(o => { const k = a.lookup(o, 'constructor'); return !V.isStatic(k) || k.o[0]?.native !== o.type; })) return ANY;
    const kinds = V.buffers(V.withFlags(thisv, O)); return kinds && kinds.reduce((r, x) => join(r, objOf(a.host(x))), BOT); } ],
  // these are in runtime/
  [ /^console\.(table|profile|profileEnd|timeStamp)$/, () => UNDEF ]
];
const moved = (a, name, thisv) => {
  if (name.startsWith('Array.prototype.') && MUTATING.has(name.slice(16))) for (const x of thisv.o) if (x.kind === 'array') {
    a.mix(x);
    if (!name.endsWith('.push') && !a.frozen) x.rewritten = true;
  }
};
const LENGTHS = /\.prototype\.(push|unshift|\w*[iI]ndex(Of)?|search)$/;
export const generalCall = (a, c, i, name, thisv, args, isNew) => {
  moved(a, name, thisv);
  // classes extending these make their own
  if (!isNew && /^(\w*Array\.(from|of)|Promise\.\w+)$/.test(name) && thisv.o.some(x => x.kind === 'func')) { a.callUnknown([ thisv, ...args ]); return OBJECT; }
  const known = !isNew || name === 'RegExp' || name === 'Array' || ERRORS.includes(name) ? effects(a, c, i, name, thisv, args, isNew) : null;
  if (known) return known;
  a.callUnknown([ thisv, ...args ]);
  if (/^(Object\.(defineProperty|fromEntries)|Reflect\.(defineProperty|set)|Proxy)$/.test(name)) a.renamed(args.length > 1 && name !== 'Proxy' ? args[1] : STRING, args[2] ?? ANY);
  if (name === 'Reflect.deleteProperty' && args.length > 1) { const k = args[1].sym ? V.symbolName(args[1].sym) : constOf(args[1])?.v; for (const x of args[0].o) a.removes(x, k == null ? null : String(k)); }
  if (/^(Object\.(defineProperty|defineProperties|assign)|Reflect\.(defineProperty|set))$/.test(name) && args.length > 1) {
    if (args[1].sym) a.defines(V.symbolName(args[1].sym));
    const to = name === 'Reflect.set' && args[3] || args[0], own = to.o.filter(x => x.realm), k = /ies$|assign$/.test(name) ? null : constOf(args[1]);
    if (typeof k?.v === 'string') {
      if (to.f & O) a.writeName(k.v, V.ANY);
      const d = args[2], live = d && (d.f & O || d.o.some(c => c.fields.has('get') || c.fields.has('set')));
      for (const x of own) {
        const f = a.field(x, k.v);
        if (live) { a.accessor(f); a.write(f.getter, V.ANY); a.write(f.setter, V.ANY); }
        a.writeField(f, V.ANY);
      }
    } else if (own.length) {
      a.write(a.wildNames, V.ANY);
      for (const x of own) x.anyName = true;
    }
  }
  if (isNew) return isHost(name) ? objOf(a.host(name)) : OBJECT;
  if (args.length && name.startsWith('String.') && CUSTOM[name.slice(17)] && a.customizes(args[0], CUSTOM[name.slice(17)])) return ANY;
  const result = resultOf(a, name), r = RETURNS.find(x => x[0].test(name))?.[1](a, name, thisv) ?? (result ? gives(a, i, result, thisv, args) : ANY);
  // of what is in memory
  const fits = LENGTHS.test(name) && r.f & I && (name.startsWith('String') || !(thisv.f & (O | S)) && thisv.o.every(x => x.kind === 'array' || x.kind === 'host'));
  return fits ? new AV(r.f, Math.max(r.lo, -1), Math.min(r.hi, a.read(a.lengths).hi), r.s, r.o) : r;
};

// converted before the call, null when the runtime would do more
export const turns = (name, k, thisv, args) => !early(name, k, thisv, args) ? null : k === (name === 'Object.hasOwn' ? 1 : 0) && KEYS.test(name) ? 'string' : heap[name] || pure[name] ? hintOf(name, k) : null;
// not when something converted earlier can throw
const early = (name, k, thisv, args) => {
  if (args.slice(0, k).some(x => x.f & (O | SYM | BIG))) return false;
  if (name.startsWith('String.prototype.')) return !thisv.o.length && !(thisv.f & ~S);
  if (name.startsWith('Array.prototype.')) return !thisv.f && thisv.o.every(x => x.kind === 'array') && !(k > 0 && /(indexOf|lastIndexOf|includes)$/.test(name));
  return true;
};
const turned = (a, c, i, name, thisv, args) => args.map((x, k) => {
  const typed = x.o.filter(V.isTyped), hint = typed.length && turns(name, k, thisv, args);
  if (!hint || refuses(a, name, k, x)) return x;
  if (a.now && !a.frozen) for (const o of typed) (o.askers ??= new Set()).add(a.now);
  const node = a.now, was = node?.general;
  if (node) node.general = false;
  try { return typed.reduce((r, o) => join(r, a.toPrim(c, i, o, hint)), V.withFlags(x, -1, x.o.filter(o => !V.isTyped(o)))); }
  finally { if (node) node.general = was || node.general; }
});
export const nativeCall = (a, c, i, name, thisv, args, isNew) => {
  moved(a, name, thisv);
  // once general it stays so
  const node = a.now, general = () => generalCall(a, c, i, name, thisv, isNew ? args : turned(a, c, i, name, thisv, args), isNew);
  if (node?.general) return general();
  try {
    const r = modelled(a, c, i, name, thisv, args, isNew);
    if (!MAKES.test(name) || !node) return r;
    node.makes = r.o;
    return r.o.some(x => x.loose && !x.realm) ? bail() : r;
  } catch (e) {
    if (e !== GENERAL) throw e;
    if (node && !node.general) { node.general = true; a.push(node); }
    return general();
  }
};
const UNTYPED = new Set([ 'unshift', 'shift', 'reverse', 'concat', 'sort', 'indexOf' ].map(x => 'Array.prototype.' + x));
const loose = x => (x.f & (O | BIG | SYM)) !== 0 || x.o.some(c => c.loose && !c.realm);
const READS = new Set([ 'Array.prototype.join', 'Array.prototype.toString', 'Array.isArray', 'Boolean', 'Object.prototype.valueOf', 'Object.prototype.toString', 'Function.prototype.toString' ]);
const MAKES = /^((Weak)?(Map|Set)|__Porffor_AsyncLocalStorage|Array|Object|Array\.prototype\.slice|String\.prototype\.(split|match)|RegExp\.prototype\.exec)$/;
const STORES = /^((Weak)?(Map|Set)\.prototype\.\w+|__Porffor_AsyncLocalStorage\.prototype\.\w+|Array|Boolean|Array\.isArray|Array\.prototype\.(push|unshift))$/;
// printing gets copies of typed objects
export const PRINTS = /^console\.(log|error|warn|info|debug)$/;
const KEYS = /^Object\.(hasOwn|prototype\.(hasOwnProperty|propertyIsEnumerable))$/;
const modelled = (a, c, i, name, thisv, args, isNew) => {
  if (PRINTS.test(name)) {
    const seen = new Set(), look = v => {
      for (const y of v.o) if (!y.realm && !seen.has(y)) {
        seen.add(y);
        if (!V.isTyped(y)) { a.open(y); continue; }
        if (y.match) y.asked = true;
        if (y.accessors) { a.loosen(y); continue; }
        if (a.now && !a.frozen) (y.enumerated ??= new Set()).add(a.now);
        a.ownFields(y);
        for (const f of y.fields.values()) look(a.read(f));
        for (const s of [ y.elem, y.extra ]) if (s) look(a.read(s));
      }
    };
    args.forEach(look);
    return UNDEF;
  }
  if (loose(thisv) || !heap[name] && !pure[name]) bail('native ' + name);
  if (isNew && /^(Number|String|Boolean)$/.test(name)) bail('new ' + name);
  if ((thisv.o.length || thisv.f & V.NIL) && name.startsWith('String.prototype.')) bail();
  if (args.length && CUSTOM[name.slice(17)] && name.startsWith('String.') && a.customizes(args[0], CUSTOM[name.slice(17)])) bail();
  if (name === 'String.prototype.replace' && args[0]?.o.some(o => o.kind === 'regexp' && hasNames(regexOf(o).source))) { const k = constOf(args[1] ?? UNDEF); if (!k || String(k.v).includes('$')) bail(); }
  if (args.length && refuses(a, name, 0, args[0])) bail();
  if (args.some((x, k) => x.o.length && hintOf(name, k) && !early(name, k, thisv, args))) bail();
  if (name.startsWith('Array.prototype.') && (thisv.f & ~V.NIL || !thisv.o.length || thisv.o.some(x => x.kind !== 'array'))) bail();
  if (!STORES.test(name)) args = args.map((x, k) => {
    if (!loose(x)) return x;
    const hint = hintOf(name, k);
    if (!hint || x.f & (O | V.SYM) && KEYS.test(name)) bail();
    converts(a, V.withFlags(x, -1, x.o.filter(y => !V.isTyped(y))));
    a.unknown();
    return join(hint === 'string' ? STRING : NUMBER, V.withFlags(x, 0, x.o.filter(V.isTyped)));
  });
  if (a.now && !a.frozen) for (const x of [ thisv, ...args ]) for (const o of x.o) if (!o.realm) (o.askers ??= new Set()).add(a.now);
  args = args.map((x, k) => {
    const hint = x.o.length && hintOf(name, k);
    if (!hint) return x;
    let r = V.withFlags(x, -1, []);
    for (const o of x.o) r = join(r, a.toPrim(c, i, o, hint));
    return r;
  });
  if (args.some(V.isBot)) return BOT;
  if (name === 'String.prototype.replace' && args[1]?.o.length || name.startsWith('Array.prototype.') && thisv.o.some(x => x.loose)) bail('replace with a function');
  if (name === 'RegExp') bail('RegExp at runtime');
  if (thisv.o.length && UNTYPED.has(name)) bail();
  const f = heap[name];
  if (f) return f(a, c, i, thisv, args, isNew);
  const p = pure[name];
  // constant arguments are folded
  if (!READS.has(name) && (thisv.o.some(V.isTyped) || args.some(x => x.o.some(V.isTyped)))) bail();
  const impl = a.realm.natives[name];
  if (impl && !isNew && !/^(Object|Array|console|Error|RegExp)/.test(name)) {
    const k = args.map(constOf), kt = V.isBot(thisv) ? null : constOf(thisv);
    if (k.every(x => x) && kt) {
      try {
        const v = impl(a.it, kt.v, k.map(x => x.v), undefined);
        if (v === null || typeof v !== 'object') return constAV(v);
      } catch { /* left to runtime */ }
    }
  }
  return p(a, c, i, thisv, args, isNew);
};
