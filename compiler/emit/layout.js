// how values are kept in C variables and in memory
import { Field } from '../analyze/index.js';
import { U, N, T, F, S, I, D, NAN, NZ, ARGS, O, BIG, SYM, TDZ, BOOL, NUM, BOT, UNDEF, OBJECT, MAX_INT, join, objOf, isStatic, isTyped, isBot, symbolName, constOf } from '../analyze/value.js';
import { PRINTS } from '../analyze/natives.js';

const OTHER = U | N | T | F | S | ARGS | O | BIG | SYM | TDZ;
// b: 0 or 1. ref: null 0, undefined 1 or the address of a typed object. box: any value, NaN-boxed
// f64 can also be undefined, as a NaN no arithmetic makes. x: never happens
export const valueRep = (av, nz = true) => {
  if (isBot(av)) return 'x';
  const num = av.f & NUM;
  if (!num) {
    if (!av.o.length && (av.f & ~BOOL) === 0) return 'b';
    return (av.f & ~(U | N | ARGS)) === 0 && av.o.every(isTyped) ? 'ref' : 'box';
  }
  if (av.o.length || av.f & OTHER & ~U) return 'box';
  if (av.f & (U | D | NAN) || nz && av.f & NZ) return 'f64';
  if (av.lo >= -(2 ** 31) && av.hi <= 2 ** 31 - 1) return 'i32';
  return av.lo >= -MAX_INT && av.hi <= MAX_INT ? 'i64' : 'f64';
};
// sometimes undefined or another number: tagged in memory for a cheap check
export const slotRep = (av, nz = true) => {
  const r = valueRep(av, nz);
  return r === 'f64' && av.f & I && !(av.f & D) && !(nz && av.f & NZ) ? 'ti' : r;
};
export const SIZE = { __proto__: null, b: 4, ref: 4, i32: 4, i64: 8, f64: 8, ti: 8, box: 8, jv: 16 };
export const CTYPE = { __proto__: null, b: 'int', ref: 'u32', i32: 'int', i64: 'i64', f64: 'double', ti: 'u64', box: 'u64', jv: 'jsval' };

// whether the sign of a zero can be seen
const PUTS = new Set([ 'setprop', 'setelem', 'defprop', 'defmethod' ]), CALLS = new Set([ 'call', 'callm', 'new' ]), LEAVES = new Set([ 'throw', 'await', 'yield', 'yieldstar' ]);
export const signedZeros = a => {
  const where = [], work = []; // versions and their instructions
  for (const c of a.clones.values()) c.sees = null;
  const instr = (c, i) => {
    c.nz ??= new Uint8Array(c.ssa.instrs.length);
    if (c.nz[i.id] || !(c.vals[i.id].f & NZ)) return;
    c.nz[i.id] = 1;
    where.push(c);
    work.push(i);
  };
  const slot = s => {
    if (s.nz) return;
    s.nz = true;
    if (s.part) slot(s.part);
    for (const w of s.writers ?? []) from(w.c, w.i);
  };
  const from = (c, i) => {
    c.sees ??= new Uint8Array(c.ssa.instrs.length);
    if (c.sees[i.id]) return;
    c.sees[i.id] = 1;
    for (const x of i.a) if (c.vals[x.id].f !== undefined) instr(c, x);
  };
  const seen = new Set(), printed = av => {
    for (const x of av.o ?? []) {
      if (!isTyped(x) || seen.has(x)) continue;
      seen.add(x);
      for (const f of x.fields.values()) if (f.exists) { slot(f); printed(f.av); }
      for (const s of [ x.elem, x.extra ]) if (s) { slot(s); printed(s.av); }
    }
  };
  const general = v => v?.f !== undefined && ((v.f & O) !== 0 || v.o.some(x => !isTyped(x) && x.kind !== 'native'));
  // give the same for both zeros, or keep the sign
  const EVEN = /^Math\.(abs|imul|clz32|cos|cosh|exp|hypot|log|log2|log10|floor|ceil|round|trunc|max|min)$/;
  const even = (c, i) => i.op === 'callm' && a.methods(c, c.vals[i.a[0].id], i.x.key).every(([ , f ]) => !f.f && f.o.length > 0 && f.o.every(x => EVEN.test(x.native)));
  const SINKS = new Set([ 'Math.pow', 'Math.atan2', 'console.log', 'Math.sign', 'Object.is' ]);
  for (const c of a.clones.values()) if (c.fn.usesArguments) for (const s of c.args) slot(s);
  for (const c of a.clones.values()) for (const i of c.ssa.instrs) {
    if (!c.reach[i.b.id]) continue;
    if (i.op === 'bin' && (i.x === '/' || i.x === '**')) instr(c, i.a[i.x === '/' ? 1 : 0]);
    if ((i.op === 'array' || i.op === 'object') && c.vals[i.id].o?.some(x => !isTyped(x))) from(c, i);
    if (PUTS.has(i.op) && general(c.vals[i.a[0].id])) from(c, i);
    if (CALLS.has(i.op) && general(c.vals[i.a[0].id]) && !even(c, i) || i.op === 'ret' && (c.generic || c.cls?.loose || c.fn.async || c.fn.generator) || LEAVES.has(i.op)) from(c, i);
    if (i.op === 'rt' && i.a.some(x => general(c.vals[x.id]))) from(c, i);
    if (c.nodes[i.id]?.general) from(c, i);
    if (i.op === 'callm') for (const [ , f ] of a.methods(c, c.vals[i.a[0].id], i.x.key)) if (f.o?.some(x => SINKS.has(x.native) || PRINTS.test(x.native))) { from(c, i); if (f.o.some(x => PRINTS.test(x.native))) for (const y of i.a.slice(1)) printed(c.vals[y.id]); }
    if (i.op === 'call' && c.vals[i.a[0].id].o?.some(x => SINKS.has(x.native))) from(c, i);
  }
  for (let more = true; more;) {
    while (work.length) from(where.pop(), work.pop());
    more = false;
    for (const s of a.slots) if (!s.nz) for (const r of s.readers) if (r.c.sees?.[r.i.id]) { slot(s); more = true; break; }
  }
};

class Group {
  constructor(slot) {
    this.id = 0;
    this.slots = [ slot ];
    this.av = slot.av;
    this.nz = !!slot.nz;
    this.up = null;
    this.off = 0;
    this.rep = this.grows = undefined;
  }
}

export class Layout {
  // base: the layout of a program this one is part of
  constructor(a, base = null) {
    this.a = a;
    this.groups = [];
    this.base = base;
    this.first = base ? 1000000 : 0;
    if (!base) signedZeros(a);
    a.forgetFlow();
    this.collect();
    this.place();
  }

  group(slot) {
    let g = slot.group;
    if (!g) {
      g = slot.group = new Group(slot);
      if (this.placed) g.id = this.first + this.groups.length; // of something never kept in memory
      if (this.base) g.nz = true;
      this.groups.push(g);
      if (slot.absent) {
        const d = this.defaultOf(slot);
        g.av = join(g.av, d);
      }
    }
    while (g.up) g = g.up;
    return g;
  }
  defaultOf(f) {
    if (f.def) return f.def;
    const d = f.cls.proto ? this.a.find(f.cls, f.cls.proto, f.name) : UNDEF;
    if (!isStatic(d)) throw new Error(`${f.name} over a changing default`);
    return f.def = d;
  }
  union(x, y) {
    x = this.group(x); y = this.group(y);
    if (x === y) return x;
    y.up = x;
    x.slots.push(...y.slots);
    x.av = join(x.av, y.av);
    x.nz ||= y.nz;
    return x;
  }

  isConst(av) { return isStatic(av); }
  whole(av) {
    for (const c of av.o) {
      if (!isTyped(c) || c.whole) continue;
      c.whole = true;
      for (const f of c.fields.values()) if (f.exists) { f.stored = true; if (c.printed) this.whole(f.av); }
      if (c.elem && c.printed) this.whole(c.elem.av);
    }
  }
  printed(av) {
    for (const c of av.o) {
      if (!isTyped(c) || c.printed) continue;
      c.printed = c.whole = true;
      for (const f of c.fields.values()) if (f.exists) { f.stored = true; this.printed(f.av); }
      if (c.elem) this.printed(c.elem.av);
      if (c.extra) this.printed(c.extra.av);
    }
  }
  holder(c, key) {
    for (let p = c; p; p = p.proto) {
      const f = this.a.field(p, key);
      if (f.exists) return f;
    }
    return null;
  }

  collect() {
    const { a } = this;
    const readField = (classes, key, av) => {
      if (this.isConst(av)) return;
      let own = null;
      for (const c of classes) {
        if (!isTyped(c) || key === 'length' && c.kind === 'array') continue;
        const f = this.holder(c, key);
        if (f?.cls.kind === 'array' || f && !isTyped(f.cls) || f?.accessor) continue;
        if (!f || (f.cls !== c && this.isConst(f.av) && !f.absent)) continue;
        f.stored = true;
        if (f.absent) this.group(f);
        if (f.cls === c) {
          if (own) this.union(own, f); else own = f;
        } else this.group(f);
      }
    };
    // the same values are in many places
    const united = new Map();
    const elems = av => {
      if (av.o.length === 0) return undefined;
      if (united.has(av)) return united.get(av);
      const l = av.o.filter(x => x.kind === 'array' && isTyped(x));
      united.set(av, l[0]?.elem);
      for (const x of l) this.union(l[0].elem, x.elem);
      return l[0]?.elem;
    };
    for (const o of a.lastIndexes) { const f = a.field(o, 'lastIndex'); f.stored = true; this.group(f); }
    for (const c of new Set(a.clones.values())) for (const i of c.ssa.instrs) {
      if (!c.reach[i.b.id]) continue;
      const v = n => c.vals[i.a[n].id], r = c.vals[i.id];
      switch (i.op) {
        case 'getprop': readField(i.x === 'length' ? v(0).o : [ ...v(0).o, ...a.primitiveProto(v(0).f) ], i.x, r); break;
        case 'getelem':
          if (c.vals[i.a[1].id].sym) { const k = symbolName(c.vals[i.a[1].id].sym); readField([ ...v(0).o, ...a.primitiveProto(v(0).f) ], k, r); break; }
          elems(v(0));
          for (const x of v(0).o) if (x.kind !== 'array' && isTyped(x)) {
            const names = a.namesOf(x, v(1));
            if (names && names.length <= 8) for (const k of names) readField([ x ], k, BOT); else this.whole(objOf(x));
          }
          break;
        case 'instanceof': readField(v(1).o.filter(x => x.kind === 'func' && !this.isConst(a.lookup(x, 'prototype'))), 'prototype', BOT); break;
        case 'protoof': readField(v(0).o, 'prototype', BOT); break;
        case 'class': for (const x of i.a) readField(c.vals[x.id].o.filter(x => x.kind === 'func'), 'prototype', BOT); break;
        case 'new': case 'newspread': readField(v(0).o.filter(x => x.kind === 'func' && x.fn.constructs && a.constructed(x, c, i).linked), 'prototype', BOT); break;
        case 'setelem': elems(v(0)); break;
        case 'callm': {
          for (const [ recv, f ] of a.methods(c, v(0), i.x.key)) {
            if (!this.isConst(f)) readField(recv.o.length ? recv.o : a.primitiveProto(recv.f), i.x.key, f);
            for (const x of f.o) {
              if (x.kind === 'native' && PRINTS.test(x.native)) for (const y of i.a.slice(1)) this.printed(c.vals[y.id]);
              if (x.kind === 'native' && x.native.startsWith('Array.prototype.')) {
                const e = elems(v(0));
                const res = r.o.filter(y => y.kind === 'array' && isTyped(y));
                if (e && /slice$/.test(x.native)) for (const y of res) this.union(e, y.elem);
              }
              if (x.kind === 'native' && x.native === 'Function.prototype.apply') elems(c.vals[i.a[2]?.id] ?? UNDEF);
            }
          }
          break;
        }
        case 'rt':
          if (i.x.name === 'superget' && constOf(v(2))) readField(v(0).o.flatMap(x => a.protosOf(x) ?? []), String(constOf(v(2)).v), r);
          break;
        case 'toprim': case 'forinkeys': break;
      }
      // values that hold several array classes are read alike
      if (r?.o?.length > 1) elems(r);
    }
    let up = null;
    for (const c of a.classes) {
      if (!isTyped(c)) continue;
      if (c.kind === 'array') this.group(c.elem);
      if (c.kind === 'func' && c.protoSlot) {
        const f = c.up = new Field('#up', c);
        f.exists = f.stored = f.absent = true;
        f.av = join(c.protoSlot.av, UNDEF);
        f.def = UNDEF;
        this.group(f);
      }
      if (c.linked) {
        const f = c.up = new Field('#up', c);
        f.exists = f.stored = true;
        f.absent = c.late;
        f.av = c.late ? join(objOf(c.proto), UNDEF) : objOf(c.proto);
        f.def = UNDEF;
        if (up) this.union(up, f); else this.group(up = f).rep = 'ref';
      }
      if (!c.extra || isBot(c.extra.av)) continue;
      const f = c.more = new Field('#more', c);
      f.exists = f.stored = f.absent = true;
      f.av = join(OBJECT, UNDEF);
      f.def = UNDEF;
      this.group(f);
    }
  }

  place() {
    this.cid = this.base?.cid ?? 1;
    this.types = [];
    for (const c of this.a.classes) if (isTyped(c)) {
      c.cid = this.cid++;
      c.header = c.match && c.asked ? 32 : { array: 16, func: 8, object: 4, regexp: 4 }[c.kind];
      c.taken = [];
      this.types.push(c);
    }
    // the same offset in all their classes, wide ones first
    const groups = new Map();
    for (const c of this.types) for (const f of this.fieldsOf(c)) {
      const g = this.group(f);
      if (!groups.has(g)) groups.set(g, new Set());
      groups.get(g).add(c);
    }
    const order = [];
    for (const [ g, classes ] of groups) order.push({ g, classes });
    order.sort((x, y) => SIZE[this.repOf(y.g)] - SIZE[this.repOf(x.g)] || y.classes.size - x.classes.size);
    for (const { g, classes } of order) {
      const n = SIZE[this.repOf(g)] / 4;
      let at = 1;
      find: for (;; at += n) {
        if (n === 2 && at & 1) at++;
        for (const c of classes) for (let k = 0; k < n; k++) if (at + k < c.header / 4 || c.taken[at + k]) continue find;
        break;
      }
      g.off = at * 4;
      for (const c of classes) for (let k = 0; k < n; k++) c.taken[at + k] = g;
    }
    for (const c of this.types) c.size = Math.max(c.header, c.taken.length * 4) + 7 & ~7;

    // parent, then captured variables
    this.envs = [];
    this.environments();
    this.groups = this.groups.filter(g => !g.up);
    this.groups.forEach((g, i) => { g.id = this.first + i; });
    this.placed = true;
  }
  environments() {
    for (const e of new Set(this.a.newEnvs.splice(0).map(e => this.a.rootEnv(e)))) {
      if (e.slots) continue;
      const dynamic = this.dynamic(e);
      let at = dynamic ? 8 : 0;
      if (dynamic) { e.cid = this.cid++; this.envs.push(e); }
      e.slots = [];
      const vars = [ ...e.vars.values() ].filter(s => !this.isConst(s.av) && !isBot(s.av));
      for (const s of vars) {
        const g = this.group(s);
        if (this.repOf(g) === 'box' && s.av.f & (O | BIG | SYM) && !g.grows) g.rep = 'jv';
      }
      for (const s of vars.sort((x, y) => SIZE[this.repOf(y.group)] - SIZE[this.repOf(x.group)])) {
        const n = SIZE[this.repOf(s.group)];
        s.off = at;
        at += n;
        e.slots.push(s);
      }
      e.size = at + 7 & ~7;
    }
  }

  dynamic(e) { e = this.a.rootEnv(e); return !!e && (!e.env || !!e.shared); }
  fieldsOf(c) {
    const out = [];
    if (c.kind !== 'array') for (const f of c.fields.values()) if (f.exists && f.stored) out.push(f);
    if (c.more) out.push(c.more);
    if (c.up) out.push(c.up);
    return out;
  }

  repOf(g) { return g.rep ??= isBot(g.av) ? 'ref' : slotRep(g.av, g.nz); }
}
