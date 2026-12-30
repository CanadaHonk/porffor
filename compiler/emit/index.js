// writes analyzed functions as C, one per version
import { litOf, NoClone, WRAPPED, SOME } from '../analyze/index.js';
import { HObj, HOLE } from '../analyze/interp.js';
import { bindsFirst } from './ops.js';
import { ELEMENTS, C_TYPES, buffers, AV, ANY, BOT, U, N, S, I, NAN, NZ, ARGS, O, BIG, SYM, TDZ, BOOL, BOOLEAN, NUM, NIL, UNDEF, STRING, OBJECT, join, constAV, constOf, isBot, isTyped, isPrivate, isSymbolName, symbolName, toNumber, withFlags, objOf, LENGTH, NUMBER, isStatic, mayTrue, mayFalse } from '../analyze/value.js';
import { valueRep, slotRep, SIZE, CTYPE } from './layout.js';
import specialize, { intish } from '../analyze/specialize.js';
import { TYPES } from '../types.js';
import { C } from './c.js';
import { single } from '../library/annotations.js';
import typedHeap, { boxBits, hex, UNDEF_NUM, EL, ELS_TAG, INTS, GAPS } from './heap.js';
import { emitNative } from './natives.js';
import intrinsics, { repOf } from './intrinsics.js';
import library from '../library/index.js';
import { takes } from '../analyze/effects.js';
import { RegexCompiler, REGEX } from './regex.js';
import fallback from './fallback.js';
import strings, { findAppends } from './strings.js';

export const KIND = { __proto__: null, ref: 'ELREF', box: 'ELBOX', i32: 'EL4', b: 'EL4', i64: 'EL8', f64: 'EL8', ti: 'EL8' };
const newArray = (c, kind, n) => n <= 4 ? `arr4_${kind}(${c.cid}, ${c.size}, ${n})` : `arr_new(${c.cid}, ${c.size}, ${kind}, ${n}, ${n + (n & 1)})`;
const IRT = { __proto__: null, b: C.i32, i32: C.i32, ref: C.u32, i64: C.i64, f64: C.f64, ti: C.u64, box: C.u64 };
const f64 = new Float64Array(1), bits64 = new BigUint64Array(f64.buffer);
export const FUNC_B = hex(boxBits(TYPES.function)), ARRAY_B = hex(boxBits(TYPES.array));
const STR_B = [ hex(boxBits(TYPES.string)), hex(boxBits(TYPES.bytestring)) ];

const numBits = v => { f64[0] = v; return v !== v ? 0x7ff8000000000000n : bits64[0]; };
const isInt32 = v => typeof v === 'number' && (v | 0) === v && !Object.is(v, -0);
const TI = 0xFFF9n << 48n;

class Image {
  constructor(em, of = null) {
    this.em = em;
    this.words = of ? of.words : [];
    this.relocs = of ? of.relocs : [];
    this.objs = new Map();
    this.envs = new Map();
    this.roots = of ? of.roots : [];
    this.queue = of ? of.queue : [];
    this.seg = of ? of.seg : em.link.segment();
    if (!of) this.alloc(8);
  }
  alloc(size) {
    const at = this.words.length;
    for (let i = 0; i < size + 7 >> 3; i++) this.words.push(0, 0);
    return at * 4;
  }
  set(at, v) { this.words[at / 4] = v >>> 0; }
  set8(at, v) { this.set(at, Number(v & 0xffffffffn)); this.set(at + 4, Number(v >> 32n)); }
  ref(at, v) {
    if (v === null || v === undefined || v === HOLE) return this.set(at, v === null ? 0 : 1);
    this.relocs.push([ at, 0, this.seg, false, this.obj(v) ]);
  }
  put(at, v, rep) {
    if (v === HOLE) v = undefined;
    if (v === undefined && /^(b|i32|i64)$/.test(rep)) v = 0; // never read
    switch (rep) {
      case 'b': this.set(at, v ? 1 : 0); return;
      case 'i32': this.set(at, v); return;
      case 'i64': this.set8(at, BigInt.asUintN(64, BigInt(v))); return;
      case 'f64': this.set8(at, v === undefined ? UNDEF_NUM : numBits(v)); return;
      case 'ti': this.set8(at, v === undefined ? UNDEF_NUM : isInt32(v) ? TI | BigInt(v >>> 0) : numBits(v)); return;
      case 'ref': this.ref(at, v); this.roots.push(at); return;
      case 'box': this.box(at, v); this.roots.push(at + 1); return;
      case 'jv': {
        this.roots.push(at + 2);
        const type = v === undefined ? TYPES.undefined : v === null ? TYPES.object : typeof v === 'number' ? TYPES.number : typeof v === 'boolean' ? TYPES.boolean : -1;
        this.set8(at, type < 0 ? 0n : numBits(Number(v ?? 0)));
        this.set8(at + 8, BigInt(type < 0 ? TYPES.undefined : type));
        if (type < 0) this.em.lateWides.push([ at, v ]);
        return;
      }
    }
    throw new Error('put ' + rep);
  }
  box(at, v) {
    const { link } = this.em;
    if (typeof v === 'number') return this.set8(at, numBits(v));
    if (typeof v === 'string') {
      const [ type, seg ] = link.string(v);
      if (seg === null) this.set8(at, boxBits(type)); else this.relocs.push([ at, type, seg ]);
      return;
    }
    if (typeof v === 'symbol') { this.em.later(v, `M(Raw8, IMG + ${at}, 0)`); this.set8(at, boxBits(TYPES.undefined)); return; }
    if (!(v instanceof HObj)) return this.set8(at, v === undefined ? boxBits(TYPES.undefined) : v === null ? boxBits(TYPES.object) : boxBits(TYPES.boolean, v ? 1 : 0));
    const c = this.em.a.clsOf(v);
    if (isTyped(c)) return this.relocs.push([ at, TYPES.__porffor_typed, this.seg, false, this.obj(v) ]);
    this.em.later(v, `M(Raw8, IMG + ${at}, 0)`);
    this.set8(at, boxBits(TYPES.undefined));
  }
  obj(o) {
    let p = this.objs.get(o);
    if (p !== undefined) return p;
    const { a, layout } = this.em, c = a.clsOf(o);
    if (!isTyped(c)) throw new Error('static layout of ' + c.name);
    p = this.alloc(c.size);
    this.objs.set(o, p);
    this.queue.push(() => {
      this.set(p, c.cid);
      if (c.kind === 'func' && c.env && layout.dynamic(c.env)) this.env(c.env, p + 4);
      for (const f of layout.fieldsOf(c)) {
        const g = layout.group(f), q = f === c.more ? null : o.props.get(f.name);
        this.put(p + g.off, q ? q.v : f.absent ? this.valueOf(f.def) : undefined, layout.repOf(g));
      }
      if (c.kind === 'array') {
        const e = this.elements(o.elems, layout.repOf(layout.group(c.elem))), n = o.elems.length;
        this.set(p + 4, n); this.set(p + 8, n);
        this.relocs.push([ p + 12, 0, this.seg, false, e ]);
        this.roots.push(p + 12);
      }
    });
    return p;
  }
  elements(list, rep) {
    const e = this.alloc(8 + list.length * SIZE[rep]);
    this.set(e, (ELS_TAG | EL[rep] | (rep === 'ti' && list.every(isInt32) ? INTS : 0) | (list.includes(HOLE) ? GAPS : 0)) >>> 0);
    this.set(e + 4, list.length);
    list.forEach((v, i) => this.put(e + 8 + i * SIZE[rep], v, rep));
    return e;
  }
  valueOf(av) { const k = constOf(av); return k ? k.v : av.sym ? av.sym : av.inst ?? av.o[0].single; }
  env(e, at = null) {
    const all = this.em.a.rootEnv(e);
    let p = this.envs.get(e);
    if (p === undefined) {
      p = this.alloc(Math.max(all.size, 8));
      this.envs.set(e, p);
      this.queue.push(() => {
        if (this.em.layout.dynamic(all)) {
          this.set(p, all.cid);
          const parent = e.env.parent && this.em.a.envOf(e.env.parent);
          if (parent && this.em.layout.dynamic(parent)) this.env(parent, p + 4);
        }
        for (const s of all.slots) {
          const c = e.env.cells.get(s.binding);
          const rep = this.em.layout.repOf(this.em.layout.group(s));
          this.put(p + s.off, c.tdz ? undefined : c.value, rep);
          if (c.tdz && s.binding.early && rep === 'box') this.set8(p + s.off, boxBits(TYPES.__porffor_closureenv));
          if (c.tdz && s.binding.early && rep === 'jv') this.set8(p + s.off + 8, BigInt(TYPES.__porffor_closureenv));
        }
      });
    }
    if (at !== null) { this.relocs.push([ at, 0, this.seg, false, p ]); this.roots.push(at); }
    return p;
  }
  finish() {
    while (this.queue.length) this.queue.pop()();
    const bytes = new Uint8Array(new Uint32Array(this.words).buffer);
    bytes.relocs = this.relocs;
    this.em.link.setSegment(this.seg, bytes);
  }
}

export const cnum = v => {
  if (v !== v) return 'NAN';
  if (v === Infinity) return 'INFINITY';
  if (v === -Infinity) return '-INFINITY';
  if (Object.is(v, -0)) return '-0.0';
  const s = String(v);
  return /[.e]/.test(s) ? s : s + '.0';
};

export class Emitter {
  constructor(a, layout, link, main = null) {
    this.main = main;
    this.entry = main?.entry;
    this.a = a;
    this.layout = layout;
    this.link = link;
    this.image = new Image(this, main?.image);
    this.regexps = main?.regexps ?? new RegexCompiler();
    this.extra = main?.extra ?? [];
    this.makers = main?.makers ?? new Map();
    this.allocs = new Map();
    this.lateWides = [];
    this.statics = new Map();
    this.helpers = main?.helpers ?? new Map();
    this.queue = [];
    // all are set here so objects have one shape
    this.staticSlots = this.realmRefs = this.realmPaths = this.names = this.records = this.start = this.finished = this.inits = this.uncaught = undefined;
    this.symbolNodes();
  }
  later(o, at) {
    const l = this.statics.get(o);
    if (l) l.push(at); else this.statics.set(o, [ at ]);
  }
  static(o) {
    if (this.main && typeof o === 'symbol') {
      const own = this.a.realm.globals.get('Symbol');
      for (const [ k, p ] of own.props) if (p.v === o) return `\x01Q${this.realmRef(own, k)}\x01`;
    }
    let at = (this.staticSlots ??= new Map()).get(o);
    if (at === undefined) {
      this.staticSlots.set(o, at = this.image.alloc(8));
      this.image.put(at, o, 'box');
      // a function finds its prototype by itself
      const f = typeof o === 'symbol' ? null : o.props.get('constructor')?.v;
      if (f instanceof HObj && f.fn && f.props.get('prototype')?.v === o) this.static(f);
    }
    return `M(Raw8, IMG + ${at}, 0)`;
  }

  rep(slot) { return this.layout.repOf(this.layout.group(slot)); }
  struct(slot) { return 'G' + this.layout.group(slot).id; }

  recorded(f, o) {
    const first = (this.records ??= new Map()).get(f);
    if (!first) this.records.set(f, o);
    return !first || first === o;
  }
  literal(av, rep) {
    const k = constOf(av);
    if (av.sym) return rep === 'jv' ? unpacked(this.static(av.sym), av) : this.static(av.sym);
    if (!k) {
      const o = av.inst ?? av.o[0].single, c = this.a.clsOf(o);
      if (isTyped(c)) return rep === 'ref' ? `(IMG + ${this.image.obj(o)})` : `(TYPED_B | (IMG + ${this.image.obj(o)}))`;
      if (c.realm) return `\x01Q${this.realmRef(o)}\x01`;
      if (c.kind === 'func') {
        const f = this.genericOf(c);
        const p = o.props.get('prototype')?.v, own = k => k !== 'prototype';
        if (o.proto !== this.a.realm.FunctionPrototype || [ ...o.props.keys() ].some(own) || o.props.has('prototype') && !(p instanceof HObj) || p instanceof HObj && (p.protoOf !== o || p.props.size > 1 || p.proto !== this.a.realm.ObjectPrototype) || c.env && this.layout.dynamic(c.env)) this.static(o);
        // the first closure uses the record its code comes with
        return this.recorded(f, o) ? `(${FUNC_B} | \x01R${f.index}\x01)` : this.static(o);
      }
      return this.static(o);
    }
    const v = k.v;
    switch (rep) {
      case 'b': return v ? '1' : '0';
      case 'ref': return v === null ? '0u' : '1u';
      case 'jv': return v === undefined ? 'JV_UNDEFINED' : unpacked(this.literal(av, 'box'), av);
      case 'i32': return v === -(2 ** 31) ? '(-2147483647-1)' : `${v}`;
      case 'i64': return `${v}ll`;
      case 'f64': return v === undefined ? 'UNDEF_D' : cnum(v);
      case 'ti': return v === undefined ? 'UNDEF_N' : isInt32(v) ? `BI(${v})` : hex(numBits(v));
      case 'box':
        if (v === undefined) return 'JV_UNDEFINED_BITS';
        if (v === null) return 'NULL_B';
        if (typeof v === 'boolean') return v ? '(BOOL_B | 1)' : 'BOOL_B';
        if (Object.is(v, 0)) return 'JV_ZERO_BITS';
        if (typeof v === 'number') return hex(numBits(v));
        return this.str(v);
    }
    throw new Error('literal ' + rep);
  }
  str(s) {
    const [ type, seg ] = this.link.string(s);
    return seg === null ? hex(boxBits(type)) : `(${STR_B[+(type === TYPES.bytestring)]} | \x01D${seg}\x01)`;
  }
  constV(v) { const av = constAV(v), rep = valueRep(av); return { av, rep, code: this.literal(av, rep) }; }
  realmRef(o, key = null) {
    const l = this.realmRefs ??= [];
    let n = l.findIndex(x => x.o === o && x.key === key);
    if (n === -1) n = l.push({ o, key }) - 1;
    return n;
  }

  conv(v, to, toAv = null) {
    if (v.rep === 'jv' && to === 'jv') return v.code;
    if (v.rep === 'jv') v = { ...v, rep: 'box', code: `${packer(v.av)}(${v.code})` };
    if (to === 'jv') {
      if (this.layout.isConst(v.av) && typeof constOf(v.av)?.v === 'number') return `porf_box_num(${this.literal(v.av, 'f64')})`;
      if (v.rep === 'i32' || v.rep === 'i64' || v.rep === 'f64' && !(v.av.f & U)) return `porf_box_num(${v.rep === 'f64' ? v.code : `(f64)(${v.code})`})`;
      const type = v.rep === 'box' && !/^(?:porf_pack|pk_obj|pk_num)\(\w+\)$/.test(v.code) ? single(v.t) : v.rep === 'b' && !this.layout.isConst(v.av) ? TYPES.boolean : null;
      return type === null ? unpacked(this.conv(v, 'box', toAv), v.av) : `porf_box((f64)(u32)(${v.code}), ${type})`;
    }
    const { rep, code, av } = v;
    if (rep === 'x' || to === 'x') return to === 'f64' ? '0.0' : '0';
    if (this.layout.isConst(av) && to !== rep) {
      const k = constOf(av);
      if (!k) return this.literal(av, to);
      const n = typeof k.v === 'number';
      if (to === 'box' || to === 'ref' && k.v == null || (to === 'f64' || to === 'ti') && (n || k.v === undefined) || /^i/.test(to) && Number.isInteger(k.v) || to === 'b' && typeof k.v === 'boolean') return this.literal(av, to);
    }
    if (rep === to) {
      // a NaN from arithmetic could look like undefined
      if (to === 'f64' && toAv && toAv.f & U && av.f & NAN && !(av.f & U)) return `CANON(${code})`;
      return code;
    }
    const U_ = av.f & U;
    switch (to) {
      case 'box':
        switch (rep) {
          case 'i32': case 'i64': return `BD((double)${code})`;
          case 'b': return `(BOOL_B | (u64)${code})`;
          case 'ref': return av.f & NIL ? `BREF(${code})` : `(TYPED_B | ${code})`;
          case 'f64': return U_ ? `BDU(${code})` : av.f & NAN ? `BDC(${code})` : `BD(${code})`;
          case 'ti': return U_ ? `BDU(TD(${code}))` : `BD(TD(${code}))`;
        }
        break;
      case 'f64':
        switch (rep) {
          case 'i32': case 'i64': case 'b': return `(double)${code}`;
          case 'ref': return 'UNDEF_D';
          case 'ti': return `TD(${code})`;
          case 'box': return U_ ? `UDU(${code})` : `UD(${code})`;
        }
        break;
      case 'ti':
        switch (rep) {
          case 'i32': case 'b': return `BI(${code})`;
          case 'i64': return `BL(${code})`;
          case 'ref': return 'UNDEF_N';
          case 'f64': return U_ ? `BNU(${code})` : `BN(${code})`;
          case 'box': return `BNU(UDU(${code}))`;
        }
        break;
      case 'i32':
        if (rep === 'box') return `(int)UD(${code})`;
        return `(int)${code}`;
      case 'i64':
        if (rep === 'box') return `(i64)UD(${code})`;
        if (rep === 'ti') return `TL(${code})`;
        return `(i64)${code}`;
      case 'ref':
        if (rep === 'box') return av.f & NIL ? `UREF(${code})` : `(u32)${code}`;
        if (rep === 'f64' || rep === 'ti') return 'UNDEF';
        return '0u';
      case 'b':
        if (rep === 'box') return `(int)(u32)${code}`;
        return '0';
    }
    throw new Error(`${rep} to ${to}`);
  }

  allocator(c) {
    let f = this.allocs.get(c);
    if (f) return f;
    f = `new${c.cid}_${c.name.replace(/\W/g, '_')}`;
    this.allocs.set(c, f);
    let s = `static inline __attribute__((always_inline)) u32 ${f}(void) { u32 p = ALLOC(${c.size}); CID(p) = ${c.cid};`;
    const done = new Set();
    for (const x of this.layout.fieldsOf(c)) {
      const g = this.layout.group(x), rep = this.layout.repOf(g);
      if (done.has(g)) continue;
      done.add(g);
      if (x.absent && !x.def.o.some(o => o.realm)) { const r = valueRep(x.def); s += ` M(G${g.id}, p, ${g.off}) = ${this.conv({ av: x.def, rep: r, code: this.literal(x.def, r) }, rep, g.av)};`; }
        else if (rep === 'ref' || rep === 'box') s += ` M(G${g.id}, p, ${g.off}) = 0;`;
    }
    this.makers.set(f, s + ' return p; }\n');
    return f;
  }

  signature(c) {
    if (c.sig) return c.sig;
    const { layout, link } = this, { fn } = c;
    const has = op => c.ssa.ops.has(op) && c.ssa.instrs.some(i => i.op === op && c.reach[i.b.id]);
    const p = [], sig = c.sig = { params: p, ret: null, generic: c.generic || fn.async || fn.generator };
    const dynamic = c.env && layout.dynamic(c.env);
    const name = (fn.name || fn.label || (fn.program ? 'main' : 'anonymous')).replace(/[^\w$]/g, '_');
    if (sig.generic) {
      const add = (name, kind, type = C.jsval) => p.push({ name, rep: 'box', kind, type, jsval: type === C.jsval });
      if (has('self') || fn.generator && c.cls?.loose) add('#callee', 'self');
      if (dynamic) p.push({ name: '#env', rep: 'ref', kind: 'env', type: C.ptr });
      sig.constructs = fn.constructs && !fn.async && !fn.generator;
      if (sig.constructs) { add('#newtarget', 'newt'); add('#this', 'this'); }
        else if (fn.usesThis && !fn.arrow || fn.kind === 'method') { add('#this', 'this'); sig.method = true; }
      const n = fn.rest ?? fn.params.length;
      for (let k = 0; k < n; k++) { add('a' + k, 'arg'); p.at(-1).n = k; p.at(-1).slot = c.args[k]; }
      if (fn.rest !== null) add('#rest', 'rest');
      if (c.all) add('#allargs', 'all');
      sig.ret = 'box';
      sig.wide = true;
    } else {
      if (dynamic) p.push({ name: '#e', rep: 'ref', kind: 'env' });
      const slot = (s, name, kind, n) => {
        if (isBot(s.av) || layout.isConst(s.av)) return;
        const rep = slotRep(s.av, !!s.nz);
        p.push({ name, rep, kind, slot: s, n, jsval: rep === 'box' && (s.av.f & (O | BIG | SYM)) !== 0 });
      };
      if (has('self')) slot(c.self, '#f', 'self');
      if (has('newtarget') || has('super') || has('superspread')) slot(c.newt, '#n', 'newt');
      if (fn.usesThis || fn.kind === 'derived') slot(c.thisv, '#t', 'this');
      if (c.argcs) p.push({ name: '#argc', rep: 'i32', kind: 'argc' });
      const n = fn.rest ?? c.args.length;
      for (let k = 0; k < n; k++) slot(c.args[k], '#a' + k, 'arg', k);
      if (fn.rest !== null && this.restOf(c)) p.push({ name: '#rest', rep: isTyped(this.restOf(c)) ? 'ref' : 'box', kind: 'rest' });
      if (c.all) p.push({ name: '#all', rep: 'box', kind: 'all' });
      sig.ret = isBot(c.ret.av) || layout.isConst(c.ret.av) || fn.program ? null : slotRep(c.ret.av, !!c.ret.nz);
      sig.wide = sig.ret === 'box' && (c.ret.av.f & (O | BIG | SYM)) !== 0;
      for (const x of p) x.type = x.jsval ? C.jsval : IRT[x.rep];
    }
    for (const x of p) x.code = x.name[0] === '#' ? 't' + x.name.slice(1) : 'v_' + x.name;
    const f = sig.f = link.newFunc({
      name: fn.program ? null : `${name}${c.id}`, params: p.map(x => ({ name: x.name, type: x.type })), retType: sig.generic || sig.wide ? C.jsval : sig.ret ? IRT[sig.ret] : C.none,
      jsName: fn.jsName, jsLength: fn.length, strict: fn.strict, internal: !!this.main, async: !!fn.async, generator: !!fn.generator, arrow: !!fn.arrow || fn.kind === 'method',
      constr: !!sig.constructs, method: !!sig.method, program: !!fn.program, unit: fn.unit ?? null, onlyConstr: !!fn.cls && sig.constructs
    });
    sig.call = `\x01F${f.index}\x01`;
    this.queue.push(c);
    return sig;
  }
  restOf(c) {
    if (c.restCls !== undefined) return c.restCls;
    const i = c.ssa.instrs.find(i => i.op === 'rt' && i.x.name === 'restargs' && c.reach[i.b.id]);
    return c.restCls = i ? c.vals[i.id].o[0] ?? null : null;
  }
  library(c, { params, ret, type }, f) {
    let n = 0;
    const list = params.map(([ name, type ]) => ({ name, type, kind: name === '#this' ? 'this' : name === '#newtarget' ? 'newt' : name === '#allargs' ? 'all' : 'arg', n: /^#(this|newtarget|allargs)$/.test(name) ? -1 : n++, code: name[0] === '#' ? 't' + name.slice(1) : 'v_' + name }));
    c.sig = { library: true, generic: true, params: list, ret, type, f };
    this.signed(c);
    const b = new Body(this, c, c, null);
    b.write(f);
    b.guard(f);
    while (this.queue.length) this.emitClone(this.queue.pop());
  }
  genericOf(cls) {
    this.link.uses(TYPES.function);
    const c = this.a.genericClone(cls);
    if (!c) throw new Error('no general version of ' + cls.name);
    const { f } = this.signature(c);
    this.link.useFunction(f);
    return f;
  }

  run() {
    const { a } = this;
    if (a.ownIterators) this.link.patchArrayIterator();
    findAppends(this);
    // a method can be on several types, added when nothing new can be
    const given = new Set(), asked = new Set(), of = name => name.replace(/^__\w+?_prototype_/, '');
    if (a.standIns.size) this.link.standIn = (name, look = false) => {
      if (look) return given.has(name);
      if (!a.standIns.has(name) || this.finished && !given.has(name)) return null;
      given.add(name); asked.add(of(name));
      return this.genericOf(a.standIns.get(name));
    };
    this.link.askAll = of => { if (!this.finished) for (const x of a.standIns.keys()) if (x.startsWith(of + '_')) this.link.standIn(x); };
    this.link.ask = name => { if (a.standIns.has(name)) asked.add(of(name)); };
    this.replacements();
    this.signature(a.main);
    if ([ ...a.uncaught ?? [] ].some(isTyped)) this.uncaught = this.typedStr();
    for (;;) {
      while (this.queue.length) this.emitClone(this.queue.pop());
      this.image.finish();
      if (this.startup()) continue;
      for (const name of a.standIns.keys()) if (!given.has(name) && asked.has(of(name)) && this.link.usesType(name)) {
        given.add(name);
        this.genericOf(a.standIns.get(name));
      }
      if (!this.queue.length) break;
    }
    this.finished = true;
    return a.main.sig.f;
  }
  signed(c) {
    if (!this.main) return;
    c.nz = new Uint8Array(c.ssa.instrs.length).fill(1);
    for (const [ , s ] of c.mem ?? []) s.nz = true;
  }
  emitClone(c) {
    this.signed(c);
    if (c.generic && !c.awake) {
      const b = new Body(this, c, c, null);
      b.begin(c.sig.f);
      b.line(b.throwText('Error', `${c.fn.jsName || 'a function'} was called by code taken not to`));
      b.line('__builtin_unreachable();');
      return b.flush();
    }
    const slow = new Body(this, c, c, null), { f } = c.sig;
    if (bindsFirst(c.fn)) f.coroInit = true;
    const made = this.main || isWrapper(c) ? null : specialize(this.a, c), fast = made ? new Body(this, c, made, slow) : null;
    if (!fast) return slow.write(f);
    fast.write(f);
    if (!fast.exits.length) return;
    slow.writeSlow(fast, c.slowFunc);
  }
  slowOf(c) {
    if (!c.slowFunc && c.sig.generic && c.ssa.ops.has('this')) new Body(this, c, c, null).settleThis(c.sig.f);
    return c.slowFunc ??= this.link.newFunc({ name: `${c.sig.f.name}_slow`, cold: true, params: [ { name: '#at', type: C.i32 }, { name: '#L', type: C.u64 } ], retType: c.sig.f.retType, unit: c.sig.f.unit, strict: c.fn.strict, method: true, keepsThis: true });
  }

  header(library = null) {
    const { layout, image } = this;
    const types = [], slots = [];
    const mask = list => {
      let refs = 0n, boxes = 0n;
      list = list.filter(x => x[1] === 'ref' || x[1] === 'box' || x[1] === 'jv');
      if (list.some(x => x[0] >= 256 || x[1] === 'jv')) {
        slots.push(...list.map(([ off, rep ]) => off / 4 | (rep === 'box' ? 0x8000 : rep === 'jv' ? 0x4000 : 0)));
        return `{1,${slots.length - list.length},${list.length}}`;
      }
      for (const [ off, rep ] of list) if (rep === 'ref') refs |= 1n << BigInt(off / 4); else boxes |= 1n << BigInt(off / 4);
      return `{0,${hex(refs)},${hex(boxes)}}`;
    };
    const last = library?.layout ?? layout, groups = library ? [ ...layout.groups, ...last.groups ] : layout.groups;
    for (const c of layout.types) {
      const l = layout.fieldsOf(c).map(f => [ layout.group(f).off, layout.repOf(layout.group(f)) ]);
      if (c.kind === 'array') l.push([ 12, 'ref' ]);
      if (c.match && c.asked) l.push([ 24, 'box' ]);
      if (c.kind === 'func') l.push([ 4, 'ref' ]);
      types[c.cid] = mask(l);
    }
    for (const l of new Set([ layout, last ])) for (const e of l.envs) types[e.cid] = mask([ [ 4, 'ref' ], ...e.slots.map(s => [ s.off, l.repOf(l.group(s)) ]) ]);
    const { regexps } = this, text = headOf({
      seg: image.seg, types: Array.from({ length: last.cid }, (_, i) => types[i] ?? '{0}'), slots: slots.length ? slots : [ 0 ], roots: [ 0, ...image.roots ], used: this.link.types,
      tables: regexps.done.size ? regexps.tables() : null, matchers: regexps.text, extra: this.extra.map(x => x.text).join('\n')
    });
    return { text, matchers: this.regexps.text, kinds: new Map(groups.map(g => [ g.id, CTYPE[layout.repOf(g)] ])), makers: this.makers };
  }
}

// only keeps text, so the rest can be freed before static data is placed
const headOf = ({ seg, types, slots, roots, used, tables, matchers, extra }) => (offsets, split) =>
  `#define IMG ${offsets[seg]}u\n` + typedHeap({ types, slots, roots, image: 'IMG', used }) + (tables === null ? '' : REGEX + tables + '\n' + (split ? '' : matchers.join('\n') + '\n')) +
    extra.replace(/\x01D(\d+)\x01/g, (_, n) => `${offsets[n]}u`) + '\n';

const EFFECTS = new Set([ 'setprop', 'setelem', 'setvar', 'setmem', 'call', 'callm', 'callspread', 'new', 'newspread', 'super', 'superspread', 'ret', 'throw', 'trypush', 'trypop', 'catch',
  'delete', 'defprop', 'defmethod', 'await', 'yield', 'yieldstar', 'genstart', 'rawc', 'class', 'libset', 'libcall', 'setrawlen', 'setrawelem', 'anyelem' ]);
const QUIET = new Set([ 'setname', 'restargs', 'privatein', 'rawout', 'protoget', 'ctorret', 'toobject', 'itervalue', 'template', 'importmeta' ]);

const NO_LOOPS = new Uint16Array(0);
// a whole library in a function
const isWrapper = c => c.ssa.instrs.length > 4000 && !c.fn.cls && !c.fn.generator && !c.fn.async && !c.ssa.blocks.some(b => b.preds.some(p => p.id >= b.id));
export class Body {
  constructor(em, c, v, slow) {
    this.em = em;
    this.a = em.a;
    this.link = em.link;
    this.layout = em.layout;
    this.c = c;
    this.v = v;
    this.slow = slow; // the general version, when this is the fast one
    this.lines = [];
    this.count = 0;
    this.reps = new Array(c.ssa.instrs.length).fill(undefined);
    this.lows = new Map();
    this.wides = new Map();
    this.exits = [];
    this.temps = 0;
    this.fast = slow !== null;
    // all are set here so objects have one shape
    this.f = this.first = this.used = this.at = this.out = this.liveIn = this.tracked = this.folded = this.loops = this.depths = this.views = this.extended = this.growing = this.clean = this.cuts = this.range = this.falls = this.proofs = this.tries = this.tryStacks = undefined;
    this.entries = this.results = this.moreVars = this.points = this.iters = this.reads = this.dom = this.sums = this.shown = this.on = undefined;
    this.mark();
    this.findFolds();
  }

  // one to write some of the same code elsewhere with
  apart() {
    const b = new Body(this.em, this.c, this.v, this.slow);
    b.reps = this.reps; b.lows = this.lows; b.wides = this.wides; b.exits = this.exits; b.temps = this.temps; b.fast = this.fast;
    b.f = this.f; b.first = this.first; b.used = this.used; b.at = this.at; b.out = this.out; b.liveIn = this.liveIn;
    b.tracked = this.tracked; b.folded = this.folded; b.loops = this.loops; b.depths = this.depths; b.views = this.views; b.extended = this.extended;
    b.growing = this.growing; b.clean = this.clean; b.cuts = this.cuts; b.range = this.range; b.falls = this.falls; b.proofs = this.proofs;
    b.tries = this.tries; b.tryStacks = this.tryStacks; b.entries = this.entries; b.results = this.results; b.moreVars = this.moreVars; b.points = this.points;
    b.iters = this.iters; b.reads = this.reads; b.dom = this.dom; b.sums = this.sums; b.on = this.on;
    b.shown = null;
    return b;
  }

  av(i) { return this.v.vals[i.id]; }
  isConst(i) { const av = this.av(i); return av instanceof AV && this.layout.isConst(av); }
  rep(i) {
    if (!this.used) return this.repOf(i);
    return this.reps[i.id] ??= this.repOf(i);
  }
  repOf(i) {
    const av = this.av(i);
    if (!(av instanceof AV)) return 'env';
    if (i.t) { const r = repOf(i.t); if (r) return r; }
    return this.low(i) ? 'i32' : this.fullRep(i);
  }
  fullRep(i) { return valueRep(this.av(i), !!this.c.nz?.[i.id]); }
  // sums only used for their low 32 bits wrap
  low(i) {
    if (!this.used || i.op !== 'bin' && i.op !== 'toprim' && i.op !== 'refine') return false;
    let r = this.lows.get(i);
    if (r === undefined) {
      if (i.op !== 'bin') r = this.low(i.a[0]);
        else r = (i.x === '+' || i.x === '-') && this.fullRep(i) === 'i64' && !this.v.checks?.has(i) && !this.isConst(i) &&
          i.a.every(x => /^i/.test(this.fullRep(x))) && this.truncated(i);
      this.lows.set(i, r);
    }
    return r;
  }
  truncated(i) {
    return i.uses.every(u => {
      if (!this.used.has(u)) return true;
      if (u.op === 'toprim' || u.op === 'refine') return this.truncated(u);
      if (u.op === 'un') return u.x === '~';
      if (u.op !== 'bin') return false;
      const other = (this.slow ?? this).av(u.a[u.a[0] === i ? 1 : 0]);
      if (!(other instanceof AV) || other.f & (O | BIG | SYM) || other.o.length) return false;
      if (/^([&|^]|<<|>>>?)$/.test(u.x)) return true;
      return (u.x === '+' || u.x === '-') && !((this.slow ?? this).av(u).f & (S | ARGS)) && (this.fullRep(u) === 'i32' && !this.v.checks?.has(u) && u.a.every(x => /^i/.test(this.fullRep(x))) || this.low(u));
    });
  }
  wide(i) {
    let r = this.wides.get(i);
    if (r === undefined) this.wides.set(i, r = ((this.av(i).f & (O | BIG | SYM)) !== 0 || this.sumsAny(i)) && this.rep(i) === 'box' && !this.growing?.has(i) && !this.c.appends?.has(i));
    return r;
  }
  // adding something unknown gives this form, and packing it for each round of a loop is slow
  sumsAny(i) {
    const sum = x => x.op === 'bin' && x.x === '+' && x.a.some(y => (this.av(y).f & (O | BIG | SYM)) !== 0);
    return (this.av(i).f & NUM) !== 0 && (sum(i) || i.op === 'phi' && i.a.some(sum) || (i.op === 'toprim' || i.op === 'refine') && this.wide(i.a[0]));
  }
  // as two of C's
  wideMem(s) { return slotRep(s.av, !!s.nz) === 'box' && (s.av.f & (O | BIG | SYM)) !== 0; }
  ctype(i) { return this.wide(i) ? 'jsval' : CTYPE[this.rep(i)]; }
  val(i) {
    const av = this.av(i), rep = this.rep(i);
    return { av, rep, i, t: i.t, code: rep === 'x' ? '0' : this.isConst(i) ? this.em.literal(av, rep) : this.wide(i) ? `${packer(av)}(v${i.id})` : this.sealed(i, 'v' + i.id) };
  }
  set(i, code) {
    if (code.startsWith('porf_pack(') && wrapped(code.slice(9))) code = packer(this.av(i)) + code.slice(9);
    this.line(`v${i.id} = ${this.wide(i) ? unpacked(code, this.av(i)) : code};`);
  }
  args(i, from) { return i.a.slice(from).map(x => ({ ...this.val(x), lit: litOf(x) })); }
  as(i, rep, toAv) { return this.em.conv(this.val(i), rep, toAv); }

  effect(i) {
    if (i.op === 'rt' && i.x.name === 'coercible') return (this.av(i.a[0]).f & NIL) !== 0;
    if (i.op === 'rt' && i.x.name === 'ctorret') return (this.av(i.a[1]).f & TDZ) !== 0 || (this.av(i.a[0]).f & ~(U | O)) !== 0;
    if (i.op === 'intrinsic') return !/^(IR\.(load|ptr|f32|bits)|argc$|type$|fast|as$|array\.has$)/.test(i.x.path);
    if (EFFECTS.has(i.op) || i.op === 'rt' && !QUIET.has(i.x.name) || this.checked(i)) return true;
    const loose = x => { const v = this.av(x); return !(v instanceof AV) || (v.f & (O | BIG | SYM)) !== 0 || v.o.some(o => !isTyped(o)); };
    if (i.op === 'getprop' && this.accessible(this.av(i.a[0]), i.x)) return true;
    if (i.op === 'getprop' && isPrivate(i.x)) { const v = this.av(i.a[0]); return v.f !== 0 || v.o.some(x => !this.a.owns(x, i.x)); }
    if (i.op === 'getelem') { const k = this.av(i.a[1]), n = k.sym ? symbolName(k.sym) : constOf(k)?.v; if (n !== undefined && this.accessible(this.av(i.a[0]), String(n))) return true; }
    if ((i.op === 'getelem' || i.op === 'getprop') && this.legacy(this.av(i.a[0]))) return true;
    if (i.op === 'getprop' || i.op === 'getelem') return i.a.some(loose) || (this.av(i.a[0]).f & NIL) !== 0;
    if (i.op === 'toprim') return this.av(i.a[0]).o.length > 0 || (this.av(i.a[0]).f & O) !== 0;
    if (i.op === 'bin' || i.op === 'un') return i.x !== '!' && i.x !== '===' && i.x !== '!==' && i.a.some(loose);
    if (i.op === 'in' && (this.av(i.a[1]).f & ~O) !== 0) return true;
    if (i.op === 'instanceof') { const f = this.av(i.a[1]); if (f.f || f.o.some(x => x.kind !== 'func' && x.kind !== 'native')) return true; }
    if (i.op === 'instanceof' || i.op === 'in' || i.op === 'forinkeys') return i.a.some(loose);
    if (i.op === 'tdz') return i.x !== null && (this.av(i.a[0]).f & TDZ) !== 0;
    if (i.op === 'global') return !i.x.typeof && !this.a.realm.globals.has(i.x.name ?? i.x);
    if (i.op === 'br') return !this.isConst(i.a[0]) && !isBot(this.av(i.a[0]));
    return false;
  }
  // other code relies on the check even when the value is unused
  checked(i) { return this.fast && this.v.checks.has(i) && i.uses.length > 0; }
  known(i) { return this.isConst(i) && !this.checked(i); }
  mark() {
    const used = new Set();
    const need = i => {
      const stack = [ i ];
      while (stack.length) {
        const i = stack.pop();
        if (used.has(i)) continue;
        used.add(i);
        const operand = x => { if (!(this.av(x) instanceof AV) || !(this.isConst(x) || isBot(this.av(x)))) stack.push(x); };
        if (i.op === 'phi') i.a.forEach((x, n) => { if (this.v.edges[i.b.first + n]) operand(x); });
          else if (!this.isConst(i) || this.effect(i)) this.operandsOf(i).forEach(operand);
        if (this.fast && this.v.checks.has(i)) for (const x of this.slow.liveAt(i, false)) operand(x);
      }
    };
    for (const i of this.c.ssa.instrs) if (this.v.reach[i.b.id] && this.effect(i)) need(i);
    this.used = used;
  }
  after(i) { return i.op === 'call' || i.op === 'callm'; }

  liveOut() {
    if (this.out) return this.out;
    const { blocks } = this.c.ssa;
    const env = x => { const d = this.av(x); return !(d instanceof AV) && (x.op === 'env' || !d || !this.layout.dynamic(d)); };
    const tracked = x => this.used.has(x) && !env(x) && !(this.av(x) instanceof AV && (this.isConst(x) || isBot(this.av(x))));
    this.tracked = tracked;
    const ins = blocks.map(() => new Set());
    this.out = blocks.map(() => new Set());
    for (let changed = true; changed;) {
      changed = false;
      for (let n = blocks.length - 1; n >= 0; n--) {
        const b = blocks[n];
        if (!this.v.reach[n]) continue;
        const live = this.out[n];
        for (const s of b.succs) {
          if (!this.v.reach[s.id]) continue;
          for (const x of ins[s.id]) live.add(x);
          s.preds.forEach((p, k) => { if (p === b && this.v.edges[s.first + k]) for (const phi of s.phis) if (this.used.has(phi) && tracked(phi.a[k])) live.add(phi.a[k]); });
        }
        const set = new Set(live);
        for (let k = b.ins.length - 1; k >= 0; k--) this.step(b.ins[k], set);
        for (const p of b.phis) set.delete(p);
        if (set.size !== ins[n].size) { ins[n] = set; changed = true; }
      }
    }
    this.liveIn = ins;
    return this.out;
  }
  step(i, set) {
    if (this.folded.has(i)) return;
    set.delete(i);
    if (!this.used.has(i) || this.isConst(i) && !this.effect(i)) return;
    const need = x => { if (this.folded.has(x)) x.a.forEach(need); else if (this.tracked(x)) set.add(x); };
    for (const x of this.operandsOf(i)) need(x);
  }
  liveAt(i, after) {
    const set = new Set(this.liveOut()[i.b.id]), l = i.b.ins;
    for (let k = l.length - 1; l[k] !== i; k--) this.step(l[k], set);
    if (after) { set.delete(i); } else this.step(i, set);
    return [ ...set ];
  }

  line(s) {
    if ((s.includes('pack(') || s.includes('pk_')) && PACKED.test(s)) s = tidy(s);
    if (s.startsWith('if ((')) s = s.replace(/^if \(\((\w+ [=!]= \w+)\)\)/, 'if ($1)');
    while (s.includes('\x01Q')) {
      const n = /\x01Q(\d+)\x01/.exec(s)[1];
      s = s.replaceAll(`\x01Q${n}\x01`, this.realmValue(this.em.realmRefs[n]));
    }
    this.count++;
    this.lines.push(s);
  }
  flush() {
    this.count++;
    if (!this.lines.length) return;
    this.f.body.push({ text: this.lines.join('\n') });
    this.lines = [];
  }
  temp(ctype, code) {
    const t = 'x' + this.temps++;
    this.line(`${ctype} ${t} = ${code};`);
    return t;
  }

  exit(i, raw = null) {
    const after = raw !== null;
    let n = this.exits.findIndex(e => e.i === i && e.after === after);
    if (n === -1) n = this.exits.push({ i, after, live: this.slow.liveAt(i, after), raw }) - 1;
    return `goto Lx${n};`;
  }

  assign(i, raw) {
    if (!(this.fast && this.v.checks.has(i)) && raw.av && raw.rep !== 'x' && this.used.has(i)) { const av = this.av(i); if (av instanceof AV && !isBot(av) && av !== raw.av && join(av, raw.av) !== av && join(raw.av, av) === raw.av) raw = { ...raw, av }; }
    if (raw.rep === 'jv') raw = { ...raw, rep: 'box', code: `${packer(raw.av)}(${raw.code})` };
    if (!this.used.has(i)) { if (raw.effect) this.line(raw.code + ';'); return; }
    const av = this.av(i), rep = this.rep(i);
    if (this.known(i) || rep === 'x') { if (raw.effect) this.line(raw.code + ';'); return; }
    const check = this.fast && this.v.checks.has(i) && join(av, raw.av) !== av;
    if (check) {
      const after = this.after(i) || !!raw.done;
      const t = this.temp(CTYPE[raw.rep], raw.code);
      const to = this.slow.rep(i), toAv = this.slow.av(i);
      const out = after ? this.exit(i, { av: toAv, rep: to, code: 'r' + i.id }) : this.exit(i);
      if (after && to !== 'x') (this.results ??= new Map()).set(i, to);
      const set = s => { if (!this.isConst(i)) this.set(i, s); };
      const leave = after && to !== 'x' ? `{ r${i.id} = ${this.em.conv({ ...raw, code: t }, to, toAv)}; ${out} }` : out;
      if (intish(av)) {
        const wide = av.hi >= 2 ** 31 || av.lo < -(2 ** 31);
        const whole = d => `${wide ? `!(${d} >= ${av.lo}.0 && ${d} <= ${av.hi}.0) || (double)(i64)${d} != ${d}` : `!(${d} >= -2147483648.0 && ${d} <= 2147483647.0) || (double)(int)${d} != ${d}`}${this.c.nz?.[i.id] ? ` || BD(${d}) == 1ull << 63` : ''}`;
        if (raw.rep === 'ti') this.line(`if (UNLIKELY(!${/^(M|\(\(struct)/.test(raw.code) ? 'ISIM' : 'ISI'}(${t}))) ${leave}`);
          else if (raw.rep === 'f64') this.line(`if (UNLIKELY(${whole(t)})) ${leave}`);
          else if (raw.rep === 'box') { const d = this.temp('double', `UD(${t})`); this.line(`if (UNLIKELY(${whole(d)})) ${leave}`); set(this.em.conv({ av, rep: wide ? 'i64' : 'i32', code: `(${wide ? 'i64' : 'int'})${d}` }, rep, av)); return; }
          else if (raw.rep === 'i64') { if (rep === 'i32' || rep === 'ti') this.line(`if (UNLIKELY(${t} != (int)${t})) ${leave}`); }
          else if (raw.rep !== 'i32') { this.line(leave); return; }
        set(raw.rep === 'ti' ? this.em.conv({ av, rep: 'i32', code: `(int)${t}` }, rep, av) : this.em.conv({ av: raw.av, rep: raw.rep, code: t }, rep, av));
        return;
      }
      if (av.f === S && !av.o.length) {
        this.line(`if (UNLIKELY(!ISSTR(${t}))) ${leave}`);
        set(this.em.conv({ av, rep: 'box', code: t }, rep, av));
        return;
      }
      if (!(av.f & ~(NUM | NZ)) && (raw.av.f & ~(NUM | NZ | U) || raw.av.o.length)) {
        if (raw.rep !== 'box') { this.line(leave); return; }
        this.line(`if (UNLIKELY(!ISNUM(${t}))) ${leave}`);
        set(this.em.conv({ av: NUMBER, rep: 'f64', code: `UD(${t})` }, rep, av));
        return;
      }
      if (!(av.f & U) && raw.av.f & U) {
        if (raw.rep === 'ref') this.line(`if (UNLIKELY(${t} == UNDEF)) ${leave}`);
          else if (raw.rep === 'box') this.line(`if (UNLIKELY(${t} == JV_UNDEFINED_BITS)) ${leave}`);
          else if (raw.rep === 'f64') this.line(`if (UNLIKELY(BD(${t}) == UNDEF_N)) ${leave}`);
          else if (raw.rep === 'ti') this.line(`if (UNLIKELY(${t} == UNDEF_N)) ${leave}`);
      }
      set(this.em.conv({ ...raw, code: t }, rep, av));
      return;
    }
    if (this.isConst(i)) { if (raw.effect) this.line(raw.code + ';'); return; }
    this.set(i, this.em.conv(raw, rep, av));
  }

  findLoops() {
    const { blocks } = this.c.ssa, reach = b => this.v.reach[b.id];
    const loops = this.loops = new Map();
    for (const h of blocks) if (reach(h)) for (const p of h.preds) {
      if (p.id < h.id || !reach(p)) continue;
      const set = loops.get(h) ?? new Set([ h ]), work = [ p ];
      while (work.length) { const b = work.pop(); if (!set.has(b)) { set.add(b); work.push(...b.preds.filter(reach)); } }
      loops.set(h, set);
    }
    this.depths = loops.size === 0 ? NO_LOOPS : new Uint16Array(blocks.length);
    for (const set of loops.values()) for (const b of set) this.depths[b.id]++;
  }
  // loops where nothing else can touch an array keep its length and elements in variables
  findViews() {
    this.views = new Map(); // region header to its views, and block to the ones there
    if (this.entries) return;
    const { loops } = this;
    const simple = av => !(av.f & (S | ARGS | O | BIG | SYM)) && !av.o.length;
    const typed = av => !(av.f & (O | BIG | SYM)) && av.o.every(isTyped);
    // unknown values indexed by numbers are often bytes, checked before the loop
    const hopes = (i, set) => {
      const base = this.viewBase(i.a[0]), av = this.av(base), k = this.av(i.a[1]);
      return av instanceof AV && !(av.f & ARGS) && ((av.f & O) !== 0 || av.o.some(x => x.kind === 'host' && x.type in ELEMENTS)) && !buffers(av) && this.steady(base, set) && !this.isConst(base) && (base.op === 'getvar' || this.used.has(base)) && !(k.f & ~(NUM | NZ)) && (k.f & NUM) !== 0 && !k.o.length &&
        !this.appendOf(i);
    };
    const primitive = av => !(av.f & (O | ARGS)) && !av.o.length;
    // functions that only compute from numbers and typed array elements
    const sums = t => {
      if (t.sums) return t.sums;
      t.sums = 'no'; // of itself
      let r = t.fn.async || t.fn.generator ? 'no' : 'yes';
      for (const i of t.ssa.instrs) {
        if (r === 'no') break;
        if (!t.reach[i.b.id]) continue;
        const av = n => t.vals[i.a[n].id], number = x => !(x.f & ~(NUM | NZ)) && !x.o.length;
        if (i.op === 'rt' && i.x.name === 'coercible') continue;
        switch (i.op) {
          case 'const': case 'phi': case 'env': case 'param': case 'jmp': case 'br': case 'refine': case 'getmem': case 'setmem': case 'ret': case 'getvar': case 'tdz': case 'typeof': continue;
          case 'global': if (!isStatic(t.vals[i.id])) r = 'no'; continue;
          case 'toprim': if (!primitive(av(0))) r = 'maybe'; continue;
          case 'un': if (i.x !== '!' && !primitive(av(0))) r = 'no'; continue;
          case 'bin': if (!/^[!=]==$/.test(i.x) && !(primitive(av(0)) && primitive(av(1)))) r = 'no'; continue;
          case 'getelem': if (!buffers(av(0)) || !number(av(1))) r = 'no'; continue;
          case 'setelem': if (!buffers(av(0)) || !number(av(1)) || !number(av(2))) r = 'no'; continue;
          case 'getprop': if (!(/^(byteL|l)ength$|^byteOffset$/.test(i.x) && !(av(0).f & ~NIL) && av(0).o.length && av(0).o.every(x => x.kind === 'host' && (x.type in ELEMENTS || x.type === 'DataView')))) r = 'no'; continue;
          case 'callm': if (av(0).f & ~NIL || !i.a.every((x, n) => !n || primitive(av(n))) || !av(0).o.every(c => { const f = this.a.lookup(c, i.x.key); return !f.f && f.o.every(x => x.kind === 'native' && (/^Math\./.test(x.native) || c.kind === 'host' && /^DataView\.prototype\.[gs]et/.test(x.native))); })) r = 'no'; continue;
          case 'call': {
            const f = av(0), of = f.f || !f.o.length ? [ 'no' ] : f.o.map(x => x.kind === 'func' && !x.fn.cls && !x.loose ? only(x, t, i) : 'no');
            if (of.includes('no')) r = 'no'; else if (of.includes('maybe')) r = 'maybe';
            continue;
          }
        }
        r = 'no';
      }
      return t.sums = r;
    };
    const only = (x, c, i) => {
      try { return sums(this.a.cloneFor(x, c.vals[i.a[1].id], i.a.length - 2, i.a.slice(2).map(litOf), false, i.a.slice(2).map(y => c.vals[y.id]))); } catch (e) {
        if (!(e instanceof NoClone)) throw e; // never called that way
        return 'no';
      }
    };
    const quiet = (i, set) => {
      if (i.op === 'rt' && i.x.name === 'coercible') return true;
      switch (i.op) {
        case 'call': {
          const f = this.av(i.a[0]);
          if (f.f || !f.o.length) return false;
          const of = f.o.map(x => x.kind === 'func' && !x.fn.cls && !x.loose ? only(x, this.v, i) : 'no');
          if (of.includes('maybe')) (this.shaky ??= new Set()).add(i);
          return !of.includes('no');
        }
        case 'tdz': case 'const': case 'phi': case 'env': case 'param': case 'this': case 'jmp': case 'br': case 'refine': case 'getvar': case 'setvar': case 'getmem': case 'setmem': case 'ret': case 'throw': return true;
        case 'toprim': return true;
        case 'global': return this.isConst(i) && this.a.realm.globals.has(i.x.name ?? i.x);
        case 'un': return i.x === '!' || primitive(this.av(i.a[0]));
        case 'bin': return /^[!=]==$/.test(i.x) || i.a.every(x => primitive(this.av(x)));
        case 'getprop': if (i.x === 'length' && buffers(this.av(i.a[0]))) return true; return typed(this.av(i.a[0])) && !this.accessible(this.av(i.a[0]), i.x);
        case 'setprop': return typed(this.av(i.a[0])) && !this.accessible(this.av(i.a[0]), i.x) && !this.arrays(this.av(i.a[0])).length;
        case 'getelem': case 'setelem': { if (hopes(i, set)) return true; const v = this.av(i.a[0]); if (buffers(v)) return !((k => k.f & ~(NUM | NZ | U) || k.o.length)(this.av(i.a[1]))) && (i.op === 'getelem' || primitive(this.av(i.a[2]))); return !(v.f & S) && typed(v) && v.o.every(x => x.kind === 'array' && (isBot(x.extra.av) || (k => !(k.f & ~(NUM | NZ)) && !k.o.length)(this.av(i.a[1])))) && simple(this.av(i.a[1])); }
        case 'callm': {
          const o = this.av(i.a[0]);
          if (o.f & ~NIL || i.a.slice(1).some(x => !simple(this.av(x)))) return false;
          return o.o.every(c => { const f = this.a.lookup(c, i.x.key); return !f.f && f.o.every(x => x.kind === 'native' && (/^Math\./.test(x.native) || c.kind === 'host' && /^DataView\.prototype\.[gs]et/.test(x.native))); });
        }
      }
      return false;
    };
    const calm = [ ...loops ].filter(([ , set ]) => [ ...set ].every(b => b.ins.every(i => !this.v.vals[i.id] || quiet(i, set)))).sort((x, y) => y[1].size - x[1].size);
    for (const [ h, set ] of calm) {
      const around = this.views.get(h) ?? null, list = new Map(), had = base => around?.list.has(base);
      for (const b of set) for (const i of b.ins) {
        if (i.op === 'callm' && this.bytesOf(i)) {
          const base = this.viewBase(i.a[0]);
          if (had(base) || !this.steady(base, set) || base.op !== 'getvar' && !this.used.has(base) || this.isConst(base)) continue;
          let x = list.get(base);
          if (!x) list.set(base, x = { n: `n${h.id}_${base.id}`, p: `q${h.id}_${base.id}`, m: null, base, kind: 'DataView', bytes: true, w: null });
          if (i.x.key[0] === 's') x.w = `m${h.id}_${base.id}`;
          continue;
        }
        if (i.op !== 'getelem' && i.op !== 'setelem' || i.op === 'getelem' && !this.used.has(i)) continue;
        const base = this.viewBase(i.a[0]), av = this.av(base), k = this.av(i.a[1]), hope = !had(base) && hopes(i, set);
        if (had(base)) continue;
        if (!hope && (!this.steady(base, set) || !(av instanceof AV) || av.f & ~NIL || !av.o.length || k.f & ~(NUM | NZ) || !(k.f & NUM) || k.o.length)) continue;
        const known = hope && av.o.filter(x => x.kind === 'host' && x.type in ELEMENTS), kinds = hope ? [ known.length === 1 ? known[0].type : 'Uint8Array' ] : buffers(av);
        if (!this.isConst(base) && base.op !== 'getvar' && !this.used.has(base) || (kinds ? kinds.length > 1 || this.isConst(base) : this.rep(base) !== 'ref')) continue;
        if (!list.has(base)) list.set(base, { n: `n${h.id}_${base.id}`, p: `q${h.id}_${base.id}`, m: null, base, kind: kinds?.[0] ?? null, hope, code: this.isConst(base) ? this.em.literal(av, 'ref') : null });
      }
      if (!list.size) continue;
      const ints = new Map();
      for (const b of set) for (const i of b.ins) {
        if (i.op !== 'getelem' && i.op !== 'setelem' || !this.v.vals[i.a[0].id]) continue;
        for (const x of this.arrays(this.av(i.a[0]))) {
          const g = this.layout.group(x.elem);
          if (this.layout.repOf(g) !== 'ti') continue;
          if (i.op === 'setelem' ? !this.whole(this.av(i.a[2])) : !this.used.has(i) || !(this.fast && this.v.checks.has(i) && intish(this.av(i)))) ints.set(g, false);
            else if (!ints.has(g)) ints.set(g, true);
        }
      }
      for (const [ base, x ] of list) if (!x.kind) { const g = this.layout.group(this.arrays(this.av(base))[0].elem); if (ints.get(g)) x.m = `m${h.id}_${base.id}`; }
      // small loops are written twice, the second copy handles out of bounds
      let size = 0;
      for (const b of set) size += b.ins.length;
      const region = { header: h, set, own: list, list: around ? new Map([ ...around.list, ...list ]) : list, around, twice: around ? around.twice : size < 400, hope: !!around?.hope || [ ...list.values() ].some(x => x.hope) };
      for (const b of set) this.views.set(b, region);
    }
  }
  dominates(x, y) {
    if (x === y) return true;
    let dom = this.dom;
    if (!dom) {
      const { blocks } = this.c.ssa;
      dom = this.dom = new Int32Array(blocks.length).fill(-1);
      dom[0] = 0;
      for (let changed = true; changed;) {
        changed = false;
        for (const b of blocks) {
          if (b.id === 0 || !this.v.reach[b.id]) continue;
          let s = -1;
          b.preds.forEach((p, n) => {
            if (!this.v.edges[b.first + n] || dom[p.id] < 0) return;
            let q = p.id;
            if (s < 0) s = q;
            while (s !== q) if (s > q) s = dom[s]; else q = dom[q];
          });
          if (s >= 0 && dom[b.id] !== s) { dom[b.id] = s; changed = true; }
        }
      }
    }
    if (dom[y.id] < 0) return false;
    let n = y.id;
    while (n > x.id) n = dom[n];
    return n === x.id;
  }
  whole(av) { return av.f === I && !av.o.length && av.lo >= -(2 ** 31) && av.hi < 2 ** 31; }
  viewBase(v) {
    while (v.op === 'refine' || v.op === 'tdz') v = v.a[0];
    if (v.op !== 'getvar') return v;
    const key = `${v.x.id} ${v.a[0].id}`, x = (this.reads ??= new Map()).get(key);
    if (!x) this.reads.set(key, v);
    return x ?? v;
  }
  steady(base, set) {
    if (base.op !== 'getvar') return !set.has(base.b);
    return !(set.has(base.a[0].b) && this.layout.dynamic(this.a.rootEnv(this.av(base.a[0])))) && ![ ...set ].some(b => b.ins.some(i => i.op === 'setvar' && i.x === base.x));
  }
  baseVal(base) {
    if (base.op !== 'getvar') return this.val(base);
    const { obj, slot } = this.variable(base.a[0], base.x);
    return { av: slot.av, rep: this.em.rep(slot), code: `M(${this.em.struct(slot)}, ${obj}, ${slot.off})` };
  }
  viewOf(i) { return this.views?.get(i.b)?.list.get(this.viewBase(i.a[0])); }
  setViews(region, list = region.list) {
    return [ ...list.values() ].map(({ n, p, m, code, base, kind, hope, bytes, w }) => bytes ? this.bytesAt(base, n, p, w) : (code ??= kind ? null : this.baseVal(base).code, kind) ? `{ const u64 b = ${this.em.conv(this.baseVal(base), 'box')}; ${n} = 0; ${p} = 0; if ((b >> 43) == (${hex(boxBits(this.em.hostType(kind)))} >> 43)) { const i32 l = BUFLEN(b); if (l > 0) { ${n} = (u32)l; ${p} = P(BUFELS(b), 0); } } }` : `if (${code} > 1) { ${n} = LEN(${code}); ${p} = P(ELS(${code}), 8);${m ? ` ${m} = arr_ints(ELS(${code}), ${n});` : ''} } else { ${n} = 0; ${p} = 0;${m ? ` ${m} = 0;` : ''} }`).join(' ');
  }

  refresh(i) { const r = i && this.views?.get(i.b); if (r) this.line(this.setViews(r)); }

  bytesOf(i) {
    const o = this.av(i.a[0]), m = /^[gs]et((?:Ui|I)nt(?:8|16|32)|Float(?:32|64))$/.exec(i.x.key), num = x => x && !(this.av(x).f & ~(NUM | NZ)) && this.av(x).f !== 0 && !this.av(x).o.length;
    if (!m || i.x.general || o.f & ~NIL || !o.o.length || !o.o.every(x => x.kind === 'host' && x.type === 'DataView')) return null;
    if (o.o.some(x => this.a.lookup(x, i.x.key).o[0]?.native !== 'DataView.prototype.' + i.x.key)) return null;
    const set = i.x.key[0] === 's', le = i.a[set ? 3 : 2];
    return num(i.a[1]) && (!set || num(i.a[2])) && i.a.length <= (set ? 4 : 3) && (!le || !(this.av(le).f & (O | ARGS)) && !this.av(le).o.length) ? m[1] : null;
  }
  // none when the builtin has to look
  bytesAt(base, n, p, w) {
    return `{ const u64 b = ${this.em.conv(this.baseVal(base), 'box')}; ${n} = 0; ${p} = 0;${w ? ` ${w} = 0;` : ''} if ((b >> 43) == (${hex(boxBits(TYPES.dataview))} >> 43)) { const i32* v = (const i32*)P(b, 0); const i32* f = (const i32*)P(v[1] - v[2] - 4, 0); if (v[0] > 0 && (i64)v[2] + v[0] <= f[0]) { ${n} = (u32)v[0]; ${p} = P(v[1], 0);${w ? ` if ((f[1] & 0x7fffffff) != 0x7ffffffe) ${w} = ${n};` : ''} } } }`;
  }
  bytesCall(i, o, type) {
    const set = i.x.key[0] === 's', size = parseInt(type.match(/\d+/)[0]) / 8, args = this.args(i, 1), little = args[set ? 2 : 1], used = this.used.has(i) && !this.known(i);
    if (!set && !used) return;
    let x = this.viewOf(i);
    if (!x?.bytes || set && !x.w) {
      const k = this.temps++;
      this.line(`u32 n${k}; char* p${k};${set ? ` u32 w${k};` : ''}`);
      x = { n: 'n' + k, p: 'p' + k, w: set ? 'w' + k : null };
      this.line(this.bytesAt(i.a[0], x.n, x.p, x.w));
    }
    const at = this.temp('i64', this.index(args[0])), le = little ? `(${this.truth(little)})` : '0', where = `(u32)(${x.p} - (char*)MEM) + (u32)${at}`;
    const fits = `(u64)${at} < ${set ? x.w : x.n} && (u64)${at} + ${size} <= ${set ? x.w : x.n}`, put = set && this.f64(args[1]);
    const go = () => {
      if (set) return this.line(`porf_view_set${type}(${where}, ${put}, ${le});`);
      const { av, rep } = type.startsWith('Float') ? { av: NUMBER, rep: 'f64' } : ELEMENTS[type + 'Array'];
      this.assign(i, { av, rep, code: `(${CTYPE[rep]})porf_view_get${type}(${where}, ${le})` });
    };
    if (this.clean && x.base) { this.line(`if (UNLIKELY(!(${fits}))) ${this.fall(i)}`); return go(); }
    this.line(`if (LIKELY(${fits})) {`);
    go();
    this.line('} else {');
    this.genericMethod(i, o, i.x.key, args, v => this.assign(i, v));
    this.line('}');
    if (set && used) this.assign(i, this.em.constV(undefined));
  }

  repeats(i) { return this.depths !== NO_LOOPS && this.depths[i.b.id] > 0; }

  num(v) {
    const av = toNumber(v.av);
    switch (v.rep) {
      case 'i32': case 'i64': case 'x': return v;
      case 'f64': return { av, rep: 'f64', code: v.code };
      case 'ti': return { av, rep: 'f64', code: `TD(${v.code})` };
      case 'b': return { av, rep: 'i32', code: v.code };
      case 'ref': {
        const k = constOf(av);
        if (k) return { av, rep: 'f64', code: cnum(k.v) };
        return { av, rep: 'f64', code: `(${v.code} ? NAN : 0.0)` };
      }
      case 'box': {
        const k = v.av.f & (BIG | SYM) ? null : constOf(av);
        if (k) return { av, rep: 'f64', code: cnum(k.v) };
        if (!(v.av.f & ~(U | NUM | NZ)) && !v.av.o.length) {
          const rep = valueRep(av, false);
          return rep === 'i32' || rep === 'i64' ? { av, rep, code: `(${CTYPE[rep]})UD(${v.code})` } : { av, rep: 'f64', code: `UD(${v.code})` };
        }
        return { av, rep: 'f64', code: `box_num(${v.code})` };
      }
    }
  }
  f64(v) { const n = this.num(v); return n.rep === 'f64' ? n.code : n.rep === 'x' ? '0.0' : constOf(n.av) ? cnum(constOf(n.av).v) : `(double)${n.code}`; }
  int32(v) {
    const n = this.num(v);
    if (n.rep === 'i32') return n.code;
    if (n.rep === 'i64') return `(int)${n.code}`;
    if (n.rep === 'x') return '0';
    const k = v.av.f & (BIG | SYM) ? null : constOf(n.av);
    if (k) return String(k.v | 0) === '-2147483648' ? '(-2147483647-1)' : String(k.v | 0);
    if (!(n.av.f & NAN) && n.av.lo >= -(2 ** 31) && n.av.hi <= 2 ** 31 - 1) return `(int)${n.code}`;
    return `d2i(${n.code})`;
  }
  str(v) {
    const k = constOf(v.av);
    if (k && typeof k.v !== 'symbol') return this.em.str(String(k.v));
    if (v.av.f & (BIG | SYM)) return `${this.em.anyStr()}(${this.em.conv(v, 'box')})`;
    if (v.rep === 'box') return v.av.f === S && !v.av.o.length ? v.code : `box_str(${v.code})`;
    if (v.rep === 'x') return 'EMPTY_B';
    if (v.rep === 'i32' || v.rep === 'i64') return `num_str((double)${v.code})`;
    if ((v.rep === 'f64' || v.rep === 'ti') && !(v.av.f & U)) return `num_str(${this.em.conv(v, 'f64')})`;
    return `box_str(${this.em.conv(v, 'box')})`;
  }
  truth(v) {
    if (!mayTrue(v.av)) return '0';
    if (!mayFalse(v.av)) return '1';
    switch (v.rep) {
      case 'b': return v.code;
      case 'i32': case 'i64': return `(${v.code} != 0)`;
      case 'ti': return this.truth({ ...v, rep: 'f64', code: `TD(${v.code})` });
      case 'f64': return v.av.f & (U | NAN) ? `({ double _x = ${v.code}; _x == _x && _x != 0; })` : `(${v.code} != 0)`;
      case 'ref': return `(${v.code} > 1)`;
      case 'box':
        if (!(v.av.f & ~(NIL | O)) && !(v.av.f & O)) return `!ISNIL(${v.code})`;
        if (!(v.av.f & ~(NIL | BOOL)) && !v.av.o.length) return `(${v.code} == (BOOL_B | 1))`;
        if (v.av.f === S && !v.av.o.length) return `((u32)${v.code} && SLEN(${v.code}))`;
        return `box_true(${v.code})`;
    }
    return '0';
  }
  // -1 or out of range when not an index
  index(v) {
    const n = this.num(v);
    if (n.rep === 'i32' || n.rep === 'i64') return `(i64)${n.code}`;
    if (n.rep === 'x') return '-1ll';
    return `d2idx(${n.code})`;
  }

  odd(v) { return (v.av.f & (O | BIG | SYM)) !== 0 || v.av.o.some(o => !isTyped(o)); }
  compare(op, a, b) {
    const eq = op[0] === '=' || op[0] === '!';
    const { em } = this;
    if (a.rep === 'x' || b.rep === 'x') return '0';
    if (!eq) {
      const strs = (a.av.f & S) !== 0 && (b.av.f & S) !== 0;
      if (!strs) {
        const x = this.num(a), y = this.num(b);
        if (x.rep !== 'f64' && y.rep !== 'f64') return `(${x.rep === y.rep ? '' : '(i64)'}${x.code} ${op} ${y.code})`;
        return `(${this.f64(a)} ${op} ${this.f64(b)})`;
      }
      if (a.av.f === S && b.av.f === S && !a.av.o.length && !b.av.o.length) return `(str_cmp(${em.conv(a, 'box')}, ${em.conv(b, 'box')}) ${op} 0)`;
      const x = em.conv(a, 'box'), y = em.conv(b, 'box');
      return op[0] === '<' ? `box_lt(${x}, ${y}, ${op.length - 1})` : `box_lt(${y}, ${x}, ${op.length - 1})`;
    }
    const not = op[0] === '!' ? '!' : '', loose = op.length === 2;
    if (constOf(a.av) && !constOf(b.av)) [ a, b ] = [ b, a ];
    const nil = v => (v.av.f & ~NIL) === 0 && !v.av.o.length;
    if (nil(a) && !nil(b)) [ a, b ] = [ b, a ];
    if (nil(b) && (loose || constOf(b.av))) {
      const x = constOf(b.av)?.v;
      switch (a.rep) {
        case 'ref': return loose ? `(${a.code} ${not ? '>' : '<='} 1)` : `(${a.code} ${op[0]}= ${x === null ? 0 : 1})`;
        case 'box': return loose ? `${not}ISNIL(${a.code})` : `(${a.code} ${op[0]}= ${x === null ? 'NULL_B' : 'JV_UNDEFINED_BITS'})`;
        case 'f64': return x === null && !loose ? (not ? '1' : '0') : `(BD(${a.code}) ${op[0]}= UNDEF_N)`;
        case 'ti': return x === null && !loose ? (not ? '1' : '0') : `(${a.code} ${op[0]}= UNDEF_N)`;
      }
      return not ? '1' : '0';
    }
    const isNum = v => (v.av.f & ~(NUM | NZ)) === 0 && !v.av.o.length;
    const numU = v => (v.av.f & ~(NUM | NZ | U)) === 0 && !v.av.o.length;
    if ((isNum(a) && numU(b)) || (isNum(b) && numU(a))) {
      const x = this.num(a), y = this.num(b);
      if (x.rep !== 'f64' && y.rep !== 'f64') return `(${x.rep === y.rep ? '' : '(i64)'}${x.code} ${op[0]}= ${y.code})`;
      return `(${this.f64(a)} ${op[0]}= ${this.f64(b)})`;
    }
    if (a.rep === 'b' && b.rep === 'b' || a.rep === 'ref' && b.rep === 'ref' && !(loose && a.av.f & NIL && b.av.f & NIL)) return `(${a.code} ${op[0]}= ${b.code})`;
    const x = em.conv(a, 'box'), y = em.conv(b, 'box');
    const text = constOf(b.av)?.v;
    if (typeof text === 'string' && (!loose || a.av.f === S && !a.av.o.length) && text.length <= 8 && !/[^\0-\xff]/.test(text)) {
      const n = [ ...text ].reduceRight((r, c) => r << 8n | BigInt(c.charCodeAt(0)), 0n), is = text === '' ? `SLEN(${x}) == 0` : `str_is(${x}, ${text.length}, ${hex(n)})`;
      if (a.av.f === S && !a.av.o.length) return `${not}(${is})`;
      const w = this.wideCode(x);
      return w ? `${not}(ISSTR(${x}) && ${is.replace(x, `pk_obj(${w})`)})` : `${not}(ISSTR(${x}) && ${is})`;
    }
    if (!loose && a.av.f === S && !a.av.o.length && b.av.f === S && !b.av.o.length) return `${not}str_eq(${x}, ${y})`;
    const plain = v => !(v.av.f & ~(NIL | BOOL)) && v.av.o.every(isTyped);
    if (!loose && (plain(a) || plain(b))) return `(${x} ${op[0]}= ${y})`;
    if (loose && [ a, b ].every(v => !(v.av.f & ~NIL) && v.av.o.every(isTyped))) return `${not}(${x} == ${y} || (ISNIL(${x}) && ISNIL(${y})))`;
    if (!loose && isNum(b)) { const n = this.num(b); return `${not}(ISNUM(${x}) && UD(${x}) == ${n.rep === 'f64' ? n.code : `(double)${n.code}`})`; }
    if (!loose && b.av.f === S && !b.av.o.length) return `${not}${this.wideCode(x) ? `(ISSTR(${x}) && str_eq(pk_obj(${this.wideCode(x)}), ${y}))` : `(ISSTR(${x}) && str_eq(${x}, ${y}))`}`;
    if (!loose) {
      if (this.wideCode(x) || this.wideCode(y)) return `${not}jv_seq(${unpacked(x, a.av)}, ${unpacked(y, b.av)})`;
      return `${not}box_seq(${x}, ${y})`;
    }
    return `${not}box_eq(${x}, ${y})`;
  }

  typeTest(i) {
    if (i.op !== 'bin' || !/^[!=]==?$/.test(i.x)) return null;
    const [ x, y ] = i.a, t = x.op === 'typeof' ? x : y.op === 'typeof' ? y : null;
    if (!t || t === x && y.op !== 'const' || t === y && x.op !== 'const' || this.isConst(t)) return null;
    const name = (t === x ? y : x).x;
    return typeof name === 'string' && /^(string|number|boolean|undefined|function|object|symbol|bigint)$/.test(name) ? { x: t.a[0], name } : null;
  }
  operandsOf(i) { const t = this.typeTest(i); return t ? [ t.x ] : i.a; }
  hasType(v, name) {
    const { av } = v, x = v.rep === 'x' ? 'JV_UNDEFINED_BITS' : this.em.conv(v, 'box');
    const funcs = av.o.filter(o => isTyped(o) && o.kind === 'func'), typed = av.o.filter(isTyped);
    const cid = l => l.length === typed.length ? '1' : l.map(c => `CID((u32)${x}) == ${c.cid}`).join(' || ') || '0';
    switch (name) {
      case 'string': return `ISSTR(${x})`;
      case 'number': return `ISNUM(${x})`;
      case 'boolean': return `ISBOOL(${x})`;
      case 'undefined': return `(${x} == JV_UNDEFINED_BITS)`;
      case 'symbol': return `((${x} >> 43) == (${hex(boxBits(TYPES.symbol))} >> 43))`;
      case 'bigint': return `((${x} >> 43) == (${hex(boxBits(TYPES.bigint))} >> 43))`;
    }
    const callable = `(ISFUNC(${x})${typed.length ? ` || ISTYPED(${x}) && (${cid(funcs)})` : ''}${av.f & O && this.link.definesKey('Proxy') ? ` || (${x} >> 43) == (PROXY_B >> 43) && ${this.em.callable()}(${x})` : ''})`;
    return name === 'function' ? callable : `(${x} == NULL_B || ISOBJECT(${x}) && !${callable})`;
  }
  binary(i) {
    const type = this.typeTest(i);
    if (type) {
      const v = this.val(type.x);
      return { av: this.av(i), rep: 'b', code: `${i.x[0] === '!' ? '!' : ''}${isBot(v.av) ? '0' : this.hasType(v, type.name)}` };
    }
    const op = i.x, a = this.val(i.a[0]), b = this.val(i.a[1]);
    const av = this.av(i), rep = this.rep(i);
    const text = op === '+' && av.f === S && [ a, b ].some(v => v.av.f === S && !v.av.o.length) && ![ a, b ].some(v => v.av.o.length || v.av.f & (O | ARGS));
    if (text) return this.sumOf(i);
    if (/^[<>]=?$/.test(op) && (this.odd(a) || this.odd(b))) return { av, rep: 'b', code: this.genericOrder(op, a, b) };
    if (op !== '===' && op !== '!==' && (this.odd(a) || this.odd(b))) return i.steps ? this.genericStep(i, a, b) : this.genericBinary(i, a, b);
    if (/[=<>]/.test(op[0]) && op !== '<<' && op !== '>>' && op !== '>>>' || op[0] === '!') return { av, rep: 'b', code: this.compare(op, a, b) };
    if (op === '+' && (a.av.f | b.av.f) & (S | ARGS)) {
      if (av.f === S && [ a, b ].some(x => x.av.f === S && !x.av.o.length)) return { av, rep: 'box', code: `str_cat(${this.str(a)}, ${this.str(b)})` };
      return { av, rep: 'box', code: `box_add(${this.em.conv(a, 'box')}, ${this.em.conv(b, 'box')})` };
    }
    switch (op) {
      case '&': case '|': case '^': return { av, rep: 'i32', code: `(${this.int32(a)} ${op} ${this.int32(b)})` };
      case '<<': return { av, rep: 'i32', code: `(int)((u32)${this.int32(a)} << (${this.int32(b)} & 31))` };
      case '>>': return { av, rep: 'i32', code: `(${this.int32(a)} >> (${this.int32(b)} & 31))` };
      case '>>>': return { av, rep: 'i64', code: `(i64)((u32)${this.int32(a)} >> (${this.int32(b)} & 31))` };
    }
    const x = this.num(a), y = this.num(b);
    const ints = x.rep !== 'f64' && y.rep !== 'f64' && x.rep !== 'x' && y.rep !== 'x';
    if (ints && (rep === 'i32' || rep === 'i64')) {
      const check = this.fast && this.v.checks.has(i);
      if (op === '%') {
        if (check) this.line(`if (UNLIKELY(${y.code} == 0)) ${this.exit(i)}`);
        const wide = x.rep === 'i64' || y.rep === 'i64' ? '(i64)' : '';
        // positive ones divide faster unsigned
        if (!wide && x.av.lo >= 0 && y.av.lo > 0) return { av, rep: 'i32', code: `(int)((u32)${x.code} % (u32)${y.code})` };
        // the smallest one by -1 does not fit
        if (!wide && x.av.lo === -(2 ** 31) && y.av.lo < 0) return { av, rep: 'i32', code: `(int)((i64)${x.code} % ${y.code})` };
        return { av, rep: wide ? 'i64' : 'i32', code: `(${wide}${x.code} % ${y.code})` };
      }
      if (check) {
        const t = 'x' + this.temps++;
        this.line(`i64 ${t};`);
        if (op === '*') this.line(`if (UNLIKELY(__builtin_mul_overflow((i64)${x.code}, (i64)${y.code}, &${t}) || ${t} > 9007199254740992ll || ${t} < -9007199254740992ll)) ${this.exit(i)}`);
          else if (this.onlyIndex(i)) this.line(`${t} = (i64)${x.code} ${op} (i64)${y.code};`);
          else {
            // clang takes minutes to find ranges of long sums
            const hide = (this.sums = (this.sums ?? 0) + 1) > 16 ? ` __asm__("" : "+r"(${t}));` : '';
            this.line(`${t} = (i64)${x.code} ${op} (i64)${y.code};${hide} if (UNLIKELY((u64)(${t} >> 53) + 1 > 1)) ${this.exit(i)}`);
          }
        return { av: this.av(i), rep: 'i64', code: t };
      }
      if (rep === 'i32' && op !== '*' && (this.low(i) || i.a.some(z => this.low(z)))) return { av, rep, code: `(int)((u32)${x.code} ${op} (u32)${y.code})` };
      if (rep === 'i32' && x.rep === 'i32' && y.rep === 'i32') return { av, rep, code: `(${x.code} ${op} ${y.code})` };
      return { av, rep: 'i64', code: `((i64)${x.code} ${op} (i64)${y.code})` };
    }
    if (ints && op === '%') {
      // only by 0 is it no integer
      const n = this.temp('i64', x.code), d = this.temp('i64', y.code), r = `(double)(${n} % ${d})`;
      return this.within(i, av, `(LIKELY(${d}) ? ${x.av.lo < 0 ? `copysign(${r}, (double)${n})` : r} : NAN)`);
    }
    const p = this.f64(a), q = this.f64(b);
    const by = op === '%' && constOf(b.av)?.v;
    if (Number.isInteger(by) && by >= 1 && by <= 2 ** 31 && Number.isInteger(Math.log2(by))) return this.within(i, av, `porf_mod_two(${p}, ${by}.0, ${1 / by})`);
    if (op === '%') return this.within(i, av, `js_mod(${p}, ${q})`);
    if (op === '**') return { av, rep: 'f64', code: `js_pow(${p}, ${q})` };
    return this.within(i, av, `(${p} ${op} ${q})`);
  }

  // too large for an integer is past the end of everything
  onlyIndex(i) {
    return i.uses.every(u => !this.used.has(u) || (u.op === 'toprim' || u.op === 'refine' ? u.a[0] === i && u.a[1] !== i && this.onlyIndex(u) :
      (u.op === 'getelem' || u.op === 'setelem' || u.op === 'callm' && !!this.bytesOf(u)) && u.a.every((x, n) => (x === i) === (n === 1))));
  }
  within(i, av, code) {
    if (!this.fast || !this.v.checks.has(i)) return { av, rep: 'f64', code };
    const t = this.temp('double', code);
    this.line(`if (UNLIKELY(!(${t} >= ${cnum(av.lo)} && ${t} <= ${cnum(av.hi)}))) ${this.exit(i)}`);
    return { av, rep: 'f64', code: t };
  }

  split(v, typed, rest) {
    const list = v.av.o.filter(isTyped), other = withFlags(v.av, -1, list.length ? v.av.o.filter(x => !isTyped(x)) : v.av.o);
    if (!list.length) return isBot(other) ? undefined : rest({ ...v, av: other });
    const t = { av: withFlags(v.av, 0, list), rep: 'ref', code: v.rep === 'ref' ? v.code : `(u32)${v.code}` };
    if (isBot(other)) return typed({ ...t, code: this.em.conv(v, 'ref') });
    this.line(`if (${v.rep === 'ref' ? `${v.code} > 1` : `ISTYPED(${v.code})`}) {`);
    typed(t);
    this.line('} else {');
    rest({ ...v, av: other });
    this.line('}');
  }

  receiver(i) {
    const v = this.val(i.a[0]);
    const likely = this.fast ? this.a.likely(v.av, i, /elem/.test(i.op) ? this.av(i.a[1]) : undefined) : v.av;
    if (likely !== v.av && !likely.o.length) {
      this.line(`if (UNLIKELY(!ISSTR(${v.code}))) ${this.exit(i)}`);
      return { av: likely, rep: 'box', code: v.code };
    }
    if (likely !== v.av && likely.o.every(isTyped)) {
      const code = this.em.conv({ ...v, av: withFlags(v.av, ~NIL) }, 'ref'), base = this.viewBase(i.a[0]);
      // checked before, where this always comes after
      if (this.proofs.some(p => p.base === base && this.dominates(p.b, i.b) && p.o.every(x => likely.o.includes(x)))) return { av: likely, rep: 'ref', code };
      this.proofs.push({ base, b: i.b, o: likely.o });
      if (v.rep === 'box') this.line(`if (UNLIKELY(!ISTYPED(${v.code}))) ${this.exit(i)}`);
        else if (v.av.f) this.line(`if (UNLIKELY(${code} < 2)) ${this.exit(i)}`);
      if (likely.o.length < v.av.o.length) {
        const list = likely.o.map(x => x.cid).sort((x, y) => x - y), runs = [];
        for (const x of list) if (runs.length && runs.at(-1)[1] === x - 1) runs.at(-1)[1] = x; else runs.push([ x, x ]);
        this.line(`if (UNLIKELY(${runs.map(([ x, y ]) => x === y ? `CID(${code}) != ${x}` : `CID(${code}) - ${x}u > ${y - x}u`).join(' && ')})) ${this.exit(i)}`);
      }
      return { av: likely, rep: 'ref', code };
    }
    // general code checks this itself
    if (v.av.f & NIL && !(v.av.f & O)) this.throwNil(v, i);
    const av = withFlags(v.av, ~NIL);
    if (!av.f && av.o.length && av.o.every(isTyped)) return { av, rep: 'ref', code: this.em.conv({ ...v, av }, 'ref') };
    return { ...v, av };
  }
  throwNil(v, i) {
    const test = { ref: `${v.code} < 2`, box: `ISNIL(${v.code})`, f64: `BD(${v.code}) == UNDEF_N`, ti: `${v.code} == UNDEF_N` }[v.rep];
    if (!test) return;
    const { f } = v.av, set = /^set/.test(i.op);
    const target = f & N && f & U ? null : f & N ? 'null' : 'undefined';
    const text = t => this.throwText('TypeError', `Cannot ${set ? 'set' : 'read'} property of ${t}`);
    if (target) return this.line(`if (UNLIKELY(${test})) ${text(target)}`);
    // out of line, there are many of these
    const isNull = v.rep === 'ref' ? `${v.code} == 0` : this.wideCode(v.code) ? `${this.wideCode(v.code)}.type` : `${v.code} == NULL_B`;
    this.line(`if (UNLIKELY(${test})) throw_nil(${isNull}, ${[ 'null', 'undefined' ].map(t => this.link.message(`Cannot ${set ? 'set' : 'read'} property of ${t}`)).join(', ')}, ${this.link.errorType('TypeError')});`);
  }
  wideCode(code) { return /^(?:porf_pack|pk_obj|pk_num)\((\w+)\)$/.exec(code)?.[1] ?? null; }
  named() { if (!this.em.names) { this.em.names = true; this.link.include('__ecma262_ToString'); } }
  throwText(kind, text) { this.named(); return `porf_throw_new(${this.link.errorType(kind)}, ${this.link.message(text)});`; }

  accessor(cls, key) {
    for (let p = cls; p && isTyped(p); p = p.proto) {
      if (!p.fields.has(key)) continue;
      const f = this.a.field(p, key);
      if (f.accessor) return f;
      if (f.exists) return null;
    }
    return null;
  }
  accessible(av, key) { return typeof key === 'string' && av.o.some(x => isTyped(x) && this.accessor(x, key)); }
  // classes extending RegExp, which its accessors refuse
  legacy(av) { return av.o.some(x => { while (x && !x.realm) x = x.proto; return x?.single?.native === 'RegExp'; }); }
  found(i, v, classes, o, done) {
    if (!v.getter) return done(v);
    if (isBot(v.getter)) return done(this.em.constV(undefined));
    this.callValue(i, this.constSource(v.getter).v, { av: withFlags(o.av, 0, classes), rep: 'ref', code: o.code }, [], done);
  }
  source(cls, key, obj, raw = false) {
    const { a, layout, em } = this;
    const get = this.accessor(cls, key);
    if (get) return { text: `get${get.id} ${cls.id}`, v: { getter: get.getter.av, av: ANY } };
    if (cls.match && (key === 'index' || key === 'input')) return key === 'index' ? { text: 'index', v: { av: LENGTH, rep: 'i32', code: `M(Any_int, ${obj}, 16)` } } : { text: 'input', v: { av: STRING, rep: 'box', code: `M(Raw8, ${obj}, 24)` } };
    if (key === 'length' && cls.kind === 'array') return { text: 'len', v: { av: a.lookup(cls, key), rep: 'i32', code: `(int)LEN(${obj})` } };
    const av = a.lookup(cls, key);
    if (layout.isConst(av)) return this.constSource(av);
    if (key === 'name' && cls.kind === 'func' && !a.field(cls, key).exists && !a.wild(cls, key)) return this.constSource(constAV(cls.fn.jsName));
    if (key === a.SPECIES && a.givesSelf(cls)) return { text: 'self', v: { av: objOf(cls), rep: 'ref', code: obj } };
    if (key === 'name' && cls.kind === 'func' || cls.kind === 'array' && a.field(cls, key).exists || a.inExtra(cls, key) || !a.field(cls, key).exists && a.wild(cls, key))
      return { text: 'more', v: { av, rep: 'box', code: `${this.em.typedGet()}(TYPED_B | ${obj}, ${em.str(key)})`, effect: true } };
    if (isSymbolName(key)) for (let p = cls; p && !a.field(p, key).exists; p = p.proto)
      if (p.realm && p.single && (!p.single.ownSymbols || p.single.ownSymbols.has(key))) return { text: 'r' + p.id + key, v: { av, rep: 'box', code: `\x01Q${em.realmRef(p.single, key)}\x01` } };
    const f = layout.holder(cls, key);
    if (!f) {
      let p = cls;
      while (p && !p.realm) p = p.proto;
      if (!p?.single?.unknown?.has(key) && !p?.anyName && !p?.proto?.anyName) return this.constSource(UNDEF);
      this.link.demand(key);
      return { text: `up${p.id} ${cls.id}`, v: { av: ANY, rep: 'jv', code: this.link.call('__Porffor_object_getWithReceiver', [ this.gen(em.realmNode(p.single)), em.constV(key), { av: objOf(cls), rep: 'ref', code: obj } ].map(x => this.arg(x))).text, effect: true } };
    }
    const load = (g, code) => g.grows && !raw ? `str_seal(${code})` : code;
    if (!isTyped(f.cls)) return { text: 'r' + f.id, v: { av, rep: 'box', code: `\x01Q${em.realmRef(f.cls.single, key)}\x01` } };
    const g = layout.group(f), rep = layout.repOf(g);
    if (f.cls === cls && !cls.single) return { text: 'g' + g.id, v: { av: f.absent ? join(f.av, f.def) : f.av, rep, code: load(g, `M(G${g.id}, ${obj}, ${g.off})`) } };
    const code = load(g, `M(G${g.id}, ${this.above(cls, f.cls, obj)}, ${g.off})`);
    return { text: code, v: { av: f.absent ? join(f.av, f.def) : f.av, rep, code } };
  }
  above(cls, to, obj) {
    for (; cls !== to; cls = cls.proto) obj = cls.proto.single ? `IMG + ${this.em.image.obj(cls.proto.single)}` : `M(G${this.layout.group(cls.up).id}, ${obj}, ${this.layout.group(cls.up).off})`;
    return obj;
  }
  constSource(av) {
    const rep = valueRep(av), code = this.em.literal(av, rep);
    return { text: 'k' + rep + code, v: { av, rep, code } };
  }

  // a switch on the class when there are several
  dispatch(classes, obj, key, fn) {
    const cases = new Map();
    for (const c of classes) {
      const { text, v } = key(c);
      const e = cases.get(text);
      if (e) e.classes.push(c); else cases.set(text, { classes: [ c ], v });
    }
    if (cases.size === 1) { const [ e ] = cases.values(); fn(e.v, e.classes); return; }
    const list = [ ...cases.values() ].sort((x, y) => x.classes.length - y.classes.length);
    if (list.length === 2) {
      const [ x, y ] = list;
      this.line(`if (${x.classes.map(c => `CID(${obj}) == ${c.cid}`).join(' || ')}) {`);
      fn(x.v, x.classes);
      this.line('} else {');
      fn(y.v, y.classes);
      this.line('}');
      return;
    }
    this.line(`switch (CID(${obj})) {`);
    for (const e of list) {
      this.line(e.classes.map(c => `case ${c.cid}:`).join(' ') + ' {');
      fn(e.v, e.classes);
      this.line('break; }');
    }
    this.line('default: __builtin_unreachable(); }');
  }

  getprop(i, key = i.x) {
    let o = this.receiver(i);
    if (isBot(o.av)) return;
    if (key === 'length' && buffers(o.av)) {
      if (!this.used.has(i) || this.known(i)) return;
      const n = this.temp('i32', `BUFLEN((u32)${this.em.conv(o, 'box')})`);
      this.line(`if (LIKELY(${n} >= 0)) {`);
      this.assign(i, { av: LENGTH, rep: 'i32', code: n });
      this.line('} else {');
      this.genericGet(i, o, key);
      return this.line('}');
    }
    if (isPrivate(key)) { o = this.ownPrivate(o, key); if (isBot(o.av)) return; }
    const grows = this.used.has(i) && !this.known(i) && this.appendOf(i);
    if (grows?.general) return this.split(o, o => this.dispatch(o.av.o, o.code, c => this.source(c, key, o.code), (v, l) => this.found(i, v, l, o, v => this.assign(i, v))), o => this.ropeGet(i, o));
    if (grows) {
      this.dispatch(o.av.o, o.code, c => this.source(c, key, o.code, true), v => this.assign(i, v));
      this.lengthOf(i);
      return;
    }
    const skip = (!this.used.has(i) || this.known(i)) && !this.legacy(o.av);
    this.split(o, o => { if (!skip || this.accessible(o.av, key)) { this.dispatch(o.av.o, o.code, c => this.source(c, key, o.code, i.op === 'getprop' && this.glanced(i)), (v, l) => this.found(i, v, l, o, v => { if (!skip) this.assign(i, v); })); if (i.op === 'getprop') this.lengthOf(i); } }, o => this.restProp(i, o, key));
  }
  ownPrivate(o, key) {
    const text = 'Cannot access a private member of an object whose class did not declare it';
    if (!(o.av.f & O) && o.av.o.every(isTyped)) {
      const list = o.av.o.filter(x => this.a.owns(x, key));
      if (o.av.f || !list.length) this.line(!list.length ? this.throwText('TypeError', text) : `if (UNLIKELY(!ISTYPED(${this.em.conv(o, 'box')}))) ${this.throwText('TypeError', text)}`);
      if (!list.length) return { ...o, av: BOT };
      const code = o.rep === 'ref' ? o.code : `(u32)${o.code}`;
      if (list.length < o.av.o.length) this.line(`if (UNLIKELY(!(${list.map(x => `CID(${code}) == ${x.cid}`).join(' || ')}))) ${this.throwText('TypeError', text)}`);
      return { av: withFlags(o.av, 0, list), rep: 'ref', code };
    }
    this.split(o, t => {
      const list = t.av.o.filter(x => !this.a.owns(x, key));
      if (list.length) this.line(`if (UNLIKELY(${list.map(x => `CID(${t.code}) == ${x.cid}`).join(' || ')})) ${this.throwText('TypeError', text)}`);
    }, r => this.privateCheck(r, key));
    return { ...o, av: withFlags(o.av, O | (o.av.f & NIL), o.av.o.filter(x => !isTyped(x) || this.a.owns(x, key))) };
  }
  restProp(i, o, key) {
    if (o.av.f === ARGS && !o.av.o.length) return this.assign(i, this.c.argcs ? { av: LENGTH, rep: 'i32', code: 'targc' } : this.em.constV(this.c.argc));
    const plain = !(o.av.f & O) && !o.av.o.length;
    const skip = !this.used.has(i) || this.known(i);
    if (plain && skip) return;
    if (key === 'length' && o.av.f & S) {
      const len = { av: LENGTH, rep: 'i32', code: `(int)SLEN(${o.code})` };
      if (o.av.f === S && !o.av.o.length) return this.assign(i, len);
      this.line(`if (ISSTR(${this.em.conv(o, 'box')})) {`);
      this.assign(i, len);
      this.line('} else {');
      this.restProp(i, { ...o, av: withFlags(o.av, ~S) }, key);
      this.line('}');
      return;
    }
    if (plain) {
      const list = this.a.primitiveProto(o.av.f).map(p => this.a.lookup(p, key));
      if (list.length && list.every(x => this.layout.isConst(x) && x.f === list[0].f && x.inst === list[0].inst && x.o[0] === list[0].o[0] && constOf(x)?.v === constOf(list[0])?.v)) return this.assign(i, this.constSource(list[0]).v);
    }
    this.genericGet(i, o, key);
  }

  // made: into something just made, so no barrier is needed
  store(slot, obj, off, v, made = false) {
    const g = this.layout.group(slot), rep = this.layout.repOf(g);
    const code = this.em.conv(v, rep, g.av);
    this.line(`M(G${g.id}, ${obj}, ${off}) = ${code};`);
    if ((rep === 'ref' || rep === 'box' || rep === 'jv') && this.heapValue(v) && !obj.startsWith('(IMG + ') && !(made && !(v.av.f & BIG) && /^(\w+\()?v\d+\)?$/.test(v.code))) this.line(`WB(${obj}, ${off}, 0);`);
  }
  unlessNumber(v, rep, code) { return rep === 'box' && v.av.f & NUM ? `if (!ISNUM(${code})) ` : ''; }
  heapValue(v) { return v.av.o.some(x => x.alloc || x.ctor || !x.single) || (v.av.f & S && !v.av.s) || (v.av.f & (O | BIG | SYM)) !== 0; }
  setprop(i, key = i.x, v = this.val(i.a[1]), o = this.receiver(i)) {
    if (isBot(o.av)) return;
    if (isPrivate(key)) { o = this.ownPrivate(o, key); if (isBot(o.av)) return; }
    const grows = i.op === 'setprop' && this.appendOf(i), rope = grows?.general;
    this.split(o, o => { if (rope) this.ropeFlat(grows.sum); this.dispatch(o.av.o, o.code, c => {
      if (c.kind === 'array') return key === 'length' ? { text: 'len' + this.em.rep(c.elem), v: c } : { text: 'more', v: 'more' };
      const f = this.a.field(c, key);
      if (f.ro && c.realm) return { text: 'ro', v: 'ro' };
      const set = f.accessor ? f : !f.exists || f.absent ? this.accessor(c, key) : null;
      if (set) return { text: `set${set.id} ${c.id}`, v: { sets: set.setter.av } };
      if (!f.stored || this.layout.isConst(this.a.lookup(c, key))) return { text: '', v: null };
      return { text: 'g' + this.layout.group(f).id, v: f };
    }, (f, classes) => {
      if (!f) return;
      if (f === 'ro') { if (this.c.fn.strict) this.line(this.throwText('TypeError', `Cannot assign to read only property '${key}'`)); return; }
      if (f.sets) {
        if (isBot(f.sets)) return this.line(this.throwText('TypeError', `Cannot set property ${key} which has only a getter`));
        return this.callValue(i, this.constSource(f.sets).v, { av: withFlags(o.av, 0, classes), rep: 'ref', code: o.code }, [ v ], () => {});
      }
      if (f === 'more') return this.line(`${this.em.typedSet()}(TYPED_B | ${o.code}, ${this.em.str(key)}, ${this.em.conv(v, 'box')});`);
      if (f.kind === 'array') { this.line(`arr_setlen(${o.code}, ${KIND[this.em.rep(f.elem)]}, ${this.f64(v)});`); return; }
      this.store(f, o.code, this.layout.group(f).off, v);
    }); }, o => rope ? this.ropeSet(i, o, grows) : this.genericSet(i, o, key, v));
  }

  arrays(av) { return av.o.filter(x => x.kind === 'array' && isTyped(x)); }
  byKey(k, numeric, named) {
    const names = k.av.f & ~(NUM | NZ) || k.av.o.length;
    if (!names) return numeric(k);
    if (!(k.av.f & NUM)) return named(k);
    const num = { ...k, av: withFlags(k.av, NUM | NZ, []) }, rest = { ...k, av: withFlags(k.av, ~(NUM | NZ)) };
    this.line(`if (LIKELY(${k.rep === 'box' ? `ISNUM(${k.code})` : k.rep === 'ti' ? `${k.code} != UNDEF_N` : `BD(${k.code}) != UNDEF_N`})) {`);
    numeric(num);
    this.line('} else {');
    named(k.rep === 'box' ? rest : this.em.constV(undefined));
    this.line('}');
  }
  getelem(i) {
    const { sym } = this.av(i.a[1]);
    if (sym) return this.getprop(i, symbolName(sym));
    const view = this.viewOf(i);
    if (view?.kind) return this.viewed(i, view);
    if (i.a[0].op === 'forinkeys' && this.moreVars?.has(`fi${i.a[0].id}`)) this.line(`fi${i.a[0].id} = (u32)${this.index(this.val(i.a[1]))};`);
    const own = !view && this.used.has(i) && !this.known(i) && !(this.fast && this.v.checks.has(i)) && !this.appendOf(i) ? this.loopKey(i.a[0], i.a[1]) : null;
    if (own) {
      this.line(`if (${own.test}) {`);
      this.assign(i, own.get());
      this.line('} else {');
      this.elementOf(i, view);
      this.line('}');
      return;
    }
    this.elementOf(i, view);
  }
  elementOf(i, view) {
    if (i.x === 'sure' && !(this.fast && this.v.checks.has(i)) && !this.appendOf(i)) {
      if (!this.used.has(i) || this.known(i)) return;
      const o = this.receiver(i), arrays = this.arrays(o.av);
      if (arrays.length && arrays.length === o.av.o.length && !o.av.f) {
        const g = this.layout.group(arrays[0].elem), rep = this.layout.repOf(g);
        const at = this.index(this.val(i.a[1])), e = arrays.reduce((r, x) => join(r, x.elem.av), BOT);
        return this.assign(i, { av: e, rep, code: view ? `((struct G${g.id}*)(${view.p} + (i64)(${at}) * ${SIZE[rep]}))->v` : `M(G${g.id}, ELS(${this.em.conv(o, 'ref')}), 8 + (i64)(${at}) * ${SIZE[rep]})` });
      }
    }
    if (view && this.used.has(i) && !this.known(i)) {
      const arrays = this.arrays(this.av(i.a[0])), g = this.layout.group(arrays[0].elem), rep = this.layout.repOf(g);
      const e = arrays.reduce((r, x) => join(r, x.elem.av), BOT);
      if (!isBot(e)) {
        const at = this.temp('i64', this.index(this.val(i.a[1])));
        const load = `((struct G${g.id}*)(${view.p} + ${at} * ${SIZE[rep]}))->v`;
        if (this.clean) {
          const ints = view.m && this.fast && this.v.checks.has(i);
          this.line(`if (UNLIKELY((u64)${at} >= ${view.m ?? view.n})) ${this.fall(i)}`);
          this.assign(i, ints ? { av: this.av(i), rep: 'i32', code: `(int)${load}` } : { av: e, rep, code: load });
          return;
        }
        this.line(`if (LIKELY((u64)${at} < ${view.n})) {`);
        this.assign(i, { av: e, rep, code: load });
        this.line('} else {');
        if (this.checked(i)) this.line(this.exit(i));
          // negative numbers can name other properties
          else if (this.fast && this.v.checks.has(i) || arrays.some(x => !isBot(x.extra.av))) this.anyelem(i);
          else { this.receiver(i); this.missing(i); }
        this.line('}');
        return;
      }
    }
    this.anyelem(i);
  }
  viewed(i, { n, p, kind, hope }) {
    const set = i.op === 'setelem', x = set && this.val(i.a[2]), region = this.views.get(i.b);
    if (hope && set && (x.av.f & ~(NUM | NZ) || x.av.o.length)) {
      const b = this.temp('u64', this.em.conv(x, 'box')), at = this.temp('i64', this.index(this.val(i.a[1])));
      this.line(this.clean ? `if (UNLIKELY((u64)${at} >= ${n} || !ISNUM(${b}))) ${this.fall(i)}` : `if (LIKELY((u64)${at} < ${n} && ISNUM(${b}))) {`);
      this.line(`((struct El_${ELEMENTS[kind].c}*)(${p} + ${at} * ${ELEMENTS[kind].size}))->v = ${this.stored(kind, { av: NUMBER, rep: 'f64', code: `UD(${b})` })};`);
      if (this.clean) return;
      this.line('} else {');
      this.anysetelem(i);
      this.line(this.setViews(region));
      this.line('}');
      return;
    }
    if (!set && (!this.used.has(i) || this.known(i))) return;
    const { c, size } = ELEMENTS[kind], v = set && this.stored(kind, this.val(i.a[2])), at = this.temp('i64', this.index(this.val(i.a[1]))), e = `((struct El_${c}*)(${p} + ${at} * ${size}))->v`;
    const go = () => { if (set) this.line(`${e} = ${v};`); else this.assign(i, this.loaded(kind, e)); };
    if (this.clean) { this.line(`if (UNLIKELY((u64)${at} >= ${n})) ${this.fall(i)}`); return go(); }
    this.line(`if (LIKELY((u64)${at} < ${n})) {`);
    go();
    this.line('} else {');
    if (set) this.anysetelem(i); else this.anyelem(i);
    if (region.hope) this.line(this.setViews(region));
    this.line('}');
  }
  loaded(kind, e) { const { av, rep } = ELEMENTS[kind]; return { av, rep, code: `(${CTYPE[rep]})${e}` }; }
  stored(kind, v) {
    const { c } = ELEMENTS[kind], n = this.num(v);
    if (c === 'f64' || c === 'f32') return this.temp(C_TYPES[c], `(${C_TYPES[c]})${this.f64(n)}`);
    if (kind !== 'Uint8ClampedArray' || n.av.f === I && n.av.lo >= 0 && n.av.hi <= 255) return this.temp(C_TYPES[c], `(${C_TYPES[c]})${this.int32(n)}`);
    const d = this.temp('double', this.f64(n));
    return this.temp(C_TYPES[c], `!(${d} > 0) ? 0 : ${d} > 255 ? 255 : (u8)nearbyint(${d})`);
  }
  // slow: for typed arrays without a length of their own
  buffered(o, k, what, slow, none) {
    const kinds = buffers(o.av), b = this.em.conv(o, 'box'), at = this.temp('i64', this.index(k)), p = this.temp('u32', `(u32)${b}`), n = this.temp('i32', `BUFLEN(${p})`);
    this.line(`if (LIKELY(${at} >= 0 && ${at} < ${n})) {`);
    kinds.forEach((kind, x) => {
      if (kinds.length > 1) this.line(`${x ? 'else ' : ''}${x === kinds.length - 1 ? '' : `if (((${b}) >> 43 & 0xFF) == ${this.em.hostType(kind)}) `}{`);
      what(kind, `M(El_${ELEMENTS[kind].c}, BUFELS(${p}), ${at} * ${ELEMENTS[kind].size})`);
      if (kinds.length > 1) this.line('}');
    });
    this.line(`} else if (UNLIKELY(${n} < 0)) {`);
    slow();
    this.line('} else {');
    none();
    this.line('}');
  }
  sure(i) { const v = this.av(i); return v instanceof AV && !(v.f & U) && !isBot(v) && !(this.fast && this.v.checks.has(i)); }
  missing(i) { if (i.x === 'sure' || this.sure(i)) this.line('__builtin_unreachable();'); else this.assign(i, this.em.constV(undefined)); }
  key(i, x) {
    const k = this.val(x);
    return k.av.o.some(isTyped) ? this.primitive(i, k, 'string') : k;
  }
  anyelem(i) {
    const o = this.receiver(i);
    if (isBot(o.av)) return;
    const k = this.key(i, i.a[1]);
    if (this.appendOf(i)) return this.ropeGet(i, o, k);
    if (o.av.f === ARGS) return this.argument(i, k);
    const none = () => this.missing(i);
    const skip = !this.used.has(i) || this.known(i);
    const any = o => this.assign(i, { av: (this.slow ?? this).av(i), rep: 'box', code: `${this.em.typedGet()}(TYPED_B | ${o.code}, ${this.em.conv(k, 'box')})`, effect: true });
    this.split(o, o => {
      if (skip) return;
      const arrays = this.arrays(o.av), objects = o.av.o.filter(x => x.kind !== 'array');
      const array = (o, arrays) => this.byKey(k, k => this.element(i, o, k, arrays),
        k => (k.av.f & ~(NIL | BOOL)) === 0 && !k.av.o.length && arrays.every(x => isBot(x.extra.av)) ? none() : any(o));
      const object = o => {
        const names = o.av.o.map(x => this.a.namesOf(x, k.av));
        if (names.includes(null) || new Set(names.flat()).size > 8 && o.av.o.every(x => x.whole)) return any(o);
        const all = [ ...new Set(names.flat()) ];
        const b = this.em.conv(k, 'box'), numeric = (k.av.f & NUM) !== 0 && !constOf(k.av);
        if (all.length === 1 && constOf(k.av)) return this.dispatch(o.av.o, o.code, c => this.source(c, all[0], o.code), (v, l) => this.found(i, v, l, o, v => this.assign(i, v)));
        for (const s of all) {
          const n = String(Number(s)) === s && numeric, lit = n ? this.em.constV(Number(s)) : this.keyV(s, k.av);
          this.line(`if (${this.compare('===', { ...k, rep: 'box', code: b }, lit)}) {`);
          this.dispatch(o.av.o, o.code, c => this.source(c, s, o.code), v => this.assign(i, v));
          this.line('} else');
        }
        this.line('{');
        none();
        this.line('}');
      };
      if (!objects.length) return array(o, arrays);
      if (!arrays.length) return object(o);
      this.line(`if (${arrays.map(c => `CID(${o.code}) == ${c.cid}`).join(' || ')}) {`);
      array({ ...o, av: withFlags(o.av, 0, arrays) }, arrays);
      this.line('} else {');
      object({ ...o, av: withFlags(o.av, 0, objects) });
      this.line('}');
    }, o => {
      const text = (o, k) => this.assign(i, { av: join(STRING, UNDEF), rep: 'box', code: `str_at(${o.code}, ${this.index(k)})` });
      if (o.av.f === S && !o.av.o.length && !(k.av.f & ~(NUM | NZ)) && !k.av.o.length) return skip ? undefined : text(o, k);
      if (o.av.f & S && k.av.f & NUM && !skip) {
        const kn = k.rep === 'box' ? `ISNUM(${k.code})` : k.av.f & U ? `${k.rep === 'ti' ? k.code : `BD(${k.code})`} != UNDEF_N` : '1';
        this.line(`if (${o.av.f === S && !o.av.o.length ? kn : `ISSTR(${this.em.conv(o, 'box')}) && ${kn}`}) {`);
        text(o, { ...k, av: withFlags(k.av, NUM | NZ, []) });
        this.line('} else {');
        this.genericElem(i, o, k);
        this.line('}');
        return;
      }
      if (skip && !(o.av.f & O) && !o.av.o.length) return;
      if (buffers(o.av) && !(k.av.f & ~(NUM | NZ | U)) && !k.av.o.length) return skip ? undefined : this.buffered(o, k, (kind, e) => this.assign(i, this.loaded(kind, e)), () => this.genericElem(i, o, k), none);
      this.genericElem(i, o, k);
    });
  }
  keyV(s, av) {
    if (av.f & S && (!av.s || av.s.some(x => x === s))) return this.em.constV(s);
    if (av.f & NUM && !/^[a-z]/.test(s)) return this.em.constV(Number(s));
    return this.em.constV({ undefined: undefined, null: null, true: true, false: false }[s]);
  }
  element(i, o, k, arrays) {
    const slot = arrays[0].elem, g = this.layout.group(slot), rep = this.layout.repOf(g);
    const e = arrays.reduce((r, x) => join(r, x.elem.av), BOT);
    const at = this.temp('i64', this.index(k));
    const load = { av: e, rep, code: `M(G${g.id}, ELS(${o.code}), 8 + ${at} * ${SIZE[rep]})` };
    const extra = arrays.some(x => !isBot(x.extra.av)) && (k.av.f & ~(I | NZ) || k.av.lo < 0);
    if (this.fast && this.v.checks.has(i)) {
      this.line(`if (UNLIKELY((u64)${at} >= LEN(${o.code}))) ${this.exit(i)}`);
      this.assign(i, load);
      return;
    }
    if (isBot(e)) return this.missing(i);
    this.line(`if (LIKELY((u64)${at} < LEN(${o.code}))) {`);
    this.assign(i, load);
    if (extra) {
      this.line(`} else if (${at} < 0) {`);
      this.assign(i, { av: (this.slow ?? this).av(i), rep: 'box', code: `${this.em.typedGet()}(TYPED_B | ${o.code}, ${this.em.conv(k, 'box')})`, effect: true });
    }
    this.line('} else {');
    this.missing(i);
    this.line('}');
  }
  argument(i, k) {
    if (!this.used.has(i) || this.known(i)) return;
    const n = this.c.argc, at = constOf(k.av);
    const get = x => this.param('arg', this.c.args[x]);
    if (at) return this.assign(i, at.v >= 0 && at.v < n ? get(+at.v) : this.em.constV(undefined));
    const t = this.temp('i64', this.index(k));
    this.line(`switch (${t}) {`);
    for (let x = 0; x < n; x++) { this.line(`case ${x}: {`); this.assign(i, get(x)); this.line('break; }'); }
    this.line('default: {');
    if (this.av(i).f & U) this.assign(i, this.em.constV(undefined)); else this.line('__builtin_unreachable();');
    this.line('} }');
  }
  setelem(i) {
    let of = i.a[0];
    while (of.op === 'refine' || of.op === 'tdz') of = of.a[0];
    // arguments have as many as were given
    const own = of.op === 'arguments' ? this.temp('u64', this.em.conv(this.val(i.a[1]), 'box')) : null;
    if (own) this.line(`if (!(ISNUM(${own}) && UD(${own}) >= (double)PORF_ARR_LEN((u32)${this.em.conv(this.val(i.a[0]), 'box')}))) {`);
    this.setelemOf(i);
    if (!own) return;
    // past the end it is a property like any other
    this.line('} else {');
    this.builtinVoid('__Porffor_object_define', [ this.val(i.a[0]), this.builtin('__ecma262_ToPropertyKey', [ this.val(i.a[1]) ]), this.val(i.a[2]), { av: LENGTH, rep: 'i32', code: '14' } ]);
    this.line('}');
  }
  setelemOf(i) {
    const { sym } = this.av(i.a[1]);
    if (sym) return this.setprop(i, symbolName(sym), this.val(i.a[2]));
    const view = this.viewOf(i);
    if (!view) return this.anysetelem(i);
    if (view.kind) return this.viewed(i, view);
    const arrays = this.arrays(this.av(i.a[0])), slot = arrays[0].elem, g = this.layout.group(slot), rep = this.layout.repOf(g), v = this.val(i.a[2]);
    const at = this.temp('i64', this.index(this.val(i.a[1])));
    this.line(this.clean ? `if (UNLIKELY((u64)${at} >= ${view.m ?? view.n})) ${this.fall(i)}` : `if (LIKELY((u64)${at} < ${view.n})) {`);
    const s = this.temp(CTYPE[rep], this.em.conv(v, rep, g.av));
    this.line(`((struct G${g.id}*)(${view.p} + ${at} * ${SIZE[rep]}))->v = ${s};`);
    const els = `(u32)(${view.p} - 8 - (char*)MEM)`;
    this.notInts(rep, v, s, els);
    if (this.heapValue(v) && (rep === 'ref' || rep === 'box')) this.line(`${this.unlessNumber(v, rep, s)}WB(${els}, 8 + (u32)${at} * ${SIZE[rep]}, 0);`);
    if (this.clean) return;
    this.line('} else {');
    this.anysetelem(i);
    this.line(this.setViews(this.views.get(i.b)));
    this.line('}');
  }
  // carries on in the second copy of a loop
  fall(i) { this.falls.add(i); return `goto Lf${i.id};`; }
  isUndefined(av, rep, code) { return av.f === U && !av.o.length ? '' : `${code} == ${{ ref: '1u', box: 'JV_UNDEFINED_BITS' }[rep] ?? 'UNDEF_N'} && `; }
  hasIndex(o, k, done) {
    const at = this.temp('i64', this.index(k));
    this.dispatch(o.av.o, o.code, c => { const rep = this.em.rep(c.elem), { id } = this.layout.group(c.elem); return { text: rep + id, v: { rep, id, av: c.elem.av } }; }, ({ rep, id, av }) => {
      const x = `M(G${id}, ELS(${o.code}), 8 + ${at} * ${SIZE[rep]})`;
      const gap = av.f & U && rep !== 'b' && rep !== 'i32' && rep !== 'x' ? ` && !(${this.isUndefined(av, rep, rep === 'f64' ? `BD(${x})` : x)}ELKIND(ELS(${o.code})) & GAPS)` : '';
      done({ av: BOOLEAN, rep: 'b', code: `((u64)${at} < LEN(${o.code})${gap})` });
    });
  }
  notInts(rep, v, code, els) {
    if (v.av.f & U && rep !== 'b' && rep !== 'i32') this.line(`if (${this.isUndefined(v.av, rep, rep === 'f64' ? `BD(${code})` : code)}ELKIND(${els}) & GAPS) ELKIND(${els}) &= ~GAPS;`);
    if (rep === 'ti' && !this.whole(v.av)) this.line(`if (${v.av.f & I ? `!ISI(${code}) && ` : ''}ELKIND(${els}) & INTS) ELKIND(${els}) &= ~INTS;`);
  }
  anysetelem(i) {
    const o = this.receiver(i), v = this.val(i.a[2]);
    if (isBot(o.av)) return;
    const k = this.key(i, i.a[1]), grows = this.appendOf(i);
    if (grows) return this.ropeSet(i, o, grows, k);
    this.split(o, o => {
      const arrays = this.arrays(o.av), objects = o.av.o.filter(x => x.kind !== 'array');
      const any = () => this.line(`${this.em.typedSet()}(TYPED_B | ${o.code}, ${this.em.conv(k, 'box')}, ${this.em.conv(v, 'box')});`);
      const array = arrays => this.byKey(k, k => {
        if (arrays.every(x => isBot(x.extra.av)) || !(k.av.f & ~(I | NZ)) && k.av.lo >= 0) return this.putelem(o.code, arrays, this.index(k), v);
        this.line(`if (UNLIKELY(${this.index(k)} < 0)) {`);
        any();
        this.line('} else {');
        this.putelem(o.code, arrays, this.index(k), v);
        this.line('}');
      }, any);
      const object = list => {
        const to = { ...o, av: withFlags(o.av, 0, list) }, names = this.a.keyStrings(k.av);
        if (!names) return any();
        if (names.length === 1) return this.setprop(i, names[0], v, to);
        const b = this.em.conv(k, 'box');
        for (const s of names) {
          this.line(`if (${this.compare('===', { ...k, rep: 'box', code: b }, this.keyV(s, k.av))}) {`);
          this.setprop(i, s, v, to);
          this.line('} else');
        }
        this.line('__builtin_unreachable();');
      };
      if (!objects.length) return array(arrays);
      if (!arrays.length) return object(objects);
      this.line(`if (${arrays.map(c => `CID(${o.code}) == ${c.cid}`).join(' || ')}) {`);
      array(arrays);
      this.line('} else {');
      object(objects);
      this.line('}');
    }, o => {
      if (!buffers(o.av) || k.av.f & ~(NUM | NZ | U) || k.av.o.length || v.av.f & (O | BIG | SYM) || v.av.o.length) return this.genericSetElem(i, o, k, v);
      const kinds = buffers(o.av), s = new Map(kinds.map(kind => [ kind, this.stored(kind, v) ]));
      this.buffered(o, k, (kind, e) => this.line(`${e} = ${s.get(kind)};`), () => this.genericSetElem(i, o, k, v), () => {});
    });
  }
  putelem(obj, arrays, index, v, append = false) {
    const slot = arrays[0].elem, rep = this.em.rep(slot);
    this.line('{');
    const at = this.temp('i64', index);
    const s = this.temp(CTYPE[rep], this.em.conv(v, rep, this.layout.group(slot).av));
    if (append) this.line(`if (LIKELY(${at} < CAP(${obj}))) LEN(${obj}) = (u32)${at} + 1; else arr_grow(${obj}, ${KIND[rep]}, ${at});`);
      else this.line(`if (UNLIKELY((u64)${at} >= LEN(${obj}))) arr_grow(${obj}, ${KIND[rep]}, ${at});`);
    const e = this.temp('u32', `ELS(${obj})`);
    this.line(`M(${this.em.struct(slot)}, ${e}, 8 + ${at} * ${SIZE[rep]}) = ${s};`);
    this.notInts(rep, v, s, e);
    if (this.heapValue(v) && (rep === 'ref' || rep === 'box')) this.line(`${this.unlessNumber(v, rep, s)}WB(${e}, 8 + (u32)${at} * ${SIZE[rep]}, 0);`);
    this.line('}');
  }

  param(kind, slot, n) {
    if (this.c.sig.library) return this.libraryParam(kind, n);
    const p = this.c.sig.params.find(p => p.kind === kind && (kind !== 'arg' || p.slot === slot || p.n === n && n !== undefined));
    if (p?.jsval) return { av: slot.av, rep: 'box', code: `${this.c.sig.generic ? 'porf_pack' : packer(slot.av)}(${p.code})` };
    if (isBot(slot.av)) return { av: BOT, rep: 'x', code: '0' };
    if (this.layout.isConst(slot.av)) { const rep = valueRep(slot.av); return { av: slot.av, rep, code: this.em.literal(slot.av, rep) }; }
    if (!p) throw new Error('missing parameter ' + kind);
    return { av: slot.av, rep: p.rep, code: p.code };
  }

  // [ C code for its address, offset, slot ]
  variable(envInstr, b) {
    let d = this.a.rootEnv(this.av(envInstr)), code = null;
    const dynamic = e => this.layout.dynamic(e);
    const dyn = () => code ??= this.envCode(envInstr);
    while (d.scope !== b.scope) {
      const p = this.a.rootEnv(d.parent);
      if (dynamic(p)) code = dynamic(d) ? `M(Env, ${dyn()}, 4)` : `(IMG + ${this.em.image.env(this.a.envOf(d.env.parent))})`;
      d = p;
    }
    const slot = d.vars.get(b);
    if (!dynamic(d)) return { obj: `(IMG + ${this.em.image.env(d)})`, slot };
    return { obj: dyn(), slot };
  }
  envCode(i) {
    const d = this.av(i);
    if (d && !this.layout.dynamic(d)) return '0';
    if (i.op === 'env' && this.c.fn.program) return `(IMG + ${this.em.image.env(d)})`;
    return i.op === 'env' ? this.c.sig.generic ? 'tenv' : 'te' : 'v' + i.id;
  }

  callTarget(i, x, fv, thisv, args, done, opts = {}) {
    const { a, em } = this;
    if (x.kind === 'native') {
      if (!opts.own && (x.native === 'Object.prototype.hasOwnProperty' || x.native === 'Object.hasOwn') && !opts.isNew && !opts.list) {
        let own = null;
        for (const o of i.a) for (const k of i.a) if (o !== k) own ??= this.loopKey(o, k);
        if (own) {
          this.line(`if (${own.test}) {`);
          done({ av: BOOLEAN, rep: 'b', code: '1' });
          this.line('} else {');
          this.callTarget(i, x, fv, thisv, args, done, { ...opts, own: true });
          this.line('}');
          return;
        }
      }
      args = (args.length > takes(x.native) ? args.slice(0, takes(x.native)) : args);
      const own = opts.list ? null : a.library(this.c, i, x.native, thisv.av, args.map(x => x.av), !!opts.isNew);
      if (own) return this.callTarget(i, own, em.constV(undefined), thisv, args, done);
      if (x.native === 'Function.prototype.call') return this.callValue(i, thisv, args[0] ?? em.constV(undefined), args.slice(1), done);
      if (x.native === 'Function.prototype.apply') {
        const list = args[1];
        if (!list || list.av.f === ARGS && !this.c.argcs || !list.av.f && !list.av.o.length || !(list.av.f & ~NIL) && !list.av.o.length) return this.callValue(i, thisv, args[0] ?? em.constV(undefined), list ? this.spread(list, thisv.av) : [], done);
        return this.callList(i, thisv, args[0], this.applied(list), done);
      }
      return done(emitNative(this, i, x.native, thisv, args, !!opts.isNew));
    }
    if (x.kind !== 'func') { this.line(this.throwText('TypeError', 'value is not a function')); return; }
    if (opts.list) args = this.spread(opts.list, objOf(x));
    if (!opts.isNew && !opts.isSuper && x.fn.cls && (x.fn.kind === 'constructor' || x.fn.kind === 'derived')) { this.line(this.throwText('TypeError', `Class constructor ${x.fn.jsName} cannot be invoked without 'new'`)); return; }
    const t = a.cloneFor(x, thisv.av, args.length, args.map(y => y.lit ?? null), false, args.map(y => y.av));
    if (t.fn.async || t.fn.generator) return this.callCoroutine(t, fv, thisv, args, done, opts);
    const sig = em.signature(t);
    const env = () => `M(Env, (u32)${fv.code}, 4)`;
    const list = sig.params.map(p => {
      switch (p.kind) {
        case 'env': return env();
        case 'self': return em.conv(fv, p.rep, p.slot?.av ?? null);
        case 'newt': return em.conv(opts.newt ?? em.constV(undefined), p.rep, p.slot?.av ?? null);
        case 'argc': return !opts.list ? String(args.length) : opts.list.plain ? `PORF_ARR_LEN((u32)${opts.list.code})` : opts.list.av.f === ARGS ? this.c.argcs ? 'targc' : String(this.c.argc) : `(int)LEN(${em.conv(opts.list, 'ref')})`;
        case 'rest': {
          const to = sig.generic ? null : em.restOf(t);
          return opts.list ? this.listFrom(to, opts.list, t.fn.rest) : this.restArray(to, args.slice(t.fn.rest));
        }
        case 'all': return opts.list ? this.listFrom(null, opts.list, 0) : this.boxArray(args);
        case 'this': {
          if (t.wraps && !t.sig.generic && thisv.av.f & WRAPPED) {
            const { f } = thisv.av, b = this.temp('u64', em.conv(thisv, 'box'));
            if (f & NIL) this.line(`if (ISNIL(${b})) ${b} = ${em.literal(a.avOf(a.realm.global), 'box')};`);
            this.line(`if (${this.primitiveTest(f, b)}) {`);
            this.line(`${b} = ${em.conv(this.builtin('__ecma262_ToObject', [ { av: withFlags(thisv.av, WRAPPED, []), rep: 'box', code: b } ], OBJECT), 'box')};`);
            this.line('}');
            return em.conv({ av: a.givenThis(t, thisv.av), rep: 'box', code: b }, p.rep, p.slot?.av ?? null);
          }
          if (!t.sloppy || !(thisv.av.f & NIL)) return em.conv(thisv, p.rep, p.slot?.av ?? null);
          const g = a.avOf(a.realm.global), gv = { av: g, rep: 'box', code: em.literal(g, 'box') };
          if (!(thisv.av.f & ~NIL) && !thisv.av.o.length) return em.conv(gv, p.rep, p.slot?.av ?? null);
          const b = this.temp('u64', em.conv(thisv, 'box'));
          return em.conv({ av: join(withFlags(thisv.av, ~NIL), g), rep: 'box', code: `(ISNIL(${b}) ? ${gv.code} : ${b})` }, p.rep, p.slot?.av ?? null);
        }
      }
      return em.conv(args[p.n] ?? em.constV(undefined), p.rep, p.slot?.av ?? null);
    });
    const code = `${sig.call}(${list.map((x, n) => sig.params[n].jsval ? unpacked(x, sig.params[n].slot?.av) : x).join(', ')})`;
    if (sig.ret) { done({ av: t.ret.av, rep: sig.ret, code: sig.wide ? `${packer(t.ret.av)}(${code})` : code, effect: true }); return; }
    this.line(code + ';');
    if (isBot(t.ret.av)) { this.line('__builtin_unreachable();'); return; }
    const rep = valueRep(t.ret.av);
    done({ av: t.ret.av, rep, code: em.literal(t.ret.av, rep) });
  }
  callValue(i, f, thisv, args, done, opts = {}) {
    if (this.a.callsAny(f.av)) return this.callAny(i, f, thisv, args, done, opts);
    const known = f.av.o.filter(x => (x.kind === 'func' || x.kind === 'native') && x.native !== '*');
    const others = f.av.o.filter(x => !known.includes(x));
    if (!known.length) return this.line(this.throwText('TypeError', 'value is not a function'));
    if (f.av.f || others.some(x => !isTyped(x))) this.line(`if (UNLIKELY(${f.rep === 'ref' ? `${f.code} < 2` : f.rep === 'box' ? known.some(x => !isTyped(x)) ? `(${f.code} >> 43) != (${FUNC_B} >> 43) && !ISTYPED(${f.code})` : `!ISTYPED(${f.code})` : '1'})) ${this.throwText('TypeError', 'value is not a function')}`);
    const cids = others.filter(isTyped).map(x => `CID((u32)${f.code}) == ${x.cid}`).join(' || ');
    if (cids) this.line(`if (UNLIKELY(${f.rep === 'box' ? `ISTYPED(${f.code}) && (${cids})` : f.av.f ? `${f.code} > 1 && (${cids})` : cids})) ${this.throwText('TypeError', 'value is not a function')}`);
    this.split({ ...f, av: withFlags(f.av, 0, known) }, f => this.dispatch(f.av.o, f.code, c => ({ text: String(c.id), v: c }), c => this.callTarget(i, c, { ...f, av: objOf(c, c.single) }, thisv, args, done, opts)),
      f => this.callTarget(i, f.av.o[0], f, thisv, args, done, opts));
  }
  spread(v, f) {
    if (v?.plain) return this.a.manyArgs(f, ANY).map((e, k) => ({ av: e, rep: 'box', code: `porf_pack(${this.temp('jsval', `porf_arr_get((u32)${v.code}, ${k})`)})` }));
    if (!v || !v.av.o.length && v.av.f !== ARGS) return [];
    if (v.av.f === ARGS) return this.c.args.slice(0, this.c.argc).map(s => this.param('arg', s));
    const arrays = this.arrays(v.av), g = this.layout.group(arrays[0].elem), rep = this.layout.repOf(g);
    const any = arrays.reduce((r, x) => join(r, x.elem.av), BOT), e = join(any, UNDEF), out = [];
    const n = this.a.manyArgs(f, e).length;
    const arep = slotRep(e), code = this.em.conv(v, 'ref');
    for (let k = 0; k < n; k++) {
      const t = this.temp(CTYPE[arep], `LEN(${code}) > ${k} ? ${this.em.conv({ av: any, rep, code: `M(G${g.id}, ELS(${code}), ${8 + k * SIZE[rep]})` }, arep, e)} : ${this.em.conv(this.em.constV(undefined), arep, e)}`);
      out.push({ av: e, rep: arep, code: t });
    }
    return out;
  }

  call(i) {
    const done = v => this.assign(i, v);
    if (i.op === 'call') {
      this.callValue(i, this.val(i.a[0]), this.val(i.a[1]), this.args(i, 2), done);
      if (this.shaky?.has(i)) this.refresh(i);
      return;
    }
    const o = this.receiver(i), args = this.args(i, 1);
    const { key } = i.x;
    if (isBot(o.av)) return;
    const bytes = i.op === 'callm' && this.bytesOf(i);
    if (bytes) return this.bytesCall(i, o, bytes);
    this.split(o, o => this.callMethod(i, o, key, args, done), o => this.callRest(i, o, key, args, done));
  }
  callRest(i, o, key, args, done) {
    const general = () => this.genericMethod(i, o, key, args, done);
    if ((this.c.general ?? this.c).nodes[i.id]?.outside) return general();
    if (o.av.f & O || this.a.now?.general) {
      if (!(this.c.general ?? this.c).nodes[i.id]?.byName || !this.used.has(i) || this.known(i)) return general();
      // the program has no method of that name
      return this.genericMethod(i, o, key, args, v => {
        const { f, o } = this.full(i), b = this.temp('u64', this.em.conv(v, 'box'));
        const is = [ f & S && `ISSTR(${b})`, f & NUM && `ISNUM(${b})`, f & BOOL && `ISBOOL(${b})`, f & NIL && `ISNIL(${b})`, (f & O || o.length) && `ISOBJECT(${b})` ].filter(Boolean);
        this.line(`if (UNLIKELY(!(${is.join(' || ')}))) ${this.throwText('TypeError', `The method ${key} was given to an object by a name made at runtime`)}`);
        done({ ...v, rep: 'box', code: b });
      });
    }
    const list = this.a.methods(this.v, o.av, key);
    if (!list.length) return this.line(this.throwText('TypeError', `${key} is not a function`));
    if (this.a.mixedMethods(list)) return general();
    const each = ([ thisAv, f ]) => {
      if (!f.o.length) return this.line(this.throwText('TypeError', `${key} is not a function`));
      const rep = valueRep(thisAv, true);
      const k = this.layout.isConst(f) ? this.constSource(f).v : this.methodOf(o, key, f);
      this.callValue(i, k, { av: thisAv, rep, code: this.em.conv(o, rep, thisAv) }, args, done);
    };
    if (list.length === 1 || list.every(([ , f ]) => f.o[0] === list[0][1].o[0])) return each(list.length === 1 ? list[0] : [ o.av, list[0][1] ]);
    const b = this.em.conv(o, 'box');
    list.forEach((l, n) => {
      const cond = l[0].f & S ? `ISSTR(${b})` : l[0].f & NUM ? `ISNUM(${b})` : `ISBOOL(${b})`;
      this.line(`${n ? '} else ' : ''}${n === list.length - 1 ? '' : `if (${cond}) `}{`);
      each(l);
    });
    this.line('}');
  }
  callMethod(i, o, key, args, done) {
    this.dispatch(o.av.o, o.code, c => {
      const src = this.source(c, key, o.code), f = src.v.av;
      if (src.v.getter) return { text: src.text, v: { get: src.v, thisAv: objOf(c, o.av.inst) } };
      const thisAv = objOf(c, o.av.inst);
      const fixed = this.layout.isConst(f) && f.o.length === 1 && f.o[0].kind === 'func' && !(f.o[0].fn.cls && f.o[0].fn.constructs);
      const t = fixed ? this.a.cloneFor(f.o[0], thisAv, args.length, args.map(y => y.lit ?? null), false, args.map(y => y.av)) : null;
      // one version can be of several closures
      const own = t && this.em.signature(t).params.some(p => p.kind === 'env' || p.kind === 'self');
      return { text: !t ? `${src.text} ${c.id}` : own ? `c${t.id} ${f.o[0].id}` : `c${t.id}`, v: { f: src.v, thisAv } };
    }, (v, classes) => {
      const av = classes.length === 1 ? v.thisAv : withFlags(o.av, 0, classes);
      if (v.get) return this.found(i, v.get, classes, o, f => this.callValue(i, f, { av, rep: 'ref', code: o.code }, args, done));
      this.callValue(i, v.f, { av, rep: 'ref', code: o.code }, args, done);
    });
  }
  construct(i) {
    const f = this.val(i.a[0]), args = this.args(i, 1);
    const done = v => this.assign(i, v);
    if (f.av.f & O || f.av.o.some(x => x.kind !== 'func' && x.kind !== 'native') || f.av.o.filter(x => !isTyped(x)).length > 1) return this.genericNew(i, f, args, done);
    if (f.av.f) this.line(`if (UNLIKELY(${f.rep === 'ref' ? `${f.code} < 2` : f.rep === 'box' ? `!ISOBJECT(${f.code})` : '1'})) ${this.throwText('TypeError', 'value is not a constructor')}`);
    if (!f.av.o.length) return;
    const one = (x, f) => {
      if (x.kind === 'native') return this.callTarget(i, x, f, this.em.constV(undefined), args, done, { isNew: true });
      if (!x.fn.constructs) return this.line(this.throwText('TypeError', 'value is not a constructor'));
      this.constructWith(i, x, f, args, done);
    };
    this.split({ ...f, av: withFlags(f.av, 0) }, f => this.dispatch(f.av.o, f.code, c => ({ text: String(c.id), v: c }), x => one(x, { ...f, av: objOf(x, x.single) })), f => one(f.av.o[0], f));
  }
  prototypeOf(x, f) {
    if (isTyped(x) || x.single || this.layout.isConst(this.a.lookup(x, 'prototype'))) return this.source(x, 'prototype', f.code).v;
    return this.methodOf(f, 'prototype', objOf(this.a.protoOf(x)));
  }
  constructWith(i, x, f, args, done, opts = {}) {
    const cls = this.a.constructed(x, this.c, i), self = isTyped(cls) ? { av: objOf(cls), rep: 'ref', code: this.temp('u32', `${this.em.allocator(cls)}()`) } : { av: objOf(cls), rep: 'box', code: this.genericThis(f) };
    if (cls.up) this.store(cls.up, self.code, this.layout.group(cls.up).off, this.prototypeOf(x, f));
    this.callTarget(i, x, f, self, args, r => this.constructed(r, self, done), { ...opts, isNew: true, newt: { ...f, av: objOf(x, x.single) } });
  }
  constructed(r, self, done) {
    if (!r.av.o.length && !(r.av.f & O)) { if (r.effect) this.line(r.code + ';'); return done(self); }
    if (r.rep === 'ref' && self.rep === 'ref') {
      const q = this.temp('u32', r.code);
      return done({ av: join(withFlags(r.av, 0), self.av), rep: 'ref', code: `(${q} > 1 ? ${q} : ${self.code})` });
    }
    const q = this.temp('u64', this.em.conv(r, 'box'));
    done({ av: join(withFlags(r.av, O), self.av), rep: 'box', code: `(ISOBJECT(${q}) ? ${q} : ${this.em.conv(self, 'box')})` });
  }

  toprim(i) {
    const v = this.val(i.a[0]);
    if (this.fast && this.v.checks.has(i)) {
      this.line(`if (UNLIKELY(${v.rep === 'ref' ? `${v.code} > 1` : `${v.av.f & NUM && /^\w+$/.test(v.code) ? `!ISNUM(${v.code}) && ` : ''}ISOBJECT(${v.code})`})) ${this.exit(i)}`);
      return this.assign(i, { ...v, av: withFlags(v.av, -1, []) });
    }
    const done = v => this.assign(i, v);
    this.toPrimitive(i, v, i.x, !i.numeric ? done : v => {
      if (v.av.f & SYM) this.line(`if (UNLIKELY(${this.hasType(v, 'symbol')})) ${this.throwText('TypeError', 'Cannot convert a Symbol value to a number')}`);
      done(v);
    });
  }
  primitive(i, v, hint) {
    if (!v.av.o.length && !(v.av.f & O)) return v;
    let av = withFlags(v.av, ~O, []);
    if (v.av.f & O || v.av.o.some(o => !isTyped(o))) av = join(av, new AV(S | NUM | NZ | NIL | BOOL | BIG | SYM, -Infinity, Infinity));
      else for (const o of v.av.o) av = join(av, this.a.toPrim(this.v, i, o, hint));
    const rep = valueRep(av), t = 'x' + this.temps++;
    if (rep === 'x') { this.toPrimitive(i, v, hint, () => {}); return { av, rep, code: '0' }; }
    this.line(`${CTYPE[rep]} ${t};`);
    this.toPrimitive(i, v, hint, v => this.line(`${t} = ${this.em.conv(v, rep, av)};`));
    return { av, rep, code: t };
  }
  toPrimitive(i, v, hint, done) {
    if (!v.av.o.length && !(v.av.f & O)) return done(v);
    const { a } = this;
    const order = hint === 'string' ? [ 'toString', 'valueOf' ] : [ 'valueOf', 'toString' ];
    this.split(v, o => this.dispatch(o.av.o, o.code, c => ({ text: String(c.id), v: c }), c => {
      for (const m of order) {
        const f = a.lookup(c, m), x = f.o[0];
        if (!x || x.native === 'Object.prototype.valueOf' && f.o.length === 1) continue;
        this.found(i, this.source(c, m, o.code).v, [ c ], o, f => this.callValue(i, f, { av: objOf(c, c.single), rep: 'ref', code: o.code }, [], done));
        this.refresh(i);
        return;
      }
      this.line(this.throwText('TypeError', 'Cannot convert object to primitive value'));
    }), v => {
      if (!v.av.o.length && !(v.av.f & O)) return done(v);
      this.genericPrimitive(i, v, hint, done);
    });
  }

  instanceOf(i) {
    const v = this.val(i.a[0]), f = this.av(i.a[1]), av = this.av(i);
    if (f.o.some(x => this.a.has(x, this.a.HAS_INSTANCE)) || f.f & O && this.a.customizes(f, 'hasInstance') || !(f.f & O) && !f.o.some(x => x.kind === 'func' || x.kind === 'native')) return this.genericBinaryOp(i, 'instanceof', v, this.val(i.a[1]));
    this.split(v, o => {
      const is = o.av.o.map(x => this.a.isInstance(x, f));
      if (is.includes(SOME)) return this.dispatch(o.av.o, o.code, c => { const r = is[o.av.o.indexOf(c)]; return { text: r === SOME ? r + c.id : String(r), v: r === SOME ? c : r }; }, c => {
        if (typeof c === 'boolean') return this.assign(i, this.em.constV(c));
        const right = this.val(i.a[1]);
        this.dispatch(right.av.o, right.code, x => ({ text: String(x.id), v: x }), x => {
          const p = this.prototypeOf(x, right);
          this.assign(i, { av, rep: 'b', code: `((u32)(${this.above(c, p.av.o[0], o.code)}) == (u32)${this.em.conv(p, 'ref')})` });
        });
      });
      const yes = o.av.o.filter((x, n) => is[n]), no = o.av.o.filter((x, n) => !is[n]);
      const test = !no.length ? '1' : !yes.length ? '0' : no.length < yes.length ? no.map(c => `CID(${o.code}) != ${c.cid}`).join(' && ') : yes.map(c => `CID(${o.code}) == ${c.cid}`).join(' || ');
      this.assign(i, { av, rep: 'b', code: `(${test})` });
    }, o => {
      if (!(o.av.f & O) && !o.av.o.length && f.o.length && !f.f && f.o.every(x => x.kind === 'native' || x.kind === 'func')) return this.assign(i, this.em.constV(false));
      const layout = x => { const p = isTyped(x) && this.a.lookup(x, 'prototype'); return p && !p.f && p.o.every(isTyped); };
      if (!f.f && f.o.every(layout) || !(o.av.f & O) && o.av.o.every(x => this.a.isInstance(x, f) === false)) return this.assign(i, this.em.constV(false));
      const right = this.val(i.a[1]);
      this.split(right, r => this.dispatch(r.av.o, r.code, c => c.kind !== 'func' ? { text: 'no', v: null } : c.fn.constructs || !isBot(this.a.field(c, 'prototype').av) ? this.source(c, 'prototype', r.code) : { text: 'none', v: { none: true } }, p => {
        // arrow functions and methods have no prototype unless given one
        if (p?.none) {
          this.line(`if (ISOBJECT(${this.em.conv(o, 'box')})) ${this.throwText('TypeError', "Function has non-object prototype in instanceof check")}`);
          return this.assign(i, this.em.constV(false));
        }
        if (!p) return this.line(this.throwText('TypeError', 'instanceof right-hand side is not a function'));
        if (isBot(p.av) || !p.av.f && p.av.o.every(isTyped)) return this.assign(i, this.em.constV(false));
        const b = this.temp('u64', this.em.conv(p, 'box'));
        this.line(`if (ISTYPED(${b})) {`);
        this.assign(i, this.em.constV(false));
        if (p.av.f & ~O) {
          this.line(`} else if (!ISOBJECT(${b})) {`);
          this.line(`if (ISOBJECT(${this.em.conv(o, 'box')})) ${this.throwText('TypeError', "Function has non-object prototype in instanceof check")}`);
          this.assign(i, this.em.constV(false));
        }
        this.line('} else {');
        this.genericNative(i, 'Object.prototype.isPrototypeOf', { av: withFlags(p.av, O, p.av.o.filter(x => !isTyped(x))), rep: 'box', code: b }, [ o ], false, x => this.assign(i, x));
        this.line('}');
      }), r => this.genericBinaryOp(i, 'instanceof', o, r));
    });
  }

  instr(i) {
    if (this.slow === null && this.entries) for (const e of this.entries) if (e.i === i && !e.after) this.line(`Le${e.n}:;`);
    if (!this.clean && this.falls.has(i)) this.line(`Lf${i.id}:;`);
    if (this.used.has(i)) this.op(i);
    if (this.slow === null && this.entries) for (const e of this.entries) if (e.i === i && e.after) this.line(`Le${e.n}:;`);
  }
  initEnv(i, d) {
    for (const s of d.slots) {
      const g = this.layout.group(s), rep = this.layout.repOf(g);
      if (s.binding.early) this.line(`M(G${g.id}, v${i.id}, ${s.off}) = ${rep === 'box' ? 'TDZ_B' : rep === 'jv' ? `(jsval){ 0, ${TYPES.__porffor_closureenv} }` : '0'};`);
        else if (rep !== 'b' && rep !== 'i32' && rep !== 'i64') this.line(`M(G${g.id}, v${i.id}, ${s.off}) = ${this.em.literal(UNDEF, rep)};`);
    }
  }
  grown(i) { const x = this.c.appends?.get(i); return !!x && x.get === i && !x.general; }
  measured(i) { return this.grown(i) && this.used.has(i) && !this.isConst(i); }
  grownOf(live) { return [ ...new Set(live.map(x => { while (/^(refine|toprim|tdz)$/.test(x.op)) x = x.a[0]; return x; })) ].filter(x => this.grown(x)); }
  lengthOf(i) {
    if (!this.measured(i)) return;
    const s = this.em.conv({ av: this.av(i), rep: this.rep(i), code: 'v' + i.id }, 'box');
    // what runs before the append can move the string
    const { sum } = this.c.appends.get(i), from = i.b.ins.indexOf(i), to = sum.b === i.b ? i.b.ins.indexOf(sum) : -1;
    const between = to < from ? null : i.b.ins.slice(from + 1, to), runs = between?.filter(x => !/^(br|tdz|global)$/.test(x.op) && this.effect(x));
    const known = runs?.every(x => x.op === 'toprim' && !between.includes(x.a[0])) ? runs.map(x => this.val(x.a[0])) : null;
    const pins = known === null ? '1' : known.map(v => v.rep === 'jv' ? `JMAYOBJECT(${v.code})` : v.rep === 'box' ? `!ISSTR(${v.code}) && !ISNUM(${v.code})` : '1').join(' || ');
    const pin = `(u64)porf_str_pin(up_obj(${s})) << 32`;
    this.line(`g${i.id} = ISSTR(${s}) ? SLEN(${s})${pins === '' ? '' : ` | ${pins === '1' ? pin : `(UNLIKELY(${pins}) ? ${pin} : 0)`}`} : 0xffffffffull;`); // what it is made into has nothing added yet
  }
  appendOf(i) {
    const x = this.c.appends?.get(i);
    if (!x || !this.used.has(x.sum) || this.isConst(x.sum) || !this.used.has(x.get) || this.isConst(x.get)) return null;
    if (x.general) return this.rep(x.sum) === 'box' && this.rep(x.get) === 'box' && !this.checked(x.sum) && !this.checked(x.get) ? x : null;
    return this.extended.has(x.sum) ? x : null;
  }
  op(i) {
    const { em } = this;
    this.at = i;
    if (this.isConst(i) && !this.effect(i)) return;
    if (this.av(i) instanceof AV && i.a.length && i.op !== 'phi' && i.a.some(x => this.av(x) instanceof AV && isBot(this.av(x)))) { if (this.effect(i)) this.line('__builtin_unreachable();'); return; }
    switch (i.op) {
      case 'phi': case 'env': return;
      case 'cast': case 'rawbin': case 'rawlen': case 'setrawlen': case 'rawelem': case 'anyelem': case 'setrawelem': case 'rawdyn': return this.rawOp(i);
      case 'intrinsic': return this.intrinsic(i);
      case 'flag': return; // its branch asks
      case 'libget': case 'libset': case 'libcall': return this.libraryOp(i);
      case 'const':
        if (typeof i.x === 'bigint') return this.assign(i, this.gen({ type: 'Literal', value: i.x, bigint: String(i.x), raw: `${i.x}n` }, this.av(i)));
        if (this.av(i).f === TDZ) this.assign(i, { av: this.av(i), rep: 'box', code: 'TDZ_B' });
        return;
      case 'param': return this.assign(i, i.x < this.c.args.length ? this.param('arg', this.c.args[+i.x], +i.x) : em.constV(undefined));
      case 'this': return this.assign(i, this.thisValue());
      case 'self': return this.assign(i, this.param('self', this.c.self));
      case 'newtarget': return this.assign(i, this.c.sig.params.some(p => p.kind === 'newt') ? this.param('newt', this.c.newt) : em.constV(undefined));
      case 'arguments': if (this.c.all) this.assign(i, this.param('all', { av: OBJECT })); return;
      case 'tdz': {
        const v = this.val(i.a[0]);
        if (v.av.f & TDZ && i.x !== null) this.line(v.av.f === TDZ && !v.av.o.length ? this.throwText('ReferenceError', `Cannot access '${i.x}' before initialization`) :
          `if (UNLIKELY(${v.code} == TDZ_B)) ${this.throwText('ReferenceError', `Cannot access '${i.x}' before initialization`)}`);
        if (this.used.has(i) && !isBot(this.av(i))) this.assign(i, { ...v, av: withFlags(v.av, ~TDZ) });
        return;
      }
      case 'newenv': {
        const d = this.a.rootEnv(this.av(i)), p = this.av(i.a[0]);
        if (!this.layout.dynamic(d)) return;
        this.line(`v${i.id} = ALLOC(${d.size}); CID(v${i.id}) = ${d.cid}; M(Env, v${i.id}, 4) = ${p ? this.envRef(i.a[0]) : 0};`);
        this.initEnv(i, d);
        return;
      }
      case 'copyenv': {
        const d = this.a.rootEnv(this.av(i));
        if (!this.layout.dynamic(d)) return;
        this.line(`v${i.id} = ALLOC(${d.size}); memcpy(P(v${i.id}, 0), P(v${i.a[0].id}, 0), ${d.size});`);
        return;
      }
      case 'getvar': {
        const { obj, slot } = this.variable(i.a[0], i.x);
        if (slot.off === undefined) return isBot(slot.av) ? undefined : this.assign(i, this.constSource(slot.av).v);
        const code = `M(${em.struct(slot)}, ${obj}, ${slot.off})`, grows = this.layout.group(slot).grows;
        this.assign(i, { av: slot.av, rep: em.rep(slot), code: grows && !this.appendOf(i) && !this.glanced(i) ? `str_seal(${code})` : code });
        this.lengthOf(i);
        return;
      }
      case 'setvar': {
        const { obj, slot } = this.variable(i.a[0], i.x);
        if (this.layout.isConst(slot.av) || isBot(slot.av) || slot.off === undefined) return;
        return this.store(slot, obj, slot.off, this.val(i.a[1]));
      }
      case 'getmem': {
        const s = this.c.mem.get(i.x);
        if (this.wideMem(s)) return this.assign(i, { av: s.av, rep: 'jv', code: `((jsval){ m${i.x.id}_v, m${i.x.id}_t })` });
        return this.assign(i, { av: s.av, rep: slotRep(s.av, !!s.nz), code: 'm' + i.x.id });
      }
      case 'setmem': {
        const s = this.c.mem.get(i.x);
        if (this.wideMem(s)) { const t = this.temp('jsval', this.as(i.a[0], 'jv', s.av)); this.line(`m${i.x.id}_v = ${t}.val; m${i.x.id}_t = ${t}.type;`); return; }
        this.line(`m${i.x.id} = ${this.as(i.a[0], slotRep(s.av, !!s.nz), s.av)};`);
        return;
      }
      case 'closure': return this.closure(i);
      case 'global': return this.genericGlobal(i);
      case 'un': {
        const v = this.val(i.a[0]), av = this.av(i);
        if (i.x === '!') return this.assign(i, { av, rep: 'b', code: `!${this.truth(v)}` });
        if (this.odd(v)) return i.steps && av.f & BIG ? this.assign(i, this.builtin('__ecma262_ToNumeric', [ v ], av)) : this.genericUnary(i, v);
        if (i.x === '+') return this.assign(i, this.num(v));
        if (i.x === '~') return this.assign(i, { av, rep: 'i32', code: `~${this.int32(v)}` });
        const n = this.num(v), rep = this.rep(i);
        if (n.rep !== 'f64' && (rep === 'i32' || rep === 'i64')) return this.assign(i, { av, rep: 'i64', code: `-(i64)${n.code}` });
        return this.assign(i, { av, rep: 'f64', code: `-${this.f64(v)}` });
      }
      case 'typeof': return this.typeOf(i);
      case 'toprim': return this.ropeCopy(i) ? undefined : this.toprim(i);
      case 'bin': {
        if (this.folded.has(i)) return;
        const rope = this.appendOf(i);
        if (rope?.general) return this.ropeAdd(i, rope);
        if (this.extended.has(i) && this.isMaybe(i)) return this.maybeAdd(i, () => this.binary(i));
        const r = this.binary(i);
        return r && this.assign(i, r);
      }
      case 'instanceof': return this.instanceOf(i);
      case 'refine': return this.ropeCopy(i) ? undefined : this.assign(i, this.val(i.a[0]));
      case 'getprop': return this.getprop(i);
      case 'setprop': return this.setprop(i);
      case 'getelem': return this.getelem(i);
      case 'setelem': return this.setelem(i);
      case 'object': {
        const c = this.av(i).o[0];
        if (!isTyped(c)) return this.genericObject(i);
        this.line(`v${i.id} = ${em.allocator(c)}();`);
        let n = 0;
        for (const k of i.x.keys) {
          const f = this.a.field(c, k), v = i.a[n++];
          if (f.stored && !this.layout.isConst(this.a.lookup(c, k))) this.store(f, 'v' + i.id, this.layout.group(f).off, this.val(v), true);
        }
        return;
      }
      case 'array': {
        const c = this.av(i).o[0];
        if (!isTyped(c)) return this.genericArray(i);
        const g = this.layout.group(c.elem), rep = this.layout.repOf(g), n = i.a.length;
        const values = i.a.map(x => x.x === HOLE && x.op === 'const' ? em.constV(undefined) : this.val(x));
        const fixed = v => this.layout.isConst(v.av) && !v.av.sym && (constOf(v.av) || isTyped(v.av.o[0]));
        if (n && !c.stored && !c.resized && !c.rewritten && values.every(fixed)) {
          // elements that never change are shared
          const e = em.image.elements(values.map(v => em.image.valueOf(v.av)), rep);
          this.line(`v${i.id} = ALLOC(${c.size}); CID(v${i.id}) = ${c.cid}; LEN(v${i.id}) = ${n}; CAP(v${i.id}) = 0; ELS(v${i.id}) = IMG + ${e};`);
          this.initMore(c, 'v' + i.id);
          return;
        }
        this.line(`v${i.id} = ${newArray(c, KIND[rep], n)};`);
        this.initMore(c, 'v' + i.id);
        if (n >= 32 && values.every(fixed)) {
          const list = values.map(v => em.image.valueOf(v.av)), e = em.image.elements(list, rep);
          this.line(`memcpy(P(ELS(v${i.id}), 8), P(IMG + ${e}, 8), ${n * SIZE[rep]});`);
          if (rep === 'ti' && !list.every(isInt32)) this.line(`ELKIND(ELS(v${i.id})) &= ~INTS;`);
        } else if (n) this.fill(c, `v${i.id}`, values);
        return;
      }
      case 'regexp': {
        const c = this.av(i).o[0];
        if (!isTyped(c)) return this.genericRegexp(i);
        this.line(`v${i.id} = ${em.allocator(c)}();`);
        const f = this.a.field(c, 'lastIndex');
        if (f.stored) this.store(f, 'v' + i.id, this.layout.group(f).off, em.constV(0));
        return;
      }
      case 'forinkeys': return this.forInKeys(i);
      case 'forinhas': return this.assign(i, this.forInHas(i));
      case 'call': case 'callm': return this.call(i);
      case 'new': return this.construct(i);
      case 'catch': return this.assign(i, { av: this.a.thrown.av, rep: 'box', code: 'porf_pack(porf_exception)' });
    }
    this.general(i);
  }
  fill(c, arr, values) {
    const g = this.layout.group(c.elem), rep = this.layout.repOf(g), e = this.temp('u32', `ELS(${arr})`);
    values.forEach((v, k) => this.store(c.elem, e, 8 + k * SIZE[rep], v, values.length <= 64));
    if (rep === 'ti' && values.some(v => !this.whole(v.av))) this.line(`ELKIND(${e}) &= ~INTS;`);
  }
  initMore(c, obj) { if (c.more) this.line(`M(${this.em.struct(c.more)}, ${obj}, ${this.layout.group(c.more).off}) = JV_UNDEFINED_BITS;`); }
  typedArray(c, values) {
    const rep = this.em.rep(c.elem), n = values.length;
    const a = this.temp('u32', `${newArray(c, KIND[rep], n)}`);
    this.initMore(c, a);
    if (n) this.fill(c, a, values);
    return a;
  }
  envRef(i) { const d = this.a.rootEnv(this.av(i)); return this.layout.dynamic(d) ? this.envCode(i) : '0'; }
  closure(i) {
    const c = this.av(i).o[0], d = this.a.rootEnv(c.env), env = d && this.layout.dynamic(d) ? this.envCode(i.a[0]) : '0';
    if (!isTyped(c)) return this.assign(i, { av: this.av(i), rep: 'box', code: `(${FUNC_B} | porf_fn_new(\x01I${this.em.genericOf(c).index}\x01, ${env}))` });
    this.line(`v${i.id} = ALLOC(${c.size}); CID(v${i.id}) = ${c.cid}; M(Env, v${i.id}, 4) = ${env};`);
    for (const f of this.layout.fieldsOf(c)) {
      const g = this.layout.group(f), rep = this.layout.repOf(g);
      if (f.name === 'prototype' && f !== c.more && c.fn.constructs) {
        const p = this.a.protoOf(c);
        const t = this.temp('u32', `${this.em.allocator(p)}()`), k = this.a.field(p, 'constructor');
        for (const x of this.layout.fieldsOf(p)) if (x.absent && x.def.o.some(o => o.realm)) this.store(x, t, this.layout.group(x).off, this.constSource(x.def).v);
        if (k.stored && !this.layout.isConst(k.av)) this.store(k, t, this.layout.group(k).off, { av: objOf(c), rep: 'ref', code: 'v' + i.id });
        this.store(f, 'v' + i.id, g.off, { av: objOf(p), rep: 'ref', code: t });
      } else this.line(`M(G${g.id}, v${i.id}, ${g.off}) = ${f.absent ? this.em.conv(this.constSource(f.def).v, rep, g.av) : this.em.literal(UNDEF, rep)};`);
    }
  }
  thisValue() {
    const v = this.param('this', this.c.thisv);
    if (!this.c.sig.generic || !this.c.sloppy) return v;
    return this.genericThisValue(v);
  }
  primitiveTest(f, x) {
    return [ [ NUM | NZ, `ISNUM(${x})` ], [ S, `ISSTR(${x})` ], [ BOOL, `ISBOOL(${x})` ], [ SYM, `(${x} >> 43 & 0xFF) == ${TYPES.symbol}` ], [ BIG, `(${x} >> 43 & 0xFF) == ${TYPES.bigint}` ] ].filter(k => f & k[0]).map(k => k[1]).join(' || ');
  }
  typeOf(i) {
    const v = this.val(i.a[0]), av = this.av(i), str = s => this.em.constV(s);
    this.split(v, o => {
      const fns = o.av.o.filter(x => x.kind === 'func');
      if (!fns.length || fns.length === o.av.o.length) return this.assign(i, str(fns.length ? 'function' : 'object'));
      this.assign(i, { av, rep: 'box', code: `(${fns.map(c => `CID(${o.code}) == ${c.cid}`).join(' || ')} ? ${this.em.str('function')} : ${this.em.str('object')})` });
    }, v => {
      if (v.av.f & O || v.av.o.length) return this.genericTypeof(i, v);
      const x = this.em.conv(v, 'box'), kinds = [ [ NUM, `ISNUM(${x})`, 'number' ], [ S, `ISSTR(${x})`, 'string' ], [ U, `${x} == JV_UNDEFINED_BITS`, 'undefined' ], [ BOOL, `ISBOOL(${x})`, 'boolean' ], [ N, `${x} == NULL_B`, 'object' ],
        [ SYM, `(${x} >> 43 & 0xFF) == ${TYPES.symbol}`, 'symbol' ], [ BIG, '1', 'bigint' ] ].filter(k => v.av.f & k[0]);
      this.assign(i, { av, rep: 'box', code: kinds.reduceRight((r, [ , test, name ]) => r === null ? this.em.str(name) : `(${test} ? ${this.em.str(name)} : ${r})`, null) });
    });
  }

  passes(b) {
    if (this.clean || b.ins.length !== 1 || b.ins[0].op !== 'jmp' || b.succs[0].id <= b.id || b === this.c.ssa.blocks[0] || b.phis.some(p => this.used.has(p))) return false;
    return !this.views.get(b) && !this.views.get(b.succs[0]) && b.preds.every(p => !this.views.get(p));
  }
  entered(b) { return b.preds.reduce((sum, p, n) => sum + (!this.v.reach[p.id] || !this.v.edges[b.first + n] ? 0 : this.passes(p) ? this.entered(p) : this.views.get(p)?.twice ? 2 : 1), 0); }
  jump(from, to) {
    if (!this.v.reach[to.id]) return '__builtin_unreachable();';
    if (this.passes(to)) return this.jump(to, to.succs[0]);
    const { preds } = to;
    const k = preds.findIndex((p, n) => p === from && this.v.edges[to.first + n]);
    const moves = [];
    for (const p of to.phis) {
      if (!this.used.has(p) || this.isConst(p) || this.rep(p) === 'x') continue;
      const src = p.a[k];
      if (this.rep(p) === 'env') {
        if (!this.layout.dynamic(this.av(p))) continue;
        const code = this.envCode(src);
        if (code !== 'v' + p.id) moves.push([ 'u32', p, code ]);
        continue;
      }
      this.at = null;
      let code = this.as(src, this.rep(p), this.av(p));
      const same = x => this.ropeOf(x) === this.ropeOf(src);
      if (this.growing.has(src) && ([ ...this.liveIn[to.id] ].some(same) || to.phis.some(x => x !== p && this.used.has(x) && same(x.a[k])))) code = `str_seal(${code})`;
      if (this.wide(p)) code = unpacked(code, this.av(p));
      if (code !== 'v' + p.id) moves.push([ this.ctype(p), p, code ]);
    }
    const region = this.views.get(to), enter = region && region.header === to && !region.set.has(from) ? this.setViews(region, region.own) + ' ' : '';
    const to_ = `${(enter ? region.twice : this.clean?.set.has(to)) ? 'La' : 'Lb'}${to.id}`;
    if (!moves.length) return enter ? `{ ${enter}goto ${to_}; }` : `goto ${to_};`;
    if (moves.length === 1) return `{ ${enter}v${moves[0][1].id} = ${moves[0][2]}; goto ${to_}; }`;
    const early = new Set(moves.filter(([ , p ], n) => moves.some(([ , , c ], k) => k > n && c.includes('v' + p.id) && new RegExp(`\\bv${p.id}\\b`).test(c))));
    return `{ ${enter}${moves.map(m => early.has(m) ? `${m[0]} p${m[1].id} = ${m[2]};` : `v${m[1].id} = ${m[2]};`).join(' ')}${[ ...early ].map(([ , p ]) => ` v${p.id} = p${p.id};`).join('')} goto ${to_}; }`;
  }

  label(b) {
    const at = `goto ${this.clean ? 'La' : 'Lb'}${b.id};`, last = this.lines.at(-2);
    if (this.lines.at(-1) === '}' && last?.includes(at)) {
      const then = last.startsWith('if (') ? last.indexOf(` ${at} else `) : -1;
      let falls = true;
      if (last === at) this.lines.splice(-2, 1);
        else if (then !== -1) this.lines[this.lines.length - 2] = `if (!${last.slice(3, then)}) ${last.slice(then + at.length + 7)}`;
        else if (last.startsWith('if (') && last.endsWith(` else ${at}`)) this.lines[this.lines.length - 2] = last.slice(0, -` else ${at}`.length);
        else falls = false;
      // and nothing else does
      if (falls && !this.clean && !this.views.get(b) && this.entered(b) === 1) { this.lines.pop(); this.count++; return; }
    }
    this.line(`${this.clean ? 'La' : 'Lb'}${b.id}:;`);
    this.line('{');
  }
  block(b) {
    if (this.passes(b)) return;
    this.f.loops = this.depths === NO_LOOPS ? 0 : this.depths[b.id];
    this.label(b);
    for (const i of b.ins) {
      if (this.cuts?.has(i)) this.cut(i, this.cuts.get(i));
      switch (i.op) {
        case 'jmp': this.line(this.jump(b, b.succs[0])); break;
        case 'br': {
          this.at = i;
          if (i.a[0].op === 'flag') { this.flagged(b, i.a[0].x); break; }
          const v = this.val(i.a[0]);
          if (isBot(v.av)) { this.line('__builtin_unreachable();'); break; }
          const t = this.truth(v);
          if (!mayFalse(v.av)) this.line(this.jump(b, b.succs[0]));
            else if (!mayTrue(v.av)) this.line(this.jump(b, b.succs[1]));
            else this.line(`if ${wrapped(t) ? t : `(${t})`} ${this.jump(b, b.succs[0])} else ${this.jump(b, b.succs[1])}`);
          break;
        }
        case 'ret': this.ret(i); break;
        case 'throw': {
          this.at = i;
          const v = this.val(i.a[0]);
          this.named();
          this.line(isBot(v.av) ? '__builtin_unreachable();' : `porf_throw(${unpacked(this.em.conv(v, 'box'))});`);
          break;
        }
        case 'trypush': {
          const n = i.x.n;
          this.line(`tf${n} = porf_try_depth++;`);
          this.line(`if (_setjmp(porf_try_ensure()[tf${n}]) == 0) ${this.jump(b, b.succs[0])}`);
          this.line(`Lh${n}:;`);
          this.line(`porf_try_depth = tf${n};`);
          // returning passes by handlers
          if (this.c.fn.generator && !i.x.finalizer) this.line('if (porf_jv_eq(porf_exception, PORF_CORO_RETURN)) porf_throw(porf_exception);');
          this.line(this.jump(b, b.succs[1]));
          break;
        }
        case 'trypop': this.line(`porf_try_depth = tf${i.x.n};`); break;
        default: {
          this.line('{');
          const at = this.count, from = this.lines.length;
          this.instr(i);
          // labels of entries need their code out of the braces declaring temporaries
          if (at === this.count) this.lines.pop();
            else if (at + 1 === this.count && this.lines.length === from + 1 && /^(?:v\d+ =|\*|\(void\))/.test(this.lines[from])) this.lines.splice(from - 1, 1);
            else this.line('}');
        }
      }
    }
    this.line('}');
  }
  ret(i) {
    this.at = i;
    const { sig } = this.c, v = this.val(i.a[0]);
    if (sig.library) return this.libraryReturn(v);
    if (sig.generic) return this.genericReturn(v);
    if (isBot(v.av) && !this.c.fn.program) return this.line('__builtin_unreachable();');
    this.line(sig.ret ? `return ${(sig.wide ? unpacked : x => x)(this.em.conv(v, sig.ret, this.c.ret.av))};` : this.c.fn.program ? 'goto L_end;' : 'return;');
  }

  body() {
    let n = 0;
    if (this.c.ssa.ops.has('trypush')) for (const i of this.c.ssa.instrs) if (i.op === 'trypush') i.x.n = n++;
    this.tries = n;
    this.findLoops();
    this.findViews();
    this.findSums();
    this.proofs = [];
    this.falls = new Set();
    this.clean = null;
    this.cuts = null;
    if (this.em.main) return this.libraryBody();
    if (this.c.fn.program || isWrapper(this.c)) { this.range = [ 0, Infinity ]; this.findCuts(); }
    for (const b of this.c.ssa.blocks) if (this.v.reach[b.id]) {
      const region = this.views.get(b);
      if (region?.twice && region.header === b && !region.around) {
        const { proofs } = this;
        this.proofs = [ ...proofs ];
        this.clean = region;
        for (const x of this.c.ssa.blocks) if (region.set.has(x)) this.block(x);
        this.clean = null;
        this.proofs = proofs;
      }
      this.block(b);
    }
  }
  locals() {
    const out = [], vars = new Map(), add = (type, name) => { if (vars.has(type)) vars.get(type).push(name); else vars.set(type, [ name ]); };
    const [ from, to ] = this.range ?? [ 0, Infinity ];
    for (const i of this.c.ssa.instrs) {
      if (i.id < from || i.id >= to || !this.used.has(i)) continue;
      const rep = this.rep(i);
      if (rep === 'x' || (rep !== 'env' && this.isConst(i)) || i.op === 'env') continue;
      if (rep === 'env') { if (this.layout.dynamic(this.av(i))) add('u32', `v${i.id}`); continue; }
      if (CTYPE[rep]) add(this.ctype(i), `v${i.id}`);
    }
    for (const [ type, names ] of vars) out.push(`${type} ${names.join(', ')};`);
    for (const { n, p, m, w } of new Set([ ...new Set(this.views.values()) ].flatMap(x => [ ...x.list.values() ]))) out.push(`u32 ${n}; char *${p};${m ?? w ? ` u32 ${m ?? w};` : ''}`);
    for (const [ b, s ] of this.c.mem) if (!isBot(s.av)) {
      const rep = slotRep(s.av, !!s.nz), start = s.av.f & U ? ` = ${this.em.conv(this.em.constV(undefined), rep, s.av)}` : '';
      out.push(this.wideMem(s) ? `volatile f64 m${b.id}_v = 0; volatile u64 m${b.id}_t = 0;` : `volatile ${CTYPE[rep]} m${b.id}${start};`);
    }
    for (let n = 0; n < this.tries; n++) out.push(`i32 tf${n};`);
    for (const [ i, rep ] of this.results ?? []) out.push(`${CTYPE[rep]} r${i.id};`);
    for (const [ i, x ] of this.c.appends ?? []) if (x.get === i && !x.general) out.push(`u64 g${i.id} = 0;`);
    for (const [ n, t ] of this.moreVars ?? []) out.push(`${t} ${n} = ${t === 'jsval' ? 'JV_UNDEFINED' : 0};`);
    return out.join(' ');
  }
  // where little computed is needed any more, the rest goes into its own function
  findCuts() {
    this.cuts = new Map();
    const { instrs, blocks } = this.c.ssa;
    if (instrs.length < 1500) return;
    const live = this.liveOut(), reach = b => this.v.reach[b.id];
    const grown = x => this.growing.has(x) || !!this.appendOf(this.ropeOf(x)), busy = [];
    const range = new Map(), touch = (k, i) => { const r = range.get(k); if (r) r[1] = i.id; else range.set(k, [ i.id, i.id ]); };
    for (const i of instrs) {
      if (i.op === 'getmem' || i.op === 'setmem') touch(i.x, i);
      if (i.op === 'trypush' || i.op === 'trypop' || i.op === 'catch') touch(i.x, i);
      if (i.op === 'rawc' || i.op === 'rt' && i.x.name === 'rawout') touch('raw' + (i.op === 'rawc' ? i.id : i.a[0].id), i);
      for (const x of [ i, i.a[0] ]) if (x?.op === 'rt' && /^(get|async)iter$/.test(x.x.name)) touch('iter' + x.id, i);
    }
    for (const r of range.values()) if (r[1] > r[0]) busy.push(r);
    busy.sort((x, y) => x[0] - y[0]);
    let n = 0, end = -1, size = 0, far = 0;
    for (const b of blocks) {
      if (!reach(b)) continue;
      const must = !this.depths[b.id] && far <= b.id;
      for (const s of b.succs) if (reach(s)) far = Math.max(far, s.id);
      if (b.last()?.op === 'ret') far = Infinity;
      const at = [];
      if (must) {
        const set = new Set(live[b.id]);
        for (let k = b.ins.length - 1; k >= 0; k--) { this.step(b.ins[k], set); at[k] = set.size <= 64 && ![ ...set ].some(grown) ? [ ...set ] : null; }
      }
      for (let k = 0; k < b.ins.length; k++) {
        const i = b.ins[k];
        while (n < busy.length && busy[n][0] < i.id) end = Math.max(end, busy[n++][1]);
        if (must && size >= 300 && at[k] && i.id > end && k > 0) { this.cuts.set(i, at[k]); size = 0; }
        size++;
      }
    }
  }
  cut(i, live) {
    this.line('}');
    const { sig, fn } = this.c, params = [ ...sig.f.params, ...live.map(x => ({ name: `#v${x.id}`, type: this.wide(x) ? C.jsval : IRT[this.rep(x)] ?? C.u32 })) ];
    const f = this.em.link.newFunc({ name: `${fn.program ? '#main' : sig.f.name}_${i.id}`, params, retType: sig.f.retType, unit: sig.f.unit, strict: fn.strict, part: fn.program });
    const nothing = sig.f.retType === C.none;
    this.line(`${nothing ? '' : 'return '}\x01F${f.index}\x01(${[ ...sig.params.map(p => p.code), ...live.map(x => `v${x.id}`) ].join(', ')});`);
    if (nothing) this.line('return;');
    this.range[1] = i.id;
    this.end('goto Lb0;');
    this.f.once = true;
    this.range = [ i.id, Infinity ];
    this.moreVars = null;
    this.begin(f);
    this.line('Lb0:;');
    this.line(live.map(x => `${this.rep(x) === 'env' ? 'u32' : this.ctype(x)} v${x.id} = tv${x.id};`).join(' '));
    this.line('{');
  }
  begin(f) {
    this.f = f;
    f.body = [ this.first = { text: '' } ];
  }
  end(text) { this.flush(); this.first.text = `${this.locals()}\n${this.f.sloppyThis ? `tthis = ${this.f.sloppyThis}(tthis);\n` : ''}${text}`; }
  write(f) {
    this.begin(f);
    if (this.c.fn.program) this.em.entry = this.first;
    this.body();
    // c compilers take minutes for a wrapped library's thousands of variables
    if (this.c.ssa.instrs.length - (this.range?.[0] ?? 0) > 4000 && !this.depths.some(x => x)) this.f.huge = true;
    this.exits.forEach((e, n) => {
      const slots = this.c.sig.params.map(p => p.jsval ? `porf_pack(${p.code})` : bits({ rep: p.rep, code: p.code }));
      if (e.after) slots.push(bits({ rep: this.slow.rep(e.i), code: this.slow.rep(e.i) === 'x' ? '0' : this.em.conv(e.raw, this.slow.rep(e.i), this.slow.av(e.i)) }));
      for (const x of e.live) {
        const r = this.ropeOf(x), info = this.appendOf(r);
        if (info?.general && (x === r ? info.get === r : this.ropeCopy(x))) slots.push((x === r ? this.slow.appendOf(r)?.general : this.slow.ropeCopy(x)) ? `v${r.id}` : this.em.conv(this.builtin('__Porffor_rope_flat', [ { av: this.av(x), rep: 'box', code: `v${r.id}` } ], this.av(x)), 'box'));
          else slots.push(this.rep(x) === 'env' ? `(u64)${this.envCode(x)}` : bits({ rep: this.slow.rep(x), code: this.em.conv(this.val(x), this.slow.rep(x), this.slow.av(x)) }));
      }
      for (const x of this.grownOf(e.live)) {
        const s = this.em.conv(this.val(x), 'box');
        slots.push(this.measured(x) ? `g${x.id}` : `(ISSTR(${s}) ? SLEN(${s}) : 0xffffffffull)`);
      }
      this.line(`Lx${n}: { u64 L[] = {${slots.join(', ') || '0'}}; ${this.c.sig.ret ? 'return ' : ''}\x01F${this.em.slowOf(this.c).index}\x01(${n}, (u64)(uintptr_t)L); ${this.c.sig.ret ? '' : 'return;'} }`);
    });
    if (this.c.fn.program) this.finishProgram();
    if (this.c.fn.generator) this.points ??= [];
    const { sig, fn } = this.c, check = sig.constructs && fn.cls ? `if (UNLIKELY(tnewtarget.type == 0)) ${this.throwText('TypeError', `Class constructor ${fn.jsName} cannot be invoked without 'new'`)}\n` : '';
    this.end(check + (this.points ? this.coroutine() : 'goto Lb0;'));
  }
  writeSlow(fast, f) {
    this.begin(f);
    this.entries = fast.exits.map((e, n) => ({ ...e, n }));
    this.body();
    const { sig } = this.c;
    let s = 'const u64 *L = (const u64*)(uintptr_t)tL;\n';
    sig.params.forEach((p, n) => { s += p.jsval ? `jsval ${p.code} = porf_unpack(L[${n}]);\n` : `${CTYPE[p.rep]} ${p.code} = ${unbits(p.rep, `L[${n}]`)};\n`; });
    s += 'switch (tat) {\n';
    for (const e of this.entries) {
      let at = sig.params.length;
      s += `case ${e.n}:`;
      if (e.after) { const rep = this.rep(e.i); if (rep !== 'x' && this.used.has(e.i) && !this.isConst(e.i)) s += ` v${e.i.id} = ${this.wide(e.i) ? `porf_unpack(L[${at}])` : unbits(rep, `L[${at}]`)};`; at++; }
      for (const x of e.live) {
        if (this.rep(x) === 'env') { if (x.op !== 'env' && this.layout.dynamic(this.av(x))) s += ` v${x.id} = (u32)L[${at}];`; at++; continue; }
        if (this.ropeCopy(x)) { s += ` v${this.ropeOf(x).id} = L[${at++}];`; continue; }
        s += ` v${x.id} = ${this.wide(x) ? `porf_unpack(L[${at++}])` : unbits(this.rep(x), `L[${at++}]`)};`;
      }
      for (const x of this.grownOf(e.live)) s += ` g${x.id} = L[${at++}];`;
      s += ` goto Le${e.n};\n`;
    }
    this.end(s + '}\n__builtin_unreachable();');
  }
}
intrinsics(Body);
library(Body);
const wrapped = code => {
  if (code[0] !== '(' || code[1] === '{') return false;
  let depth = 1, k = 1;
  for (; k < code.length && depth; k++) depth += code[k] === '(' ? 1 : code[k] === ')' ? -1 : 0;
  return k === code.length && !depth;
};
// without numbers and big integers it is much shorter
export const packer = av => !(av.f & (NUM | NZ | BIG)) ? 'pk_obj' : !(av.f & ~(NUM | NZ)) && !av.o.length ? 'pk_num' : 'porf_pack';
const PACKED = /(?:porf_pack|pk_obj|pk_num)\(/;
export const unpacked = (code, av = null) => {
  if (code === 'JV_UNDEFINED_BITS') return 'JV_UNDEFINED';
  const m = /^(?:porf_pack|pk_obj|pk_num)(?=\()/.exec(code)?.[0].length;
  if (m && wrapped(code.slice(m))) return code.slice(m + 1, -1);
  return code.startsWith('BD((double)') && wrapped(code.slice(2)) ? `porf_box_num${code.slice(2)}` : `${av ? { pk_obj: 'up_obj', pk_num: 'up_num', porf_pack: 'porf_unpack' }[packer(av)] : 'porf_unpack'}(${code})`;
};
const tidy = s => s.replace(/\b(?:porf_unpack|up_obj|up_num)\((?:porf_pack|pk_obj|pk_num)\((\w+)\)\)/g, '$1')
  .replace(/\b(ISSTR|ISNIL|ISOBJECT|ISTYPED|ISNUM|ISBOOL|ISFUNC|SLEN|UD|box_true)\((?:porf_pack|pk_obj|pk_num)\((\w+)\)\)/g, 'J$1($2)')
  .replace(/\b(?:porf_pack|pk_obj|pk_num)\((\w+)\) (==|!=) (BOOL_B\b|\(BOOL_B \| 1\))(?! \|)/g, (_, x, op, k) => `${op === '==' ? '' : '!'}porf_is_const(${x}, ${TYPES.boolean}, ${k === 'BOOL_B' ? 0 : 1}u)`)
  .replace(/\b(?:porf_pack|pk_obj|pk_num)\((\w+)\) (==|!=) JV_UNDEFINED_BITS\b/g, `$1.type $2 ${TYPES.undefined}`)
  .replace(/\b(?:porf_pack|pk_obj|pk_num)\((\w+)\) (==|!=) NULL_B\b/g, (_, x, op) => `${op === '==' ? '' : '!'}JISNULL(${x})`)
  .replace(/\((?:porf_pack|pk_obj|pk_num)\((\w+)\) >> 43\) == \(PROXY_B >> 43\)/g, `$1.type == ${TYPES.proxy}`)
  .replace(/\b(?:porf_pack|pk_obj|pk_num)\((\w+)\) (==|!=) TDZ_B\b/g, `$1.type $2 ${TYPES.__porffor_closureenv}`)
  .replace(/\(u32\)(?:porf_pack|pk_obj|pk_num)\((\w+)\)/g, '(u32)$1.val');
const bits = ({ rep, code }) => rep === 'f64' ? `BD(${code})` : rep === 'i64' || rep === 'box' || rep === 'ti' ? `(u64)(${code})` : `(u64)(u32)(${code})`;
const unbits = (rep, code) => rep === 'f64' ? `DB(${code})` : rep === 'box' || rep === 'ti' ? code : `(${CTYPE[rep]})${code}`;

fallback(Body, Emitter);
strings(Body.prototype, Emitter.prototype);
