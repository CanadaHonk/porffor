// what builtins done by the runtime give and do with general objects, others can do anything
import { hasNames } from '../emit/regex.js';
import { Slot, known } from './index.js';
import { ERRORS } from './realm.js';
import { CALLING } from '../library/names.js';
import * as V from './value.js';
import { OBJECT, symbolName, constAV, SYMBOL, AV, BOT, U, S, I, NAN, O, TDZ, NIL, N, ANY, UNDEF, NULL, STRING, NUMBER, BOOLEAN, LENGTH, join, objOf, constOf, int, withFlags } from './value.js';

const MAYBE_STRING = join(STRING, UNDEF), INDEX = int(-1, 2 ** 30);
const expose = (a, ...list) => { for (const v of list) if (v) for (const x of v.o) if (!x.realm) a.expose(x); };
const all = (v, kind) => !(v.f & ~NIL) && v.o.length > 0 && v.o.every(x => known(x) && x.kind === kind);

export const list = (a, i, e, name = 'made') => {
  const c = a.siteCls('array', i.x.node, a.realm.ArrayPrototype, name);
  a.expose(c);
  a.write(c.elem, e);
  return objOf(c);
};
export const arr = (a, i, depth = 0) => { const c = a.siteCls('array', i.x.node, a.realm.ArrayPrototype, 'made' + (depth || '')); a.loosen(c); return objOf(c); };
const elements = (a, v) => v.o.reduce((r, x) => join(r, a.read(x.elem)), a.gapOf());
export const pairs = (a, node, key, value) => {
  const c = a.arrayAt(node, 'entry');
  a.expose(c);
  c.elem.of = c;
  if (!c.changed) c.at ??= [ 'key', 'value' ].map(x => { const s = new Slot(x); s.part = c.elem; return s; });
  a.write(c.elem, join(key, value), true);
  if (c.at) { a.write(c.at[0], key); a.write(c.at[1], value); }
  return objOf(c);
};
const matched = (a, i, by) => {
  const r = list(a, i, MAYBE_STRING, 'match'), [ c ] = r.o, groups = a.siteCls('object', i.x.node, a.realm.ObjectPrototype, 'groups');
  c.match = true;
  if (!c.named) { c.named = true; for (const n of c.unnamed ?? []) a.push(n); }
  a.expose(groups);
  a.setAny(groups, MAYBE_STRING, STRING);
  for (const [ k, v ] of [ [ 'index', LENGTH ], [ 'input', STRING ], [ 'groups', join(objOf(groups), UNDEF) ], [ 'indices', by && !(by.f & O) && by.o.every(x => x.kind === 'regexp' && x.single?.flags !== undefined && !x.single.flags.includes('d')) ? UNDEF : ANY ] ]) a.writeField(a.field(c, k), v, true);
  return join(r, NULL);
};
const moves = (a, x) => { a.expose(x); if (x.single?.source === undefined || /[gy]/.test(x.single.flags)) a.writeField(a.field(x, 'lastIndex'), LENGTH); };
export const iterator = (a, i, e) => {
  const x = a.keyed(`iterator ${i.x.node._site ??= a.site()}${a.within()}`, () => a.newCls('host', null, 'iterator'));
  x.type = 'iterator';
  x.alloc = true;
  a.write(x.gives ??= new Slot('iterator'), e);
  return objOf(x);
};
const TAKES = { __proto__: null, Boolean: 1, String: 1, Number: 1, isNaN: 1, isFinite: 1, parseFloat: 1, parseInt: 2, 'Array.isArray': 1, 'Object.keys': 1, 'Object.values': 1, 'Object.entries': 1 };
export const takes = name => +(TAKES[name] ?? Infinity);
export const taken = (name, args) => args.length > takes(name) ? args.slice(0, takes(name)) : args;

// nothing of the program runs when it becomes a primitive
export const quiet = (a, x, seen = new Set(), good = null) => {
  if (x.realm || seen.has(x) || good?.has(x)) return true;
  seen.add(x);
  if (x.leaked) return true; // nothing new sees it
  if (!known(x) || a.has(x, a.TO_PRIMITIVE) || a.has(x, a.TAG)) return false;
  for (const m of [ 'toString', 'valueOf' ]) { const f = a.lookup(x, m); if (f.f & O || f.o.some(y => y.kind === 'func' || y.bound)) return false; }
  // errors are made text from what these give
  if (a.lookup(x, 'toString').o.some(y => y.native === 'Error.prototype.toString')) for (const k of [ 'name', 'message' ]) if (a.gotten(x, k) || a.lookup(x, k).o.some(y => !quiet(a, y, seen, good))) return false;
  return x.kind !== 'array' || a.read(x.elem).o.every(y => quiet(a, y, seen, good));
};
// good: ones already found to
export const converts = (a, v, seen = new Set(), good = new Set()) => {
  if (v.o.length) a.unknown();
  for (const y of v.o) if (!y.realm && !seen.has(y)) {
    seen.add(y);
    const all = new Set();
    if (!quiet(a, y, all, good)) { a.loosen(y); continue; }
    for (const x of all) good.add(x);
    a.expose(y);
    if (y.kind === 'array' && known(y)) converts(a, a.read(y.elem), seen, good);
  }
};
const plain = (a, args, but = -1) => args.forEach((x, k) => {
  if (k === but) return;
  for (const y of x.o) if (y.kind === 'regexp' && known(y) && quiet(a, y)) moves(a, y); else converts(a, objOf(y));
});
const text = r => (a, c, i, t, args) => { plain(a, args); return r; }, texts = make => (a, c, i, t, args) => { plain(a, args); return make(a, i); };
const replace = (a, c, i, t, args) => {
  const f = args[1], calls = f?.o.some(x => x.kind === 'func');
  plain(a, args, calls ? 1 : -1);
  const named = args[0].f & O || args[0].o.some(x => x.kind !== 'regexp' || hasNames((x.single ?? x).source ?? '(?<'));
  if (calls) { converts(a, a.callBack(withFlags(f, 0), UNDEF, Array(12).fill(join(join(MAYBE_STRING, LENGTH), f.f & O ? ANY : named ? OBJECT : BOT)))); a.unknown(); }
  return STRING;
};
const TEXT = {
  __proto__: null,
  charAt: text(STRING), charCodeAt: text(new AV(I | NAN, 0, 65535)), codePointAt: text(join(UNDEF, int(0, 0x10ffff))), substring: text(STRING), substr: text(STRING),
  trim: text(STRING), trimStart: text(STRING), trimEnd: text(STRING), toLowerCase: text(STRING), toUpperCase: text(STRING), toLocaleLowerCase: text(STRING), toLocaleUpperCase: text(STRING),
  padStart: text(STRING), padEnd: text(STRING), repeat: text(STRING), normalize: text(STRING), localeCompare: text(INDEX), startsWith: text(BOOLEAN), endsWith: text(BOOLEAN),
  split: texts((a, i) => list(a, i, MAYBE_STRING)), search: text(INDEX), match: (a, c, i, t, args) => { plain(a, args); return args[0]?.o.length && args[0].o.every(x => x.kind === 'regexp' && (x.single?.flags ?? '').includes('g')) ? join(list(a, i, STRING), NULL) : matched(a, i, args[0]); }, matchAll: texts((a, i) => { const m = matched(a, i, null); return iterator(a, i, withFlags(m, 0)); }), replace, replaceAll: replace
};
const compared = r => (a, c, i, t, args) => {
  if (t.f || t.o.some(x => x.kind !== 'array')) plain(a, args); else { expose(a, args[0]); plain(a, args.slice(1)); }
  return r;
};
const LOOKS = { __proto__: null, indexOf: compared(INDEX), lastIndexOf: compared(INDEX), includes: compared(BOOLEAN) };
const REGEX = {
  __proto__: null,
  test: (a, c, i, t, args) => { plain(a, args); for (const x of t.o) moves(a, x); return BOOLEAN; },
  exec: (a, c, i, t, args) => { plain(a, args); for (const x of t.o) moves(a, x); return matched(a, i, t); }
};

const calls = (a, f, t, args) => a.callBack(f, t ?? UNDEF, args);
const goes = give => (a, c, i, t, args) => {
  const e = elements(a, t), r = calls(a, args[0], args[1], [ e, LENGTH, t ]);
  return give(a, i, r, e, t);
};
const reduce = (a, c, i, t, args) => {
  const e = elements(a, t), acc = a.node(c, i).acc ??= new Slot('so far'), was = acc.av;
  acc.av = join(acc.av, args.length > 1 ? args[1] : e);
  acc.av = join(acc.av, calls(a, args[0], UNDEF, [ acc.av, e, LENGTH, t ]));
  if (acc.av !== was) a.push(a.node(c, i));
  return acc.av;
};
const stores = (a, t, args) => { for (const x of t.o) for (const v of args) a.write(x.elem, v); };
const ARRAY = {
  __proto__: null, ...LOOKS,
  push: (a, c, i, t, args) => { stores(a, t, args); return a.read(a.lengths); },
  unshift: (a, c, i, t, args) => { stores(a, t, args); return a.read(a.lengths); },
  pop: (a, c, i, t) => elements(a, t), shift: (a, c, i, t) => elements(a, t), at: (a, c, i, t, args) => { plain(a, args); return elements(a, t); },
  slice: (a, c, i, t, args) => { plain(a, args); return list(a, i, elements(a, t)); },
  reverse: (a, c, i, t) => withFlags(t, 0), toReversed: (a, c, i, t) => list(a, i, elements(a, t)),
  splice: (a, c, i, t, args) => { plain(a, args.slice(0, 2)); stores(a, t, args.slice(2)); return list(a, i, elements(a, t)); },
  concat: (a, c, i, t, args) => {
    if ([ t, ...args ].some(x => a.spreads(x)) || args.some(x => x.f & O) && a.customizes(ANY, 'isConcatSpreadable')) return null;
    let e = elements(a, t);
    for (const x of args) {
      e = join(e, withFlags(x, -1, x.o.filter(y => y.kind !== 'array')));
      for (const y of x.o) if (y.kind === 'array') { a.expose(y); e = join(e, a.read(y.elem)); }
    }
    return list(a, i, e);
  },
  toString: (a, c, i, t) => { converts(a, t); return STRING; },
  join: (a, c, i, t, args) => { plain(a, args); converts(a, elements(a, t)); return STRING; },
  fill: (a, c, i, t, args) => { plain(a, args.slice(1)); stores(a, t, args.slice(0, 1)); return withFlags(t, 0); },
  map: goes((a, i, r) => list(a, i, r)), filter: goes((a, i, r, e) => list(a, i, e)), forEach: goes(() => UNDEF), some: goes(() => BOOLEAN), every: goes(() => BOOLEAN),
  find: goes((a, i, r, e) => e), findLast: goes((a, i, r, e) => e), findIndex: goes(() => INDEX), findLastIndex: goes(() => INDEX),
  flatMap: goes((a, i, r) => expose(a, r) ?? list(a, i, r.o.reduce((s, x) => join(s, x.kind === 'array' ? a.read(x.elem) : objOf(x)), withFlags(r, -1, [])))),
  flat: (a, c, i, t, args) => { if (args.length) return null; const e = elements(a, t); expose(a, e); return list(a, i, e.o.reduce((s, x) => join(s, x.kind === 'array' ? a.read(x.elem) : objOf(x)), withFlags(e, -1, []))); },
  reduce, reduceRight: reduce,
  sort: (a, c, i, t, args) => { const e = elements(a, t); if (args.length && (args[0].f !== U || args[0].o.length)) calls(a, args[0], UNDEF, [ e, e ]); else converts(a, e); return withFlags(t, 0); },
  toSorted: (a, c, i, t, args) => { if (!args.length) return null; const e = elements(a, t); calls(a, args[0], UNDEF, [ e, e ]); return list(a, i, e); }
};

// null when getting them can run code
const own = (a, v) => {
  if (v.f & S) return null;
  let r = v.f & O ? ANY : BOT;
  for (const x of v.o) {
    if (!known(x) || x.kind !== 'object' && x.kind !== 'array' || x.accessors) return null;
    a.expose(x);
    if (a.now) (x.enumerated ??= new Set()).add(a.now);
    for (const o of x.insts) for (const k of o.props.keys()) a.field(x, k);
    for (const f of x.fields.values()) if (f.exists) r = join(r, a.read(f));
    for (const s of [ x.elem, x.extra ]) if (s) r = join(r, a.read(s));
  }
  return r;
};
const promise = (a, i, v) => {
  const p = a.keyed(`promise at ${i.x.node._site ??= a.site()}${a.within()}`, () => { const p = a.newCls('host', a.clsOf(a.realm.PromisePrototype), 'Promise'); p.type = 'Promise'; p.value = new Slot('promised'); return p; });
  p.alloc = true;
  a.write(p.value, v);
  return objOf(p);
};
// null when not known to be a promise
const settled = (a, t) => t.f || !t.o.length || !t.o.every(x => x.type === 'Promise') || a.customizes(t, 'species') ? null : t.o.reduce((r, x) => join(r, x.value && !x.leaked ? a.settle(a.read(x.value)) : ANY), BOT);
const through = (a, f, v, args) => {
  if (!f || f.f === U && !f.o.length) return v;
  const r = calls(a, f, UNDEF, args);
  if (a.now && !a.frozen) a.looseSlot(a.thrownBy(a.now), true); // what they throw rejects it
  return f.f & ~O ? join(r, v) : r;
};
const same = (a, c, i, t, [ x ]) => { expose(a, x); return x; };
const asks = (a, c, i, t, args) => { expose(a, t.f === undefined ? null : t, ...args); return BOOLEAN; };
const OTHERS = {
  __proto__: null,
  // callbacks run later
  'Promise.prototype.then': (a, c, i, t, args) => {
    const v = settled(a, t);
    if (!v) return null;
    a.unknown();
    let r = V.isBot(v) ? BOT : through(a, args[0], v, [ v ]);
    if (args.length > 1 && args[1].f !== U) r = join(r, through(a, args[1], BOT, [ ANY ]));
    return promise(a, i, r);
  },
  'Promise.prototype.catch': (a, c, i, t, args) => {
    const v = settled(a, t);
    if (!v) return null;
    a.unknown();
    return promise(a, i, join(v, through(a, args[0], BOT, [ ANY ])));
  },
  'Promise.prototype.finally': (a, c, i, t, args) => {
    const v = settled(a, t);
    if (!v) return null;
    a.unknown();
    through(a, args[0], BOT, []);
    return promise(a, i, v);
  },
  'Promise.all': (a, c, i, t, args) => {
    if (!args.length || args[0].f || !args[0].o.length || !args[0].o.every(x => x.kind === 'array' && known(x) && !a.goneOver(x)) || t.o.some(x => x.native !== 'Promise')) return null;
    a.unknown();
    const all = a.arrayAt(i.x.node, 'made'), one = args[0].o.length === 1 ? args[0].o[0] : null;
    a.expose(all);
    all.elem.of = all;
    for (const x of args[0].o) { a.expose(x); a.asking(x); a.write(all.elem, a.settle(a.read(x.elem)), true); }
    if (one?.at) {
      if (!all.changed) all.at ??= one.at.map((_, k) => { const s = new Slot('of ' + k); s.part = all.elem; return s; });
      if (all.at) for (let k = 0; k < one.at.length; k++) a.write(all.at[k], a.settle(a.read(one.at[k])));
    } else a.mix(all);
    return promise(a, i, objOf(all));
  },
  'Object.assign': (a, c, i, t, args) => {
    const to = args[0];
    if (!to || to.f || !to.o.length) return null;
    // setters run
    const sets = x => { a.asking(x); for (let p = x; p && !p.realm; p = p.proto) if (p.accessors || p.protoSlot) return true; return false; };
    const own = withFlags(to, 0, to.o.filter(x => x.realm || sets(x))), rest = withFlags(to, 0, to.o.filter(x => !own.o.includes(x)));
    for (const x of own.o) if (!x.realm) a.expose(x);
    for (const from of args.slice(1)) {
      if (own.o.length) {
        if (from.f & (S | O) || !from.o.every(x => x.kind === 'object' && known(x) && !x.accessors && !x.extra)) return null;
        for (const y of from.o) {
          if (a.now) (y.enumerated ??= new Set()).add(a.now);
          for (const o of y.insts) for (const k of o.props.keys()) a.field(y, k);
          for (const f of [ ...y.fields.values() ]) if (f.exists && f.e !== false) a.setProp(c, i, own, f.name, a.read(f));
        }
        expose(a, from);
      }
      if (rest.o.length && !a.copyAll(rest, from)) return null;
    }
    return to;
  },
  'Object.keys': (a, c, i, t, args) => { if (!args.length) return null; expose(a, args[0]); return list(a, i, STRING); },
  'Object.values': (a, c, i, t, args) => { const e = args.length ? own(a, args[0]) : null; return e && list(a, i, e); },
  'Object.entries': (a, c, i, t, args) => { const e = args.length ? own(a, args[0]) : null; return e && list(a, i, pairs(a, i.x.node, STRING, e)); },
  'Object.freeze': same, 'Object.seal': same, 'Object.preventExtensions': same,
  'Object.isFrozen': asks, 'Object.isSealed': asks, 'Object.isExtensible': asks, 'Object.is': asks, 'Array.isArray': asks, 'Object.prototype.isPrototypeOf': asks,
  'Object.create': (a, c, i, t, args) => {
    const p = args[0];
    if (!p || args.length > 1 && args[1].f !== U || p.f & ~N || p.f && p.o.length || p.o.some(x => !known(x) && !x.realm)) return null;
    const x = a.siteCls('object', i.x.node, a.realm.ObjectPrototype, 'created');
    if (a.loops(x, p.o)) { a.loosen(x); a.escape(p); return objOf(x); }
    if (!p.o.length) x.proto = null; else { x.protoSlot ??= new Slot('created from'); a.write(x.protoSlot, withFlags(p, 0)); }
    a.expose(x);
    return objOf(x);
  },
  'Object.setPrototypeOf': (a, c, i, t, args) => {
    if (args.length < 2 || !a.reparent(args[0], args[1])) {
      for (const x of args[0]?.o ?? []) a.moved(x);
      if (args[0]?.f & O) for (const p of a.primitiveProto(-1)) if (p.leaked) a.moved(p);
      return null;
    }
    a.throws('TypeError');
    return args[0];
  },
  'Object.getPrototypeOf': (a, c, i, t, [ x ]) => {
    // the ones of primitives can be changed from here on
    if (x && !(x.f & O) && !x.o.length) for (const p of a.primitiveProto(x.f)) { a.loosen(p); a.escape(objOf(p)); }
    if (!x || x.f || !x.o.length) return null;
    let r = BOT;
    for (const y of x.o) { const l = known(y) && !y.fn?.async && !y.fn?.generator && !y.single?.under ? a.protosOf(y) : null; if (!l?.length) return null; for (const p of l) r = join(r, objOf(p, p.single)); if (y.protoSlot?.av.f & N) r = join(r, NULL); }
    expose(a, x, r);
    return r;
  },
  'Array.from': (a, c, i, t, args) => {
    if (t.f & O || t.o.some(x => x !== a.clsOf(a.realm.globals.get('Array')))) return null;
    if (!args.length || args[0].o.some(x => x.kind !== 'array' || !known(x)) || args[0].f & ~S) return null;
    expose(a, args[0]);
    const e = a.iterated(args[0]);
    return list(a, i, args.length > 1 ? calls(a, args[1], args[2], [ e, LENGTH ]) : e);
  },
  'Object.defineProperty': (a, c, i, t, [ o, k, d ]) => {
    if (!d || o.f & ~O || !o.f && !o.o.length || !o.o.every(x => known(x) || x.realm) || d.f || !d.o.length || !d.o.every(x => known(x) && x.kind === 'object' && !x.accessors && !x.protoSlot && (!x.proto || x.proto.realm))) return null;
    // descriptors inherit these too
    if ([ 'value', 'get', 'set', 'writable', 'enumerable', 'configurable' ].some(x => { const f = a.field(a.ObjectPrototype, x); a.read(f); return f.exists; })) return null;
    const has = key => d.o.some(x => { const f = a.field(x, key); a.read(f); return f.exists; }), at = key => d.o.reduce((r, x) => join(r, a.lookup(x, key)), BOT);
    const key = k.sym ? symbolName(k.sym) : constOf(k)?.v, live = has('get') || has('set'), v = has('value') ? at('value') : UNDEF;
    // elements of arrays have no accessors as far as the analysis goes
    const element = !k.sym && (typeof key !== 'string' || /^\d/.test(key));
    if (key === 'length') for (const x of o.o) if (x.kind === 'array') a.stretch(x, v);
    if ((live && element || key === 'length') && o.o.some(x => x.kind === 'array') || live && key === 'prototype' && o.o.some(x => x.kind === 'func')) return null;
    if (o.f) { // some unknown object gets it as well
      a.unknown();
      for (const x of live ? [ at('get'), at('set') ] : [ v ]) a.escape(x);
      if (typeof key === 'string') a.writeName(key, live ? ANY : v); else a.renamed(k, live ? ANY : v);
    }
    if (typeof key !== 'string') {
      if (o.o.some(x => x.realm)) return null;
      if (live) {
        a.renamed(k, ANY);
        plain(a, [ k ]);
        for (const x of o.o) a.anyAccessor(x, has('get') ? withFlags(at('get'), 0) : BOT, has('set') ? withFlags(at('set'), 0) : BOT);
        expose(a, d);
        a.throws('TypeError');
        return o;
      }
      a.renamed(k, v);
      plain(a, [ k ]);
      for (const x of o.o) { a.expose(x); a.setAny(x, v, k); }
    } else for (const x of o.o) {
      if (element && x.kind === 'array') { a.expose(x); a.stretch(x, constAV(Number(key))); a.setAny(x, v, k); continue; }
      const f = a.field(x, key);
      if (x.realm && (live || x.kind === 'native' && !has('value'))) return null;
      const fixed = () => { if (!f.ro && (has('writable') ? V.mayFalse(at('writable')) : !f.exists)) { f.ro = f.redefined = true; for (const n of f.readers) a.push(n); } };
      if (x.realm) {
        if (f.accessor) { a.setProp(c, i, objOf(x), key, v); continue; }
        fixed();
        a.escape(v);
        a.writeField(f, v);
        continue;
      }
      if (!f.exists && x.kind === 'func' && (key === 'name' || key === 'length')) f.late = true;
      if (!f.exists) f.e = has('enumerable') && V.mayTrue(at('enumerable'));
      if (live) {
        a.accessor(f);
        if (!f.exists) { a.there(f); for (const n of f.readers) a.push(n); }
        for (const [ name, s ] of [ [ 'get', f.getter ], [ 'set', f.setter ] ]) if (has(name)) a.write(s, withFlags(at(name), 0));
      } else {
        fixed();
        // without a value it can be one stored under a name only known at runtime
        a.writeField(f, x.kind === 'array' && !has('value') ? join(v, a.read(x.extra)) : v, x.kind === 'object');
      }
      a.expose(x);
    }
    expose(a, d);
    a.throws('TypeError');
    return o;
  },
  'Object.defineProperties': (a, c, i, t, [ o, d ]) => {
    if (!d || d.f || !d.o.length || !d.o.every(x => known(x) && x.kind === 'object' && !x.accessors && !x.extra)) return null;
    for (const x of d.o) {
      if (a.now) (x.enumerated ??= new Set()).add(a.now);
      for (const y of x.insts) for (const k of y.props.keys()) a.field(x, k);
      for (const f of [ ...x.fields.values() ]) if (f.exists && !OTHERS['Object.defineProperty'](a, c, i, t, [ o, constAV(f.name), a.read(f) ])) return null;
    }
    expose(a, d);
    return o;
  },
  'Object.getOwnPropertyDescriptor': (a, c, i, t, [ o, k ]) => {
    const key = k && (k.sym ? symbolName(k.sym) : constOf(k)?.v);
    if (typeof key !== 'string' || o.f || !o.o.length || !o.o.every(x => known(x) && (x.kind === 'object' || x.kind === 'func') && !x.accessors)) return null;
    const x = a.siteCls('object', i.x.node, a.realm.ObjectPrototype, 'descriptor');
    a.expose(x);
    for (const y of o.o) { const f = a.field(y, key); a.expose(y); a.writeField(a.field(x, 'value'), y.kind === 'func' && (key === 'name' || key === 'length') ? a.lookup(y, key) : a.read(f), true); }
    for (const y of [ 'writable', 'enumerable', 'configurable' ]) a.writeField(a.field(x, y), BOOLEAN, true);
    return join(objOf(x), UNDEF);
  },
  Boolean: asks, String: text(STRING), Number: text(NUMBER), parseInt: text(NUMBER), parseFloat: text(NUMBER), isNaN: text(BOOLEAN), isFinite: text(BOOLEAN),
  'Function.prototype.bind': (a, c, i, t, args) => {
    if (t.f || !t.o.length || t.o.some(x => x.kind !== 'func' && x.kind !== 'native' || x.native === '*' || x.accessors)) return null;
    const x = a.keyed(`bound ${i.id} ${c.fn.id}${a.within(c)}`, () => a.newCls('host', a.clsOf(a.realm.FunctionPrototype), 'bound'));
    x.type = 'bound';
    x.callable = x.alloc = true;
    x.bound ??= { f: new Slot('bound function'), self: new Slot('bound this'), args: args.slice(1).map((_, k) => new Slot('bound ' + k)) };
    a.write(x.bound.f, t);
    a.write(x.bound.self, args[0] ?? UNDEF);
    args.slice(1).forEach((v, k) => a.write(x.bound.args[k], v));
    expose(a, t);
    return objOf(x);
  },
  'Symbol.for': (a, c, i, t, args) => {
    plain(a, args);
    const k = args.length ? constOf(args[0]) : null;
    return k ? constAV(a.realm.natives['Symbol.for'](a.it, undefined, [ k.v ])) : SYMBOL;
  },
  'Error.captureStackTrace': (a, c, i, t, args) => {
    if (!args.length || args[0].f || !args[0].o.every(known)) return null;
    for (const x of args[0].o) { a.expose(x); a.writeField(a.field(x, 'stack'), STRING); }
    expose(a, args[1]);
    return UNDEF;
  },
  RegExp: (a, c, i, t, args, isNew) => {
    if (args.length && (!isNew && args[0].f & O || a.customizes(args[0], 'match'))) return null;
    plain(a, args);
    const x = a.siteCls('regexp', i.x.node, a.realm.RegExpPrototype);
    moves(a, x);
    return isNew || !args.length || args.length > 1 && !(args[1].f & U) ? objOf(x) : join(objOf(x), withFlags(args[0], 0, args[0].o.filter(y => y.kind === 'regexp')));
  },
  'JSON.parse': (a, c, i, t, args) => { if (args.length > 1) return null; plain(a, args); a.unknown(); return ANY; }
};
OTHERS['Object.prototype.valueOf'] = (a, c, i, t) => { if (t.f) return null; expose(a, t); return t; };
// a tag can be found by running something
OTHERS['Object.prototype.toString'] = (a, c, i, t) => { if (t.o.some(x => known(x) && a.has(x, a.TAG))) return null; expose(a, t); return STRING; };
for (const [ x, parts ] of [ [ 'Error', [ 'name', 'message' ] ], [ 'RegExp', [ 'source', 'flags' ] ], [ 'Function', [] ] ]) OTHERS[x + '.prototype.toString'] = (a, c, i, t) => {
  if (parts.length && t.o.some(y => known(y) && y.accessors)) return null;
  converts(a, t);
  for (const y of t.o) if (y.kind === 'object') for (const k of parts) converts(a, a.lookup(y, k));
  return STRING;
};
for (const x of [ 'hasOwnProperty', 'propertyIsEnumerable' ]) OTHERS['Object.prototype.' + x] = (a, c, i, t, args) => { plain(a, args); expose(a, t); return BOOLEAN; };
OTHERS['Object.hasOwn'] = (a, c, i, t, args) => { plain(a, args.slice(1)); expose(a, args[0]); return BOOLEAN; };

export const fails = (a, args) => {
  plain(a, args.slice(0, 1));
  const more = args[1];
  if (!more || !(more.f & O) && !more.o.length) return UNDEF;
  if (more.f & O || more.o.some(x => !known(x) || x.accessors)) { a.escape(more); return ANY; }
  expose(a, more);
  return more.o.reduce((r, x) => join(r, a.lookup(x, 'cause')), UNDEF);
};
for (const x of ERRORS) OTHERS[x] = (a, c, i, t, args) => {
  const e = a.errorCls(x, i.x.node), cause = fails(a, args);
  if (args.length > 1) a.writeField(a.field(e, 'cause'), cause);
  return objOf(e);
};

export const CUSTOM = { __proto__: null, split: 'split', search: 'search', match: 'match', matchAll: 'matchAll', replace: 'replace', replaceAll: 'replace' };
export const refuses = (a, name, k, v) => k === 0 && /^String\.prototype\.(includes|startsWith|endsWith)$/.test(name) && v.o.some(x => x.kind === 'regexp' || a.customizes(objOf(x), 'match'));
// null for the ones nothing is said about
export const effects = (a, c, i, name, thisv, args, isNew = false) => {
  for (const x of [ thisv, ...args ]) for (const o of x?.o ?? []) if (known(o)) a.asking(o);
  args = args.map(x => withFlags(x, ~TDZ)); // checked before
  const m = /^(String|Array|RegExp)\.prototype\.(\w+)$/.exec(name);
  if (!m || OTHERS[name]) return OTHERS[name]?.(a, c, i, thisv, args, isNew) ?? null;
  const [ , kind, key ] = m;
  if (CUSTOM[key] && args.length && a.customizes(args[0], CUSTOM[key]) || args.length && refuses(a, name, 0, args[0])) return null;
  if (kind === 'String') return thisv.o.length || thisv.f & ~S ? null : (TEXT[key] ?? LOOKS[key])?.(a, c, i, thisv, args) ?? null;
  if (kind === 'RegExp') return all(thisv, 'regexp') ? REGEX[key]?.(a, c, i, thisv, args) ?? null : null;
  if (!ARRAY[key] || !all(thisv, 'array') || CALLING.has(key) && (!args.length || args[0].f & ~(O | NIL) || !args[0].o.length && !(args[0].f & O))) return null;
  // none given
  if (CALLING.has(key) && args[0].f & NIL) { a.throws('TypeError'); args = [ withFlags(args[0], O), ...args.slice(1) ]; }
  expose(a, thisv);
  return ARRAY[key](a, c, i, thisv, args);
};

// a length, or what is in it
OTHERS.Array = (a, c, i, t, args) => {
  const [ x ] = args;
  return list(a, i, args.length === 1 ? join(x.f & (V.NUM | O) ? UNDEF : BOT, withFlags(x, ~(V.NUM | V.NZ))) : args.reduce((r, y) => join(r, y), UNDEF), 'made');
};
// these only look at what kind of value they get
for (const k of [ 'Number.isInteger', 'Number.isSafeInteger', 'Number.isFinite', 'Number.isNaN', 'Object.is' ]) OTHERS[k] = () => BOOLEAN;

// on: what it can be of
const METHODS = { __proto__: null };
for (const k in TEXT) METHODS[k] = { on: /^String\.prototype\./, does: TEXT[k] };
for (const k in LOOKS) METHODS[k] = { on: /^(String|(\w+)?Array)\.prototype\./, does: LOOKS[k] };
for (const k in REGEX) METHODS[k] = { on: /^RegExp\.prototype\./, does: REGEX[k] };
METHODS.join = { on: /^(\w+)?Array\.prototype\./, does: (a, c, i, t, args) => { plain(a, args); return STRING; } };
export const methodOfAny = (a, c, i, key, args) => {
  const m = METHODS[key];
  return !m || !a.onlyLanguage(key, m.on) || CUSTOM[key] && args.length && a.customizes(args[0], CUSTOM[key]) ? null : m.does(a, c, i, ANY, args);
};
