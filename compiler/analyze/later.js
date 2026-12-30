// what statements left for runtime may read and change, later ones can only be evaluated when they don't meet that
import { HObj } from './interp.js';
import { isFunc, patternIds } from '../syntax/scope.js';
import { children } from '../syntax/walk.js';
import { MUTATING } from '../library/names.js';

const ELEMENT = '[]';
const DESCRIBES = [ 'value', 'get', 'set', 'writable', 'enumerable', 'configurable' ];
const MATCHES = new Set([ 'match', 'matchAll', 'replace', 'replaceAll', 'search', 'split' ]);
const REDEFINES = new Set([ 'assign', 'defineProperty', 'defineProperties', 'setPrototypeOf', 'freeze', 'seal', 'preventExtensions', '__defineGetter__', '__defineSetter__' ]);
const ITSELF = new Set([ 'globalThis', 'global', 'self', 'window', 'frames', 'parent', 'top' ]);
// the runtime scans language objects before the program changes them
export const RUNTIME = 1, PROGRAM = 2;
const isIndex = k => typeof k === 'number' || String(Number(k)) === k;
const numeric = (node, seen = new Set()) => {
  switch (node?.type) {
    case 'Literal': return typeof node.value === 'number';
    case 'UpdateExpression': return true;
    case 'UnaryExpression': return node.operator === '-' || node.operator === '+' || node.operator === '~';
    case 'BinaryExpression': return /^([-*\/%|&^]|\*\*|<<|>>>?)$/.test(node.operator) || node.operator === '+' && numeric(node.left, seen) && numeric(node.right, seen);
    case 'AssignmentExpression': return /^([-*\/%|&^]|\*\*|<<|>>>?)=$/.test(node.operator) || numeric(node.right, seen) && (node.operator === '=' || numeric(node.left, seen));
    case 'ConditionalExpression': return numeric(node.consequent, seen) && numeric(node.alternate, seen);
    case 'LogicalExpression': return numeric(node.left, seen) && numeric(node.right, seen);
    case 'SequenceExpression': return numeric(node.expressions.at(-1), seen);
    case 'ParenthesizedExpression': return numeric(node.expression, seen);
    case 'Identifier': {
      const b = node._b;
      if (!b || b.kind !== 'let' && b.kind !== 'var' && b.kind !== 'const' || b.name[0] === '%') return false;
      if (seen.has(b)) return true;
      seen.add(b);
      return !!b.sets && b.sets.every(x => numeric(x, seen));
    }
  }
  return false;
};

const OVERALL = /^(Object\.(keys|values|entries|assign|getOwnPropertyNames|getOwnPropertyDescriptors?|getOwnPropertySymbols|isFrozen|isSealed|defineProperties)|Reflect\.(ownKeys|getOwnPropertyDescriptor)|JSON\.stringify|console\.\w+|structuredClone)$/;
export class Later {
  constructor(it) {
    this.it = it;
    this.objects = new Set();
    this.reads = new Set([ ELEMENT, 'length', 'toString', 'valueOf', 'toJSON', 'then', 'constructor', ...[ 'iterator', 'toPrimitive', 'toStringTag', 'species' ].map(x => it.known(x)) ]);
    this.whole = new Set(); // all of which is read
    this.writes = new Set();
    this.readsAny = this.listsAny = 0; // RUNTIME | PROGRAM
    this.writesAny = false;
    this.adds = new Map(); // names given to known objects, which can be new ones
    this.added = new Set(); // and to any others
    this.globalHeld = false; // something has the global object as a value
    this.sloppy = true; // this can be the global object
    this.language = new Set(); // names given to the language's own objects
    this.changes = new Set(); // the objects, undefined for any
    this.globals = new Set(); // and to the global object
    this.scanned = new Set(); // functions, by node and environment
    this.bodies = []; // still to look at
    this.after = []; // depends on which variables those change
    this.single = []; // properties set through variables nothing changes
    this.exact = new Map(); // properties written on objects nothing else uses
  }

  add(node, env, by) {
    this.by = by;
    this.scan(node, env);
    for (;;) {
      if (this.bodies.length) this.body(...this.bodies.pop());
        else if (this.after.length) this.after.pop()();
        else if (!this.changed() && !this.given()) break;
    }
    for (const { node, o } of this.single) {
      const k = this.exact.get(o);
      if (k) k.add(node.property.name); else this.exact.set(o, new Set([ node.property.name ]));
    }
  }
  changed() {
    const list = this.single.filter(x => x.c.later);
    this.single = this.single.filter(x => !x.c.later);
    for (const { node, env } of list) this.set(node, env, false);
    return list.length > 0;
  }
  given() {
    const n = this.objects.size;
    for (const [ o, keys ] of this.it.touched) for (const k of keys) if (this.readsAny || this.listsAny || this.reads.has(isIndex(k) ? ELEMENT : k)) {
      const p = o.props.get(k);
      if (p) for (const v of [ p.v, p.get, p.set ]) if (v instanceof HObj) this.reach(v);
    }
    return this.objects.size > n;
  }

  // variables
  cellRead(c) {
    c.seen = true;
    if (c.value === this.it.realm.global) this.globalHeld = true;
    if (c.value instanceof HObj) this.reach(c.value);
  }
  cellWritten(c) { c.later = true; this.cellRead(c); }
  reach(o) {
    const work = [ o ];
    while (work.length) {
      const o = work.pop();
      if (o === this.it.realm.global) this.globalHeld = true;
      if (o.native) this.native(o.native.slice(o.native.lastIndexOf('.') + 1), o.native.startsWith('Reflect.'));
      this.holds(o);
      if (this.objects.has(o) || o.id < this.it.language) continue;
      this.objects.add(o);
      if (o.proto?.id >= this.it.language) work.push(o.proto);
      if (o.data) for (const e of o.data) for (const v of e) if (v instanceof HObj) work.push(v);
      if (o.elems) for (const v of o.elems) if (v instanceof HObj) work.push(v);
      for (const p of o.props.values()) for (const v of [ p.v, p.get, p.set ]) if (v instanceof HObj) work.push(v);
      if (o.fn) this.bodies.push([ o.fn.node, o.env ]);
    }
  }
  native(name, reflect = false) {
    if (MUTATING.has(name)) { this.writes.add(ELEMENT); this.writes.add('length'); }
    if (REDEFINES.has(name) || reflect && /^(set|deleteProperty)$/.test(name)) { this.writesAny = true; for (const x of DESCRIBES) this.reads.add(x); }
    if (reflect && /^(get|set|has)/.test(name)) this.readsAny |= this.by;
    if (reflect && name === 'ownKeys') this.listsAny |= this.by;
    if (/^(getPrototypeOf|__proto__)$/.test(name) && this.by === PROGRAM) this.changes.add(undefined);
    if (name === 'concat') this.reads.add(this.it.known('isConcatSpreadable'));
    if (MATCHES.has(name)) for (const x of [ 'flags', 'exec', 'source', 'lastIndex', ...[ 'match', name.replace('All', '') ].map(x => this.it.known(x)) ]) this.reads.add(x);
  }
  body(node, env) {
    if (this.scanned.has(node)) {
      // another closure of the function only differs in what it captured
      for (let e = env; e && !e.reached; e = e.parent) if (e.parent) { e.reached = true; for (const [ b, c ] of e.cells) if (b.writes) this.cellWritten(c); else this.cellRead(c); }
      return;
    }
    this.scanned.add(node);
    const { sloppy } = this;
    this.sloppy = !node._f?.strict;
    children(node, x => this.scan(x, env));
    this.sloppy = sloppy;
  }

  cell(node, env) {
    const b = node._b;
    if (b) for (let e = env; e; e = e.parent) if (e.scope === b.scope) return e.cells.get(b) ?? null;
    return null;
  }
  target(node, env, both = false) {
    this.apart(node);
    if (node.type === 'MemberExpression' && node.property.type !== 'PrivateIdentifier') {
      const o = this.value(node.object, env), k = !node.computed ? node.property.name : node.property.type === 'Literal' ? String(node.property.value) : null;
      if (k === '__proto__') this.writesAny = true;
      if (k !== null) if (!(o instanceof HObj)) this.added.add(k); else if (this.adds.has(o)) this.adds.get(o).add(k); else this.adds.set(o, new Set([ k ]));
    }
    if (node.type === 'MemberExpression') {
      const c = !both && !node.computed && node.property.type === 'Identifier' && node.object.type === 'Identifier' ? this.cell(node.object, env) : null;
      if (c && !c.later && !c.tdz && c.value instanceof HObj && c.value.id >= this.it.language && node.property.name !== '__proto__' && this.plain(c.value, node.property.name)) {
        c.seen = true;
        this.single.push({ node, env, c, o: c.value });
        return;
      }
      return this.set(node, env, both);
    }
    for (const id of patternIds(node)) { const c = this.cell(id, env); if (c) this.cellWritten(c); else if (!id._b) for (const s of both ? [ this.reads, this.writes ] : [ this.writes ]) s.add(id.name); }
    if (node.type !== 'Identifier') children(node, x => this.scan(x, env));
  }
  set(node, env, both) {
    this.name(node, env, both ? [ this.reads, this.writes ] : [ this.writes ], true);
    let base = node.object;
    const o = this.own(base, env) ?? this.cell(base, env)?.value, global = o === this.it.realm.global;
    if (base.type === 'MemberExpression' && !base.computed && base.property.name === 'prototype') base = base.object;
    const key = !node.computed ? node.property.name : node.property.type === 'Literal' ? String(node.property.value) : '*';
    if (global) this.globals.add(key);
      else if (o instanceof HObj && o.id < this.it.language || base.type === 'Identifier' && !base._b) { this.language.add(key); this.changes.add(o); }
      else if (base.type === 'MemberExpression' && base.property.name === 'constructor') this.changes.add(undefined);
    if (!global || node.computed || this.cell(node.object, env)) this.scan(node.object, env, true);
    if (node.computed) this.scan(node.property, env);
  }
  // the language object a node refers to
  own(node, env) {
    const { global, globals } = this.it.realm;
    if (node.type === 'Identifier' && !node._b) return node.name === 'globalThis' ? global : globals.get(node.name);
    if (node.type !== 'MemberExpression' || node.computed) return this.value(node, env);
    const o = this.own(node.object, env);
    return o === global ? globals.get(node.property.name) : o instanceof HObj && o.id < this.it.language ? o.props.get(node.property.name)?.v : this.value(node, env);
  }
  // anything can be added to it once it escapes
  holds(o) {
    if (this.by !== PROGRAM || !(o instanceof HObj) || o.id >= this.it.language || o === this.it.realm.global) return;
    this.changes.add(o);
    const p = o.props.get('prototype')?.v;
    if (p) this.changes.add(p);
  }
  addsTo(o) {
    const fresh = l => { if (l) for (const k of l) if (!o.props.has(k)) return true; return false; };
    return fresh(this.adds.get(o)) || o.kind === 'object' && !o.protoOf && this.objects.has(o) && fresh(this.added);
  }
  plain(o, key) {
    if (o.kind !== 'object' && o.kind !== 'function') return false;
    for (; o; o = o.proto) { const p = o.props.get(key); if (p) return !p.get && !p.set; if (o.unknown?.has(key) && !o.methods?.has(key)) return false; }
    return true;
  }
  name(node, env, sets, write = false) {
    const k = node.property.type === 'PrivateIdentifier' ? node._priv.key : !node.computed ? node.property.name : node.property.type === 'Literal' ? node.property.value : numeric(node.property) ? 0 : null;
    if (k === null) { if (write) this.writesAny = true; if (!write || sets.length > 1) this.readsAny |= this.by; return; }
    const method = node._priv?.binding && this.cell({ _b: node._priv.binding }, env);
    if (method) this.cellRead(method);
    if (!write) this.native(k, node.object.name === 'Reflect' && !node.object._b);
    for (const s of sets) s.add(isIndex(k) ? ELEMENT : String(k));
    if (write && isIndex(k)) this.writes.add('length');
  }

  // base: only read, called or compared
  scan(node, env, base = false) {
    if (!node) return;
    if (!base && (node.type === 'Identifier' || node.type === 'MemberExpression')) this.holds(this.own(node, env));
    switch (node.type) {
      case 'ExpressionStatement': {
        // Object.defineProperty(globalThis, 'x', ...) is globalThis.x = ...
        const x = node.expression;
        if (x.type !== 'CallExpression' || x.callee.type !== 'MemberExpression' || x.callee.computed || x.callee.property.name !== 'defineProperty' || x.callee.object.name !== 'Object' || x.callee.object._b ||
          x.arguments[0]?.name !== 'globalThis' || x.arguments[0]._b || x.arguments[1]?.type !== 'Literal') break;
        this.globals.add(String(x.arguments[1].value));
        this.writes.add(String(x.arguments[1].value));
        for (const y of x.arguments.slice(2)) this.scan(y, env);
        return;
      }
      case 'Identifier': { const c = this.cell(node, env); if (c) this.cellRead(c); else if (!node._b) { this.reads.add(node.name); if (!node._local && ITSELF.has(node.name)) this.globalHeld = true; if (node.name === 'Proxy') this.readsAny |= this.by; } return; } // of the global object
      case 'ThisExpression': { if (this.sloppy) this.globalHeld = true; if (node._b) { const c = this.cell(node, env); if (c) this.cellRead(c); } return; }
      case 'MemberExpression':
        this.name(node, env, [ this.reads ]);
        // globalThis.x only is x
        if (node.object.type !== 'Identifier' || node.object._b || node.object.name !== 'globalThis' || node.computed && node.property.type !== 'Literal' || ITSELF.has(node.property.name ?? node.property.value)) this.scan(node.object, env, true);
        if (node.computed) this.scan(node.property, env);
        return;
      case 'VariableDeclarator':
        if (node.init || node._loopLeft) this.target(node.id, env);
          else for (const id of patternIds(node.id)) { const c = this.cell(id, env); if (c) c.later = true; }
        this.scan(node.init, env);
        return;
      case 'AssignmentExpression': this.target(node.left, env, node.operator !== '='); this.scan(node.right, env); return;
      case 'UpdateExpression': this.target(node.argument, env, true); return;
      case 'UnaryExpression':
        if (node.operator === 'delete' && node.argument.type === 'MemberExpression') { this.target(node.argument, env); return; }
        break;
      case 'ForInStatement': case 'ForOfStatement':
        if (node.type === 'ForInStatement') this.readsAny |= this.by; else this.iterates();
        if (node.left.type !== 'VariableDeclaration') this.target(node.left, env); else for (const d of node.left.declarations) this.target(d.id, env);
        this.scan(node.right, env);
        this.scan(node.body, env);
        return;
      case 'ArrayPattern': case 'ObjectPattern': this.apart(node); break;
      case 'YieldExpression': if (node.delegate) this.iterates(); break;
      case 'SpreadElement': this.listsAny |= this.by; this.iterates(); break;
      case 'BinaryExpression': if (node.operator === 'in') this.readsAny |= this.by; else if (node.operator === 'instanceof') { this.reads.add('prototype'); this.reads.add(this.it.known('hasInstance')); } break;
      case 'NewExpression':
        this.reads.add('prototype');
        this.after.push(() => this.gone(node.callee, node.arguments, env));
        break;
      case 'Property':
        if (node.computed) this.scan(node.key, env); else if (node.shorthand || node.key.type === 'Identifier') this.reads.add(node.key.name); // of a pattern
        this.scan(node.value, env);
        return;
      case 'CallExpression': {
        const c = node.callee;
        this.after.push(() => this.gone(c, node.arguments, env));
        if (c.type === 'MemberExpression' && !c.computed) {
          if (REDEFINES.has(c.property.name)) {
            const [ o, k ] = node.arguments;
            const base = o?.type === 'MemberExpression' && !o.computed && o.property.name === 'prototype' ? o.object : o;
            if (base?.type === 'Identifier' && !base._b) {
              const global = base === o && base.name === 'globalThis';
              (global ? this.globals : this.language).add(k?.type === 'Literal' ? String(k.value) : '*');
              if (!global) this.changes.add(this.own(o, env));
            }
          }
        }
        break;
      }
      case 'ClassDeclaration': case 'FunctionDeclaration':
        if (node.id) { const c = this.cell(node.id, env); if (c && (node.type === 'ClassDeclaration' || c.value === undefined)) this.cellWritten(c); }
        break;
    }
    if (isFunc(node)) return this.body(node, env);
    children(node, x => this.scan(x, env, x === node.callee || node.type === 'BinaryExpression'));
  }

  gone(callee, args, env) {
    const f = this.value(callee, env), at = callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : null;
    if (at === 'hasOwnProperty' || at === 'propertyIsEnumerable' || at === 'hasOwn' || at === 'call') {
      const k = args.at(-1);
      if (k?.type === 'Literal') this.reads.add(isIndex(k.value) ? ELEMENT : String(k.value));
        else if (at !== 'call' || callee.object.type === 'MemberExpression' && /^(hasOwnProperty|propertyIsEnumerable)$/.test(callee.object.property.name)) this.readsAny |= this.by;
      return;
    }
    const base = callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && !callee.object._b ? callee.object.name : null;
    if (!(f instanceof HObj && f.native ? OVERALL.test(f.native) : base && at && OVERALL.test(`${base}.${at}`) || callee.type === 'Identifier' && !callee._b && OVERALL.test(callee.name))) {
      if (!(f instanceof HObj && (f.fn || this.it.realm.natives[f.native]))) for (const x of args) { const v = this.value(x, env); if (v instanceof HObj) this.everything(v); }
      return;
    }
    for (const x of args) if (x.type === 'Literal' && typeof x.value === 'string' && /Descriptor$/.test(f?.native ?? at)) this.reads.add(x.value); else this.overall(x, env);
  }
  value(node, env) {
    if (node.type === 'Identifier') { const c = this.cell(node, env); return c && !c.later && !c.tdz && (c.value !== undefined || c.binding.writes === 0) ? c.value : undefined; }
    if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return undefined;
    const o = this.value(node.object, env);
    for (let x = o; x instanceof HObj; x = x.proto) { const p = x.props.get(node.property.name); if (p) return p.get || p.set || this.readsProp(x, node.property.name) ? undefined : p.v; }
    return undefined;
  }
  overall(node, env) {
    if (/^(Literal|TemplateLiteral|BinaryExpression|UnaryExpression|UpdateExpression|ArrowFunctionExpression|FunctionExpression)$/.test(node.type)) return;
    if (node.type === 'ObjectExpression') { for (const p of node.properties) if (p.value) this.overall(p.value, env); return; }
    if (node.type === 'ArrayExpression') { for (const x of node.elements) if (x) this.overall(x, env); return; }
    const v = this.value(node, env);
    if (v === undefined) this.listsAny |= this.by; else this.everything(v);
  }
  everything(v) {
    const work = [ v ];
    while (work.length) {
      const o = work.pop();
      if (!(o instanceof HObj) || o.kind === 'function' || this.whole.has(o)) continue;
      this.whole.add(o);
      if (o.elems) work.push(...o.elems);
      for (const p of o.props.values()) work.push(p.v);
    }
  }

  apart(node) {
    if (node.type === 'ArrayPattern') this.iterates();
    if (node.type === 'ObjectPattern' && node.properties.some(x => x.type === 'RestElement')) this.listsAny |= this.by;
  }
  iterates() { for (const k of [ 'next', 'done', 'value', 'return', 'length', ELEMENT ]) this.reads.add(k); }
  runtime() { return ((this.readsAny | this.listsAny) & RUNTIME) !== 0; }
  readsCell(c) { return c.later && !(c.binding.kind === 'function' && c.binding.writes === 0); }
  writesCell(c) { return c.later || c.seen; }
  // most of what uses a regular expression changes lastIndex
  moves(o, key) { return key === 'lastIndex' && o.kind === 'regexp' && /[gy]/.test(o.flags) && this.objects.has(o); }
  readsProp(o, key) {
    if (this.moves(o, key)) return true;
    // a name only known at runtime replaces nothing of the language
    if (o === this.it.realm.global) return this.globals.has(String(key)) || this.writes.has(String(key)) || this.globals.has('*') && !this.it.realm.globals.has(key);
    if (o.id < this.it.language) return this.language.has(String(key)) || this.language.has('*') || this.changes.has(o) && this.writes.has(key);
    if (this.exact.get(o)?.has(key)) return true;
    return this.objects.has(o) && (this.writesAny || this.writes.has(isIndex(key) ? ELEMENT : key));
  }
  writesProp(o, key) {
    if (this.moves(o, key)) return true;
    const given = o === this.it.realm.global ? this.globals : this.language;
    if (o === this.it.realm.global) return this.globalHeld && (this.readsAny | this.listsAny) >= PROGRAM || given.has(String(key)) || given.has('*') || this.reads.has(isIndex(key) ? ELEMENT : key);
    if (o.id < this.it.language) return this.readsAny >= PROGRAM || given.has(String(key)) || given.has('*') || this.reads.has(isIndex(key) ? ELEMENT : key);
    if (this.exact.get(o)?.has(key)) return true;
    if (this.whole.has(o)) return true;
    if (!this.objects.has(o)) return false;
    const k = isIndex(key) ? ELEMENT : key;
    return this.readsAny || this.listsAny || this.writesAny || this.reads.has(k) || this.writes.has(k);
  }
  lists(o) { return o.id < this.it.language ? (o === this.it.realm.global ? this.globals.size > 0 : this.changes.has(o) || this.changes.has(undefined)) : this.exact.has(o) || this.objects.has(o) && (this.writesAny || this.writes.size > 0); }
}
