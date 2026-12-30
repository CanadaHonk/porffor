// evaluates top-level code at compile time, a statement that reaches anything impure is undone and left for runtime

import { SHARED, makesFunctions } from '../syntax/scope.js';
import { Later, RUNTIME, PROGRAM } from './later.js';
import { symbolName, isSymbolName, isPrivate, nameOf, fold } from './value.js';

const NO_CONSTRUCTOR = /\.prototype\b|^(Math|JSON|Reflect|Object|Array|Number|String|Symbol|Date|Promise)\.|^(Symbol|BigInt|parseInt|parseFloat|isNaN|isFinite)$/;
export const HOLE = Symbol('hole');

let nextId = 1;
export class HObj {
  constructor(kind, proto, site = null) {
    this.id = nextId++;
    this.kind = kind; // object, array, function, regexp, error
    this.proto = proto;
    this.site = site;
    this.props = new Map();
    this.elems = kind === 'array' ? [] : undefined;
    // all are set here so objects have one shape
    this.ownSymbols = this.native = this.unknown = this.methods = this.arity = this.under = this.fn = this.env = this.protoOf = this.type = this.data = this._site = this.holed = this.source = this.flags = this.made = undefined;
  }
}
// e: enumerable, ro: can't be written, fixed: can't be deleted or defined again
export const prop = (v, e = true) => ({ v, e });

export class Cell {
  constructor(binding, value) {
    this.id = nextId++;
    this.binding = binding;
    this.value = value;
    this.tdz = false;
    this.seen = this.later = undefined;
  }
}

export class Env {
  constructor(scope, parent) {
    this.id = nextId++;
    this.scope = scope;
    this.parent = parent;
    this.cells = new Map();
    this.reached = undefined;
  }
}

export class Stop extends Error {}
class Thrown extends Error { constructor(value) { super('thrown'); this.value = value; } }
const stop = why => { throw new Stop(why); };

const BREAK = 1, CONTINUE = 2, RETURN = 3;
export const FLAGS = { __proto__: null, global: 'g', ignoreCase: 'i', multiline: 'm', sticky: 'y', unicode: 'u', dotAll: 's', hasIndices: 'd', unicodeSets: 'v' };
const MISSING = { missing: true }; // leaves an optional chain
export const keyOf = p => p.key.type === 'Identifier' ? p.key.name : p.key.type === 'PrivateIdentifier' ? p._priv.key : String(p.key.value);

export class Interp {
  constructor(realm, root) {
    this.realm = realm;
    this.root = root;
    this.undo = [];
    this.firstNew = 0;
    this.steps = 0;
    this.depth = 0;
    this.allocated = [];
    this.later = null; // what statements left for runtime do
    this.giving = null; // writes to language objects replayed between those
    this.late = new Map(); // names they add, with the old values
    this.symbols = new Map(); // made by Symbol.for
    this.runtime = new Set(); // runtime module units
    this.watched = null; // program variables the global object is not to be asked for
    this.language = nextId; // objects from before are the language's own
    this.touched = new Map(); // given to those by the program, done again at startup
  }

  record(owner, fn) {
    if (owner === null || owner.id < this.firstNew) this.undo.push(fn);
  }

  obj(kind, proto, site) {
    const o = new HObj(kind, proto, site);
    this.allocated.push(o);
    return o;
  }
  array(elems, site) {
    const o = this.obj('array', this.realm.ArrayPrototype, site);
    o.elems = elems;
    return o;
  }
  closure(node, env) {
    const f = this.obj('function', this.realm.FunctionPrototype, node);
    f.fn = node._f;
    f.env = env;
    if (f.fn.constructs) {
      const proto = this.obj('object', this.realm.ObjectPrototype, node);
      proto.protoOf = f;
      proto.props.set('constructor', prop(f, false));
      f.props.set('prototype', prop(proto, false));
    }
    return f;
  }
  error(name, message) {
    const e = this.obj('error', this.realm[name + 'Prototype']);
    if (message !== undefined) e.props.set('message', prop(message, false));
    e.props.set('stack', prop(`${name}${message ? ': ' + message : ''}\n    at <anonymous>`, false));
    return e;
  }
  throwError(name, message) { throw new Thrown(this.error(name, message)); }

  findProp(o, key, setting = false) {
    while (o) {
      if (this.watched && o === this.realm.global && this.watched.has(key)) throw SHARED;
      if (this.later?.readsProp(o, key)) stop('changed later: ' + key);
      const p = o.props.get(key);
      if (p) return p;
      if (o.unknown?.has(key) && !(setting && o.methods?.has(key)) || !setting && o.id < this.language && isSymbolName(key) && (!o.ownSymbols || o.ownSymbols.has(key))) stop('unknown ' + key);
      if (o === this.realm.global) {
        if (this.realm.globals.has(key)) return prop(this.realm.globals.get(key), false);
        if (this.realm.lacks(key)) stop('global ' + key);
      }
      o = o.proto;
    }
    return null;
  }
  key(v) {
    if (typeof v === 'string') return v;
    if (typeof v === 'symbol') return symbolName(v);
    return this.toStr(v);
  }
  known(name) { return symbolName(this.realm.globals.get('Symbol').props.get(name).v); }
  protoOfPrimitive(v) {
    switch (typeof v) {
      case 'string': return this.realm.StringPrototype;
      case 'number': return this.realm.NumberPrototype;
      case 'boolean': return this.realm.BooleanPrototype;
      case 'symbol': return this.realm.SymbolPrototype;
      case 'bigint': return this.realm.BigIntPrototype;
    }
    stop('primitive ' + typeof v);
  }
  get(o, key) {
    if (o === undefined || o === null) this.throwError('TypeError', `Cannot read properties of ${o} (reading '${String(key)}')`);
    let holder = o;
    if (!(o instanceof HObj)) {
      if (typeof o === 'string') {
        if (key === 'length') return o.length;
        const i = typeof key === 'number' ? key : /^(0|[1-9]\d*)$/.test(key) ? +key : -1;
        if (i >= 0 && Number.isInteger(i)) return i < o.length ? o[i] : undefined;
      }
      holder = this.protoOfPrimitive(o);
    } else if (o.kind === 'array') {
      if (this.later?.readsProp(o, key)) stop('changed later: ' + key);
      if (key === 'length') return o.elems.length;
      const i = typeof key === 'number' ? key : /^(0|[1-9]\d*)$/.test(key) ? +key : -1;
      if (i >= 0 && Number.isInteger(i)) {
        const v = o.elems[i];
        return v === HOLE || i >= o.elems.length ? undefined : v;
      }
    } else if (o.kind === 'function' && key === 'length' && !o.props.has(key)) {
      if (!o.fn && o.arity === undefined) stop('length of a builtin');
      return o.fn ? o.fn.length : o.arity;
    } else if (o.kind === 'function' && key === 'name' && !o.props.has(key)) {
      return o.fn ? o.fn.jsName : o.native.slice(o.native.lastIndexOf('.') + 1);
    }
    if (key === '__proto__') stop('__proto__');
    if (o.kind === 'regexp' && !o.props.has(key)) {
      if (key === 'source' || key === 'flags') return o[key];
      if (FLAGS[key]) return o.flags.includes(FLAGS[key]);
    }
    if (o.kind === 'host' && key === 'size' && (o.type === 'Map' || o.type === 'Set')) return this.data(o).size;
    const p = this.findProp(holder, this.key(key));
    if (!p) return undefined;
    if (p.get || p.set) return p.get ? this.call(p.get, o, []) : undefined;
    return p.v;
  }
  set(o, key, v) {
    if (o === undefined || o === null) this.throwError('TypeError', `Cannot set properties of ${o} (setting '${String(key)}')`);
    if (!(o instanceof HObj) || key === '__proto__') stop('set on primitive');
    if (o.frozen) stop('frozen');
    if (o.kind === 'array') {
      if (this.later?.writesProp(o, key)) stop('seen later: ' + key);
      const i = typeof key === 'number' ? key : /^(0|[1-9]\d*)$/.test(key) ? +key : -1;
      if (i >= 0 && Number.isInteger(i)) {
        if (i > o.elems.length + 100000) stop('sparse array');
        const elems = o.elems, old = elems[i], len = elems.length;
        this.record(o, () => { if (i < len) elems[i] = old; else elems.length = len; });
        while (elems.length < i) elems.push(HOLE);
        elems[i] = v;
        return;
      }
      if (key === 'length') {
        if (!Number.isInteger(v) || v < 0 || v > 100000) stop('length');
        const old = o.elems;
        this.record(o, () => o.elems = old);
        const n = old.slice(0, v);
        while (n.length < v) n.push(HOLE);
        o.elems = n;
        return;
      }
    }
    key = this.key(key);
    if (o.kind === 'array' && String(Number(key)) === key) stop('number that is no index');
    const found = this.findProp(o, key, true);
    if (found?.ro) stop('read-only');
    if (found && (found.get || found.set)) {
      if (!found.set) stop('setter missing');
      this.call(found.set, o, [ v ]);
      return;
    }
    const old = o.props.get(key);
    if (!old && o.kind === 'function' && (key === 'name' || key === 'length')) stop('read-only');
    this.define(o, key, old ? { ...old, v } : prop(v));
  }
  define(o, key, p) {
    if (o === this.realm.global && this.realm.holds(key)) stop('global write ' + key);
    if (this.later?.writesProp(o, key)) stop('seen later: ' + key);
    if (this.watched && o === this.realm.global && this.watched.has(key)) throw SHARED;
    const old = o.props.get(key);
    if (!old && this.later?.addsTo(o)) stop('order: ' + key);
    this.record(o, () => { if (old) o.props.set(key, old); else o.props.delete(key); });
    o.props.set(key, p);
    if (o.id < this.language) {
      const l = this.touched.get(o);
      if (this.later?.runtime() && old?.at !== (p.at = this.giving)) {
        if (l?.has(key)) stop('order: ' + key);
        const { list } = this.giving;
        list.push([ o, key ]);
        this.late.set(key, old?.v);
        this.record(null, () => list.pop());
      }
      if (l) l.add(key); else this.touched.set(o, new Set([ key ]));
    }
  }
  setProto(o, p) {
    if (this.later && (this.later.objects.has(o) || this.later.exact.has(o))) stop('prototype seen later');
    if (o.id < this.language) stop('prototype of the language');
    for (let q = p; q; q = q.proto) if (q === o) this.throwError('TypeError', 'Cyclic __proto__ value');
    const old = o.proto;
    this.record(o, () => { o.proto = old; });
    o.proto = p;
  }
  data(o, changes = false) {
    if (this.later?.objects.has(o)) stop('collection seen later');
    if (changes) { const old = o.data; this.record(o, () => { o.data = old; }); o.data = new Map(old); }
    return o.data;
  }
  siteOf(what) {
    const s = this.site ??= { type: 'Made', start: 0 };
    return (s._made ??= {})[what] ??= { type: 'Made', start: s.start };
  }
  keys(o) {
    if (this.later?.lists(o)) stop('changed later');
    if (o.kind === 'array') return [ ...o.elems.keys() ].filter(i => o.elems[i] !== HOLE).map(String).concat(this.named(o));
    return this.named(o);
  }
  named(o) {
    if (this.watched && o === this.realm.global) throw SHARED;
    const out = [], ints = [];
    for (const [ k, p ] of o.props) if (p.e && (k[0] !== '\0' || !isPrivate(k) && !isSymbolName(k))) (/^(0|[1-9]\d*)$/.test(k) ? ints : out).push(k);
    return ints.sort((a, b) => a - b).concat(out);
  }

  copied(o) { return this.keys(o).concat([ ...o.props ].filter(([ k, p ]) => p.e && isSymbolName(k)).map(x => x[0])); }

  toPrim(v, hint) {
    if (!(v instanceof HObj)) return v;
    const own = this.get(v, this.known('toPrimitive'));
    if (own !== undefined && own !== null) {
      const r = this.call(own, v, [ hint ]);
      if (r instanceof HObj) this.throwError('TypeError', 'Cannot convert object to primitive value');
      return r;
    }
    for (const m of hint === 'string' ? [ 'toString', 'valueOf' ] : [ 'valueOf', 'toString' ]) {
      const f = this.get(v, m);
      if (f instanceof HObj && f.kind === 'function') {
        const r = this.call(f, v, []);
        if (!(r instanceof HObj)) return r;
      }
    }
    this.throwError('TypeError', 'Cannot convert object to primitive value');
  }
  toStr(v) { v = this.toPrim(v, 'string'); if (typeof v === 'symbol') stop('symbol to string'); return String(v); }
  toNum(v) { v = this.toPrim(v, 'number'); if (typeof v === 'symbol') stop('symbol to number'); return Number(v); }

  call(f, thisv, args, newTarget = undefined) {
    if (!(f instanceof HObj) || f.kind !== 'function') this.throwError('TypeError', 'value is not a function');
    if (++this.steps > 5000000) stop('too long');
    if (f.native) {
      const impl = this.realm.natives[f.native];
      if (!impl) stop(f.native);
      if (this.later) for (const x of [ thisv, ...args ]) if (x instanceof HObj && x.kind === 'array' && this.later.objects.has(x)) stop('array seen later');
      return impl(this, thisv, args, newTarget);
    }
    const fn = f.fn, node = fn.node;
    if (fn.async || fn.generator) stop('async function or generator');
    if (fn.cls && (fn.kind === 'constructor' || fn.kind === 'derived') && !newTarget) this.throwError('TypeError', `Class constructor ${fn.jsName} cannot be invoked without 'new'`);
    if (this.depth > 400) stop('too deep');
    this.depth++;
    try {
      let env = f.env;
      if (fn.selfBinding) {
        env = new Env(fn.selfBinding.scope, env);
        env.cells.set(fn.selfBinding, new Cell(fn.selfBinding, f));
      }
      env = this.enter(fn.scope, env);
      const frame = { env, thisv: fn.arrow || thisv !== undefined && thisv !== null || fn.strict ? thisv : this.realm.global, args, fn, value: undefined, newTarget };
      if (fn.usesThis && !fn.strict && !fn.arrow && !(frame.thisv instanceof HObj)) stop('sloppy this');
      if (fn.kind === 'derived') { const c = env.cells.get(fn.thisBinding); c.tdz = true; frame.self = c; }
        else if (fn.thisBinding) { const c = env.cells.get(fn.thisBinding); c.value = frame.thisv; c.tdz = false; }
      if (fn['%newtarget']) { const c = env.cells.get(fn['%newtarget']); c.value = newTarget; c.tdz = false; }
      if (fn['%arguments']) { const c = env.cells.get(fn['%arguments']); c.value = this.argumentsOf(frame); c.tdz = false; }
      // a base class's fields come first
      if (fn.kind === 'constructor' && fn.cls._fields) this.call(this.cellOf(fn.cls._fieldsBinding, env).value, thisv, []);
      for (let i = 0; i < node.params.length; i++) {
        const p = node.params[i];
        if (p.type === 'RestElement') this.bind(p.argument, this.array(args.slice(i), p), env, frame, true);
          else this.bind(p, args[i], env, frame, true);
      }
      if (node.body.type !== 'BlockStatement') return this.expr(node.body, env, frame);
      if (fn.inner) {
        const outer = env;
        env = this.enter(fn.inner, env);
        for (const [ b, p ] of fn.copies) env.cells.get(b).value = outer.cells.get(p).value;
      }
      this.hoist(node.body.body, env);
      const r = this.block(node.body.body, env, frame) === RETURN ? frame.value : undefined;
      if (fn.kind !== 'derived' || r instanceof HObj) return r;
      if (frame.self.tdz) this.throwError('ReferenceError', "Must call super constructor in derived class before accessing 'this' or returning from derived constructor");
      return frame.self.value;
    } finally {
      this.depth--;
    }
  }
  argumentsOf(frame) {
    if (!frame.argsObj) {
      frame.argsObj = this.obj('array', this.realm.ObjectPrototype, frame.fn.node);
      frame.argsObj.isArguments = true;
      frame.argsObj.elems = frame.args.slice();
    }
    return frame.argsObj;
  }
  cellOf(b, env) {
    for (let e = env; e; e = e.parent) if (e.scope === b.scope) return e.cells.get(b);
    stop('no variable ' + b.name);
  }
  iterate(v) {
    if (typeof v === 'string') return [ ...v ];
    if (!(v instanceof HObj)) this.throwError('TypeError', 'value is not iterable');
    if (v.kind === 'host' && v.type === 'Set') return [ ...this.data(v).keys() ];
    if (v.kind === 'host' && v.type === 'Map') return [ ...this.data(v) ].map(x => this.array(x, this.siteOf('entry')));
    if (v.kind !== 'array' || v.isArguments) stop('iterator');
    for (const o of [ v, this.realm.ArrayPrototype ]) if (o.props.has(this.known('iterator')) || this.later?.readsProp(o, this.known('iterator'))) stop('iterator');
    if (this.later?.objects.has(v)) stop('array seen later');
    if (v.elems.includes(HOLE) && [ ...this.realm.ArrayPrototype.props.keys() ].some(k => /^\d+$/.test(k))) stop('numbers on the prototype of an array');
    return v.elems.map(x => x === HOLE ? undefined : x);
  }
  place(x, get, env, frame, init) {
    const whole = x.type === 'AssignmentPattern', left = whole ? x.left : x;
    if (init || left.type !== 'MemberExpression') return this.bind(x, get(), env, frame, init);
    const to = this.ref(left, env, frame), v = get();
    to.set(whole && v === undefined ? this.expr(x.right, env, frame) : v);
  }
  bind(p, v, env, frame, init) {
    while (p.type === 'ParenthesizedExpression' || p.type === 'TSAsExpression' || p.type === 'TSNonNullExpression') p = p.expression;
    switch (p.type) {
      case 'Identifier':
        if (p._with || init && !this.cell(p, env)) stop('with');
        if (init) this.setCell(this.cell(p, env), v, true); else this.ref(p, env, frame).set(v);
        return;
      case 'MemberExpression': this.ref(p, env, frame).set(v); return;
      case 'AssignmentPattern':
        if (v === undefined) v = this.expr(p.right, env, frame, p.left.type === 'Identifier' ? p.left.name : null);
        this.bind(p.left, v, env, frame, init);
        return;
      case 'ArrayPattern': {
        const list = this.iterate(v);
        p.elements.forEach((x, i) => {
          if (!x) return;
          if (x.type === 'RestElement') this.place(x.argument, () => this.array(list.slice(i), x), env, frame, init); else this.place(x, () => list[i], env, frame, init);
        });
        return;
      }
      case 'ObjectPattern': {
        if (v === undefined || v === null) this.throwError('TypeError', `Cannot destructure '${v}' as it is ${v}.`);
        const used = new Set();
        for (const x of p.properties) {
          if (x.type === 'RestElement') {
            const o = this.obj('object', this.realm.ObjectPrototype, x);
            if (!(v instanceof HObj)) stop('rest of a primitive');
            for (const k of this.keys(v)) if (!used.has(k)) o.props.set(k, prop(this.get(v, k)));
            this.bind(x.argument, o, env, frame, init);
            continue;
          }
          const k = x.computed ? this.key(this.expr(x.key, env, frame)) : keyOf(x);
          used.add(k);
          this.place(x.value, () => this.get(v, k), env, frame, init);
        }
        return;
      }
    }
    stop(p.type);
  }

  klass(node, env, frame, name) {
    if (node._decorate || node._hidden?.length || node.decorators?.length) stop('decorators');
    const e = this.enter(node._scope, env), set = (b, v) => { const c = e.cells.get(b); c.value = v; c.tdz = false; };
    if (name && !node.id) node._ctor._f.name ||= nameOf(name);
    let sup;
    if (node.superClass) {
      sup = this.expr(node.superClass, e, frame);
      if (sup === null) stop('extends null');
      if (!(sup instanceof HObj) || sup.kind !== 'function' || sup.fn && !sup.fn.constructs) this.throwError('TypeError', 'Class extends value is not a constructor or null');
    }
    const self = this.closure(node._ctor, e), { v: proto } = self.props.get('prototype');
    self.props.set('prototype', { v: proto, e: false, ro: true, fixed: true });
    if (sup) {
      self.proto = sup;
      const p = this.get(sup, 'prototype');
      if (!(p instanceof HObj)) stop('extends without a prototype');
      proto.proto = p;
    }
    set(node._self, self);
    set(node._home, proto);
    const keyFor = x => {
      const k = this.key(this.expr(x.key, e, frame));
      if (x.static && k === 'prototype') this.throwError('TypeError', "Classes may not have a static property named 'prototype'");
      return k;
    };
    for (const x of node.body.body) {
      if (x._keyBinding) { set(x._keyBinding, keyFor(x)); continue; }
      if (!node._methods.includes(x)) continue;
      const accessor = x.kind === 'get' || x.kind === 'set', named = k => accessor ? `${x.kind} ${nameOf(k)}` : nameOf(k);
      if (x._holder) {
        x.value._f.name = named('#' + x.key.name);
        set(x._holder, this.closure(x.value, e));
        continue;
      }
      const k = x.computed ? keyFor(x) : keyOf(x);
      x.value._f.name ||= named(x._priv ? '#' + x.key.name : k);
      this.method(x.static ? self : proto, k, x.kind, this.closure(x.value, e));
    }
    if (node._inner) set(node._inner, self);
    if (node._fields) set(node._fieldsBinding, this.closure(node._fields, e));
    if (node._static) this.call(this.closure(node._static, e), self, []);
    return self;
  }
  privately(o, { key, brand, self }, env) {
    const p = o.props.get(key);
    return p && (!brand || o.props.get(brand)?.v === this.cellOf(self, env).value) ? p : null;
  }
  method(o, k, kind, f) {
    if (kind !== 'get' && kind !== 'set') { this.define(o, k, prop(f, false)); return; }
    const old = o.props.get(k);
    this.define(o, k, { get: old?.get, set: old?.set, [kind]: f, e: false });
  }
  args(list, env, frame) {
    const out = [];
    for (const x of list) if (x.type === 'SpreadElement') out.push(...this.iterate(this.expr(x.argument, env, frame))); else out.push(this.expr(x, env, frame));
    return out;
  }
  superCall(node, env, frame) {
    const { _cls: cls, _class, _this, _b: nt } = node.callee;
    const parent = this.cellOf(_class, env).value.proto;
    // hands on all arguments without iterating them
    const args = node._whole ? this.expr(node.arguments[0].argument, env, frame).elems.slice() : this.args(node.arguments, env, frame);
    const self = this.construct(parent, args, nt ? this.cellOf(nt, env).value : frame.newTarget), c = this.cellOf(_this, env);
    if (!c.tdz) this.throwError('ReferenceError', 'Super constructor may only be called once');
    c.value = self;
    c.tdz = false;
    if (cls._fieldsBinding) this.call(this.cellOf(cls._fieldsBinding, env).value, self, []);
    return self;
  }
  construct(f, args, newTarget = f) {
    if (!(f instanceof HObj) || f.kind !== 'function' || (f.fn && f.fn.arrow)) this.throwError('TypeError', 'value is not a constructor');
    if (f.native && NO_CONSTRUCTOR.test(f.native)) this.throwError('TypeError', 'value is not a constructor');
    if (f.native) { if (newTarget !== f) stop('subclass of ' + f.native); return this.call(f, undefined, args, f); }
    if (!f.fn.constructs) this.throwError('TypeError', 'value is not a constructor');
    if (f.fn.kind === 'derived') return this.call(f, undefined, args, newTarget);
    const proto = this.get(newTarget, 'prototype');
    const o = this.obj('object', proto instanceof HObj ? proto : this.realm.ObjectPrototype, newTarget.fn.node);
    o.made = true;
    const r = this.call(f, o, args, newTarget);
    return r instanceof HObj ? r : o;
  }

  enter(scope, parent) {
    const env = new Env(scope, parent);
    for (const b of scope.bindings) {
      const c = new Cell(b, undefined);
      if (b.kind === 'let' || b.kind === 'const' || b.kind === 'class' || b.early) c.tdz = true;
      env.cells.set(b, c);
    }
    return env;
  }
  declare(program, root, name) {
    const env = this.enter(root.scope, null);
    this.stmt(program.body[0], env, { env, thisv: undefined, args: [], fn: root, value: undefined });
    return env.cells.get(root.scope.names.get(name)).value;
  }
  hoist(body, env) {
    for (const x of body) if (x.type === 'FunctionDeclaration') {
      const c = this.cell(x.id, env, x.id.name);
      if (!c) continue; // of the global object
      this.record(c, (old => () => { c.value = old; })(c.value));
      c.value = this.closure(x, env);
      c.tdz = false;
    }
  }
  cell(node, env, name = node.name) {
    const b = node._b ?? null;
    if (b) for (let e = env; e; e = e.parent) if (e.scope === b.scope) return e.cells.get(b);
    if (!b) for (let e = env; e; e = e.parent) {
      const found = e.scope.names.get(name);
      if (found) return e.cells.get(found);
    }
    return null;
  }

  loopHit(r, frame, labels) {
    if (r === BREAK) {
      if (frame.label === undefined || labels.includes(frame.label)) { frame.label = undefined; return 0; }
      return r;
    }
    if (r === CONTINUE) {
      if (frame.label === undefined || labels.includes(frame.label)) { frame.label = undefined; return -1; }
      return r;
    }
    return r === RETURN ? r : -1;
  }

  block(body, env, frame) {
    for (const x of body) {
      const r = this.stmt(x, env, frame);
      if (r) return r;
    }
    return 0;
  }

  stmt(node, env, frame, labels = []) {
    if (++this.steps > 5000000) stop('too long');
    switch (node.type) {
      case 'ExpressionStatement': this.expr(node.expression, env, frame); return 0;
      case 'EmptyStatement': case 'TSTypeAliasDeclaration': case 'TSInterfaceDeclaration': case 'TSDeclareFunction': return 0;
      case 'FunctionDeclaration': if (node._global) stop('global write'); if (node._outer) this.setCell(this.cellOf(node._outer, env), this.cell(node.id, env).value); return 0;
      case 'ClassDeclaration': this.setCell(this.cell(node.id, env), this.klass(node, env, frame, null), true); return 0;
      case 'FieldInit': {
        const x = node.field, k = x.computed ? this.cellOf(x._keyBinding, env).value : keyOf(x);
        if (x._priv && frame.thisv.props.has(k)) this.throwError('TypeError', 'Cannot initialize private element twice on the same object');
        this.define(frame.thisv, k, prop(node.value ? this.expr(node.value, env, frame, x._priv ? '#' + x.key.name : k) : undefined, !x._priv));
        return 0;
      }
      case 'PrivateMethods':
        for (const x of node.cls._methods) if (x._holder && frame.thisv.props.has(x._priv.key)) this.throwError('TypeError', 'Cannot initialize private element twice on the same object');
        for (const x of node.cls._methods) if (x._holder) this.method(frame.thisv, x._priv.key, x.kind, this.cellOf(x._holder, env).value);
        return 0;
      case 'VariableDeclaration':
        for (const d of node.declarations) {
          if (node.declare) continue;
          if (d.id._with || d.id.type === 'Identifier' && !this.cell(d.id, env)) stop('with');
          if (d.id.type !== 'Identifier') { this.bind(d.id, this.expr(d.init, env, frame), env, frame, true); continue; }
          if (!d.init) {
            if (node.kind !== 'var') { const c = this.cell(d.id, env); this.setCell(c, undefined, true); }
            continue;
          }
          this.setCell(this.cell(d.id, env), this.expr(d.init, env, frame, d.id.name), true);
        }
        return 0;
      case 'BlockStatement': {
        const e = node._scope.bindings.length ? this.enter(node._scope, env) : env;
        this.hoist(node.body, e);
        return this.block(node.body, e, frame);
      }
      case 'IfStatement':
        if (this.truthy(this.expr(node.test, env, frame))) return this.stmt(node.consequent, env, frame);
        return node.alternate ? this.stmt(node.alternate, env, frame) : 0;
      case 'ReturnStatement':
        frame.value = node.argument ? this.expr(node.argument, env, frame) : undefined;
        return RETURN;
      case 'ThrowStatement': throw new Thrown(this.expr(node.argument, env, frame));
      case 'BreakStatement': frame.label = node.label?.name; return BREAK;
      case 'ContinueStatement': frame.label = node.label?.name; return CONTINUE;
      case 'LabeledStatement': {
        const r = this.stmt(node.body, env, frame, [ ...labels, node.label.name ]);
        if (r === BREAK && frame.label === node.label.name) { frame.label = undefined; return 0; }
        return r;
      }
      case 'WhileStatement':
        while (this.truthy(this.expr(node.test, env, frame))) {
          const r = this.loopHit(this.stmt(node.body, env, frame), frame, labels);
          if (r >= 0) return r;
        }
        return 0;
      case 'DoWhileStatement':
        do {
          const r = this.loopHit(this.stmt(node.body, env, frame), frame, labels);
          if (r >= 0) return r;
        } while (this.truthy(this.expr(node.test, env, frame)));
        return 0;
      case 'ForStatement': {
        let e = node._scope.bindings.length ? this.enter(node._scope, env) : env;
        if (node.init) {
          if (node.init.type === 'VariableDeclaration') this.stmt(node.init, e, frame);
            else this.expr(node.init, e, frame);
        }
        const next = () => {
          const n = this.enter(node._scope, env);
          for (const [ b, c ] of e.cells) { n.cells.get(b).value = c.value; n.cells.get(b).tdz = c.tdz; }
          e = n;
        };
        if (node.init && node._scope.bindings.length && makesFunctions(node.init)) next();
        while (!node.test || this.truthy(this.expr(node.test, e, frame))) {
          const r = this.loopHit(this.stmt(node.body, e, frame), frame, labels);
          if (r >= 0) return r;
          if (node._scope.bindings.length) next();
          if (node.update) this.expr(node.update, e, frame);
        }
        return 0;
      }
      case 'ForInStatement': {
        const left = node.left.type === 'VariableDeclaration' ? node.left.declarations[0].id : node.left;
        const o = this.expr(node.right, env, frame);
        if (o === undefined || o === null) return 0;
        if (!(o instanceof HObj)) stop('for in primitive');
        const seen = new Set(), keys = [];
        for (let p = o; p; p = p.proto) {
          for (const k of this.keys(p)) if (!seen.has(k)) keys.push([ p, k ]);
          for (const [ , k ] of keys) seen.add(k);
          for (const k of p.props.keys()) seen.add(k);
        }
        for (const [ p, k ] of keys) {
          if (p.kind !== 'array' && !p.props.has(k)) continue;
          const e = node._scope.bindings.length ? this.enter(node._scope, env) : env;
          this.bind(left, k, e, frame, node.left.type === 'VariableDeclaration');
          const r = this.loopHit(this.stmt(node.body, e, frame), frame, labels);
          if (r >= 0) return r;
        }
        return 0;
      }
      case 'ForOfStatement': {
        if (node.await) stop('for await');
        const declares = node.left.type === 'VariableDeclaration', left = declares ? node.left.declarations[0].id : node.left;
        const list = this.expr(node.right, env, frame), live = list instanceof HObj && list.kind === 'array' ? list : null, copy = this.iterate(list);
        const going = list instanceof HObj && list.kind === 'host' ? list.data : null;
        for (let i = 0; i < (live ? live.elems.length : copy.length); i++) {
          if (going && list.data !== going) stop('collection changed while it is gone through');
          const e = node._scope.bindings.length ? this.enter(node._scope, env) : env, v = live ? live.elems[i] : copy[i];
          this.bind(left, v === HOLE ? undefined : v, e, frame, declares);
          const r = this.loopHit(this.stmt(node.body, e, frame), frame, labels);
          if (r >= 0) return r;
        }
        if (going && list.data !== going) stop('collection changed while it is gone through');
        return 0;
      }
      case 'SwitchStatement': {
        const v = this.expr(node.discriminant, env, frame);
        const e = node._scope.bindings.length ? this.enter(node._scope, env) : env;
        for (const c of node.cases) this.hoist(c.consequent, e);
        let at = node.cases.findIndex(c => c.test && this.expr(c.test, e, frame) === v);
        if (at === -1) at = node.cases.findIndex(c => !c.test);
        if (at === -1) return 0;
        for (; at < node.cases.length; at++) {
          const r = this.block(node.cases[at].consequent, e, frame);
          if (r === BREAK && frame.label === undefined) return 0;
          if (r) return r;
        }
        return 0;
      }
      case 'TryStatement': {
        let r = 0, thrown = null;
        try {
          r = this.stmt(node.block, env, frame);
        } catch (e) {
          if (!(e instanceof Thrown)) throw e;
          thrown = e;
        }
        if (thrown && node.handler) {
          const s = this.enter(node.handler._scope, env), { value } = thrown;
          thrown = null;
          try {
            if (node.handler.param) this.bind(node.handler.param, value, s, frame, true);
            r = this.stmt(node.handler.body, s, frame);
          } catch (e) {
            if (!(e instanceof Thrown)) throw e;
            thrown = e;
          }
        }
        if (node.finalizer) {
          const { value, label } = frame, last = this.stmt(node.finalizer, env, frame);
          if (last) return last;
          frame.value = value;
          frame.label = label;
        }
        if (thrown) throw thrown;
        return r;
      }
    }
    stop(node.type);
  }

  setCell(c, v, init = false) {
    if (this.later?.writesCell(c) && !(init && !c.later && c.binding.writes <= 1 && !c.binding.early)) stop('used later: ' + c.binding.name);
    if (c.tdz && !init) stop('tdz');
    const old = c.value, tdz = c.tdz;
    if (c.id < this.firstNew) this.undo.push(() => { c.value = old; c.tdz = tdz; });
    c.value = v;
    c.tdz = false;
  }

  truthy(v) { return v instanceof HObj ? true : !!v; }

  global(name) {
    const g = this.realm.globals;
    if (g.has(name)) return g.get(name);
    if (this.later?.readsProp(this.realm.global, name)) stop('changed later: ' + name);
    if (this.root.properties.has(name)) stop('global ' + name);
    const p = this.realm.global.props.get(name);
    if (p) return p.get ? this.call(p.get, this.realm.global, []) : p.v;
    if (this.realm.lacks(name)) stop('global ' + name);
    return HOLE;
  }

  expr(node, env, frame, name = null) {
    if (++this.steps > 5000000) stop('too long');
    switch (node.type) {
      case 'Literal':
        if (node.regex && this.root.matches) stop('last match');
        if (node.regex) return this.realm.regexp(this, node.regex.pattern, node.regex.flags, node);
        if (node.bigint != null) stop('bigint');
        return node.value;
      case 'TemplateLiteral': {
        let s = node.quasis[0].value.cooked;
        for (let i = 0; i < node.expressions.length; i++) s += this.toStr(this.expr(node.expressions[i], env, frame)) + node.quasis[i + 1].value.cooked;
        return s;
      }
      case 'Identifier': {
        if (node._with) stop('with');
        if (node._arguments) return this.argumentsOf(frame);
        if (node._b) {
          const c = this.cell(node, env);
          if (!c || c.tdz) stop('tdz ' + node.name);
          if (this.later?.readsCell(c)) stop('set later: ' + node.name);
          return c.value;
        }
        const v = this.global(node.name);
        if (v === HOLE) this.throwError('ReferenceError', `${node.name} is not defined`);
        return v;
      }
      case 'ThisExpression': return this.thisOf(node, env, frame);
      case 'ClassExpression': return this.klass(node, env, frame, name);
      case 'MetaProperty':
        if (node.meta.name !== 'new') stop('import.meta');
        return node._b ? this.cell(node, env).value : frame.newTarget;
      case 'ChainExpression':
        try { return this.expr(node.expression, env, frame); } catch (e) { if (e !== MISSING) throw e; return undefined; }
      case 'FunctionExpression': case 'ArrowFunctionExpression':
        if (name && !node.id) node._f.name ||= nameOf(name);
        return this.closure(node, env);
      case 'ArrayExpression': {
        const out = [];
        for (const x of node.elements) if (!x) out.push(HOLE); else if (x.type === 'SpreadElement') out.push(...this.iterate(this.expr(x.argument, env, frame))); else out.push(this.expr(x, env, frame));
        const o = this.array(out, node);
        o.holed = node.elements.includes(null);
        return o;
      }
      case 'ObjectExpression': {
        const o = this.obj('object', this.realm.ObjectPrototype, node);
        if (node._home.captured) stop('home');
        for (const p of node.properties) {
          if (p.type === 'SpreadElement') {
            const v = this.expr(p.argument, env, frame);
            if (v === undefined || v === null || typeof v === 'number' || typeof v === 'boolean') continue;
            if (!(v instanceof HObj) || v.kind !== 'object') stop('spread');
            for (const k of this.copied(v)) o.props.set(k, prop(this.get(v, k)));
            continue;
          }
          if (p.type !== 'Property') stop(p.type);
          const key = p.computed ? this.key(this.expr(p.key, env, frame)) : p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
          if (key === '__proto__' && (p.computed || p.shorthand || p.method || p.kind !== 'init')) stop('__proto__');
          if (key === '__proto__') {
            const v = this.expr(p.value, env, frame);
            if (v === null || v instanceof HObj) this.setProto(o, v);
            continue;
          }
          const v = this.expr(p.value, env, frame, p.kind === 'get' || p.kind === 'set' ? `${p.kind} ${nameOf(key)}` : nameOf(key));
          if (p.kind === 'get' || p.kind === 'set') {
            const old = o.props.get(key);
            o.props.set(key, { get: old?.get, set: old?.set, [p.kind]: v, e: true });
          } else o.props.set(key, prop(v));
        }
        return o;
      }
      case 'MemberExpression':
        return this.ref(node, env, frame).get();
      case 'SequenceExpression': {
        let v;
        for (const x of node.expressions) v = this.expr(x, env, frame);
        return v;
      }
      case 'ConditionalExpression':
        return this.expr(this.truthy(this.expr(node.test, env, frame)) ? node.consequent : node.alternate, env, frame);
      case 'LogicalExpression': {
        const l = this.expr(node.left, env, frame);
        if (node.operator === '&&' ? !this.truthy(l) : node.operator === '||' ? this.truthy(l) : l !== null && l !== undefined) return l;
        return this.expr(node.right, env, frame);
      }
      case 'TSAsExpression': case 'TSTypeAssertion': case 'TSNonNullExpression': case 'TSSatisfiesExpression': case 'TSInstantiationExpression': case 'ParenthesizedExpression':
        return this.expr(node.expression, env, frame, name);
      case 'UnaryExpression': {
        const op = node.operator, arg = node.argument;
        if (op === 'typeof') {
          const g = arg.type === 'Identifier' && !arg._b && !arg._arguments && !arg._with ? this.global(arg.name) : null;
          if (g === HOLE) return 'undefined';
          const v = g ?? this.expr(arg, env, frame);
          return v instanceof HObj ? v.kind === 'function' ? 'function' : 'object' : typeof v;
        }
        if (op === 'delete') {
          if (arg.type !== 'MemberExpression' || arg.property.type === 'PrivateIdentifier' || arg.object.type === 'Super') stop('delete');
          const o = this.expr(arg.object, env, frame);
          const key = this.key(arg.computed ? this.expr(arg.property, env, frame) : arg.property.name);
          if (!(o instanceof HObj) || o.kind !== 'object') stop('delete');
          if (this.later?.writesProp(o, key)) stop('seen later: ' + key);
          if (o.id < this.language || o.props.get(key)?.fixed) stop('delete');
          const old = o.props;
          this.record(o, () => o.props = old);
          o.props = new Map(old);
          o.props.delete(key);
          o.deleted = true;
          return true;
        }
        const v = this.expr(arg, env, frame);
        switch (op) {
          case '!': return !this.truthy(v);
          case '-': return -this.toNum(v);
          case '+': return this.toNum(v);
          case '~': return ~this.toNum(v);
          case 'void': return undefined;
        }
        stop(op);
      }
      case 'BinaryExpression': {
        if (node.left.type === 'PrivateIdentifier') { const r = this.expr(node.right, env, frame); if (!(r instanceof HObj)) this.throwError('TypeError', 'in'); return this.privately(r, node.left._priv, env) !== null; }
        const l = this.expr(node.left, env, frame), r = this.expr(node.right, env, frame);
        return this.binary(node.operator, l, r);
      }
      case 'UpdateExpression': {
        const d = node.operator === '++' ? 1 : -1;
        const ref = this.ref(node.argument, env, frame);
        const old = this.toNum(ref.get());
        ref.set(old + d);
        return node.prefix ? old + d : old;
      }
      case 'AssignmentExpression': {
        const ref = node.left.type === 'ArrayPattern' || node.left.type === 'ObjectPattern' ? null : this.ref(node.left, env, frame);
        const op = node.operator.slice(0, -1), name = node.left.type === 'Identifier' && node.left.start === node.start ? node.left.name : null;
        if (op === '') {
          if (!ref) { const v = this.expr(node.right, env, frame); this.bind(node.left, v, env, frame, false); return v; }
          const v = this.expr(node.right, env, frame, name);
          ref.set(v);
          return v;
        }
        const old = ref.get();
        if (op === '&&' || op === '||' || op === '??') {
          if (op === '&&' ? !this.truthy(old) : op === '||' ? this.truthy(old) : old !== null && old !== undefined) return old;
          const v = this.expr(node.right, env, frame, name);
          ref.set(v);
          return v;
        }
        const v = this.binary(op, old, this.expr(node.right, env, frame));
        ref.set(v);
        return v;
      }
      case 'CallExpression': {
        const c = node.callee;
        let f, thisv;
        if (c.type === 'Super') return this.superCall(node, env, frame);
        if (c.type === 'ChainExpression') stop('call of a chain');
        if (c.type === 'MemberExpression') {
          const r = this.ref(c, env, frame);
          thisv = r.thisv;
          f = r.get();
        } else f = this.expr(c, env, frame);
        if (node.optional && (f === undefined || f === null)) throw MISSING;
        const args = this.args(node.arguments, env, frame);
        this.site = node;
        return this.call(f, thisv, args);
      }
      case 'NewExpression': {
        const f = this.expr(node.callee, env, frame);
        const args = this.args(node.arguments, env, frame);
        this.site = node;
        return this.construct(f, args);
      }
    }
    stop(node.type);
  }
  elemKey(v) { return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : this.key(v); }

  thisOf(node, env, frame) {
    if (!node._b) return frame.thisv;
    const c = this.cell(node, env);
    if (c.tdz) this.throwError('ReferenceError', "Must call super constructor in derived class before accessing 'this' or returning from derived constructor");
    return c.value;
  }
  ref(node, env, frame) {
    while (node.type === 'ParenthesizedExpression' || node.type === 'TSAsExpression' || node.type === 'TSNonNullExpression') node = node.expression;
    if (node.type === 'Identifier') {
      if (!node._b || node._with) stop('global write ' + node.name);
      const c = this.cell(node, env);
      if (node._b.kind === 'const' || node._b.kind === 'self') stop('const write');
      return { get: () => { if (!c || c.tdz) stop('tdz ' + node.name); if (this.later?.readsCell(c)) stop('set later: ' + node.name); return c.value; }, set: v => this.setCell(c, v) };
    }
    if (node.type !== 'MemberExpression') stop(node.type);
    if (node.object.type === 'Super') {
      const home = this.cellOf(node._home, env).value, thisv = this.thisOf(node.object, env, frame);
      const key = node.computed ? this.key(this.expr(node.property, env, frame)) : node.property.name;
      return { thisv, get: () => {
        const p = home.proto && this.findProp(home.proto, key);
        return !p ? undefined : p.get || p.set ? p.get ? this.call(p.get, thisv, []) : undefined : p.v;
      }, set: () => stop('super write') };
    }
    const o = this.expr(node.object, env, frame);
    if (node.optional && (o === undefined || o === null)) throw MISSING;
    if (node._priv) {
      const { key } = node._priv, own = () => {
        const p = o instanceof HObj ? this.privately(o, node._priv, env) : null;
        if (!p) this.throwError('TypeError', `Cannot read private member #${node.property.name} from an object whose class did not declare it`);
        return p;
      };
      return { thisv: o, get: () => { const p = own(); if (p.set && !p.get) this.throwError('TypeError', 'no getter'); return p.get ? this.call(p.get, o, []) : this.get(o, key); }, set: v => {
        const p = own();
        if (p.get && !p.set || node._priv.method && !p.set) this.throwError('TypeError', 'not writable');
        if (p.set) this.call(p.set, o, [ v ]); else this.define(o, key, prop(v, false));
      } };
    }
    if (node.property.type === 'PrivateIdentifier') stop('private');
    if (!node.computed) return { thisv: o, get: () => this.get(o, node.property.name), set: v => this.set(o, node.property.name, v) };
    const k = this.expr(node.property, env, frame);
    let at;
    const key = () => at ??= this.elemKey(k);
    return { thisv: o, get: () => this.get(o, key()), set: v => this.set(o, key(), v) };
  }

  binary(op, l, r) {
    switch (op) {
      case '===': return l === r;
      case '!==': return l !== r;
      case '==': case '!=': {
        let eq;
        if (l instanceof HObj && r instanceof HObj) eq = l === r;
          else if (l instanceof HObj) eq = r === null || r === undefined ? false : this.toPrim(l, 'default') == r;
          else if (r instanceof HObj) eq = l === null || l === undefined ? false : this.toPrim(r, 'default') == l;
          else eq = l == r;
        return op === '==' ? eq : !eq;
      }
      case 'instanceof': {
        const own = r instanceof HObj && this.get(r, this.known('hasInstance'));
        if (own) return this.truthy(this.call(own, r, [ l ]));
        if (!(r instanceof HObj) || r.kind !== 'function') this.throwError('TypeError', "Right-hand side of 'instanceof' is not callable");
        if (!(l instanceof HObj)) return false;
        const proto = this.get(r, 'prototype');
        for (let p = l.proto; p; p = p.proto) if (p === proto) return true;
        return false;
      }
      case 'in': {
        if (!(r instanceof HObj)) this.throwError('TypeError', "Cannot use 'in' operator");
        const k = this.key(l);
        if (r.kind === 'array') stop('in array');
        if (r.kind === 'function' && (k === 'name' || k === 'length')) return true;
        return this.findProp(r, k) !== null;
      }
    }
    l = this.toPrim(l, 'default');
    r = this.toPrim(r, 'default');
    if (typeof l === 'symbol' || typeof r === 'symbol') stop('symbol ' + op);
    if (op === '+' && (typeof l === 'string' && l.length > 1e6 || typeof r === 'string' && r.length > 1e6)) stop('long text');
    return fold(op, l, r);
  }

  // nested deeper than later passes can recurse
  deep(from) {
    if (this.allocated.length - from < 800) return false;
    const inner = o => {
      const out = [];
      for (const v of o.elems ?? []) if (v instanceof HObj) out.push(v);
      for (const p of o.props.values()) for (const v of [ p.v, p.get, p.set ]) if (v instanceof HObj) out.push(v);
      return out;
    };
    const depth = new Map();
    for (let i = from; i < this.allocated.length; i++) {
      const work = [ [ this.allocated[i], null, 0 ] ];
      while (work.length) {
        const top = work.at(-1), o = top[0];
        if (!top[1]) {
          if (depth.has(o)) { work.pop(); continue; }
          depth.set(o, 1);
          top[1] = inner(o);
        }
        const x = top[1][top[2]++];
        if (x) { if (!depth.has(x)) work.push([ x, null, 0 ]); continue; }
        const d = 1 + top[1].reduce((r, x) => Math.max(r, depth.get(x)), 0);
        if (d > 800) return true;
        depth.set(o, d);
        work.pop();
      }
    }
    return false;
  }
  // returns the statements left
  run(program) {
    const root = this.root;
    this.rootEnv = this.enter(root.scope, null);
    if (root.thisBinding) { const c = this.rootEnv.cells.get(root.thisBinding); c.value = root.module ? undefined : this.realm.global; c.tdz = false; }
    if (!root.module) for (const [ b, c ] of this.rootEnv.cells) if (b.kind === 'var' && root.scope.names.get(b.name) === b && this.realm.globals.has(b.name)) c.value = this.realm.globals.get(b.name);
    this.hoist(program.body, this.rootEnv);
    const frame = { env: this.rootEnv, thisv: root.module ? undefined : this.realm.global, args: [], fn: root, value: undefined };
    const left = [];
    for (const x of program._units ?? []) if (x.runtime) this.runtime.add(x.id);
    // a loop can make far more than is worth writing down
    const sizeOf = (from = 0) => { let n = 0; for (let i = from; i < this.allocated.length; i++) { const o = this.allocated[i]; n += 2 + o.props.size + (o.elems?.length ?? 0); } return n; };
    let size = 0;
    for (let i = 0; i < program.body.length; i++) {
      this.firstNew = nextId;
      this.undo.length = 0;
      this.steps = 0;
      const mark = this.allocated.length;
      this.giving = left.at(-1)?.type === 'Given' ? left.at(-1) : { type: 'Given', list: [] };
      try {
        this.stmt(program.body[i], this.rootEnv, frame);
        if (this.deep(mark)) stop('nested too deep');
        const now = this.steps > 4096 ? sizeOf() : size + sizeOf(mark);
        if (now - size > 16384 + (program.body[i].end - program.body[i].start)) stop('makes too much');
        size = now;
        if (this.giving.list.length && this.giving !== left.at(-1)) left.push(this.giving);
      } catch (e) {
        if (!(e instanceof Stop) && !(e instanceof Thrown) && !(e instanceof RangeError)) throw e;
        while (this.undo.length) this.undo.pop()();
        this.allocated.length = mark;
        const x = program.body[i];
        left.push(x);
        (this.later ??= new Later(this)).add(x, this.rootEnv, this.runtime.has(x._unit) ? RUNTIME : PROGRAM);
      }
    }
    return left;
  }
}
