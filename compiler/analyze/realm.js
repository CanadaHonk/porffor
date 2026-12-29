// builtins at compile time, ones without an implementation here only run at runtime
import { MEMBERS, LENGTHS, GLOBALS, libraryName } from '../library/names.js';
import { HObj, HOLE, prop, Stop } from './interp.js';
import { symbolName, symbolOf, isSymbolName, isPrivate } from './value.js';

export const ERRORS = [ 'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError' ];
const MATH_PURE = [ 'abs', 'acos', 'acosh', 'asin', 'asinh', 'atan', 'atan2', 'atanh', 'cbrt', 'ceil', 'clz32', 'cos', 'cosh', 'exp', 'expm1', 'floor', 'fround', 'hypot', 'imul', 'log', 'log10', 'log1p', 'log2', 'max', 'min', 'pow', 'round', 'sign', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc' ];

// can't be changed at all
const fixed = v => ({ v, e: false, ro: true, fixed: true });

const natives = Object.create(null);
const str = (it, v) => {
  if (v === undefined || v === null) it.throwError('TypeError', 'String.prototype method called on null or undefined');
  return it.toStr(v);
};
const arr = v => {
  if (!(v instanceof HObj) || v.kind !== 'array') throw new Stop('array method on a non-array');
  if (v.props.has('constructor')) throw new Stop('constructor of an array');
  // seen through holes
  if (v.elems.includes(HOLE)) for (let p = v.proto; p; p = p.proto) for (const k of p.props.keys()) if (/^\d+$/.test(k)) throw new Stop('numbers on the prototype of an array');
  return v;
};
const undef = (it, v) => v === undefined ? undefined : it.toNum(v);

for (const x of MATH_PURE) natives['Math.' + x] = (it, _, a) => Math[x](...a.map(v => it.toNum(v)));

natives['String.prototype.repeat'] = (it, t, a) => {
  const s = str(it, t), n = undef(it, a[0]);
  if (s.length * n > 100000) throw new Stop('long text');
  return s.repeat(n);
};
for (const x of [ 'charAt', 'charCodeAt', 'substring', 'substr', 'slice', 'at', 'codePointAt' ])
  natives['String.prototype.' + x] = (it, t, a) => str(it, t)[x](...a.map(v => undef(it, v)));
for (const x of [ 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith' ])
  natives['String.prototype.' + x] = (it, t, a) => {
    if (/s$|With$/.test(x) && a[0] instanceof HObj && (a[0].kind === 'regexp' || it.findProp(a[0], it.known('match')))) throw new Stop('not a string');
    return str(it, t)[x](it.toStr(a[0]), ...a.slice(1).map(v => undef(it, v)));
  };
for (const x of [ 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'toString', 'valueOf' ])
  natives['String.prototype.' + x] = (it, t) => str(it, t)[x]();
natives['String.prototype.concat'] = (it, t, a) => str(it, t).concat(...a.map(v => it.toStr(v)));
natives['String.prototype.split'] = (it, t, a) => { const s = str(it, t); return it.array(s.split(a[0] instanceof HObj ? host(it, a[0], s) : a[0], undef(it, a[1])), it.site); };
for (const x of [ 'replace', 'replaceAll' ]) natives['String.prototype.' + x] = (it, t, a) => {
  const s = str(it, t), re = a[0] instanceof HObj ? host(it, a[0], s) : it.toStr(a[0]);
  if (a[0] instanceof HObj && a[0].flags.includes('y')) throw new Stop(x);
  if (re.global) it.set(a[0], 'lastIndex', 0);
  return s[x](re, a[1] instanceof HObj && a[1].kind === 'function' ? (...m) => {
    if (typeof m.at(-1) === 'object') throw new Stop('named groups');
    return it.toStr(it.call(a[1], undefined, m));
  } : it.toStr(a[1]));
};
natives['String.prototype.match'] = (it, t, a) => {
  const s = str(it, t), r = host(it, a[0], s);
  if (!r.global) return natives['RegExp.prototype.exec'](it, a[0], [ s ]);
  it.set(a[0], 'lastIndex', 0);
  const m = s.match(r);
  return m && it.array([ ...m ], it.site);
};
natives['String.prototype.search'] = (it, t, a) => { const s = str(it, t); return s.search(host(it, a[0], s)); };
for (const x of [ 'padStart', 'padEnd' ]) natives['String.prototype.' + x] = (it, t, a) => {
  const s = str(it, t), n = it.toNum(a[0]);
  if (n > 100000) throw new Stop('long text');
  return !(n >= s.length + 1) || a[1] === undefined ? s[x](n) : s[x](n, it.toStr(a[1]));
};
natives['String.fromCharCode'] = (it, _, a) => String.fromCharCode(...a.map(v => it.toNum(v)));
natives['String'] = (it, _, a, nt) => {
  if (nt) throw new Stop('new String');
  return !a.length ? '' : typeof a[0] === 'symbol' ? String(a[0]) : it.toStr(a[0]);
};
natives['Number'] = (it, _, a, nt) => {
  if (nt) throw new Stop('new Number');
  return !a.length ? 0 : it.toNum(a[0]);
};
natives['Boolean'] = (it, _, a, nt) => {
  if (nt) throw new Stop('new Boolean');
  return it.truthy(a[0]);
};
for (const x of [ 'toString', 'toFixed', 'toPrecision', 'valueOf' ])
  natives['Number.prototype.' + x] = (it, t, a) => {
    if (typeof t !== 'number') throw new Stop('Number method');
    return t[x](...a.map(v => undef(it, v)));
  };
natives['Boolean.prototype.toString'] = (it, t) => String(t);
natives['Boolean.prototype.valueOf'] = (it, t) => t;

natives['parseInt'] = (it, _, a) => parseInt(it.toStr(a[0]), undef(it, a[1]));
natives['parseFloat'] = (it, _, a) => parseFloat(it.toStr(a[0]));
natives['isNaN'] = (it, _, a) => isNaN(it.toNum(a[0]));
natives['isFinite'] = (it, _, a) => isFinite(it.toNum(a[0]));
for (const x of [ 'isInteger', 'isNaN', 'isFinite', 'isSafeInteger' ]) natives['Number.' + x] = (it, _, a) => Number[x](a[0]);

const collection = type => (it, _, a, nt) => {
  if (!nt) it.throwError('TypeError', `Constructor ${type} requires 'new'`);
  if (it.get(it.realm[type + 'Prototype'], type.endsWith('Map') ? 'set' : 'add')?.native !== `${type}.prototype.${type.endsWith('Map') ? 'set' : 'add'}`) throw new Stop('another way to add');
  const o = it.obj('host', it.realm[type + 'Prototype'], it.site);
  o.type = type;
  o.data = new Map();
  if (a[0] !== undefined && a[0] !== null) for (const x of it.iterate(a[0])) {
    const map = type.endsWith('Map');
    if (map && !(x instanceof HObj)) it.throwError('TypeError', `Iterator value ${typeof x === 'symbol' ? 'Symbol()' : x} is not an entry object`);
    const k = map ? it.get(x, 0) : x;
    keep(it, type, k);
    o.data.set(k, map ? it.get(x, 1) : x);
  }
  return o;
};
const keep = (it, type, k) => { if (type.startsWith('Weak') && !(k instanceof HObj) && typeof k !== 'symbol') it.throwError('TypeError', type === 'WeakMap' ? 'Invalid value used as weak map key' : 'Invalid value used in weak set'); };
const held = (it, t, type, changes) => {
  if (!(t instanceof HObj) || t.kind !== 'host' || t.type !== type) throw new Stop(type + ' method');
  return it.data(t, changes);
};
for (const type of [ 'Map', 'Set', 'WeakMap', 'WeakSet' ]) {
  natives[type] = collection(type);
  natives[type + '.prototype.has'] = (it, t, a) => held(it, t, type).has(a[0]);
  natives[type + '.prototype.delete'] = (it, t, a) => held(it, t, type).has(a[0]) && held(it, t, type, true).delete(a[0]);
  if (type.endsWith('Map')) {
    natives[type + '.prototype.get'] = (it, t, a) => held(it, t, type).get(a[0]);
    natives[type + '.prototype.set'] = (it, t, a) => { const list = held(it, t, type, true); keep(it, type, a[0]); list.set(a[0], a[1]); return t; };
  } else natives[type + '.prototype.add'] = (it, t, a) => { if (!held(it, t, type).has(a[0])) { keep(it, type, a[0]); held(it, t, type, true).set(a[0], a[0]); } return t; };
  if (type.startsWith('Weak')) continue;
  natives[type + '.prototype.forEach'] = (it, t, a) => {
    const list = held(it, t, type);
    for (const [ k, v ] of list) { it.call(a[0], a[1], [ v, k, t ]); if (t.data !== list) throw new Stop('collection changed while it is gone through'); }
  };
}
natives.__Porffor_AsyncLocalStorage = (it, _, a, isNew) => {
  if (!isNew || a[0] !== undefined) throw new Stop('AsyncLocalStorage');
  const o = it.obj('host', it.realm.__Porffor_AsyncLocalStoragePrototype, it.site);
  o.type = '__Porffor_AsyncLocalStorage';
  o.data = new Map();
  return o;
};
natives['Symbol'] = (it, _, a, nt) => {
  if (nt) it.throwError('TypeError', 'Symbol is not a constructor');
  return Symbol(a[0] === undefined ? undefined : it.toStr(a[0]));
};
natives['Symbol.for'] = (it, _, a) => {
  const k = it.toStr(a[0]);
  let s = it.symbols.get(k);
  if (!s) it.symbols.set(k, s = Symbol(k));
  return s;
};
natives['Object'] = (it, _, a) => {
  if (a[0] instanceof HObj) return a[0];
  if (a[0] !== undefined && a[0] !== null) throw new Stop('Object(primitive)');
  return it.obj('object', it.realm.ObjectPrototype, it.site);
};
natives['Object.keys'] = (it, _, a) => {
  if (!(a[0] instanceof HObj)) throw new Stop('Object.keys');
  return it.array(it.keys(a[0]), it.site);
};
natives['Object.create'] = (it, _, a) => {
  if (!(a[0] instanceof HObj) && a[0] !== null) throw new Stop('Object.create');
  const o = it.obj('object', a[0], it.site);
  if (a[1] !== undefined) natives['Object.defineProperties'](it, _, [ o, a[1] ]);
  return o;
};
natives['Object.setPrototypeOf'] = (it, _, [ o, p ]) => {
  if (!(o instanceof HObj) || !(p instanceof HObj) && p !== null || o.kind === 'array') throw new Stop('setPrototypeOf');
  it.setProto(o, p);
  return o;
};
natives['Object.defineProperties'] = (it, _, [ o, list ]) => {
  if (!(list instanceof HObj) || list.kind !== 'object') throw new Stop('defineProperties');
  for (const k of it.copied(list)) natives['Object.defineProperty'](it, _, [ o, k, it.get(list, k) ]);
  return o;
};
const plain = (v, what) => {
  if (!(v instanceof HObj) || v.kind !== 'object' && v.kind !== 'array') throw new Stop(what);
  return v;
};
natives['Object.values'] = (it, _, a) => it.array(it.keys(plain(a[0], 'Object.values')).map(k => it.get(a[0], k)), it.site);
natives['Object.entries'] = (it, _, a) => it.array(it.keys(plain(a[0], 'Object.entries')).map(k => it.array([ k, it.get(a[0], k) ], it.siteOf('entry'))), it.site);
natives['Object.assign'] = (it, _, [ to, ...from ]) => {
  if (!(to instanceof HObj)) throw new Stop('Object.assign');
  for (const x of from) if (x !== null && x !== undefined) for (const k of it.copied(plain(x, 'Object.assign'))) it.set(to, k, it.get(x, k));
  return to;
};
natives['Object.fromEntries'] = (it, _, a) => {
  const o = it.obj('object', it.realm.ObjectPrototype, it.site);
  for (const x of arr(a[0]).elems) it.define(o, it.key(it.get(x, 0)), prop(it.get(x, 1)));
  return o;
};
const ownNames = (it, o) => {
  it.keys(o);
  const names = [ ...o.props.keys() ].filter(k => !isPrivate(k) && !isSymbolName(k)), isInt = k => /^(0|[1-9]\d*)$/.test(k);
  return [ ...names.filter(isInt).sort((x, y) => x - y), ...names.filter(k => !isInt(k)) ];
};
natives['Object.getOwnPropertyNames'] = (it, _, a) => {
  if (!(a[0] instanceof HObj) || a[0].kind !== 'object' || a[0].id < it.language) throw new Stop('getOwnPropertyNames');
  return it.array(ownNames(it, a[0]), it.site);
};
natives['Object.getOwnPropertyDescriptor'] = (it, _, a) => {
  const [ o, key ] = a;
  if (!(o instanceof HObj) || o.id < it.language || o.kind !== 'object') throw new Stop('getOwnPropertyDescriptor');
  const k = it.key(key);
  it.findProp(o, k); // stops when it is not known yet
  const p = o.props.get(k);
  if (!p) return undefined;
  const d = it.obj('object', it.realm.ObjectPrototype, it.site), give = (x, v) => it.set(d, x, v);
  if (p.get || p.set) { give('get', p.get); give('set', p.set); } else { give('value', p.v); give('writable', !p.ro); }
  give('enumerable', !!p.e);
  give('configurable', !p.fixed);
  return d;
};
natives['Reflect.ownKeys'] = (it, _, a) => {
  if (!(a[0] instanceof HObj) || a[0].id < it.language || a[0].kind !== 'object' && a[0].kind !== 'function') throw new Stop('Reflect.ownKeys');
  // which of these there are depends on the kind of function
  if (a[0].kind === 'function') throw new Stop('Reflect.ownKeys of a function');
  return it.array([ ...ownNames(it, a[0]), ...[ ...a[0].props.keys() ].filter(k => !isPrivate(k) && isSymbolName(k)).map(symbolOf) ], it.site);
};
natives['Object.hasOwn'] = (it, _, a) => natives['Object.prototype.hasOwnProperty'](it, a[0], a.slice(1));
natives['Object.getPrototypeOf'] = (it, _, a) => {
  if (!(a[0] instanceof HObj) || a[0].fn?.generator || a[0].fn?.async || a[0].under) throw new Stop('Object.getPrototypeOf');
  return a[0].proto;
};
natives['Object.defineProperty'] = (it, _, [ o, key, d ]) => {
  if (!(o instanceof HObj) || !(d instanceof HObj) || o.kind === 'array') throw new Stop('defineProperty');
  const k = it.key(key), old = o.props.get(k) ?? (o.kind === 'function' && (k === 'name' || k === 'length') ? { ...prop(it.get(o, k), false), ro: true } : undefined), has = x => !!it.findProp(d, x);
  if (o.kind === 'regexp' && k === 'lastIndex') throw new Stop('lastIndex');
  if (o === it.realm.global && !old && ![ 'value', 'get', 'set' ].some(has)) it.findProp(o, k); // stops when it is not known yet
  const pick = (x, was) => has(x) ? it.get(d, x) : was;
  const e = has('enumerable') ? it.truthy(it.get(d, 'enumerable')) : old?.e ?? false;
  const data = old && !old.get && !old.set;
  if (old?.fixed) throw new Stop('defined for good');
  const p = has('get') || has('set') || old && !data && !has('value') && !has('writable') ? { get: pick('get', old?.get), set: pick('set', old?.set), e } : prop(pick('value', data ? old.v : undefined), e);
  if ((has('get') || has('set')) && !p.get && !p.set) throw new Stop('neither a getter nor a setter');
  if (!p.get && !p.set && (has('writable') ? !it.truthy(it.get(d, 'writable')) : !data || old.ro)) p.ro = true;
  if (has('configurable') ? !it.truthy(it.get(d, 'configurable')) : !old) p.fixed = true;
  it.define(o, k, p);
  return o;
};
natives['Object.prototype.hasOwnProperty'] = (it, t, a) => {
  if (!(t instanceof HObj)) throw new Stop('hasOwnProperty');
  const k = it.key(a[0]);
  if (t.unknown?.has(k) || t === it.realm.global && it.realm.holds(k)) throw new Stop('hasOwnProperty');
  return t.kind === 'function' && (k === 'name' || k === 'length') || t.kind === 'array' && k === 'length' || it.keys(t).includes(k) || t.props.has(k);
};
natives['Object.prototype.toString'] = (it, t) => {
  if (t instanceof HObj && t.kind === 'object') { const tag = it.get(t, it.known('toStringTag')); return `[object ${typeof tag === 'string' ? tag : 'Object'}]`; }
  throw new Stop('Object.prototype.toString');
};
natives['Function.prototype.toString'] = (it, t) => {
  if (t instanceof HObj && t.kind === 'function') return `function ${t.bound || t.under ? '' : it.get(t, 'name')}() { [native code] }`;
  throw new Stop('Function.prototype.toString');
};
natives['Object.prototype.valueOf'] = (it, t) => { if (!(t instanceof HObj)) throw new Stop('valueOf'); return t; };

natives['RegExp'] = (it, _, [ p, f ], newTarget) => {
  const from = p instanceof HObj && p.kind === 'regexp' ? p : null;
  if (from && f === undefined && newTarget === undefined) return p;
  if (p instanceof HObj && !from) throw new Stop('RegExp');
  const source = from ? from.source : p === undefined ? '(?:)' : it.toStr(p), flags = f === undefined ? from?.flags ?? '' : it.toStr(f);
  let made;
  try { made = new RegExp(source, flags); } catch (e) { it.throwError('SyntaxError', e.message); }
  return it.realm.regexp(it, made.source, made.flags, it.site);
};
// only where that can't take long
const ownWay = (it, re) => [ 'match', 'matchAll', 'replace', 'search', 'split' ].some(x => re.props.has(it.known(x)) || re.proto.props.has(it.known(x))) || re.props.has('exec') || re.props.has('flags') || re.proto.props.get('exec').v?.native !== 'RegExp.prototype.exec';
const host = (it, re, text) => {
  if (!(re instanceof HObj) || re.kind !== 'regexp' || re.proto !== it.realm.RegExpPrototype || ownWay(it, re)) throw new Stop('not a regular expression');
  if (text.length > (/\)[*+{]/.test(re.source) ? 24 : 4000)) throw new Stop('long text');
  const r = new RegExp(re.source, re.flags);
  if (it.get(re, 'lastIndex') instanceof HObj) throw new Stop('lastIndex');
  if (r.global || r.sticky) r.lastIndex = it.toNum(it.get(re, 'lastIndex'));
  return r;
};
const after = (it, re, r) => { if (r.global || r.sticky) it.set(re, 'lastIndex', r.lastIndex); };
natives['RegExp.prototype.test'] = (it, t, a) => { const s = it.toStr(a[0]), r = host(it, t, s), ok = r.test(s); after(it, t, r); return ok; };
const matched = (it, m) => {
  const o = it.array([ ...m ], it.siteOf('match'));
  if (m.groups || m.indices) throw new Stop('named groups');
  o.props.set('index', prop(m.index));
  o.props.set('input', prop(m.input));
  o.props.set('groups', prop(undefined));
  return o;
};
natives['RegExp.prototype.exec'] = (it, t, a) => { const s = it.toStr(a[0]), r = host(it, t, s), m = r.exec(s); after(it, t, r); return m && matched(it, m); };
natives['Function.prototype.call'] = (it, t, a) => it.call(t, a[0], a.slice(1));
natives['Function.prototype.apply'] = (it, t, a) => {
  if (a[1] === undefined || a[1] === null) return it.call(t, a[0], []);
  return it.call(t, a[0], arr(a[1]).elems.map(x => x === HOLE ? undefined : x));
};
natives['Function.prototype'] = () => undefined;

natives['Array'] = (it, _, a) => {
  if (a.length === 1 && typeof a[0] === 'number') {
    if (a[0] > 100000) throw new Stop('large array');
    if (a[0] < 0 || !Number.isInteger(a[0])) it.throwError('RangeError', 'Invalid array length');
    return it.array(Array.from({ length: a[0] }, () => HOLE), it.site);
  }
  return it.array(a.slice(), it.site);
};
natives['Array.isArray'] = (it, _, a) => a[0] instanceof HObj && a[0].kind === 'array' && !a[0].isArguments;
natives['Array.prototype.push'] = (it, t, a) => {
  arr(t);
  for (const x of a) it.set(t, t.elems.length, x);
  return t.elems.length;
};
natives['Array.prototype.pop'] = (it, t) => {
  const n = arr(t).elems.length;
  if (n === 0) return undefined;
  const v = it.get(t, n - 1);
  it.set(t, 'length', n - 1);
  return v;
};
natives['Array.prototype.join'] = (it, t, a) => {
  const { elems } = arr(t), by = a[0] === undefined ? ',' : it.toStr(a[0]);
  return elems.map(x => x === HOLE || x === undefined || x === null ? '' : it.toStr(x)).join(by);
};
natives['Array.prototype.toString'] = (it, t) => {
  if (it.get(arr(t), 'join')?.native !== 'Array.prototype.join') throw new Stop('another join');
  return natives['Array.prototype.join'](it, t, []);
};
natives['Array.prototype.slice'] = (it, t, a) => it.array(arr(t).elems.slice(...a.map(v => undef(it, v))), it.site);
natives['Array.prototype.concat'] = (it, t, a) => {
  for (const x of [ t, ...a ]) if (x instanceof HObj && it.findProp(x, it.known('isConcatSpreadable'))) throw new Stop('concat');
  return it.array(arr(t).elems.concat(...a.map(x => x instanceof HObj && x.kind === 'array' ? x.elems : [ x ])), it.site);
};
natives['Array.prototype.indexOf'] = (it, t, a) => {
  if (a.length > 1) throw new Stop('indexOf');
  return arr(t).elems.indexOf(a[0]);
};

for (const name of ERRORS) natives[name] = (it, _, a) => {
  const e = it.error(name, a[0] === undefined ? undefined : it.toStr(a[0]));
  if (a.length > 1) throw new Stop('error options');
  return e;
};
const each = (name, fn) => {
  natives['Array.prototype.' + name] = (it, t, [ f, self ]) => {
    // the function can change the array, its length is only read once
    const n = arr(t).elems.length, at = i => t.elems[i];
    if (!(f instanceof HObj) || f.kind !== 'function') it.throwError('TypeError', 'callback is not a function');
    return fn(it, i => it.call(f, self, [ at(i), i, t ]), at, n, i => i < t.elems.length && at(i) !== HOLE);
  };
};
each('forEach', (it, f, l, n, there) => { for (let i = 0; i < n; i++) if (there(i)) f(i); });
each('map', (it, f, l, n, there) => { const site = it.site, out = []; for (let i = 0; i < n; i++) out.push(there(i) ? f(i) : HOLE); return it.array(out, site); });
each('filter', (it, f, l, n, there) => { const site = it.site, out = []; for (let i = 0; i < n; i++) if (there(i)) { const v = l(i); if (it.truthy(f(i))) out.push(v); } return it.array(out, site); });
each('some', (it, f, l, n, there) => { for (let i = 0; i < n; i++) if (there(i) && it.truthy(f(i))) return true; return false; });
each('every', (it, f, l, n, there) => { for (let i = 0; i < n; i++) if (there(i) && !it.truthy(f(i))) return false; return true; });
const whole = l => { if (l.includes(HOLE)) throw new Stop('holes'); return l; };
const solid = v => { if (v === HOLE) throw new Stop('holes'); return v; };
each('find', (it, f, l, n) => { for (let i = 0; i < n; i++) { const v = solid(l(i)); if (it.truthy(f(i))) return v; } });
each('findIndex', (it, f, l, n) => { for (let i = 0; i < n; i++) { solid(l(i)); if (it.truthy(f(i))) return i; } return -1; });
natives['Array.prototype.reduce'] = (it, t, a) => {
  const n = whole(arr(t).elems).length;
  let i = 0, r = a[1];
  if (a.length < 2) { if (!n) it.throwError('TypeError', 'Reduce of empty array with no initial value'); r = t.elems[i++]; }
  for (; i < n; i++) if (i < t.elems.length) r = it.call(a[0], undefined, [ r, solid(t.elems[i]), i, t ]);
  return r;
};
natives['Array.prototype.includes'] = (it, t, a) => { if (a.length > 1) throw new Stop('includes'); return whole(arr(t).elems).includes(a[0]); };
const replace = (it, t, list) => { const old = t.elems; it.record(t, () => { t.elems = old; }); t.elems = list; };
natives['Array.prototype.shift'] = (it, t) => { const l = whole(arr(t).elems); replace(it, t, l.slice(1)); return l[0]; };
natives['Array.prototype.unshift'] = (it, t, a) => { replace(it, t, [ ...a, ...whole(arr(t).elems) ]); return t.elems.length; };
natives['Array.prototype.reverse'] = (it, t) => { replace(it, t, whole(arr(t).elems).slice().reverse()); return t; };
natives['Array.prototype.splice'] = (it, t, a) => {
  const l = whole(arr(t).elems).slice(), out = l.splice(...a.slice(0, 2).map(v => it.toNum(v)), ...a.slice(2));
  replace(it, t, l);
  return it.array(out, it.site);
};
natives['Array.prototype.fill'] = (it, t, a) => { if (a.length > 1) throw new Stop('fill'); replace(it, t, arr(t).elems.map(() => a[0])); return t; };
natives['Array.prototype.sort'] = (it, t, a) => {
  const l = whole(arr(t).elems);
  if (l.includes(undefined)) throw new Stop('sort');
  if (a[0] !== undefined) replace(it, t, l.slice().sort((x, y) => it.toNum(it.call(a[0], undefined, [ x, y ]))));
    else { const keyed = l.map(v => [ it.toStr(v), v ]); replace(it, t, keyed.sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0).map(x => x[1])); }
  return t;
};
const usual = (it, t) => { if (t instanceof HObj && t !== it.realm.globals.get('Array')) throw new Stop('another kind of array'); };
natives['Array.from'] = (it, t, a) => {
  usual(it, t);
  const site = it.site, list = typeof a[0] === 'string' ? [ ...a[0] ] : arr(a[0]).elems.map(v => v === HOLE ? undefined : v);
  return it.array(a[1] === undefined ? list.slice() : list.map((v, i) => it.call(a[1], a[2], [ v, i ])), site);
};
natives['Array.of'] = (it, t, a) => { usual(it, t); return it.array(a.slice(), it.site); };
natives['Error.prototype.toString'] = (it, t) => {
  const name = it.get(t, 'name'), message = it.get(t, 'message');
  const n = name === undefined ? 'Error' : it.toStr(name), m = message === undefined ? '' : it.toStr(message);
  return n === '' ? m : m === '' ? n : `${n}: ${m}`;
};
natives['RegExp.prototype.toString'] = (it, t) => { if (!(t instanceof HObj) || t.kind !== 'regexp') throw new Stop('not a regular expression'); return `/${t.source}/${t.flags}`; };

// only run at runtime
const RUNTIME = [
  'console.log', 'Date', 'Date.now', 'Date.prototype.getTime', 'Date.prototype.valueOf', 'performance.now', 'Math.random',
  'RegExp', 'RegExp.prototype.exec', 'RegExp.prototype.test', 'String.prototype.match', 'String.prototype.search',
  'Array.prototype.shift', 'Array.prototype.unshift', 'Array.prototype.reverse', 'Array.prototype.sort', 'Array.prototype.forEach',
  'Array.prototype.map', 'Array.prototype.filter', 'Array.prototype.fill'
];

// only known by name, calling one can do anything
const OTHERS = [
  'Function', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'FinalizationRegistry', 'Symbol', 'BigInt', 'Proxy', 'AggregateError', '__Porffor_AsyncLocalStorage',
  'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array',
  'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'encodeURIComponent', 'encodeURI', 'decodeURIComponent', 'decodeURI', 'escape', 'unescape'
];
const SYMBOLS = [ 'asyncDispose', 'asyncIterator', 'dispose', 'hasInstance', 'isConcatSpreadable', 'iterator', 'match', 'matchAll', 'metadata', 'replace', 'search', 'species', 'split', 'toPrimitive', 'toStringTag', 'unscopables' ];
const NAMED = {
  __proto__: null,
  'Object.prototype': '', 'Function.prototype': 'hasInstance', 'Array.prototype': 'iterator unscopables', 'String.prototype': 'iterator', 'Number.prototype': '',
  'Boolean.prototype': '', 'Date.prototype': 'toPrimitive', 'RegExp.prototype': 'match matchAll replace search split',
  Object: '', Function: '', Array: 'species', String: '', Number: '', Boolean: '', Date: '', RegExp: 'species', Math: 'toStringTag', Map: 'species', Set: 'species', Promise: 'species',
  ...Object.fromEntries(ERRORS.flatMap(x => [ [ x, '' ], [ x + '.prototype', '' ] ]))
};
const NAMESPACES = [ 'JSON', 'Reflect', 'Atomics' ];
const HOST = new Set([ ...GLOBALS, 'require', 'module', 'exports', '__filename', '__dirname', 'Porffor' ]);

export const createRealm = (knows = null, builtins = []) => {
  // node has more than there is here
  const exists = path => !knows || knows(libraryName(path)) || /Array\.prototype\./.test(path) && knows('__TypedArray_prototype_' + path.slice(path.lastIndexOf('.') + 1));
  const r = { natives };
  const obj = proto => new HObj('object', proto);
  r.ObjectPrototype = obj(null);
  r.FunctionPrototype = new HObj('function', r.ObjectPrototype);
  r.FunctionPrototype.native = 'Function.prototype';
  r.functions = new Map(); // by name, whatever the program does with those
  const fn = (name, arity) => {
    const f = new HObj('function', r.FunctionPrototype);
    f.native = name;
    f.arity = arity;
    f.unknown = new Set([ 'name', 'length' ]);
    if (!r.functions.has(name)) r.functions.set(name, f);
    return f;
  };
  r.global = obj(r.ObjectPrototype);
  const globals = r.globals = new Map([ [ 'globalThis', r.global ], [ 'undefined', undefined ], [ 'NaN', NaN ], [ 'Infinity', Infinity ] ]);

  for (const name of [ 'Array', 'String', 'Number', 'Boolean', 'Date', 'RegExp', ...ERRORS ])
    r[name + 'Prototype'] = obj(name !== 'Error' && ERRORS.includes(name) ? r.ErrorPrototype : r.ObjectPrototype);
  const owners = { Math: obj(r.ObjectPrototype), console: obj(r.ObjectPrototype), performance: obj(r.ObjectPrototype) };
  for (const x in owners) globals.set(x, owners[x]);
  for (const x of [ 'Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'Date', 'RegExp', ...ERRORS, 'parseInt', 'parseFloat', 'isNaN', 'isFinite' ]) {
    if (x === 'Function') continue;
    const f = fn(x);
    owners[x] = f;
    globals.set(x, f);
    const proto = r[x + 'Prototype'];
    if (proto) {
      f.props.set('prototype', fixed(proto));
      proto.props.set('constructor', prop(f, false));
    }
  }
  for (const x of [ ...Object.keys(natives), ...RUNTIME ]) {
    const parts = x.split('.');
    if (parts.length === 1 || x === 'Function.prototype' || /^(Symbol|Reflect|(Weak)?(Map|Set)|__Porffor_AsyncLocalStorage)$/.test(parts[0])) continue;
    const target = parts[1] === 'prototype' ? r[parts[0] + 'Prototype'] : owners[parts[0]];
    if (!target.props.has(parts.at(-1))) target.props.set(parts.at(-1), prop(fn(x), false));
  }
  const missing = (target, path) => {
    const [ functions, others ] = (MEMBERS[path.slice(0, -1)] ?? [ '', '' ]).map(x => x.split(' ').filter(x => x));
    for (const x of functions.concat(others)) {
      if (path === 'Function.prototype.' && x === 'toString') continue;
      if (target.props.has(x) || target.unknown?.has(x) || x === 'length' && target.kind === 'function' || x === 'name' || x === 'prototype' || x === '__proto__' || x === 'constructor') continue;
      if (functions.includes(x) && exists(path + x)) target.props.set(x, prop(fn(path + x), false));
        else {
          (target.unknown ??= new Set()).add(x);
          if (functions.includes(x)) (target.methods ??= new Set()).add(x);
        }
    }
  };
  for (const x of NAMESPACES) globals.set(x, owners[x] = obj(r.ObjectPrototype));
  for (const x of OTHERS) {
    const f = owners[x] = x === 'Function' ? fn(x, 1) : fn(x, LENGTHS[x]);
    globals.set(x, f);
    if (!MEMBERS[x + '.prototype']) continue;
    const proto = x === 'Function' ? r.FunctionPrototype : r[x + 'Prototype'] = obj(r.ObjectPrototype);
    f.props.set('prototype', fixed(proto));
    proto.props.set('constructor', prop(f, false));
  }
  for (const x in owners) if (/^\w+Array$/.test(x)) owners[x].under = r[x + 'Prototype'].under = true;
  for (const x in owners) if (/.Error$/.test(x)) {
    owners[x].proto = owners.Error;
    if (r[x + 'Prototype']) r[x + 'Prototype'].proto = r.ErrorPrototype;
  }
  for (const x of SYMBOLS) owners.Symbol.props.set(x, fixed(Symbol[x] ?? Symbol('Symbol.' + x)));
  for (const x in owners) {
    missing(owners[x], x + '.');
    if (r[x + 'Prototype']) missing(r[x + 'Prototype'], x + '.prototype.');
  }
  missing(r.FunctionPrototype, 'Function.prototype.');
  for (const x of builtins) {
    const m = /^__(?!Porffor)([A-Z]\w*?)(_prototype)?_([a-z]\w*)$/.exec(x), path = m && m[1] + (m[2] ? '.prototype' : '');
    if (!m || !MEMBERS[path] || m[3].includes('_') || r.ObjectPrototype.props.has(m[3])) continue;
    const target = m[2] ? m[1] === 'Function' ? r.FunctionPrototype : r[m[1] + 'Prototype'] : owners[m[1]];
    if (target && !target.props.has(m[3]) && !target.unknown?.has(m[3])) target.props.set(m[3], prop(fn(`${path}.${m[3]}`), false));
  }
  for (const x in owners) for (const [ o, path ] of [ [ owners[x], x ], [ r[x + 'Prototype'], x + '.prototype' ] ])
    if (o && path in NAMED) o.ownSymbols = new Set(NAMED[path].split(' ').filter(y => y).map(y => symbolName(owners.Symbol.props.get(y).v)));
  r.holds = name => globals.has(name) || !!knows?.(name);
  r.lacks = name => (HOST.has(name) || !!knows?.(name)) && !globals.has(name);
  for (const x of [ 'E', 'LN10', 'LN2', 'LOG10E', 'LOG2E', 'PI', 'SQRT1_2', 'SQRT2' ]) owners.Math.props.set(x, fixed(Math[x]));
  for (const x of [ 'MAX_VALUE', 'MIN_VALUE', 'NaN', 'NEGATIVE_INFINITY', 'POSITIVE_INFINITY', 'MAX_SAFE_INTEGER', 'MIN_SAFE_INTEGER', 'EPSILON' ]) owners.Number.props.set(x, fixed(Number[x]));
  for (const x of ERRORS) {
    r[x + 'Prototype'].props.set('name', prop(x, false));
    r[x + 'Prototype'].props.set('message', prop('', false));
  }
  for (const o of Object.values(owners)) if (o.unknown) for (const x of o.props.keys()) o.unknown.delete(x);
  r.regexp = (it, source, flags, site) => {
    const o = it.obj('regexp', r.RegExpPrototype, site);
    o.source = source;
    o.flags = [ ...flags ].sort().join('');
    o.props.set('lastIndex', prop(0, false));
    return o;
  };
  return r;
};
