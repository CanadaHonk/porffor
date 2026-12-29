// sums are made at once, growing strings are extended in place
// such a string is sealed before anything else can see it
import { ARRAY_B } from './index.js';
import { AV, STRING, S, I, O, BIG, SYM, NUM, NZ, constOf, isTyped } from '../analyze/value.js';
import { addsTo, COPIES } from '../analyze/index.js';
import { C, num32 } from './c.js';
import { hashOf } from './general.js';
import { TYPES } from '../types.js';

const usesOf = i => i.uses.filter(u => u.op !== 'phi' || u.uses.some(x => x !== u));
const strOnly = av => av instanceof AV && av.f === S && !av.o.length;
// it can be a number and a BigInt, which throws
const isSum = (vals, i) => i.op === 'bin' && i.x === '+' && strOnly(vals[i.id]) && i.a.some(x => strOnly(vals[x.id]));
// can be of something else as well, found out as it is done
const mayGrow = av => av instanceof AV && (av.f & S) !== 0 && !(av.f & (O | BIG | SYM)) && !av.o.length;
const maybeSum = (vals, i) => i.op === 'bin' && i.x === '+' && !isSum(vals, i) && mayGrow(vals[i.id]) && mayGrow(vals[i.a[0].id]);
// this, or a variable that is only given a value once
const sameAs = (x, y) => x === y || x.op === y.op && (x.op === 'this' || x.op === 'getvar' && x.x === y.x && x.x.kind === 'const' && x.a[0] === y.a[0] || x.op === 'tdz' && sameAs(x.a[0], y.a[0]));
const folds = (vals, x, i) => x.op === 'bin' && isSum(vals, x) && x.uses.length === 1 && x.b === i.b && vals[x.id].s?.length !== 1;
const leftmost = (vals, i) => {
  let l = i;
  while (folds(vals, l.a[0], l)) l = l.a[0];
  return l.a[0];
};
const uncopied = x => { while (COPIES.has(x.op) && x.uses.length === 1) x = x.a[0]; return x; };

// s += x, found for the whole program first as every other read has to know
export const findAppends = em => {
  const { a, layout } = em;
  for (const c of new Set(a.clones.values())) {
    if (c.ssa.ops.has('bin')) for (const i of c.ssa.instrs) {
      if (!c.reach[i.b.id] || i.op !== 'bin' || i.x !== '+') continue;
      const uses = usesOf(i), to = uses[0];
      if (uses.length !== 1) continue;
      if (!/^set(var|prop|elem)$/.test(to.op) || to.a.at(-1) !== i) continue;
      const from = uncopied(leftmost(c.vals, i));
      if (from.uses.length !== 1 || from.op !== to.op.replace('set', 'get') || !sameAs(from.a[0], to.a[0])) continue;
      if (to.op === 'setelem') {
        const o = c.vals[to.a[0].id], k = c.vals[to.a[1].id];
        if (from.a[1] !== to.a[1] || !addsTo(to) || !(k.f & (S | O | NUM)) || k.o.length || o.o.some(isTyped) || !(o.f & O) && !o.o.some(x => x.loose && !x.realm) || !(c.vals[from.id].f & S) || uncopied(i.a[0]) !== from) continue;
        const info = { get: from, sum: i, set: to, general: true, key: to.a[1] };
        (c.appends ??= new Map()).set(from, info).set(i, info).set(to, info);
        continue;
      }
      if (from.x !== to.x) continue;
      const info = { get: from, sum: i, set: to, general: false };
      if (to.op === 'setvar') {
        if (!isSum(c.vals, i) && !maybeSum(c.vals, i)) continue;
        const slot = a.varSlot(c.vals[to.a[0].id], to.x);
        if (layout.isConst(slot.av) || slot.off === undefined || layout.repOf(layout.group(slot)) !== 'box') continue;
        layout.group(slot).grows = true;
      } else {
        const o = c.vals[to.a[0].id];
        if (o.o.some(x => isTyped(x) && x.kind !== 'object')) continue;
        if (!o.f && o.o.every(isTyped)) {
          if (!isSum(c.vals, i) && !maybeSum(c.vals, i)) continue;
          const groups = new Set(o.o.map(x => a.field(x, to.x)).filter(f => f.stored && !layout.isConst(f.av)).map(f => layout.group(f)));
          if (groups.size !== 1 || layout.repOf([ ...groups ][0]) !== 'box') continue;
          for (const g of groups) g.grows = true;
        } else {
          if (!(o.f & O) && !o.o.some(x => x.loose && !x.realm) || !(c.vals[from.id].f & S) || !/^[\w$]+$/.test(to.x) || /^(__proto__|Infinity|NaN)$/.test(to.x) || uncopied(i.a[0]) !== from) continue;
          info.general = true;
        }
      }
      (c.appends ??= new Map()).set(from, info).set(i, info).set(to, info);
    }
  }
};

export default (B, E) => {
  B.findFolds = function () {
    this.folded = new Set();
    if (!this.c.ssa.ops.has('bin') || this.c.fn.program && this.c.ssa.instrs.length > 4000) return;
    const { vals } = this.v;
    for (const i of this.c.ssa.instrs) {
      if (i.op !== 'bin' || i.x !== '+' || i.uses.length !== 1 || !this.v.reach[i.b.id] || !this.used.has(i) || !isSum(vals, i) || this.isConst(i)) continue;
      const u = i.uses[0];
      // the general version goes on from where the fast one leaves
      if (this.used.has(u) && isSum(vals, u) && !this.isConst(u) && folds(vals, i, u) && (!this.slow || this.slow.folded.has(i))) this.folded.add(i);
    }
  };
  B.findSums = function () {
    this.extended = new Set();
    this.growing = new Set();
    if (!this.c.ssa.ops.has('bin') || this.c.fn.program && this.c.ssa.instrs.length > 4000) return;
    const { vals } = this.v, sums = this.c.ssa.instrs.filter(i => this.v.reach[i.b.id] && this.used.has(i) && !this.isConst(i) && (isSum(vals, i) || this.isMaybe(i)));
    if (!sums.length) return;
    const out = this.liveOut(), chain = new Map();
    for (const i of sums) {
      if (this.folded.has(i) || this.checked(i)) continue;
      let l = i;
      while (this.folded.has(l.a[0])) l = l.a[0];
      const a = l.a[0], info = this.c.appends?.get(i);
      if (info && !info.general) { this.extended.add(i); continue; }
      if (this.isConst(a) || !(vals[a.id] instanceof AV) || !(vals[a.id].f & (S | O))) continue;
      let base = a;
      while (COPIES.has(base.op)) base = base.a[0];
      if (base.op !== 'phi' && !isSum(vals, base) && !this.isMaybe(base)) continue;
      const names = [ base ];
      for (let k = 0; k < names.length; k++) for (const u of names[k].uses) if (COPIES.has(u.op) && !names.includes(u)) names.push(u);
      const later = x => out[i.b.id].has(x) || x.uses.some(u => u !== i && this.used.has(u) && u.b === i.b && u.id > i.id && !this.folded.has(u));
      // parts are read as they are added
      const others = [], parts = x => x.a.forEach((y, n) => { if (this.folded.has(y)) parts(y); else if (x !== l || n) others.push(y); });
      parts(i);
      if (others.some(x => names.includes(x))) continue;
      if (names.some(later)) continue;
      this.extended.add(i);
      chain.set(i, base);
    }
    // room to grow only pays off when repeated
    const before = x => chain.has(x) ? [ chain.get(x), ...chain.get(x).op === 'phi' ? chain.get(x).a : [] ].map(y => { while (COPIES.has(y.op)) y = y.a[0]; return y; }).filter(y => y !== x && chain.has(y)) : [];
    const once = [ ...chain.keys() ].filter(x => !this.repeats(x) && !before(x).some(y => before(y).length || this.repeats(y)) && ![ ...chain.keys() ].some(y => before(y).includes(x) && (before(x).length || this.repeats(y) || [ ...chain.keys() ].some(z => before(z).includes(y)))));
    for (const x of once) this.extended.delete(x);
    const work = [ ...this.extended ];
    while (work.length) {
      const x = work.pop();
      if (this.growing.has(x)) continue;
      this.growing.add(x);
      for (const u of x.uses) if (u.op === 'phi' || COPIES.has(u.op)) work.push(u);
    }
  };
  B.isMaybe = function (i) { return maybeSum(this.v.vals, i) && this.rep(i) === 'box'; };
  B.ropeOf = i => { while (COPIES.has(i.op)) i = i.a[0]; return i; };
  B.ropeCopy = function (i) { return COPIES.has(i.op) && this.appendOf(this.ropeOf(i))?.general === true && i.uses.length === 1; };
  B.glanced = function (i) {
    const at = i.b.ins.indexOf(i);
    return at !== -1 && i.uses.every(u => {
      if (u.op === 'tdz') { if (u.uses.length) return false; } else if (u.op === 'getprop' ? u.x !== 'length' : u.op === 'bin' ? !/^[=!]==?$/.test(u.x) || !this.isConst(u.a[0]) && !this.isConst(u.a[1]) : u.op !== 'br' && u.op !== 'typeof' && !(u.op === 'un' && u.x === '!')) return false;
      const to = u.b === i.b ? i.b.ins.indexOf(u) : -1;
      return to > at && i.b.ins.slice(at + 1, to).every(x => /^(const|tdz|getvar|env|param|refine|getprop|typeof|un|bin)$/.test(x.op));
    });
  };
  const LOOKS = new Set([ 'bin', 'un', 'typeof', 'br', 'getprop', 'refine', 'toprim', 'tdz', 'getelem' ]);
  B.sealed = function (x, code) {
    if (!this.growing.has(x) || !this.at || LOOKS.has(this.at.op)) return code;
    const info = this.c.appends?.get(this.at);
    if (info && !info.general && info.sum === x) return code;
    return `str_seal(${code})`;
  };
  // what is added to when it turns out to be a string, and otherwise
  B.maybeAdd = function (i, other) {
    const a = this.em.conv(this.val(i.a[0]), 'box');
    this.line(`if (ISSTR(${a})) {`);
    this.assign(i, this.sumOf(i));
    this.line('} else {');
    const r = other();
    if (r) this.assign(i, r);
    this.line('}');
  };
  B.sumOf = function (i) {
    const parts = [], from = [], visit = x => { for (const y of x.a) if (this.folded.has(y)) visit(y); else { from.push(y); parts.push(this.val(y)); } };
    visit(i);
    const info = this.c.appends?.get(i);
    if (!this.extended.has(i)) {
      const list = parts.filter(p => !(p.av.s?.length === 1 && p.av.s[0] === '' && p.av.f === S));
      if (list.length === 1) {
        const x = list[0], code = x.av.f === S ? x.code : this.str(x);
        return { ...x.av.f === S ? x : { rep: 'box' }, av: this.av(i), code: this.growing.has(from[parts.indexOf(x)]) ? `str_seal(${code})` : code };
      }
      if (list.length <= 2) return { av: this.av(i), rep: 'box', code: `str_cat(${this.str(list[0] ?? parts[0])}, ${this.str(list[1] ?? parts[1])})` };
      return { av: this.av(i), rep: 'box', code: `str_join(${list.length}, (u64[]){ ${list.map(p => p.av.f & I && !(p.av.f & ~(NUM | NZ)) && !p.av.o.length && !constOf(p.av) ? this.em.conv(p, 'box') : this.str(p)).join(', ')} })` };
    }
    let s = this.temp('u64', this.str(parts[0]));
    // it can have grown since it was read
    if (info) {
      const g = `g${info.get.id}`;
      this.line(`if (${g} >> 32) porf_str_unpin(up_obj(${s}), (i32)(${g} >> 32));`);
      this.line(`if (UNLIKELY(SLEN(${s}) != (u32)${g} && (u32)${g} != 0xffffffffu)) ${s} = str_sub(${s}, 0, (u32)${g});`);
    }
    for (const p of parts.slice(1)) this.line(`${s} = str_append(${s}, ${this.str(p)});`);
    return { av: this.av(i), rep: 'box', code: s };
  };

  // a general object can hold a growing string as a rope
  B.inArray = function (o, k) {
    const b = this.em.conv(o, 'box');
    return `(${b} >> 43) == (${ARRAY_B} >> 43) && ISNUM(${k}) && d2idx(UD(${k})) >= 0 && d2idx(UD(${k})) < (i64)PORF_ARR_LEN((u32)${b}) && d2idx(UD(${k})) < (i64)PORF_ARR_CAP((u32)${b}) && !porf_arr_fixed((u32)${b})`;
  };
  B.ropeGet = function (i, o, k = null) {
    if (k) {
      const s = this.em.conv(k, 'box');
      this.line(`if (ISSTR(${s})) {`);
      const r = this.ropeRead(o, this.arg(k), this.full(i));
      this.line(`v${i.id} = ${r.code};`);
      this.line(`} else if (${this.inArray(o, s)}) {`);
      this.line(`v${i.id} = porf_pack(porf_arr_get_raw((u32)${this.em.conv(o, 'box')}, (u32)UD(${s})));`);
      this.line('} else {');
      this.line(`v${i.id} = ${this.gen({ type: 'MemberExpression', object: this.operand(o), property: this.operand(k), computed: true, optional: false }).code};`);
      this.line('}');
      return;
    }
    this.line(`v${i.id} = ${this.ropeRead(o, i.x, this.full(i)).code};`);
  };
  // in two steps: what is there, then with something added
  B.ropeKey = function (key) {
    const hash = typeof key === 'string' ? hashOf(key) : null, k = typeof key === 'string' ? this.link.text(key, this.f) : key;
    return [ k, hash === null ? this.link.call('__Porffor_object_hash', [ k ]) : num32(hash) ];
  };
  B.ropeRead = function (o, key, av) {
    this.link.uses(TYPES.__porffor_rope);
    this.link.include('__Porffor_rope_add');
    return this.result(this.link.call('__Porffor_object_getAppend', [ this.arg(o), ...this.ropeKey(key), typeof key === 'string' && !this.once() && this.link.site(this.f) || num32(0) ]), av);
  };
  B.ropeWrite = function (o, key, v) { this.line(`${this.link.call('__Porffor_object_setAppend', [ this.arg(o), ...this.ropeKey(key), this.arg(v), num32(this.f.strict ? 1 : 0) ]).text};`); };
  B.ropeAdd = function (i, info) {
    const b = this.folded.has(i.a[1]) ? this.sumOf(i.a[1]) : this.val(i.a[1]), r = 'v' + i.id, a = 'v' + info.get.id;
    this.line(`if (ISSTR(${a}) || ISROPE(${a})) {`);
    this.line(`${r} = rope_add(${a}, ${this.str(b)});`);
    this.line('} else {');
    const p = this.gen({ type: 'BinaryExpression', operator: '+', left: this.operand({ av: this.av(info.get), rep: 'box', code: a }), right: this.operand(b) });
    this.line(`${r} = ${this.em.conv(p, 'box')};`);
    this.line('}');
  };
  B.ropeFlat = function (x) {
    const code = 'v' + x.id;
    this.line(`if (ISROPE(${code})) ${code} = ${this.em.conv(this.builtin('__Porffor_rope_flat', [ { av: this.av(x), rep: 'box', code } ], STRING), 'box')};`);
  };
  B.ropeSet = function (i, o, info, k = null) {
    const v = { av: this.av(info.sum), rep: 'box', code: 'v' + info.sum.id };
    this.line(`if (ISROPE(${v.code})) {`);
    if (k && k.av.f & (NUM | O)) {
      const s = this.em.conv(k, 'box');
      this.line(`if (${this.inArray(o, s)}) porf_arr_set_append((u32)${this.em.conv(o, 'box')}, (u32)UD(${s}), porf_unpack(${v.code})); else if (!ISSTR(${s})) {`);
      this.genericSetElem(i, o, k, this.builtin('__Porffor_rope_flat', [ v ], STRING));
      this.line('} else {');
      this.ropeWrite(o, this.arg(k), v);
      this.line('}');
      this.line('} else {');
      this.genericSetElem(i, o, k, v);
      this.line('}');
      return;
    }
    this.ropeWrite(o, k ? this.arg(k) : i.x, v);
    this.line('} else {');
    if (k) this.genericSetElem(i, o, k, v); else this.genericSet(i, o, i.x, v);
    this.line('}');
  };
  E.anyStr = function () {
    return this.helper('#any_str', [ { name: '#v', type: C.u64 } ], C.u64, b => {
      b.line('if (ISSTR(tv)) return tv;');
      b.line('if (ISNUM(tv)) return num_str(UD(tv));');
      b.line(`return ${b.builtin('__ecma262_ToString', [ { av: new AV(BIG | SYM | S), rep: 'box', code: 'tv' } ]).code};`);
    });
  };
};
