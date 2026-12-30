// functions as SSA graphs (Braun et al.)
import { HOLE, keyOf } from './interp.js';
import { nameOf } from './value.js';
import { makesFunctions, TRANSPARENT } from '../syntax/scope.js';
// run nothing of the program
const QUIET = new Set([ 'const', 'object', 'array', 'closure', 'env', 'param', 'this', 'phi', 'refine', 'typeof', 'getvar', 'setvar', 'getmem', 'setmem' ]);
// statements with a value even when nothing in them has one
const VALUED = new Set([ 'IfStatement', 'WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'TryStatement', 'WithStatement' ]);
import { TYPES, TYPE_NAMES, TYPE_FLAGS } from '../types.js';
import { pathOf, isBuiltin, gives } from '../emit/intrinsics.js';
import { declared, narrowed, common, onInts, isInt, COMPARES, I32, kind, valueOf } from '../library/annotations.js';

// in lexical variables before their declaration
export const TDZ = Symbol('tdz');

const NONE = [], BUILT = { type: 'BlockStatement', body: [] };
export class Instr {
  constructor(op, a, x, b) {
    this.id = 0;
    this.op = op;
    this.a = a;
    this.x = x;
    this.b = b;
    this.uses = null;
    this.steps = this.numeric = false;
    this.t = this.list = this.of = this.seen = this.adds = undefined;
  }
}
export class Block {
  constructor(id) {
    this.id = id;
    this.phis = [];
    this.ins = [];
    this.preds = [];
    this.succs = [];
    this.sealed = false;
    this.vars = new Map();
    this.incomplete = null;
    this.places = null; // see edge
    this.first = 0; // of its edges among all
  }
  // how it ends
  last() { return this.ins.at(-1); }
}

const CMP = new Set([ '==', '!=', '===', '!==', '<', '>', '<=', '>=', 'instanceof' ]);
const NUMERIC_AST = new Set([ 'UpdateExpression' ]);
const primitive = node => node.type === 'Literal' && !node.regex || NUMERIC_AST.has(node.type) || node.type === 'BinaryExpression' ||
  node.type === 'TemplateLiteral' || (node.type === 'UnaryExpression') || (node.type === 'AssignmentExpression' && node.operator.length > 1 && ![ '&&=', '||=', '??=' ].includes(node.operator));

const isNum = t => t?.type === TYPES.number, isText = t => !!t && (t.text || t.type === TYPES.string || t.type === TYPES.bytestring);
// conversions that give values of these types back unchanged
const SAME = { __proto__: null, __ecma262_ToNumber: isNum, __ecma262_ToNumeric: t => isNum(t) || t?.type === TYPES.bigint, __ecma262_ToString: isText, __ecma262_ToPropertyKey: t => isText(t) || t?.type === TYPES.symbol, __ecma262_ToObject: t => t?.ir === 'jsval' && t.type === TYPES.array };
export default (fn, body, rootScope) => {
  let blocks = [], cur;
  const node = fn.node;
  const lib = fn.library, top = scope => scope === rootScope || !!lib && scope.func.program;

  const block = () => { const b = new Block(blocks.length); blocks.push(b); return b; };
  const emit = (op, a = NONE, x = null) => {
    if (lib && op === 'bin') { const v = raw(x, a[0], a[1]); if (v) return v; if (loose(x, a[0], a[1])) op = 'rawdyn'; }
    const i = new Instr(op, a, x, cur);
    if (lib && (op === 'refine' || op === 'toprim' && a[0].t && a[0].t.ir !== 'jsval')) i.t = a[0].t;
    cur.ins.push(i);
    return i;
  };
  const constant = v => {
    const i = emit('const');
    i.x = v;
    return i;
  };
  const undef = () => constant(undefined);
  const operand = v => ({ t: v.t, lit: v.op === 'const' && Number.isInteger(v.x) && !Object.is(v.x, -0) ? v.x : undefined });
  // comparing any types only looks at the values, adding makes strings
  const loose = (op, l, r) => {
    if (!/^([<>]=?|[=!]=|\+)$/.test(op)) return false;
    const number = v => v.t ? v.t.type === TYPES.number : v.op === 'const' ? typeof v.x === 'number' : v.op === 'rawlen' || v.op === 'bin' && v.x !== '+' && !/[=<>]=?$/.test(v.x);
    if (number(l) && number(r)) return false;
    const text = v => v.t ? v.t.text || v.t.type === TYPES.string || v.t.type === TYPES.bytestring : v.op === 'const' && typeof v.x === 'string' || v.op === 'bin' && v.x === '+' && !number(v);
    if (op === '+') return !text(l) && !text(r);
    const nil = v => v.op === 'const' && v.x == null;
    return !(op[1] === '=' && /^[=!]/.test(op) && (nil(l) || nil(r)));
  };
  const raw = (op, l, r) => {
    const ir = onInts(op) ? common(operand(l), operand(r)) : null;
    if (!ir) return null;
    const i = new Instr('rawbin', [ l, r ], { op, ir }, cur);
    if (!COMPARES.has(op)) i.t = kind(ir);
    cur.ins.push(i);
    return i;
  };
  const cast = (v, t) => {
    if (!t || v.t === t) return v;
    if (v.op === 'intrinsic' && v.x.path === 'malloc' && t.ir === 'jsval') v.x.type = t.type;
    const i = emit('cast', [ v ], t);
    i.t = t;
    return i;
  };
  const link = (from, to) => { from.succs.push(to); to.preds.push(from); };
  const jump = to => { emit('jmp'); link(cur, to); cur = null; };
  const start = b => { cur = b; };
  // code after a jump goes into a block nothing reaches
  const dead = () => { const b = block(); b.sealed = true; cur = b; };

  const rt = (name, args = [], extra = null) => emit('rt', args, extra ? { name, ...extra } : { name });

  // variables
  const write = (v, val, b = cur) => b.vars.set(v, val);
  const read = (v, b = cur) => {
    if (b.vars.has(v)) return b.vars.get(v);
    let val;
    const from = b;
    while (b.sealed && b.preds.length === 1 && !b.vars.has(v)) b = b.preds[0];
    if (b !== from) {
      val = read(v, b);
      from.vars.set(v, val);
      return val;
    }
    if (!b.sealed) {
      val = new Instr('phi', [], v, b);
      if (lib && v.type) val.t = declared(v.type);
      b.phis.push(val);
      (b.incomplete ??= []).push([ v, val ]);
    } else if (b.preds.length === 0) {
      val = new Instr('const', NONE, undefined, b);
      b.ins.unshift(val);
    } else {
      val = new Instr('phi', [], v, b);
      if (lib && v.type) val.t = declared(v.type);
      b.phis.push(val);
      b.vars.set(v, val);
      val.a = b.preds.map(p => read(v, p));
    }
    b.vars.set(v, val);
    return val;
  };
  const seal = b => {
    b.sealed = true;
    if (b.incomplete) for (const [ v, phi ] of b.incomplete) phi.a = b.preds.map(p => read(v, p));
    b.incomplete = null;
  };

  const envs = []; // innermost last
  const env = () => envs.length ? read(envs.at(-1)) : read('env');
  const enterScope = scope => {
    if (top(scope) || scope.env.length === 0) return false;
    const e = emit('newenv', [ env() ], scope);
    envs.push(scope);
    write(scope, e);
    return true;
  };
  const tdz = scope => { for (const b of scope.bindings) if (b.early) writeBinding(b, constant(TDZ)); };
  const leaveScope = entered => { if (entered) envs.pop(); };

  const shared = b => {
    if (!lib.variables.has(b.name)) return emit('global', [], b.name);
    const i = emit('libget', [], b.name);
    i.t = b.type ? declared(b.type) : null;
    return i;
  };
  const inEnv = b => b.captured || top(b.scope);
  // what a captured variable was just given, while nothing else could change it
  const given = b => {
    for (let n = cur.ins.length - 1; n >= 0; n--) {
      const i = cur.ins[n];
      if (i.op === 'setvar' && i.x === b) return i.a[1].op === 'const' && i.a[1].x === TDZ ? null : i.a[1];
      if (!QUIET.has(i.op) && !(i.op === 'getprop' && i.a[0].op === 'object' && i.a[0].x.keys.some(k => k === i.x))) return null;
    }
    return null;
  };
  const readBinding = b => lib && top(b.scope) ? shared(b) : inEnv(b) ? !lib && given(b) || typed(emit('getvar', [ env() ], b), b) : b.inTry ? typed(emit('getmem', [], b), b) : read(b);
  const typed = (i, b) => { if (lib && b.type) i.t = declared(b.type); return i; };
  const writeBinding = (b, v) => {
    if (lib && b.type) v = cast(v, declared(b.type));
    if (lib && top(b.scope)) { emit('libset', [ v ], b.name); return; }
    if (inEnv(b)) emit('setvar', [ env(), v ], b);
      else if (b.inTry) emit('setmem', [ v ], b);
      else write(b, v);
  };

  // break and continue targets, and try blocks to leave on the way
  const targets = [];
  let pendingLabels = [];

  // unnamed when it is there for sure
  const readVar = (b, early) => b.early && !(lib && top(b.scope)) ? emit('tdz', [ readBinding(b) ], early ? b.name : null) : readBinding(b);
  const pick = (v, yes, no) => {
    const t = {}, Y = block(), N = block(), end = block();
    branch(v, Y, N);
    start(Y); write(t, yes()); jump(end);
    start(N); write(t, no()); jump(end);
    seal(end); start(end);
    return read(t);
  };
  const inWith = (node, found, missing) => {
    const t = {}, end = block();
    for (const b of node._with) {
      const hit = block(), next = block(), o = readBinding(b);
      const is = (u, type) => emit('bin', [ emit('typeof', [ u ]), constant(type) ], '===');
      const no = () => constant(false), yes = () => constant(true);
      branch(pick(emit('in', [ constant(node.name), o ]), () => {
        const u = emit('getelem', [ o, constant(Symbol.unscopables) ]);
        return pick(pick(emit('bin', [ u, constant(null) ], '=='), no, () => pick(is(u, 'object'), yes, () => is(u, 'function'))), () => pick(emit('getprop', [ u ], node.name), no, yes), yes);
      }, no), hit, next);
      start(hit); write(t, found(o)); jump(end);
      start(next);
    }
    write(t, missing()); jump(end);
    seal(end); start(end);
    return read(t);
  };
  const readIdent = node => {
    if (node._arguments) return emit('arguments');
    const plain = () => {
      if (node._b) return readVar(node._b, node._early);
      if (node.name === 'undefined') return undef();
      if (lib && node.name === '_argc') { const i = emit('intrinsic', [], { path: 'argc' }); i.t = I32; return i; }
      return emit('global', [], node.name);
    };
    return node._with ? inWith(node, o => emit('getprop', [ o ], node.name), plain) : plain();
  };
  const own = (name, args) => { const i = emit('libcall', args, { name, thisv: false }); i.t = lib.gives(name); return i; };
  const methodOf = (o, key, kind = '') => {
    if (!lib || !(o.t && o.t.type > 0) || o.t.narrowed && o.t.type > TYPES.boolean && o.t.type !== TYPES.string && o.t.type !== TYPES.bytestring) return null;
    const names = [ TYPE_NAMES[o.t.type] ];
    if (o.t.type === TYPES.bytestring) names.push('String');
    if (/Array$/.test(names[0]) && names[0] !== 'Array') names.push('TypedArray');
    for (const x of names) { const name = `__${x}_prototype_${key}${kind}`; if (lib.knows(name)) return name; }
    return null;
  };
  // numbers, booleans and strings are found in their objects too
  const GUARDED = [ 'promise', 'symbol', 'function', 'set', 'map', 'weakref', 'weakset', 'weakmap', 'arraybuffer', 'sharedarraybuffer', 'dataview', '__porffor_generator' ].map(x => TYPES[x]);
  const RECEIVER = {};
  const fail = (kind, text) => { emit('intrinsic', [], { path: 'throw', kind, text }); dead(); };
  const receiver = () => {
    const x = emit('this'), { type } = fn.thisType, bad = `${fn.method} expects 'this' to be `;
    if (type === TYPES.string) {
      const none = block(), some = block();
      branch(emit('bin', [ x, constant(null) ], '=='), none, some);
      start(none); fail('TypeError', bad + 'non-nullish');
      start(some);
      return own('__Porffor_this_string', [ x ]);
    }
    const other = { [TYPES.number]: TYPES.numberobject, [TYPES.boolean]: TYPES.booleanobject, [TYPES.function]: TYPES.proxy }[type];
    if (!other && !GUARDED.includes(type)) return cast(x, fn.thisType);
    const end = block(), is = emit('intrinsic', [ x ], { path: 'type' }), t = {}, check = type => { const yes = block(), no = block(); branch(raw('==', is, constant(type)), yes, no); return [ yes, no ]; };
    is.t = I32;
    let [ yes, no ] = check(type);
    start(yes); write(t, type === TYPES.function ? x : cast(x, fn.thisType)); jump(end);
    start(no);
    if (other) {
      [ yes, no ] = check(other);
      start(yes); write(t, type === TYPES.function ? x : cast(emit('intrinsic', [ x, constant(0) ], { path: 'IR.loadJv' }), fn.thisType)); jump(end);
      start(no);
    }
    if (type === TYPES.number || type === TYPES.boolean) {
      const mine = block(), not = block();
      branch(emit('intrinsic', [ x ], { path: 'isPrototype', name: TYPE_NAMES[type] }), mine, not);
      start(mine); write(t, constant(type === TYPES.number ? 0 : false)); jump(end);
      start(not);
    }
    fail('TypeError', `${bad}a ${TYPE_NAMES[type].replace('__Porffor_', '')}`);
    seal(end); start(end);
    const v = read(t);
    if (type !== TYPES.function) v.t = fn.thisType;
    return v;
  };
  const ownThis = () => { if (lib && fn.shared) return read(RECEIVER); const i = emit('this'); if (lib) i.t = fn.thisType; return i; };
  const readThis = node => node._b ? node._b.early ? emit('tdz', [ readBinding(node._b) ], 'this') : readBinding(node._b) : ownThis();

  const toPrim = (node, v, hint) => primitive(node) || lib && v.op === 'const' || lib && v.t && (v.t.text || v.t.ir !== 'jsval' || v.t.type <= 5 || v.t.type === TYPES.string || v.t.type === TYPES.bytestring) ? v : emit('toprim', [ v ], hint);

  // the left operand has to be a number before the right one is converted
  const operands = ({ left, right }, l, r, hint) => {
    const x = toPrim(left, l, hint), y = toPrim(right, r, hint);
    if (hint === 'number' && y !== r) x.numeric = true;
    return [ x, y ];
  };

  const accessorName = (kind, name) => kind === 'get' || kind === 'set' ? `${kind} ${nameOf(name)}` : nameOf(name);
  const func = (node, name) => {
    if (name && !node.id) node._f.name ||= name;
    return emit('closure', [ env() ], node._f);
  };
  const FNS = new Set([ 'FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression' ]);
  const named = (node, k) => {
    const v = expr(node);
    return FNS.has(node.type) && !node.id ? rt('setname', [ v, k ]) : v;
  };

  const skip = node => { while (TRANSPARENT.has(node.type)) node = node.expression; return node; };

  // end of the optional chain being built
  let chain = null;
  let completion = null; // what the code of an eval gives
  const optional = (node, v) => {
    if (!node.optional) return;
    const miss = block(), go = block();
    branch(emit('bin', [ v, constant(null) ], '=='), miss, go);
    start(miss); write(chain.t, undef()); jump(chain.end);
    start(go);
  };

  // another class made by the same code has the same names
  const ofBrand = (o, { brand, self }) => emit('bin', [ emit('getprop', [ o ], brand), readBinding(self) ], '===');
  // { get, set } of an assignment target, its object and key are evaluated once
  const target = (left, both = false) => {
    left = skip(left);
    if (left.type === 'Holder') return { get: () => readBinding(left.x._holder), set: v => { writeBinding(left.x._holder, v); } };
    if (left.type === 'Identifier') {
      const plain = v => {
        const b = left._b;
        if (!b) return void rt('setglobal', [ v ], { key: left.name, strict: fn.strict });
        if (b.kind === 'self') { if (fn.strict) rt('constwrite', [], { key: b.name }); return; }
        if (left._early) emit('tdz', [ readBinding(b) ], b.name);
        if (b.kind === 'const') rt('constwrite', [], { key: b.name });
          else writeBinding(b, v);
      };
      // strict: stays missing even when the right side adds it
      if (!left._with && !left._b && fn.strict) {
        const there = emit('in', [ constant(left.name), emit('global', [], 'globalThis') ]);
        return { get: () => readIdent(left), set: v => {
          const gone = block(), found = block();
          branch(there, found, gone);
          start(gone);
          emit('throw', [ emit('new', [ emit('global', [], 'ReferenceError'), constant(`${left.name} is not defined`) ], left) ]);
          cur = null;
          start(found);
          plain(v);
        } };
      }
      if (!left._with) return { get: () => readIdent(left), set: plain };
      const at = inWith(left, o => o, undef);
      const either = (found, missing) => pick(emit('bin', [ at, undef() ], '!=='), found, missing);
      return { get: () => either(() => emit('getprop', [ at ], left.name), () => readIdent({ ...left, _with: null })), set: v => { either(() => { emit('setprop', [ at, v ], left.name); return v; }, () => { plain(v); return v; }); } };
    }
    if (left.type !== 'MemberExpression') { rt('badassign'); return { get: undef, set: () => {} }; }
    if (left.object.type === 'Super') {
      const home = readBinding(left._home), self = readThis(left.object);
      const k = left.computed ? expr(left.property) : constant(left.property.name);
      return { get: () => rt('superget', [ home, self, k ]), set: v => { rt('superset', [ home, self, k, v ]); } };
    }
    const o = expr(left.object);
    optional(left, o);
    if (left._priv) {
      const { key, method, get, set, brand } = left._priv, bad = why => rt('badprivate', [], { key: '#' + left.property.name, why });
      if (left._missing) { const none = () => bad('is not there yet'); return { o, get: () => { none(); return undef(); }, set: none }; }
      let checked = !brand;
      const check = () => {
        if (checked) return;
        checked = true;
        const other = block(), good = block();
        branch(ofBrand(o, left._priv), good, other);
        start(other);
        emit('throw', [ emit('new', [ emit('global', [], 'TypeError'), constant('Cannot access a private member of an object whose class did not declare it') ], left) ]);
        cur = null;
        start(good);
      };
      return { o, get: () => { check(); return method && set && !get ? bad('has no getter') : emit('getprop', [ o ], key); }, set: v => { check(); if (method && !set) bad('is not writable'); else emit('setprop', [ o, v ], key); } };
    }
    if (lib && !left.computed && left.property.name === 'length' && o.t?.ir === 'jsval' && (o.t.text || (o.t.type & TYPE_FLAGS.length) !== 0) && !(o.t.narrowed && o.t.type === TYPES.array))
      return { o, get: () => { const i = emit('rawlen', [ o ]); i.t = I32; return i; }, set: v => { emit('setrawlen', [ o, cast(v, I32) ]); } };
    if (!left.computed) return { o, get: () => { const own = methodOf(o, left.property.name, '$get'); if (own) { const i = emit('libcall', [ o ], { name: own, thisv: true }); i.t = lib.gives(own); return i; } return emit('getprop', [ o ], left.property.name); }, set: v => { emit('setprop', [ o, v ], left.property.name); } };
    let k = expr(left.property);
    if (both && !lib && !primitive(left.property)) { rt('coercible', [ o ]); k = toPrim(left.property, k, 'string'); }
    if (lib && o.t?.type === TYPES.array && !o.t.narrowed && o.t.ir === 'jsval' && (k.t ? k.t.type === TYPES.number : k.op === 'const' && typeof k.x === 'number')) return { o, get: () => emit('rawelem', [ o, k ]), set: v => { emit('setrawelem', [ o, k, v ]); } };
    if (lib && (!o.t || o.t.narrowed && o.t.type > 5 && o.t.type !== TYPES.string && o.t.type !== TYPES.bytestring) && (k.t ? k.t.type === TYPES.number : k.op === 'const' && typeof k.x === 'number')) return { o, get: () => emit('anyelem', [ o, k ]), set: v => { own('__Porffor_object_setStrict', [ o, k, v ]); } };
    if (lib && (!o.t || o.t.narrowed && o.t.type > 5 && o.t.type !== TYPES.string && o.t.type !== TYPES.bytestring)) return { o, get: () => own('__Porffor_object_get', [ o, k ]), set: v => { own('__Porffor_object_setStrict', [ o, k, v ]); } };
    return { o, get: () => emit('getelem', [ o, k ], left._sure ? 'sure' : null), set: v => { emit('setelem', [ o, k, v ], left._sure ? 'sure' : null); } };
  };
  const init = (id, v) => { if (id._b) writeBinding(id._b, v); else target(id).set(v); };

  const defaulted = (v, node, name) => {
    const D = block(), K = block(), end = block(), t = {};
    branch(emit('bin', [ v, undef() ], '==='), D, K);
    start(D); write(t, expr(node, name)); jump(end);
    start(K); write(t, emit('refine', [ v, undef() ], '!==')); jump(end);
    seal(end); start(end);
    return read(t);
  };
  const place = (x, get, binds) => {
    x = skip(x);
    const whole = x.type === 'AssignmentPattern', left = whole ? skip(x.left) : x;
    if (binds || left.type !== 'MemberExpression' && !left._with) return destructure(x, get(), binds);
    const to = target(left), v = get();
    to.set(whole ? defaulted(v, x.right, left.type === 'Identifier' ? left.name : null) : v);
  };
  // binds: into new variables, not by assignment
  const destructure = (p, v, binds) => {
    p = skip(p);
    switch (p.type) {
      case 'Identifier': if (binds) init(p, v); else target(p).set(v); return;
      case 'MemberExpression': target(p).set(v); return;
      case 'AssignmentPattern': {
        const left = skip(p.left);
        destructure(left, defaulted(v, p.right, left.type === 'Identifier' ? left.name : null), binds);
        return;
      }
      case 'ArrayPattern': {
        const it = rt('getiter', [ v ]);
        targets.push({ kind: 'iter', it, envs: envs.length });
        for (const [ at, x ] of p.elements.entries()) {
          if (!x) rt('iternext', [ it ], { at });
            else if (x.type === 'RestElement') {
              place(x.argument, () => rt('iterrest', [ it ]), binds);
            } else place(x, () => rt('iternext', [ it ], { at }), binds);
        }
        targets.pop();
        if (p.elements.at(-1)?.type !== 'RestElement') rt('iterclose', [ it ]);
        return;
      }
      case 'ObjectPattern': {
        if (p.properties.length === 0 || p.properties[0].type === 'RestElement' || p.properties[0].computed) rt('coercible', [ v ]);
        const keys = [], rest = p.properties.at(-1)?.type === 'RestElement';
        for (const x of p.properties) {
          if (x.type === 'RestElement') { place(x.argument, () => rt('objrest', [ v, ...keys ]), binds); continue; }
          let g;
          if (x.computed) {
            const k = rest || !binds ? rt('tokey', [ expr(x.key) ]) : expr(x.key);
            keys.push(k);
            g = () => emit('getelem', [ v, k ]);
          } else {
            const key = keyOf(x);
            if (rest) keys.push(constant(key));
            g = /^(0|[1-9]\d{0,8})$/.test(key) ? () => emit('getelem', [ v, constant(+key) ]) : () => emit('getprop', [ v ], key);
          }
          place(x.value, g, binds);
        }
        return;
      }
    }
    throw new Error('pattern ' + p.type);
  };

  const spreads = list => list.some(x => x?.type === 'SpreadElement');
  const arrayOf = (list, node) => {
    let n = list.findIndex(x => x?.type === 'SpreadElement');
    if (n === -1) n = list.length;
    const arr = emit('array', exprs(list.slice(0, n), true), node);
    for (const x of list.slice(n)) {
      if (!x) rt('pushhole', [ arr ]);
        else if (x.type === 'SpreadElement') rt('pushall', [ arr, expr(x.argument) ]);
        else rt('push', [ arr, expr(x) ]);
    }
    return arr;
  };

  const klass = (node, name) => {
    const s = node._scope;
    if (name && !node.id) node._ctor._f.name ||= name;
    const entered = enterScope(s);
    tdz(s);
    const sup = node.superClass ? expr(node.superClass) : null;
    const self = emit('class', sup ? [ emit('closure', [ env() ], node._ctor._f), sup ] : [ emit('closure', [ env() ], node._ctor._f) ], node);
    const proto = emit('protoof', [ self ]);
    writeBinding(node._self, self);
    writeBinding(node._home, proto);
    const keyFor = x => {
      const k = rt('tokey', [ expr(x.key) ]);
      if (!x.static) return k;
      const bad = block(), good = block();
      branch(emit('bin', [ k, constant('prototype') ], '==='), bad, good);
      start(bad);
      emit('throw', [ emit('new', [ emit('global', [], 'TypeError'), constant("Classes may not have a static property named 'prototype'") ], x) ]);
      cur = null;
      start(good);
      return k;
    };
    for (const x of node.body.body) {
      if (x._keyBinding) { writeBinding(x._keyBinding, keyFor(x)); continue; }
      if (!node._methods.includes(x)) continue;
      if (x._holder) {
        x.value._f.name = accessorName(x.kind, '#' + x.key.name);
        writeBinding(x._holder, func(x.value));
        continue;
      }
      const o = x.static ? self : proto;
      if (x.computed) {
        rt('defmethod', [ o, keyFor(x), func(x.value) ], { kind: x.kind });
      } else {
        const key = keyOf(x);
        emit('defmethod', [ o, func(x.value, accessorName(x.kind, x._priv ? '#' + x.key.name : key)) ], { key, kind: x.kind, e: false });
      }
    }
    // only visible inside once the class is complete
    if (node._inner) writeBinding(node._inner, self);
    if (node._fields) writeBinding(node._fieldsBinding, func(node._fields));
    let result = self;
    if (node._decorate) {
      result = emit('call', [ func(node._decorate), self ], { node: node._decorate });
      if (node._inner) writeBinding(node._inner, result);
      for (const x of node._methods) if (x._holder && x.static) emit('defmethod', [ self, readBinding(x._holder) ], { key: x._priv.key, kind: x.kind, e: false });
    }
    if (node._static) emit('call', [ func(node._static), result ], { node: node._static });
    leaveScope(entered);
    return result;
  };

  const callee = c => {
    c = skip(c);
    if (c.type === 'ChainExpression') {
      // (a?.b)() keeps its this
      const saved = chain, tf = {}, tt = {}, end = block();
      chain = { t: tf, end };
      write(tt, undef());
      const [ f, thisv ] = callee(c.expression);
      write(tf, f); write(tt, thisv); jump(end);
      seal(end); start(end);
      chain = saved;
      return [ read(tf), read(tt) ];
    }
    if (c.type === 'MemberExpression') {
      if (c.object.type === 'Super') return [ target(c).get(), readThis(c.object) ];
      const m = target(c);
      return [ m.get(), m.o ];
    }
    if (c.type === 'Identifier' && c._with) {
      const tt = {};
      const f = inWith(c, o => { write(tt, o); return emit('getprop', [ o ], c.name); }, () => { write(tt, undef()); return readIdent({ ...c, _with: null }); });
      return [ f, read(tt) ];
    }
    return [ expr(c), undef() ];
  };

  const superCall = node => {
    const { _cls: cls, _class, _this, _b: nt } = node.callee;
    const parent = rt('protoget', [ readBinding(_class) ]);
    const target = nt ? readBinding(nt) : emit('newtarget');
    // super() in an arrow function has no object yet
    const self = nt ? emit('callm', [ emit('global', [], 'Reflect'), parent, arrayOf(node.arguments, node), target ], { key: 'construct', node }) :
      spreads(node.arguments) ? emit('superspread', [ parent, target, node._whole ? expr(node.arguments[0].argument) : arrayOf(node.arguments, node) ], node) : emit('super', [ parent, target, ...exprs(node.arguments) ], node);
    rt('thisonce', [ readBinding(_this) ]);
    writeBinding(_this, self);
    if (cls._fieldsBinding) emit('call', [ readBinding(cls._fieldsBinding), self ], { node: cls._fields });
    return self;
  };

  // internals written in place, others are functions of the library
  const isIntrinsic = c => c.type === 'MemberExpression' ? !c.computed && (c.object.type === 'Identifier' ? c.object.name === 'Porffor' && !c.object._b : c.object.type === 'MemberExpression' && isIntrinsic(c.object)) : c.type === 'Identifier' && c.name.startsWith('__Porffor_') && !c._b;
  const isRaw = tag => tag.type === 'MemberExpression' && tag.object.type === 'Identifier' && tag.object.name === 'Porffor' && !tag.object._b ||
    tag.type === 'MemberExpression' && tag.object.type === 'MemberExpression' && tag.object.object.type === 'Identifier' && tag.object.object.name === 'Porffor' && !tag.object.object._b;

  const internal = (node, c) => {
    if (!isIntrinsic(c) || spreads(node.arguments)) return null;
    const path = c.type === 'MemberExpression' ? pathOf(c) : c.name.slice(10).replace('_', '.'), args = node.arguments;
    if (c.type !== 'MemberExpression' && !isBuiltin(path)) return null;
    if (path === 'callThis' || path === 'invoke') return emit('call', exprs(args), { node });
    if (path === 'get') return emit('intrinsic', [ expr(args[0]) ], { path, key: args[1].value });
    if (path === 'isPrototype') return emit('intrinsic', [ expr(args[0]) ], { path, name: args[1].value });
    if (path === 'hasLength' || path === 'object.maybeUnderlying') return emit('intrinsic', [ expr(args[0]) ], { path });
    if (path === 'printStatic') return emit('intrinsic', [], { path, text: args[0].value });
    if (!isBuiltin(path)) return null;
    const list = exprs(args), i = emit('intrinsic', list, { path });
    i.t = gives(path, list);
    if (path === 'type') i.of = args[0].type === 'Identifier' ? args[0]._b : args[0].type === 'ThisExpression' && fn.shared ? RECEIVER : null;
    return i;
  };

  const libCall = (node, c) => {
    let thisv = null, args = node.arguments, name = c.type === 'Identifier' && !c._with ? c.name : null, b = c._b;
    if (isIntrinsic(c) && c.property?.name === 'callThis' && args[0].type === 'Identifier') {
      name = args[0].name; b = args[0]._b;
      if (b && !top(b.scope) || !lib.knows(name)) return emit('call', exprs(args), { node });
      thisv = expr(args[1]);
      args = args.slice(2);
    }
    else {
      const own = internal(node, c);
      if (own) return own;
      if (isIntrinsic(c) && c.type === 'MemberExpression') name = '__Porffor_' + pathOf(c).replaceAll('.', '_');
    }
    if (name?.startsWith('__Porffor_coroutine_') && !b) {
      const i = emit('intrinsic', exprs(args), { path: name.slice(10).replace('_', '.') });
      if (!/value|callee/.test(name)) i.t = I32;
      return i;
    }
    if (name === null || b && (!top(b.scope) || b.kind !== 'const' && b.kind !== 'function') || !lib.knows(name) || spreads(args)) return null;
    const list = exprs(args);
    if (!thisv && list.length && SAME[name]?.(list[0].t)) return list[0];
    const i = emit('libcall', [ ...thisv ? [ thisv ] : [], ...list ], { name, thisv: !!thisv });
    i.t = lib.gives(name);
    return i;
  };
  const exprs = (list, holes = false) => {
    const r = [];
    for (const x of list) r.push(holes && !x ? constant(HOLE) : expr(x));
    return r;
  };
  const expr = (node, name = null) => {
    switch (node.type) {
      case 'Literal':
        if (node.regex) return emit('regexp', [], node);
        if (node.bigint != null) return constant(BigInt(node.bigint));
        return constant(node.value);
      case 'Identifier': return readIdent(node);
      case 'ThisExpression': return readThis(node);
      case 'Holder': return readBinding(node.x._holder);
      case 'CompileError': emit('throw', [ emit('new', [ emit('global', [], node.kind ?? 'SyntaxError'), constant(node.message) ], node) ]); dead(); return undef();
      case 'GlobalCode': {
        const entered = enterScope(node._scope), f = func(node.body);
        const r = node.body._run ? emit('call', [ f, undef() ], { node }) : f;
        leaveScope(entered);
        return r;
      }
      case 'EvalCode': {
        const saved = completion;
        completion = {};
        write(completion, undef());
        const entered = enterScope(node._scope);
        stmt(node.body);
        const r = read(completion);
        leaveScope(entered);
        completion = saved;
        return r;
      }
      case 'FunctionExpression': case 'ArrowFunctionExpression': return func(node, name);
      case 'ClassExpression': return klass(node, name);
      case 'TSAsExpression': case 'TSTypeAssertion': case 'TSNonNullExpression': case 'TSSatisfiesExpression': case 'TSInstantiationExpression': case 'ParenthesizedExpression':
        return lib && node.typeAnnotation ? cast(expr(node.expression, name), declared(node.typeAnnotation)) : expr(node.expression, name);
      case 'TemplateLiteral': {
        let s = constant(node.quasis[0].value.cooked);
        for (let i = 0; i < node.expressions.length; i++) {
          s = emit('bin', [ s, emit('toprim', [ expr(node.expressions[i]) ], 'string') ], '+');
          if (node.quasis[i + 1].value.cooked) s = emit('bin', [ s, constant(node.quasis[i + 1].value.cooked) ], '+');
        }
        return s;
      }
      case 'TaggedTemplateExpression': {
        if (lib && node.tag.type === 'MemberExpression' && isIntrinsic(node.tag) && pathOf(node.tag) === 'comptime.flag') {
          let text = node.quasi.quasis[0].value.raw;
          node.quasi.expressions.forEach((x, n) => { const v = expr(x); if (v.op !== 'const') throw new Error('flag'); text += v.x + node.quasi.quasis[n + 1].value.raw; });
          return emit('flag', [], text);
        }
        if (isRaw(node.tag)) {
          // inline C reads and writes variables by name
          const { quasis, expressions } = node.quasi, c = emit('rawc', exprs(expressions), node);
          const seen = new Set();
          expressions.forEach((x, n) => {
            const b = x._b;
            if (!b || b.kind === 'const' || seen.has(b)) return;
            if (!/&\s*$/.test(quasis[n].value.raw) && !/^(\.\w+)?\s*([-+*/%|&^]|<<|>>)?=[^=]/.test(quasis[n + 1].value.raw) && !/(\+\+|--)\s*$/.test(quasis[n].value.raw) && !/^(\.\w+)?\s*(\+\+|--)/.test(quasis[n + 1].value.raw)) return;
            seen.add(b);
            const out = rt('rawout', [ c ], { n });
            if (lib && b.type) { const t = declared(b.type); if (isInt(t)) out.t = t; }
            writeBinding(b, out);
          });
          return undef();
        }
        const [ f, thisv ] = callee(node.tag);
        return emit('call', [ f, thisv, rt('template', [], { node }), ...exprs(node.quasi.expressions) ], { node });
      }
      case 'ArrayExpression': return arrayOf(node.elements, node);
      case 'ObjectExpression': {
        const keys = [], vals = [], scope = node._scope, home = node._home;
        const entered = scope ? enterScope(scope) : false;
        const simple = p => p.type === 'Property' && p.kind === 'init' && !p.computed && keyOf(p) !== '__proto__';
        let n = node.properties.findIndex(p => !simple(p));
        if (n === -1) n = node.properties.length;
        // methods using super need the object first
        if (home.captured) n = 0;
        for (const p of node.properties.slice(0, n)) {
          const key = keyOf(p), at = keys.indexOf(key), v = expr(p.value, key);
          if (at !== -1) vals[at] = v;
            else { keys.push(key); vals.push(v); }
        }
        const o = emit('object', vals, { node, keys });
        if (home.captured) writeBinding(home, o);
        for (const p of node.properties.slice(n)) {
          if (p.type === 'SpreadElement') { rt('objspread', [ o, expr(p.argument) ]); continue; }
          if (p.computed) {
            const k = rt('tokey', [ expr(p.key) ]);
            if (p.kind === 'init') rt('defelem', [ o, k, named(p.value, k) ]);
              else rt('defmethod', [ o, k, func(p.value) ], { kind: p.kind, e: true });
            continue;
          }
          const key = keyOf(p);
          if (p.kind !== 'init') emit('defmethod', [ o, func(p.value, accessorName(p.kind, key)) ], { key, kind: p.kind, e: true });
            else if (!simple(p)) if (p.shorthand || p.method) rt('defelem', [ o, constant(key), expr(p.value, key) ]); else rt('setproto', [ o, expr(p.value) ]);
            else emit('defprop', [ o, expr(p.value, key) ], key);
        }
        leaveScope(entered);
        return o;
      }
      case 'ChainExpression': {
        const saved = chain, t = {}, end = block();
        chain = { t, end };
        write(t, expr(node.expression));
        jump(end);
        seal(end); start(end);
        chain = saved;
        return read(t);
      }
      case 'MemberExpression':
        if (node.object.type === 'MemberExpression' && node.object.property.name === 'TYPES' && isIntrinsic(node.object)) return constant(TYPES[node.property.name]);
        return target(node).get();
      case 'SequenceExpression': {
        let v;
        for (const x of node.expressions) v = expr(x);
        return v;
      }
      case 'ConditionalExpression': case 'LogicalExpression': {
        const t = {};
        if (node.type === 'ConditionalExpression') {
          const T = block(), F = block(), end = block();
          cond(node.test, T, F);
          seal(T); seal(F);
          start(T); write(t, expr(node.consequent)); jump(end);
          start(F); write(t, expr(node.alternate)); jump(end);
          seal(end); start(end);
          return read(t);
        }
        const R = block(), end = block();
        const l = expr(node.left);
        const op = node.operator;
        const kept = block();
        if (op === '??') {
          const c = emit('bin', [ l, constant(null) ], '==');
          branch(c, R, kept);
        } else if (op === '&&') branch(l, R, kept);
          else branch(l, kept, R);
        start(kept);
        const k = op === '??' ? emit('refine', [ l, constant(null) ], '!=') : emit('refine', [ l ], op === '&&' ? 'falsy' : 'truthy');
        write(t, k);
        jump(end);
        start(R);
        if (node.left.type === 'Identifier') refineVar(node.left, op === '??' ? '==' : op === '&&' ? 'truthy' : 'falsy', op === '??' ? constant(null) : null);
        write(t, expr(node.right));
        jump(end);
        seal(end); start(end);
        return read(t);
      }
      case 'UnaryExpression': {
        const op = node.operator, arg = skip(node.argument);
        if (op === 'delete') {
          if (arg.type === 'ChainExpression') {
            const saved = chain, t = {}, end = block();
            chain = { t, end };
            write(t, expr({ type: 'UnaryExpression', operator: 'delete', argument: arg.expression }));
            jump(end); seal(end); start(end);
            chain = saved;
            return emit('bin', [ read(t), constant(false) ], '!==');
          }
          if (arg.type === 'Identifier' && arg._with) return inWith(arg, o => emit('delete', [ o, constant(arg.name) ], { strict: fn.strict }), () => expr({ ...node, argument: { ...arg, _with: null } }));
          if (arg.type === 'Identifier') return arg._b || arg._arguments ? constant(false) : rt('delglobal', [], { key: arg.name });
          if (arg.type !== 'MemberExpression') { expr(arg); return constant(true); }
          if (arg.object.type === 'Super') {
            readThis(arg.object);
            if (arg.computed) expr(arg.property);
            emit('throw', [ emit('new', [ emit('global', [], 'ReferenceError'), constant("Unsupported reference to 'super'") ], node) ]);
            dead();
            return undef();
          }
          const o = expr(arg.object);
          optional(arg, o);
          return emit('delete', [ o, arg.computed ? expr(arg.property) : constant(arg.property.name) ], { strict: fn.strict });
        }
        if (op === 'typeof') {
          if (arg.type === 'Identifier' && !arg._b && !arg._arguments && !arg._with) return emit('typeof', [ arg.name === 'undefined' ? undef() : emit('global', [], { name: arg.name, typeof: true }) ]);
          return emit('typeof', [ expr(arg) ]);
        }
        const v = expr(arg);
        if (op === 'void') return undef();
        return emit('un', [ op === '!' ? v : toPrim(arg, v, 'number') ], op);
      }
      case 'BinaryExpression': {
        const op = node.operator;
        if (op === 'in' && node.left.type === 'PrivateIdentifier') {
          const o = expr(node.right), p = node.left._priv, has = rt('privatein', [ o ], { key: p.key });
          if (!p.brand) return has;
          const t = {}, some = block(), end = block();
          write(t, has);
          branch(has, some, end);
          start(some); write(t, ofBrand(o, p)); jump(end);
          seal(end); start(end);
          return read(t);
        }
        const l = expr(node.left), r = expr(node.right);
        if (op === 'instanceof' || op === 'in') return emit(op, [ l, r ]);
        if (op === '===' || op === '!==' || op === '==' || op === '!=') return emit('bin', [ l, r ], op);
        if (lib && loose(op, l, r)) return emit('bin', [ l, r ], op);
        const hint = op === '+' ? 'default' : 'number';
        return emit('bin', operands(node, l, r, hint), op);
      }
      case 'UpdateExpression': {
        const { get, set } = target(node.argument, true);
        const was = lib ? get() : null;
        if (isInt(was?.t)) {
          const v = raw(node.operator[0], was, constant(1));
          set(v);
          return node.prefix ? v : was;
        }
        const old = emit('un', [ emit('toprim', [ was ?? get() ], 'number') ], '+');
        const v = emit('bin', [ old, constant(node.operator === '++' ? 1 : -1) ], '+');
        old.steps = v.steps = true;
        set(v);
        return node.prefix ? v : old;
      }
      case 'AssignmentExpression': {
        const op = node.operator.slice(0, -1), left = skip(node.left);
        if (left.type === 'ArrayPattern' || left.type === 'ObjectPattern') {
          const v = expr(node.right);
          destructure(left, v, false);
          return v;
        }
        const { get, set } = target(left, node.operator !== '=');
        // (f) = function () {} names nothing
        const name = left.type === 'Identifier' && left.start === node.start ? left.name : null;
        if (op === '') {
          const v = expr(node.right, name);
          // name only for the generated code
          if (left.type !== 'Identifier' && !left.computed && node.right._f) node.right._f.label = left.property.name;
          set(v);
          return v;
        }
        if (op === '&&' || op === '||' || op === '??') {
          const t = {}, R = block(), end = block(), kept = block();
          const l = get();
          if (op === '??') branch(emit('bin', [ l, constant(null) ], '=='), R, kept);
            else if (op === '&&') branch(l, R, kept);
            else branch(l, kept, R);
          start(kept); write(t, l); jump(end);
          start(R);
          const v = expr(node.right, name);
          set(v); write(t, v); jump(end);
          seal(end); start(end);
          return read(t);
        }
        const hint = op === '+' ? 'default' : 'number';
        if (lib) {
          const l = get(), r = expr(node.right), v = emit('bin', loose(op, l, r) ? [ l, r ] : [ emit('toprim', [ l ], hint), toPrim(node.right, r, hint) ], op);
          set(v);
          return v;
        }
        const l = get(), r = expr(node.right);
        const v = emit('bin', operands(node, l, r, hint), op);
        set(v);
        return v;
      }
      case 'CallExpression': {
        const c = skip(node.callee);
        if (c.type === 'Super') return superCall(node);
        const spread = spreads(node.arguments);
        if (lib) {
          const own = libCall(node, c);
          if (own) return own;
        }
        const own = internal(node, c);
        if (own) return own;
        if (isIntrinsic(c) && !spread) return rt('intrinsic', exprs(node.arguments), { callee: c });
        if (c.type === 'MemberExpression' && !c.computed && !c._priv && c.object.type !== 'Super' && !node.optional && !spread) {
          const o = expr(c.object);
          optional(c, o);
          // checked before arguments run
          if (node.arguments.some(x => !/^(Identifier|Literal|ThisExpression|ArrowFunctionExpression|FunctionExpression|TemplateElement)$/.test(x.type))) rt('coercible', [ o ]);
          // not looked up, callbacks can have one of their own
          if (lib && c.property.name === 'call') { const [ self = undef(), ...args ] = exprs(node.arguments); return emit('call', [ o, self, ...args ], { node }); }
          const method = methodOf(o, c.property.name);
          if (method) {
            const i = emit('libcall', [ o, ...exprs(node.arguments) ], { name: method, thisv: true });
            i.t = lib.gives(method);
            return i;
          }
          return emit('callm', [ o, ...exprs(node.arguments) ], { key: c.property.name, node });
        }
        const [ f, thisv ] = callee(c);
        optional(node, f);
        if (spread) return emit('callspread', [ f, thisv, arrayOf(node.arguments, node) ], { node });
        return emit('call', [ f, thisv, ...exprs(node.arguments) ], { node });
      }
      case 'NewExpression': {
        const f = expr(node.callee);
        if (spreads(node.arguments)) return emit('newspread', [ f, arrayOf(node.arguments, node) ], { node });
        return emit('new', [ f, ...exprs(node.arguments) ], { node });
      }
      case 'MetaProperty':
        if (node.meta.name === 'new') return node._b ? readBinding(node._b) : fn.program ? undef() : emit('newtarget');
        return rt('importmeta', [], { node });
      case 'ImportExpression': return rt('import', [ expr(node.source) ]);
      case 'AwaitExpression': return await_(expr(node.argument));
      case 'YieldExpression': {
        let v = node.argument ? expr(node.argument) : undef();
        if (node.delegate) return emit('yieldstar', [ v ]);
        if (fn.async) v = await_(v);
        return emit('yield', [ v ]);
      }
    }
    throw new Error('expression ' + node.type);
  };
  const await_ = v => emit('await', [ v ], fn.program ? 'top' : null);

  const branch = (v, T, F) => {
    emit('br', [ v ]);
    link(cur, T);
    link(cur, F);
    seal(T);
    seal(F);
    cur = null;
  };

  const refineVar = (node, how, other = null) => {
    const b = node._b;
    if (!b || inEnv(b) || b.inTry) return;
    if (lib && isInt(read(b).t)) return;
    write(b, emit('refine', other ? [ read(b), other ] : [ read(b) ], how));
  };
  const narrow = (is, type) => {
    const v = is.of, strip = x => { while (x.op === 'refine') x = x.a[0]; return x; };
    if (!v || type === TYPES.undefined || v !== RECEIVER && (inEnv(v) || v.inTry || top(v.scope))) return;
    const x = read(v);
    if (!x.t && strip(x) === strip(is.a[0])) write(v, cast(x, narrowed(type)));
  };
  const operandVar = node => {
    if (node.type === 'AssignmentExpression' && node.operator === '=') return node.left.type === 'Identifier' ? node.left : /Pattern$/.test(node.left.type) ? null : operandVar(node.right);
    if (node.type === 'UpdateExpression' && node.prefix && node.argument.type === 'Identifier') return node.argument;
    if (node.type === 'SequenceExpression') return operandVar(node.expressions.at(-1));
    return node.type === 'Identifier' ? node : null;
  };
  const NEG = { '==': '!=', '!=': '==', '===': '!==', '!==': '===', '<': '!<', '>': '!>', '<=': '!<=', '>=': '!>=', 'instanceof': '!instanceof' };
  const FLIP = { '==': '==', '!=': '!=', '===': '===', '!==': '!==', '<': '>', '>': '<', '<=': '>=', '>=': '<=' };

  // branches on a condition, telling each side what it now knows
  const cond = (node, T, F) => {
    if (node.type === 'UnaryExpression' && node.operator === '!') return cond(node.argument, F, T);
    if (node.type === 'LogicalExpression' && node.operator !== '??') {
      const mid = block();
      if (node.operator === '&&') cond(node.left, mid, F);
        else cond(node.left, T, mid);
      seal(mid);
      start(mid);
      return cond(node.right, T, F);
    }
    const t = block(), f = block();
    if (node.type === 'BinaryExpression' && CMP.has(node.operator)) {
      const op = node.operator;
      let l = expr(node.left);
      const r = expr(node.right);
      let lp = l, rp = r;
      if ('<>'.includes(op[0]) && !(lib && loose(op, l, r))) { lp = toPrim(node.left, l, 'number'); rp = toPrim(node.right, r, 'number'); }
      if (lib && (op === '==' || op === '!=') && l.op === 'intrinsic' && l.x.path === 'type' && r.op === 'const') {
        const [ yes, no ] = op === '==' ? [ T, F ] : [ F, T ];
        if (![ TYPES.undefined, TYPES.number, TYPES.boolean, TYPES.function ].includes(r.x)) {
          const some = block(), none = block();
          branch(emit('flag', [], `hasType.${r.x}`), some, none);
          start(none); jump(no);
          start(some);
        }
        branch(raw('==', l, r), t, f);
        start(t); narrow(l, +r.x); jump(yes);
        start(f); jump(no);
        return;
      }
      const c = op === 'instanceof' ? emit('instanceof', [ l, r ]) : emit('bin', [ lp, rp ], op);
      branch(c, t, f);
      const lv = operandVar(node.left), rv = operandVar(node.right);
      const ty = node.left.type === 'UnaryExpression' && node.left.operator === 'typeof' ? [ node.left.argument, r ] :
        node.right.type === 'UnaryExpression' && node.right.operator === 'typeof' ? [ node.right.argument, l ] : null;
      for (const [ side, neg ] of [ [ t, false ], [ f, true ] ]) {
        start(side);
        if (ty && op[1] === '=') {
          if (ty[0].type === 'Identifier') refineVar(ty[0], (op[0] === '=') !== neg ? 'typeof' : '!typeof', ty[1]);
        } else {
          if (lv && !ty && read1(lv, l)) refineVar(lv, neg ? NEG[op] : op, r);
          if (rv && !ty && op !== 'instanceof' && read1(rv, r)) refineVar(rv, neg ? NEG[FLIP[op]] : FLIP[op], l);
        }
        jump(side === t ? T : F);
      }
      return;
    }
    const v = expr(node);
    branch(v, t, f);
    const vv = operandVar(node);
    for (const [ side, how ] of [ [ t, 'truthy' ], [ f, 'falsy' ] ]) {
      start(side);
      if (vv && read1(vv, v)) refineVar(vv, how);
      jump(side === t ? T : F);
    }
  };
  const read1 = (node, v) => {
    const b = node._b;
    return b && !inEnv(b) && !b.inTry && read(b) === v;
  };

  // dropped unless it leaves
  const finallyBlock = node => {
    const was = completion && read(completion);
    stmt(node);
    if (completion && cur) write(completion, was);
  };
  const unwind = (to, stay = false) => {
    // runs finally blocks and closes iterators up to a target (null: the function)
    for (let i = targets.length - 1; i >= 0; i--) {
      const t = targets[i];
      if (t === to && stay) return;
      if (t.it) {
        if (t.wait) await_(rt('asyncclose', [ t.it ])); else rt('iterclose', [ t.it ]);
      }
      if (t === to) return;
      if (t.kind === 'try') emit('trypop', [], t.mark);
      if (t.finalizer) {
        const saved = targets.splice(i), savedEnvs = envs.splice(t.envs);
        finallyBlock(t.finalizer);
        targets.push(...saved);
        envs.push(...savedEnvs);
        if (!cur) dead();
      }
    }
  };
  const loopBody = (node, labels, cont, end) => {
    targets.push({ kind: 'loop', labels, cont, end });
    stmt(node);
    targets.pop();
    jump(cont);
  };

  const block_ = (list, scope) => {
    const entered = scope ? enterScope(scope) : false;
    if (scope) tdz(scope);
    hoist(list);
    for (const x of list) { stmt(x); if (!cur) dead(); }
    leaveScope(entered);
  };
  const hoist = list => {
    for (let x of list) {
      while (x.type === 'LabeledStatement') x = x.body;
      if (x.type === 'FunctionDeclaration' && x.body) if (x.id._b) writeBinding(x.id._b, func(x)); else rt('setglobal', [ func(x) ], { key: x.id.name, strict: false });
    }
  };

  const stmt = node => {
    const labels = pendingLabels;
    pendingLabels = [];
    if (completion && VALUED.has(node.type)) write(completion, undef());
    switch (node.type) {
      case 'ExpressionStatement':
        if (completion) write(completion, expr(node.expression)); else expr(node.expression);
        return;
      case 'EmptyStatement': case 'DebuggerStatement': return;
      case 'Given': rt('given', [], { list: node.list }); return;
      case 'TSTypeAliasDeclaration': case 'TSInterfaceDeclaration': case 'TSDeclareFunction': case 'TSEnumDeclaration': case 'TSModuleDeclaration': return;
      case 'FunctionDeclaration':
        // sloppy functions in blocks are also variables of the function
        if (node._outer) writeBinding(node._outer, readBinding(node.id._b));
          else if (node._global) rt('setglobal', [ readBinding(node.id._b) ], { key: node.id.name, strict: false });
        return;
      case 'ClassDeclaration': init(node.id, klass(node)); return;
      case 'FieldInit': {
        const x = node.field, key = x.computed ? null : keyOf(x);
        if (key === null) {
          const k = readBinding(x._keyBinding);
          rt('defelem', [ emit('this'), k, node.value ? named(node.value, k) : undef() ]);
        } else emit('defprop', [ emit('this'), node.value ? expr(node.value, x._named ?? (x._priv ? '#' + x.key.name : key)) : undef() ], key);
        return;
      }
      case 'PrivateMethods':
        for (const x of node.cls._methods) if (x._holder) emit('defmethod', [ emit('this'), readBinding(x._holder) ], { key: x._priv.key, kind: x.kind, e: false });
        return;
      case 'WithStatement': {
        const o = rt('toobject', [ expr(node.object) ]), s = node._scope, entered = enterScope(s);
        writeBinding(s.object, o);
        stmt(node.body);
        leaveScope(entered);
        return;
      }
      case 'VariableDeclaration':
        if (node.declare) return;
        for (const d of node.declarations) {
          if (d.id.type !== 'Identifier') { destructure(d.id, expr(d.init), true); continue; }
          if (d.init) {
            const to = d.id._with ? target(d.id) : null, v = expr(d.init, d.id.name);
            if (to) to.set(v); else init(d.id, v);
          } else if (node.kind !== 'var') init(d.id, undef());
        }
        return;
      case 'BlockStatement': return block_(node.body, node._scope);
      case 'IfStatement': {
        const T = block(), F = block(), end = node.alternate ? block() : F;
        cond(node.test, T, F);
        seal(T);
        start(T); stmt(node.consequent); jump(end);
        if (node.alternate) {
          seal(F);
          start(F); stmt(node.alternate); jump(end);
        }
        seal(end); start(end);
        return;
      }
      case 'ReturnStatement': {
        let v = node.argument ? expr(node.argument) : undef();
        if (fn.async && fn.generator && node.argument) v = await_(v);
        unwind(null);
        ret(v);
        dead();
        return;
      }
      case 'ThrowStatement': {
        const { type, callee: c, arguments: args } = node.argument;
        if (lib && type === 'NewExpression' && c.type === 'Identifier' && (!c._b || top(c._b.scope)) && /Error$/.test(c.name) && (args.length === 0 || args.length === 1 && args[0].type === 'Literal' && typeof args[0].value === 'string')) return fail(c.name, args[0]?.value ?? '');
        emit('throw', [ expr(node.argument) ]);
        dead();
        return;
      }
      case 'LabeledStatement': {
        pendingLabels = [ ...labels, node.label.name ];
        if (/^(For|While|DoWhile|Labeled)/.test(node.body.type)) return stmt(node.body);
        pendingLabels = [];
        const end = block(), t = { kind: 'label', labels: [ ...labels, node.label.name ], end };
        targets.push(t); stmt(node.body); targets.pop();
        jump(end); seal(end); start(end);
        return;
      }
      case 'BreakStatement': case 'ContinueStatement': {
        const name = node.label?.name, cont = node.type === 'ContinueStatement';
        const t = targets.findLast(t => name ? t.labels?.includes(name) : cont ? t.kind === 'loop' : t.kind === 'loop' || t.kind === 'switch');
        unwind(t, cont);
        jump(cont ? t.cont : t.end);
        dead();
        return;
      }
      case 'WhileStatement': {
        const head = block(), body = block(), end = block();
        jump(head); start(head);
        cond(node.test, body, end);
        seal(body); start(body);
        loopBody(node.body, labels, head, end);
        seal(head); seal(end); start(end);
        return;
      }
      case 'DoWhileStatement': {
        const body = block(), test = block(), end = block();
        jump(body); start(body);
        loopBody(node.body, labels, test, end);
        seal(test); start(test);
        cond(node.test, body, end);
        seal(body); seal(end); start(end);
        return;
      }
      case 'ForStatement': {
        const entered = enterScope(node._scope);
        tdz(node._scope);
        if (node.init) {
          if (node.init.type === 'VariableDeclaration') stmt(node.init);
            else expr(node.init);
        }
        // closures made by the first part keep its bindings
        if (entered && node.init && makesFunctions(node.init)) write(node._scope, emit('copyenv', [ read(node._scope) ], node._scope));
        const head = block(), body = block(), update = block(), end = block();
        jump(head); start(head);
        if (node.test) cond(node.test, body, end);
          else jump(body);
        seal(body); start(body);
        loopBody(node.body, labels, update, end);
        seal(update); start(update);
        // closures keep each iteration's bindings
        if (entered) write(node._scope, emit('copyenv', [ read(node._scope) ], node._scope));
        if (node.update) expr(node.update);
        jump(head);
        seal(head); seal(end); start(end);
        leaveScope(entered);
        return;
      }
      case 'ForInStatement': case 'ForOfStatement': {
        if (node._scope.bindings.some(b => b.early)) { const e = enterScope(node._scope); tdz(node._scope); node._entered = e; }
        const o = expr(node.right);
        if (node._entered) { leaveScope(true); node._entered = false; }
        const bind = v => {
          if (node.left.type === 'VariableDeclaration') {
            const { id } = node.left.declarations[0];
            if (id._with) target(id).set(v); else destructure(id, v, true);
          } else destructure(node.left, v, false);
        };
        const head = block(), body = block(), update = block(), end = block(), exit = block();
        if (node.type === 'ForOfStatement') {
          const wait = !!node.await;
          const it = rt(wait ? 'asynciter' : 'getiter', [ o ]);
          jump(head); start(head);
          const done = wait ? rt('asyncdone', [ it, await_(rt('asyncnext', [ it ])) ]) : rt('iterstep', [ it ]);
          branch(done, exit, body);
          start(exit); jump(end);
          start(body);
          const v = rt('itervalue', [ it ]);
          const entered = enterScope(node._scope);
          targets.push({ kind: 'loop', labels, cont: update, end, it, wait });
          bind(v);
          stmt(node.body);
          targets.pop();
          jump(update);
          leaveScope(entered);
          seal(update); start(update);
          jump(head);
          seal(head); seal(end); start(end);
          return;
        }
        const list = emit('forinkeys', [ o ], node);
        const i = {};
        write(i, constant(0));
        jump(head); start(head);
        branch(emit('bin', [ read(i), emit('getprop', [ list ], 'length') ], '<'), body, exit);
        start(exit); jump(end);
        start(body);
        const at = emit('refine', [ read(i), emit('getprop', [ list ], 'length') ], '<');
        const k = emit('getelem', [ list, at ], 'sure');
        const there = block(), gone = block();
        const has = emit('forinhas', [ o, k ]);
        has.list = list;
        branch(has, there, gone);
        start(gone); jump(update);
        start(there);
        const entered = enterScope(node._scope);
        bind(k);
        loopBody(node.body, labels, update, end);
        leaveScope(entered);
        seal(update); start(update);
        write(i, emit('bin', [ read(i), constant(1) ], '+'));
        jump(head);
        seal(head); seal(end); start(end);
        return;
      }
      case 'SwitchStatement': {
        const v = expr(node.discriminant);
        const entered = enterScope(node._scope);
        const end = block(), bodies = [];
        for (const _ of node.cases) bodies.push(block());
        tdz(node._scope);
        for (const c of node.cases) hoist(c.consequent);
        let def = end, at = 0;
        for (const c of node.cases) {
          const body = bodies[at++];
          if (!c.test) { def = body; continue; }
          const next = block(), hit = block();
          if (lib && v.op === 'intrinsic' && v.x.path === 'type') {
            const t = expr(c.test);
            if (t.op === 'const') { const some = block(); branch(emit('flag', [], `hasType.${t.x}`), some, next); start(some); }
          }
          const is = expr(c.test);
          branch(emit('bin', [ v, is ], '==='), hit, next);
          start(hit);
          if (lib && v.op === 'intrinsic' && v.x.path === 'type' && is.op === 'const') narrow(v, +is.x);
          jump(body);
          start(next);
        }
        jump(def);
        targets.push({ kind: 'switch', labels, end });
        at = 0;
        for (const c of node.cases) {
          const body = bodies[at++];
          seal(body); start(body);
          for (const x of c.consequent) { stmt(x); if (!cur) dead(); }
          jump(bodies[at] ?? end);
        }
        targets.pop();
        seal(end); start(end);
        leaveScope(entered);
        return;
      }
      case 'TryStatement': {
        const end = block();
        // protect: { finalizer } or the handler alone
        const guard = (body, finalizer, handler) => {
          const mark = { n: 0, finalizer: !!finalizer }, t = { kind: 'try', finalizer, envs: envs.length, mark };
          const B = block(), H = block();
          emit('trypush', [], mark);
          link(cur, B); link(cur, H);
          seal(B); seal(H);
          targets.push(t);
          start(B);
          body();
          targets.pop();
          emit('trypop', [], mark);
          const done = finalizer ? block() : end;
          jump(done);
          start(H);
          handler(emit('catch', [], mark));
          if (!finalizer) return;
          seal(done); start(done);
          finallyBlock(finalizer);
          jump(end);
        };
        const inner = () => guard(() => stmt(node.block), null, e => {
          const h = node.handler;
          const entered = enterScope(h._scope);
          if (h.param) destructure(h.param, e, true);
          stmt(h.body);
          leaveScope(entered);
          jump(end);
        });
        if (!node.finalizer) inner();
        else {
          guard(() => {
            if (node.handler) stmt({ type: 'TryStatement', block: node.block, handler: node.handler });
              else stmt(node.block);
          }, node.finalizer, e => {
            finallyBlock(node.finalizer);
            emit('throw', [ e ]);
            cur = null;
          });
        }
        seal(end); start(end);
        return;
      }
    }
    throw new Error('statement ' + node.type);
  };
  const ret = v => emit('ret', [ lib && fn.constructed ? own('__Porffor_constructed', [ v, emit('newtarget'), emit('global', [], fn.constructed) ]) : fn.kind === 'derived' ? rt('ctorret', [ v, readBinding(fn.thisBinding) ]) : v ]);

  const entry = block();
  entry.sealed = true;
  start(entry);
  write('env', emit('env'));
  if (fn.program) {
    for (const x of body) { stmt(x); if (!cur) dead(); }
  } else {
    if (fn.selfBinding) {
      const s = fn.selfBinding.scope;
      if (s.env.length) enterScope(s);
      writeBinding(fn.selfBinding, emit('self'));
    }
    enterScope(fn.scope);
    if (lib && fn.shared && fn.usesThis) write(RECEIVER, fn.method && fn.thisType ? receiver() : cast(emit('this'), fn.thisType));
    if (fn.thisBinding && fn.kind !== 'derived') writeBinding(fn.thisBinding, ownThis());
    if (fn['%arguments']) writeBinding(fn['%arguments'], emit('arguments'));
    if (fn['%newtarget']) writeBinding(fn['%newtarget'], emit('newtarget'));
    tdz(fn.scope);
    fn.params.forEach((b, i) => {
      const p = node.params[i], rest = p.type === 'RestElement';
      const shared = lib && fn.shared;
      let v = rest && !shared ? rt('restargs', [], { from: i, node: p }) : emit('param', [], i);
      if (lib && rest) v.t = valueOf(TYPES.array); else if (shared && b.type && p.type === 'Identifier') v.t = declared(b.type);
      if (p.type === 'AssignmentPattern') v = defaulted(v, p.right, p.left.name ?? null);
      const id = rest ? p.argument : p.type === 'AssignmentPattern' ? p.left : p;
      if (id.type === 'Identifier') writeBinding(b, v);
        else destructure(id, v, true);
    });
    if (fn.inner) {
      enterScope(fn.inner);
      tdz(fn.inner);
      for (const [ b, p ] of fn.copies) writeBinding(b, readBinding(p));
    }
    if (fn.generator) emit('genstart');
    if (fn.kind === 'constructor' && fn.cls._fieldsBinding) emit('call', [ readBinding(fn.cls._fieldsBinding), emit('this') ], { node: fn.cls._fields });
    if (node.body.type !== 'BlockStatement') ret(expr(node.body));
    else {
      hoist(node.body.body);
      for (const x of node.body.body) { stmt(x); if (!cur) dead(); }
    }
  }
  if (!cur.last() || !isTerm(cur.last().op)) ret(undef());

  const ssa = finish(blocks);
  // inline c looks at what its variables are given
  if (!lib && !ssa.ops.has('rawc')) {
    if (fn.program) node.body = node.body.filter(x => x._builtinShadow); else node.body = BUILT;
    // nodes left in it only tell places apart
    for (const { x } of ssa.instrs) {
      const n = x?.node ?? x;
      if (n?.type === 'CallExpression' || n?.type === 'NewExpression') n.callee = n.arguments = null;
        else if (n?.type === 'ObjectExpression') n.properties = null;
        else if (n?.type === 'ArrayExpression') n.elements = null;
    }
  }
  return ssa;
};

const isTerm = op => op === 'jmp' || op === 'br' || op === 'ret' || op === 'throw' || op === 'trypush';

// drops unreachable blocks and redundant phis, numbers the rest
const finish = blocks => {
  let seen, order;
  const visit = succs => {
    seen = new Set([ blocks[0] ]); order = [];
    const stack = [ { block: blocks[0], next: succs(blocks[0]), at: 0 } ];
    while (stack.length) {
      const top = stack.at(-1);
      if (top.at < top.next.length) {
        const s = top.next[top.at++];
        if (!seen.has(s)) { seen.add(s); stack.push({ block: s, next: succs(s), at: 0 }); }
      } else { order.push(top.block); stack.pop(); }
    }
    order.reverse();
    order.forEach((b, i) => b.id = i);
  };
  visit(b => b.succs);
  // loops stay together, taken branches come first
  const depth = new Map(), loops = new Map();
  for (const h of order) for (const p of h.preds) {
    if (!seen.has(p) || p.id < h.id) continue;
    const set = loops.get(h) ?? new Set([ h ]), work = [ p ];
    while (work.length) { const b = work.pop(); if (!set.has(b)) { set.add(b); for (const q of b.preds) if (seen.has(q)) work.push(q); } }
    loops.set(h, set);
  }
  for (const set of loops.values()) for (const b of set) depth.set(b, (depth.get(b) ?? 0) + 1);
  visit(b => b.succs.length < 2 ? b.succs : b.succs.toReversed().sort((x, y) => (depth.get(x) ?? 0) - (depth.get(y) ?? 0)));
  for (const b of order) {
    if (!b.sealed) throw new Error('block left open');
    if (b.preds.every(p => seen.has(p))) continue;
    const keep = b.preds.map(p => seen.has(p));
    b.preds = b.preds.filter((_, i) => keep[i]);
    for (const phi of b.phis) phi.a = phi.a.filter((_, i) => keep[i]);
  }

  const replaced = new Map();
  const get = v => {
    let r = v;
    while (replaced.has(r)) r = replaced.get(r);
    return r;
  };
  // a phi that goes away can make those using it redundant
  const users = new Map(), queue = [];
  for (const b of order) for (const phi of b.phis) {
    queue.push(phi);
    for (const v of phi.a) if (v.op === 'phi' && v !== phi) { const l = users.get(v); if (l) l.push(phi); else users.set(v, [ phi ]); }
  }
  while (queue.length) {
    const phi = queue.pop();
    if (replaced.has(phi)) continue;
    let same = null, trivial = true;
    for (let i = 0; i < phi.a.length; i++) {
      const v = phi.a[i] = get(phi.a[i]);
      if (v === phi || v === same) continue;
      if (same) { trivial = false; } else same = v;
    }
    if (!trivial || !same) continue;
    replaced.set(phi, same);
    const l = users.get(phi);
    if (!l) continue;
    queue.push(...l);
    if (same.op === 'phi') { const m = users.get(same); if (m) m.push(...l); else users.set(same, l); }
  }
  let id = 0, edges = 0;
  const instrs = [], ops = new Set();
  order.forEach((b, i) => {
    b.id = i;
    b.first = edges;
    edges += b.preds.length;
    b.phis = b.phis.filter(p => !replaced.has(p));
    for (const x of b.phis.concat(b.ins)) {
      x.id = id++;
      x.b = b;
      x.uses = NONE;
      instrs.push(x);
      ops.add(x.op);
    }
    b.vars = null;
  });
  for (const x of instrs) {
    if (replaced.size) x.a = x.a.map(get);
    const { a } = x;
    for (let n = 0; n < a.length; n++) if (n === 0 || a.indexOf(a[n]) === n) { const y = a[n]; if (y.uses === NONE) y.uses = [ x ]; else y.uses.push(x); }
  }
  return { blocks: order, instrs, ops, edges, makes: undefined, scopes: undefined, looped: undefined, checked: undefined, sees: undefined, calls: undefined, tries: undefined };
};

// enclosing try blocks per instruction, outermost first
export const tries = ssa => {
  if (ssa.tries) return ssa.tries;
  const stacks = ssa.tries = new Map(), work = [ [ ssa.blocks[0], [] ] ], seen = new Set();
  while (work.length) {
    let [ b, s ] = work.pop();
    if (seen.has(b)) continue;
    seen.add(b);
    for (const x of b.ins) {
      stacks.set(x, s);
      if (x.op === 'trypop') s = s.slice(0, s.indexOf(x.x));
    }
    const last = b.ins.at(-1);
    b.succs.forEach((t, k) => work.push([ t, last.op === 'trypush' && k === 0 ? [ ...s, last.x ] : s ]));
  }
  return stacks;
};

// which writes a read of a variable kept in memory can see, handlers see any in the try block
export const reaching = ssa => {
  const reads = new Map(), { blocks } = ssa; // null for what the variable starts as
  if (!ssa.ops.has('getmem')) return reads;
  const inside = push => {
    const out = new Map(), seen = new Set(), work = [ push.b.succs[0] ];
    while (work.length) {
      const b = work.pop();
      if (seen.has(b)) continue;
      seen.add(b);
      let left = false;
      for (const i of b.ins) {
        if (i.op === 'trypop' && i.x === push.x) { left = true; break; }
        if (i.op === 'setmem') { const l = out.get(i.x); if (l) l.add(i); else out.set(i.x, new Set([ i ])); }
      }
      if (!left) work.push(...b.succs);
    }
    return out;
  };
  const start = new Set([ null ]), out = new Map(), handlers = new Map();
  for (const b of blocks) for (const i of b.ins) if (i.op === 'trypush') handlers.set(b.succs[1], inside(i));
  const into = b => {
    const at = new Map();
    const add = (v, l) => { const s = at.get(v); if (s) for (const x of l) s.add(x); else at.set(v, new Set(l)); };
    for (const p of b.preds) { const o = out.get(p); if (o) for (const [ v, l ] of o) add(v, l); }
    // written on some ways here only
    const ways = b.preds.filter(p => out.has(p));
    for (const v of at.keys()) if (b.id === 0 || ways.some(p => !out.get(p).has(v))) add(v, start);
    const more = handlers.get(b);
    if (more) for (const [ v, l ] of more) { if (!at.has(v)) add(v, start); add(v, l); }
    return at;
  };
  const same = (x, y) => x && x.size === y.size && [ ...x ].every(([ v, l ]) => { const m = y.get(v); return m && m.size === l.size && [ ...l ].every(i => m.has(i)); });
  const go = (b, at, mark) => {
    for (const i of b.ins) {
      if (mark && i.op === 'getmem') reads.set(i, [ ...at.get(i.x) ?? start ]);
      if (i.op === 'setmem') at.set(i.x, new Set([ i ]));
    }
    return at;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const b of blocks) {
      const o = go(b, into(b), false);
      if (!same(out.get(b), o)) { out.set(b, o); changed = true; }
    }
  }
  for (const b of blocks) go(b, into(b), true);
  return reads;
};
