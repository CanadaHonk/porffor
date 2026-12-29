import { AV, BOT, U, S, NUM, NZ, O, SYM, TDZ, NIL, ANY, UNDEF, OBJECT, STRING, BOOLEAN, NULL, LENGTH, join, constOf, isBot, isTyped, withFlags, objOf, symbolName } from '../analyze/value.js';
import { slotRep, SIZE, CTYPE } from './layout.js';
import { declared, doubles, isInt } from '../library/annotations.js';
import { known, repOf } from './intrinsics.js';
import { TYPES } from '../types.js';
import { C, piece, num32, callValue } from './c.js';

// made here and not by syntax/walk.js: nodes of one place share a layout, and a program's have none
export const ident = name => ({ type: 'Identifier', name });
export const literal = value => ({ type: 'Literal', value });
const pathOf = n => n.type === 'Identifier' ? ident(String(n.name)) : { type: 'MemberExpression', object: pathOf(n.object), property: ident(String(n.property.name)), computed: false, optional: false };
export const memberAt = (object, property) => ({ type: 'MemberExpression', object, property, computed: true, optional: false });
const callOf = (callee, args) => ({ type: 'CallExpression', callee, arguments: args, optional: false });
const any = (code, av = ANY) => ({ av, rep: 'box', code });
const strict = new AV(S | SYM);

// patterns and defaults can throw before the first next
export const bindsFirst = fn => fn.generator && fn.node.params.some(p => p.type !== 'Identifier' && !(p.type === 'RestElement' && p.argument.type === 'Identifier'));

export default B => {
  B.variableOf = function (ctype, name) {
    (this.moreVars ??= new Map()).set(name, ctype);
    return name;
  };

  B.parent = function (c, code) {
    if (c.up) { const g = this.layout.group(c.up); return { text: 'u' + g.id, v: { av: c.protoSlot?.av ?? objOf(c.proto), rep: this.layout.repOf(g), code: `M(G${g.id}, ${code}, ${g.off})` } }; }
    return this.constSource(c.protoSlot ? c.protoSlot.av : c.proto ? objOf(c.proto, c.proto.single) : NULL);
  };
  B.makeClass = function (i) {
    const f = this.val(i.a[0]), sup = i.a.length > 1 ? this.val(i.a[1]) : null;
    this.split(f, o => {
      if (sup) this.dispatch(o.av.o, o.code, c => ({ text: String(c.id), v: c }), c => {
        if (c.up) this.store(c.up, o.code, this.layout.group(c.up).off, sup);
        const { up } = this.a.protoOf(c);
        if (up) this.store(up, this.temp('u32', this.source(c, 'prototype', o.code).v.code), this.layout.group(up).off, this.source(sup.av.o[0], 'prototype', sup.code).v);
      });
    }, f => {
      const proto = this.gen(memberAt(this.operand(f), literal('prototype')));
      if (sup) {
        const s = any(this.temp('u64', this.em.conv(sup, 'box')), sup.av);
        this.line(`if (${s.code} == NULL_B) {`);
        this.builtinVoid('__Porffor_object_setPrototype', [ proto, this.em.constV(null) ]);
        this.line('} else {');
        const ok = this.builtin('__ecma262_IsConstructor', [ s ], BOOLEAN);
        this.line(`if (!${this.em.conv(ok, 'b')}) ${this.throwText('TypeError', 'Class extends value is not a constructor or null')}`);
        const p = this.gen(memberAt(this.operand(s), literal('prototype')));
        this.line(`if (!ISOBJECT(${p.code}) && ${p.code} != NULL_B) ${this.throwText('TypeError', 'Class extends value does not have a valid prototype')}`);
        this.builtinVoid('__Porffor_object_setPrototype', [ f, s ]);
        this.builtinVoid('__Porffor_object_setPrototype', [ proto, p ]);
        this.line('}');
      }
      this.builtinVoid('__Porffor_object_define', [ f, this.em.constV('prototype'), proto, num32(0) ]);
    });
    if (this.used.has(i) && !this.known(i)) this.assign(i, f);
  };

  B.superCall = function (i) {
    const parent = this.val(i.a[0]), target = this.val(i.a[1]), spread = i.op === 'superspread';
    const self = this.param('this', this.c.thisv), done = r => this.assign(i, r);
    const result = r => this.constructed(r, self, done);
    const known = (x, f) => {
      if (!x.fn?.constructs) return this.line(this.throwText('TypeError', 'Super constructor is not a constructor'));
      const list = spread ? this.val(i.a[2]) : null;
      if (spread && !list.av.o.every(isTyped)) return general(f);
      this.callTarget(i, x, f, self, spread ? [] : this.args(i, 2), result, { isSuper: true, newt: target, ...(spread ? { list } : {}) });
    };
    const general = f => {
      const b = any(this.temp('u64', this.em.conv(f, 'box')), f.av);
      const ok = this.builtin('__ecma262_IsConstructor', [ b ], BOOLEAN);
      this.line(`if (!${this.em.conv(ok, 'b')}) ${this.throwText('TypeError', 'Super constructor is not a constructor')}`);
      const args = spread ? [] : this.args(i, 2).map(x => this.arg(x)), list = spread ? this.arg(this.val(i.a[2])) : null;
      const s = any(this.temp('u64', this.em.conv(self, 'box')), self.av), nt = this.arg(target);
      const r = this.result(callValue(this.arg(b), this.arg(s), args, { target: nt, list }));
      const fix = this.em.superResult();
      done({ av: OBJECT, rep: 'box', code: `${fix}(${r.code}, ${s.code}, ${b.code})`, effect: true });
    };
    this.split(parent, f => this.dispatch(f.av.o, f.code, c => ({ text: String(c.id), v: c }), c => known(c, { ...f, av: objOf(c, c.single) })), f => {
      if (!f.av.f && f.av.o.length === 1 && f.av.o[0].kind === 'func') return known(f.av.o[0], f);
      general(f);
    });
  };
  const superResult = function () {
    return this.helper('#super_result', [ { name: '#r', type: C.u64 }, { name: '#s', type: C.u64 }, { name: '#p', type: C.u64 } ], C.u64, b => {
      b.line('if (tr == ts || !ISOBJECT(tr)) return ts;');
      b.line(`const u32 t = (u32)(tr >> 43) & 0xFF; int fix = t != ${TYPES.object} && t != ${TYPES.function} && t != ${TYPES.proxy};`);
      b.line('if (!fix) {');
      const have = b.builtin('__Object_getPrototypeOf', [ any('tr', OBJECT) ]), of = b.gen(memberAt(b.operand(any('tp')), literal('prototype')));
      b.line(`fix = ${have.code} == ${of.code};`);
      b.line('}');
      b.line('if (fix) {');
      const want = b.builtin('__Object_getPrototypeOf', [ any('ts', OBJECT) ]);
      b.builtinVoid('__Object_setPrototypeOf', [ any('tr', OBJECT), want ]);
      b.line('}');
      b.line('return tr;');
    });
  };

  // kinds: 0 typed array, 1 array, 2 string, 3 anything else through its iterator
  const kinds = v => {
    const typed = v.av.o.some(isTyped), rest = v.av.o.filter(x => !isTyped(x));
    return { typed, array: (v.av.f & O) !== 0 || rest.some(x => x.kind === 'array'), str: (v.av.f & (S | O)) !== 0, other: (v.av.f & O) !== 0 || rest.some(x => x.kind !== 'array'), bad: v.av.f & ~(S | O) };
  };
  B.iterStart = function (id, v) {
    const it = { v, k: kinds(v), kind: this.variableOf('int', `ik${id}`), of: this.variableOf('u64', `io${id}`), at: this.variableOf('u32', `ii${id}`), val: this.variableOf('u64', `iv${id}`), av: v.av };
    this.line(`${it.at} = 0; ${it.of} = ${this.em.conv(v, 'box')};`);
    const { typed, array, str, other } = it.k, b = it.of;
    if (typed && !array && !str && !other && !it.k.bad) { this.line(`${it.kind} = 0;`); return it; }
    const tests = [];
    if (typed) tests.push([ `ISTYPED(${b})`, 0 ]);
    if (array && !this.link.ownArrayIterator()) tests.push([ `(${b} >> 43 & 0xFF) == ${TYPES.array}`, 1 ]);
    if (str) tests.push([ `ISSTR(${b})`, 2 ]);
    this.line(tests.map(([ t, k ]) => `if (${t}) ${it.kind} = ${k}; else`).join(' ') + ' {');
    if (!(v.av.f & O) && !other && !array) this.line(this.throwText('TypeError', 'value is not iterable'));
      else {
        this.line(`${it.kind} = 3; ${it.of} = ${this.em.iterOpen()}(${b});`);
        this.link.include('__Porffor_iterator_close');
      }
    this.line('}');
    return it;
  };
  const recordDone = it => `iter_done(${it.of})`;
  B.iterStep = function (it, close = true) {
    const t = 'x' + this.temps++, { typed, array, str, other } = it.k;
    this.line(`int ${t};`);
    const parts = [];
    if (typed) parts.push([ 0, () => this.line(`${t} = ${it.at} >= LEN((u32)${it.of}); if (!${t}) ${it.at}++;`) ]);
    if (array) parts.push([ 1, () => this.line(`${t} = ${it.at} >= SLEN(${it.of}); if (!${t}) { ${it.val} = arr_bits((u32)${it.of}, ${it.at}++); if (UNLIKELY(${it.val} == JV_UNDEFINED_BITS)) ${it.val} = ${this.em.iterHole()}(${it.of}, ${it.at} - 1); }`) ]);
    if (str) parts.push([ 2, () => this.line(`${t} = ${it.at} >= SLEN(${it.of}); if (!${t}) { ${it.val} = str_point_at(${it.of}, ${it.at}); ${it.at} += SLEN(${it.val}); }`) ]);
    if (other || array) parts.push([ 3, () => {
      this.line(`if (porf_table_step((u32)${it.of}, &${it.val})) ${t} = 0; else { ${it.val} = ${this.em.iterNext()}(${it.of}); ${t} = ${recordDone(it)}; }`);
      if (close) this.line(`if (${t}) porf_iter_done((u32)${it.of});`);
    } ]);
    this.cases(it, parts);
    return t;
  };
  B.cases = function (it, parts) {
    parts.forEach(([ k, fn ], n) => {
      if (parts.length > 1) this.line(`${n ? '} else ' : ''}${n === parts.length - 1 ? '' : `if (${it.kind} == ${k}) `}{`);
      fn();
    });
    if (parts.length > 1) this.line('}');
  };
  B.iterValue = function (it, done) {
    const parts = [], { typed, array, str, other } = it.k;
    if (typed) parts.push([ 0, () => {
      const l = this.arrays(it.av), g = this.layout.group(l[0].elem), rep = this.layout.repOf(g), e = l.reduce((r, x) => join(r, x.elem.av), BOT);
      if (isBot(e)) return this.line('__builtin_unreachable();');
      done({ av: e, rep, code: `M(G${g.id}, ELS((u32)${it.of}), 8 + (${it.at} - 1) * ${SIZE[rep]})` });
    } ]);
    if (array || str || other) parts.push([ 1, () => done(any(it.val, other || array ? ANY : STRING)) ]);
    if (parts.length === 2) { this.line(`if (${it.kind} == 0) {`); parts[0][1](); this.line('} else {'); parts[1][1](); this.line('}'); } else parts[0]?.[1]();
  };
  B.iterClose = function (it) {
    if (!it.k.other && !it.k.array) return;
    this.line(`if (${it.kind} == 3) ${this.em.iterShut()}(${it.of});`);
  };
  B.eachOf = function (id, v, fn) {
    const it = this.iterStart(id, v);
    this.line('for (;;) {');
    this.line(`if (${this.iterStep(it)}) break;`);
    this.iterValue(it, fn);
    this.line('}');
  };
  B.iterOf = function (i) { return (this.iters ??= new Map()).get(i.a[0]) ?? this.iters.set(i.a[0], this.iterInfo(i.a[0])).get(i.a[0]); };
  B.iterInfo = function (i) {
    const v = this.val(i.a[0]), id = i.id;
    return { v, k: kinds(v), kind: `ik${id}`, of: `io${id}`, at: `ii${id}`, val: `iv${id}`, av: v.av };
  };
  B.append = function (arr, v) {
    this.split(arr, o => this.putelem(o.code, this.arrays(o.av), `LEN(${o.code})`, v, true), o => this.line(`(void)porf_arr_push((u32)${o.code}, porf_unpack(${this.em.conv(v, 'box')}));`));
  };

  B.helperOp = function (i, name) {
    const v = n => this.val(i.a[n]), done = r => this.assign(i, r), { em } = this;
    const skip = !this.used.has(i) || this.known(i);
    switch (name) {
      case 'getiter': this.iterStart(i.id, v(0)); return;
      case 'iterstep': return done({ av: BOOLEAN, rep: 'b', code: this.iterStep(this.iterOf(i)) });
      case 'itervalue': return skip ? undefined : this.iterValue(this.iterOf(i), done);
      case 'iternext': {
        const it = this.iterOf(i);
        // a record that is done stays so
        const t = 'x' + this.temps++;
        this.line(`int ${t} = 1;`);
        this.line(`if (!(${it.kind} == 3 && ${recordDone(it)})) {`);
        this.line(`${t} = ${this.iterStep(it, false)};`);
        this.line('}');
        if (skip) return;
        this.line(`if (${t}) {`);
        if (this.sure(i)) this.line('__builtin_unreachable();'); else done(em.constV(undefined));
        this.line('} else {');
        this.iterValue(it, done);
        this.line('}');
        return;
      }
      case 'iterrest': {
        const it = this.iterOf(i), c = this.av(i).o[0], arr = isTyped(c) ? { av: objOf(c), rep: 'ref', code: this.typedArray(c, []) } : any(this.boxArray([]), objOf(c));
        this.line('for (;;) {');
        this.line(`if (${this.iterStep(it, false)}) break;`);
        this.iterValue(it, x => this.append(arr, x));
        this.line('}');
        if (it.k.other || it.k.array) this.line(`if (${it.kind} == 3) porf_iter_unlink();`);
        return done(arr);
      }
      case 'iterclose': return this.iterClose(this.iterOf(i));
      case 'asynciter': {
        const id = i.id, rec = this.variableOf('u64', `io${id}`);
        this.variableOf('u64', `iv${id}`); this.variableOf('int', `ik${id}`);
        this.line(`${rec} = ${this.builtin('__Porffor_iterator_getAsync', [ v(0) ]).code}; porf_iter_link(porf_unpack(${rec}));`);
        this.link.include('__Porffor_iterator_close');
        this.line(`ik${id} = arr_bits((u32)${rec}, 3) == BD(2.0);`);
        return;
      }
      case 'asyncnext': {
        const id = i.a[0].id, t = 'x' + this.temps++;
        this.line(`u64 ${t};`);
        this.line(`if (ik${id}) {`);
        this.line(`${t} = ${this.builtin('__Porffor_iterator_nextAsync', [ any(`io${id}`) ]).code};`);
        this.line('} else {');
        this.line(`${t} = ${this.builtin('__Porffor_iterator_step', [ any(`io${id}`) ]).code};`);
        this.line('}');
        return done(any(t));
      }
      case 'asyncdone': {
        const id = i.a[0].id, t = 'x' + this.temps++, got = this.temp('u64', em.conv(v(1), 'box'));
        this.line(`if (ik${id}) {`);
        this.line(`iv${id} = ${this.builtin('__Porffor_iterator_stepAsync', [ any(`io${id}`), any(got) ]).code};`);
        this.line(`} else iv${id} = ${got};`);
        this.line(`const int ${t} = ${recordDone({ of: `io${id}` })}; if (${t}) porf_iter_unlink();`);
        return done({ av: BOOLEAN, rep: 'b', code: t });
      }
      case 'asyncclose': {
        const id = i.a[0].id;
        this.line('porf_iter_unlink();');
        return done(this.builtin('__Porffor_iterator_closeAsync', [ any(`io${id}`) ]));
      }

      case 'objspread': {
        const own = this.a.library(this.c, i, 'spread', UNDEF, [ v(0).av, v(1).av ]);
        if (own) return this.callTarget(i, own, em.constV(undefined), em.constV(undefined), [ v(0), v(1) ], () => {});
        return this.builtinVoid('__Porffor_object_spread', [ v(0), v(1) ]);
      }
      case 'setproto': {
        const p = any(this.temp('u64', em.conv(v(1), 'box')), v(1).av);
        this.line(`if (ISOBJECT(${p.code}) || ${p.code} == NULL_B) {`);
        this.builtinVoid('__Porffor_object_setPrototype', [ v(0), p ]);
        this.line('}');
        return;
      }
      case 'objrest': return done(this.gen(callOf(ident('__Porffor_object_rest'), [ { type: 'ObjectExpression', properties: [] }, ...i.a.map(x => this.operand(this.val(x))) ]), OBJECT));
      case 'tokey': return skip ? undefined : v(0).av.f === S && !v(0).av.o.length ? done(v(0)) : done(this.builtin('__ecma262_ToPropertyKey', [ v(0) ], strict));
      case 'defelem': case 'defmethod': {
        const k = v(1).av.sym ? { v: symbolName(v(1).av.sym) } : constOf(v(1).av), key = k && !/^\d/.test(k.v);
        if (name === 'defelem') return key ? this.define1(v(0), k.v, v(2)) : this.builtinVoid('__Porffor_object_expr_init', [ v(0), v(1), v(2) ]);
        return this.defMethod(v(0), key ? literal(k.v) : v(1), v(2), { kind: i.x.kind, e: !!i.x.e });
      }
      case 'setname': {
        const f = v(0);
        if (skip) return;
        this.split(f, f => done(f), f => {
          this.builtinVoid('__Porffor_function_setName', [ f, v(1), em.constV('') ]);
          done(f);
        });
        return;
      }
      case 'push': return this.append(v(0), v(1));
      case 'pushhole': return this.split(v(0), o => this.append(o, em.constV(undefined)), o => {
        this.append(o, em.constV(undefined));
        this.line(`*(u64*)(MEM + *(u32*)(MEM + (u32)${o.code} + 4) + (SLEN(${o.code}) - 1) * 8) = 0;`);
      });
      case 'pushall': { const to = v(0); this.eachOf(i.id, v(1), x => this.append(to, x)); return; }
      case 'restargs': {
        if (skip) return;
        const c = this.av(i).o[0], p = this.c.sig.params.find(p => p.kind === 'rest');
        if (!isTyped(c)) return done(any(p.jsval ? `porf_pack(${p.code})` : p.code, this.av(i)));
        if (!p.jsval) return done({ av: this.av(i), rep: 'ref', code: p.code });
        const from = this.temp('u32', `(u32)${p.code}.val`), a = this.typedArray(c, []), k = 'x' + this.temps++;
        this.line(`for (u32 ${k} = 0; ${k} < *(u32*)(MEM + ${from}); ${k}++) {`);
        this.putelem(a, [ c ], `LEN(${a})`, any(`arr_bits(${from}, ${k})`, c.elem.av), true);
        this.line('}');
        return done({ av: this.av(i), rep: 'ref', code: a });
      }
      case 'coercible': {
        const x = v(0);
        if (x.av.f & NIL) this.throwNil(x, i);
        return;
      }
      case 'constwrite': return this.line(this.throwText('TypeError', `Assignment to constant variable '${i.x.key}'`));
      case 'badprivate': return this.line(this.throwText('TypeError', `Private element ${i.x.key} ${i.x.why}`));
      case 'badassign': return this.line(this.throwText('ReferenceError', 'Invalid left-hand side in assignment'));
      case 'setglobal': {
        const x = any(this.temp('u64', em.conv(v(0), 'box')), v(0).av);
        if (i.x.strict && !this.a.realm.globals.has(i.x.key)) {
          const has = this.gen({ type: 'BinaryExpression', operator: 'in', left: literal(i.x.key), right: ident('globalThis') }, BOOLEAN);
          this.line(`if (!${em.conv(has, 'b')}) ${this.throwText('ReferenceError', `${i.x.key} is not defined`)}`);
        }
        return this.genVoid({ type: 'AssignmentExpression', operator: '=', left: memberAt(ident('globalThis'), literal(i.x.key)), right: this.operand(x) });
      }
      case 'delglobal': return this.give(i, { type: 'UnaryExpression', operator: 'delete', prefix: true, argument: memberAt(ident('globalThis'), literal(i.x.key)) });
      case 'superget': {
        const home = v(0), self = v(1), k = constOf(v(2).av);
        if (skip && k && !(this.av(i).f & O)) return;
        const from = proto => {
          const p = k ? proto : any(this.temp('u64', em.conv(proto, 'box'))), key = k ? v(2) : any(this.temp('u64', em.conv(this.builtin('__ecma262_ToPropertyKey', [ v(2) ]), 'box')));
          done(this.builtin('__Porffor_object_getWithReceiver', [ p, key, self ], this.full(i)));
        };
        return this.split(home, h => this.dispatch(h.av.o, h.code, c => this.parent(c, h.code), p => this.split(p,
          q => this.dispatch(q.av.o, q.code, c => this.source(c, String(k.v), q.code), r => {
            if (r?.getter) return isBot(r.getter) ? done(em.constV(undefined)) : this.callValue(i, this.constSource(r.getter).v, self, [], done);
            done(r);
          }),
          q => from(q))), h => from(this.builtin('__Object_getPrototypeOf', [ h ])));
      }
      case 'superset': {
        const p = any(this.temp('u64', em.conv(this.builtin('__Object_getPrototypeOf', [ v(0) ]), 'box'))), key = constOf(v(2).av) ? v(2) : any(this.temp('u64', em.conv(this.builtin('__ecma262_ToPropertyKey', [ v(2) ]), 'box')));
        const ok = this.builtin('__Porffor_object_setWithReceiver', [ p, key, v(3), v(1) ], BOOLEAN);
        if (!this.c.fn.strict) return this.line(`(void)${em.conv(ok, 'b')};`);
        return this.line(`if (!${em.conv(ok, 'b')}) ${this.throwText('TypeError', 'Cannot assign to read only property')}`);
      }
      case 'protoget': {
        if (skip) return;
        return this.split(v(0), o => this.dispatch(o.av.o, o.code, c => this.parent(c, o.code), done),
          o => done(this.builtin('__Object_getPrototypeOf', [ o ], this.full(i))));
      }
      case 'thisonce': {
        const x = v(0);
        if (x.av.f !== TDZ || x.av.o.length) this.line(`if (UNLIKELY(${em.conv(x, 'box')} != TDZ_B)) ${this.throwText('ReferenceError', 'Super constructor may only be called once')}`);
        return;
      }
      case 'ctorret': {
        const r = v(0), self = v(1);
        const missing = `Must call super constructor before accessing 'this' or returning from derived constructor`;
        const own = () => {
          if (self.av.f & TDZ) this.line(`if (UNLIKELY(${em.conv(self, 'box')} == TDZ_B)) ${this.throwText('ReferenceError', missing)}`);
          if (!skip && !(self.av.f === TDZ && !self.av.o.length)) done({ ...self, av: withFlags(self.av, ~TDZ) });
        };
        if (r.av.f === U && !r.av.o.length) return own();
        const b = this.temp('u64', em.conv(r, 'box'));
        this.line(`if (ISOBJECT(${b})) {`);
        if (!skip && (r.av.o.length || r.av.f & O)) done(any(b, withFlags(r.av, O)));
        this.line(`} else if (${b} != JV_UNDEFINED_BITS) { ${this.throwText('TypeError', 'Subclass can only return an object or undefined')} } else {`);
        own();
        this.line('}');
        return;
      }
      case 'privatein': {
        const o = v(0), has = o => done(this.builtin('__Porffor_private_in', [ o, em.constV(i.x.key) ], BOOLEAN));
        return this.split(o, o => this.dispatch(o.av.o, o.code, c => { const yes = this.a.owns(c, i.x.key); return { text: String(yes), v: yes }; }, yes => done(em.constV(yes))), o => {
          if (!(o.av.f & O) && !o.av.o.length) return this.line(this.throwText('TypeError', "Cannot use 'in' operator to search for a private field in a primitive"));
          has(o);
        });
      }
      case 'template': {
        if (skip) return;
        const at = this.em.image.alloc(8), { quasis } = i.x.node.quasi;
        this.em.image.put(at, undefined, 'box');
        this.line(`if (M(Raw8, IMG + ${at}, 0) == JV_UNDEFINED_BITS) {`);
        const cooked = [], raws = [];
        for (const { value } of quasis) { cooked.push(value.cooked === undefined || value.cooked === null ? ident('undefined') : literal(value.cooked)); raws.push(literal(value.raw)); }
        const a = this.gen({ type: 'ArrayExpression', elements: cooked }), raw = this.gen({ type: 'ArrayExpression', elements: raws });
        this.builtinVoid('__Object_freeze', [ raw ]);
        this.builtinVoid('__Porffor_object_class_method', [ a, em.constV('raw'), raw ]);
        this.builtinVoid('__Object_freeze', [ a ]);
        this.line(`M(Raw8, IMG + ${at}, 0) = ${a.code};`);
        this.line('}');
        return done(any(`M(Raw8, IMG + ${at}, 0)`, this.av(i)));
      }
      case 'toobject': return done(this.builtin('__ecma262_ToObject', [ v(0) ], OBJECT));
      case 'importmeta': return this.give(i, { type: 'MetaProperty' });
      case 'intrinsic': return this.give(i, { type: 'CallExpression', optional: false, callee: pathOf(i.x.callee), arguments: this.operands(this.args(i, 0)) });
      case 'import': return done(this.builtin('__Promise_reject', [ this.gen(ident('Promise')), this.gen({ type: 'NewExpression', callee: ident('TypeError'), arguments: [ literal('Dynamic import of an unknown module') ] }) ]));
      case 'rawout': return done(this.rawOut(i));
      case 'unsupported': throw new Error(`${i.x.why} are not supported yet`);
    }
    throw new Error('emit rt ' + name);
  };

  B.cType = function (b) {
    const t = this.em.main && b?.type ? declared(b.type) : null;
    if (t) return t.ir !== 'jsval' ? C[t.ir] : t.type === TYPES.number ? C.f64 : C.jsval;
    return b && doubles(b) ? C.f64 : this.link.cTypeOf(b);
  };

  // inline C sees copies of variables, written ones are copied back
  B.rawC = function (i) {
    const { quasis, expressions } = i.x.quasi, names = [];
    for (const x of expressions) {
      const n = names.length, v = this.val(i.a[n]), type = this.cType(x._b), same = expressions.findIndex(y => y._b && y._b === x._b);
      if (same < n && x._b) { names.push(this.rawName(i, same, type)); continue; }
      const name = this.rawName(i, n, type);
      if (type === C.jsval) this.line(`${name} = porf_unpack(${v.rep === 'x' ? 'JV_UNDEFINED_BITS' : this.em.conv(v, 'box')});`);
        else if (this.em.main) this.line(`${name} = ${type === C.f64 ? this.payload(v) : this.integer(v, type)};`);
        else this.line(`${name} = (${/64$/.test(type) ? type : 'i32'})${this.rawNumber(v)};`);
      names.push(name);
    }
    const text = this.link.rawC(this.f, i.x.tag.property.name, quasis.map((q, n) => q.value.raw + (names[n] ?? '')).join(''), names.length === 0);
    if (text !== null) { this.count++; this.lines.push(text); }
  };
  B.rawName = function (i, n, type) { return this.variableOf(type, `raw${i.id}_${n}`); };
  B.rawNumber = function (v) {
    if (v.rep === 'x') return '0';
    return this.odd(v) ? `box_num(${this.em.conv(v, 'box')})` : v.av.f & U && v.rep !== 'box' ? `${this.f64(v)}` : this.num(v).code;
  };
  B.rawOut = function (i) {
    const c = i.a[0], { expressions } = c.x.quasi, x = expressions[i.x.n];
    const n = expressions.findIndex(y => y._b === x._b), type = this.cType(x._b), l = this.rawName(c, n, type);
    if (isInt(i.t)) return { av: known(i.t), rep: repOf(i.t), code: `(${repOf(i.t)})${l}`, t: i.t };
    return type === C.jsval ? any(`porf_pack(${l})`) : { av: new AV(NUM | NZ, -Infinity, Infinity), rep: 'f64', code: `(double)${l}` };
  };

  B.callCoroutine = function (t, fv, thisv, args, done, opts) {
    const sig = this.em.signature(t);
    const list = args.map(v => this.arg(v)), all = opts?.list ? `(u32)${this.temp('u64', this.listFrom(null, opts.list, 0))}` : null, has = kind => sig.params.some(p => p.kind === kind);
    done(this.result(this.link.start(sig.f, {
      env: has('env') ? piece(C.ptr, `M(Env, (u32)${fv.code}, 4)`) : null, callee: has('self') ? this.arg(fv) : null, self: has('this') ? this.arg(thisv) : null, args: list, list: all
    }), this.a.result(t)));
  };
  B.keepAt = function (i) {
    const vars = [], live = new Set(this.liveAt(i, true));
    // what the code catching a throw on resume uses
    for (const n of this.triesAt(i)) for (const b of this.c.ssa.blocks) if (this.v.reach[b.id] && b.ins.at(-1)?.op === 'trypush' && b.ins.at(-1).x.n === n) {
      const to = b.succs[1];
      for (const x of this.liveIn[to.id]) live.add(x);
      to.preds.forEach((p, k) => { if (p === b) for (const phi of to.phis) if (this.used.has(phi) && this.tracked(phi.a[k])) live.add(phi.a[k]); });
    }
    for (const x of live) {
      const env = this.rep(x) === 'env';
      if (env && (x.op === 'env' || !this.layout.dynamic(this.av(x)))) continue;
      if (!env && !CTYPE[this.rep(x)]) continue;
      vars.push([ 'v' + x.id, env ? 'u32' : this.ctype(x) ]);
    }
    return vars;
  };
  B.leave = function (i, code, { awaiting = false, delegate = 0 } = {}) {
    const k = (this.points ??= []).length + 1;
    this.points.push({ k, tries: this.triesAt(i), keep: this.keepAt(i) });
    const outer = this.triesAt(i)[0];
    this.line(`porf_fr->channel = porf_unpack(${code});${awaiting ? ' porf_fr->awaiting = 1;' : ''} porf_fr->resume = ${k};${outer === undefined ? '' : ` porf_try_depth = tf${outer};`} goto L_save;`);
    this.line(`Lr${k}:;`);
    const t = this.variableOf('jsval', 'got');
    this.line(`${t} = porf_coro_received(porf_fr, ${delegate});`);
    return `porf_pack(${t})`;
  };
  // outermost first
  B.triesAt = function (i) {
    if (!this.tryStacks) {
      const stacks = this.tryStacks = new Map(), { blocks } = this.c.ssa, work = [ [ blocks[0], [] ] ], seen = new Set();
      while (work.length) {
        let [ b, s ] = work.pop();
        if (seen.has(b)) continue;
        seen.add(b);
        for (const x of b.ins) {
          stacks.set(x, s);
          if (x.op === 'trypop') s = s.slice(0, s.indexOf(x.x.n));
        }
        const last = b.ins.at(-1);
        b.succs.forEach((t, k) => work.push([ t, last.op === 'trypush' && k === 0 ? [ ...s, last.x.n ] : s ]));
      }
    }
    return this.tryStacks.get(i);
  };
  B.suspend = function (i) {
    const done = r => this.assign(i, r), { fn } = this.c;
    switch (i.op) {
      case 'await': {
        const v = this.val(i.a[0]);
        if (i.x === 'top' || fn.program) return done(this.builtin('__Porffor_promise_awaitSync', [ v ], this.full(i)));
        const p = this.builtin('__Porffor_promise_awaitValue', [ v ]);
        return done(any(this.leave(i, p.code, { awaiting: true }), this.full(i)));
      }
      case 'yield': return done(any(this.leave(i, this.em.conv(this.val(i.a[0]), 'box'))));
      case 'genstart': {
        if (!bindsFirst(fn)) return;
        this.leave(i, 'JV_UNDEFINED_BITS');
        return;
      }
      case 'yieldstar': {
        const id = i.id, rec = this.variableOf('u64', `yr${id}`), received = this.variableOf('u64', `yv${id}`), mode = this.variableOf('int', `ym${id}`), value = this.variableOf('u64', `yo${id}`);
        this.line(`${rec} = ${this.builtin(fn.async ? '__Porffor_iterator_getAsync' : '__Porffor_iterator_get', [ this.val(i.a[0]) ]).code}; ${received} = JV_UNDEFINED_BITS; ${mode} = 0;`);
        this.line(`Ly${id}:;`);
        const md = piece(C.i32, mode);
        if (fn.async) {
          const r = this.builtin('__Porffor_iterator_call', [ any(rec), any(received), md ]);
          const p = this.builtin('__Porffor_promise_awaitValue', [ r ]);
          const got = this.leave(i, p.code, { awaiting: true });
          this.line(`${value} = ${this.builtin('__Porffor_iterator_complete', [ any(rec), any(got) ]).code};`);
          this.line(`if (arr_bits((u32)${rec}, 3) != BD(2.0)) {`);
          const q = this.builtin('__Porffor_iterator_awaitValue', [ any(rec), any(value), md ]);
          this.line(`${value} = ${this.leave(i, q.code, { awaiting: true })};`);
          this.line('}');
        } else this.line(`${value} = ${this.builtin('__Porffor_iterator_resume', [ any(rec), any(received), md ]).code};`);
        this.line(`if (${recordDone({ of: rec })}) {`);
        this.line(`if (${mode} == 2) { porf_fr->result = porf_unpack(${value}); porf_throw(PORF_CORO_RETURN); }`);
        this.line(`goto Lz${id};`);
        this.line('}');
        this.line(`${received} = ${this.leave(i, value, { delegate: 1 })}; ${mode} = porf_yield_mode();`);
        this.line(`goto Ly${id};`);
        this.line(`Lz${id}:;`);
        return done(any(value));
      }
    }
  };
  B.coroutine = function () {
    const { points } = this, vars = new Map();
    for (const p of points) for (const [ n, t ] of p.keep) vars.set(n, t);
    for (const [ n, t ] of this.moreVars ?? []) if (n !== 'got') vars.set(n, t);
    for (const [ b, s ] of this.c.mem) if (!isBot(s.av)) {
      if (this.wideMem(s)) { vars.set(`m${b.id}_v`, 'double'); vars.set(`m${b.id}_t`, 'u64'); }
        else vars.set(`m${b.id}`, CTYPE[slotRep(s.av, !!s.nz)]);
    }
    for (const [ i ] of this.c.appends ?? []) if (this.grown(i)) vars.set(`g${i.id}`, 'u64');
    for (const p of this.c.sig.params) vars.set(p.code, 'jsval');
    // two words each, and one for the rest the collector looks through
    let words = 0;
    const list = [ ...vars ].map(([ n, t ]) => {
      if (t === 'jsval' && this.c.sig.params.some(p => p.code === n && p.type === C.ptr)) t = 'u32';
      const at = words;
      words += t === 'jsval' ? 2 : 1;
      return { n, t, at };
    });
    this.f.hasAwait = true;
    this.f.coroFrame = Math.max(words, 1) * 8;
    const put = ({ n, t, at }) => t === 'jsval' ? `*(jsval*)(_f + ${at}) = ${n};` : `_f[${at}] = ${t === 'double' ? `BD(${n})` : t === 'u64' || t === 'i64' ? `(u64)${n}` : `(u64)(u32)${n}`};`;
    const get = ({ n, t, at }) => `${n} = ${t === 'jsval' ? `*(const jsval*)(_f + ${at})` : t === 'double' ? `DB(_f[${at}])` : `(${t})_f[${at}]`};`;
    let s = `if (porf_fr->resume) {\nconst u64 *_f = (const u64*)porf_coro_frame(porf_fr);\n${list.map(get).join(' ')}\nswitch (porf_fr->resume) {\n`;
    for (const p of points) s += `case ${p.k}: ${p.tries.map(n => `tf${n} = porf_try_depth++; if (_setjmp(porf_try_ensure()[tf${n}])) goto Lh${n};`).join(' ')} goto Lr${p.k};\n`;
    s += '}\n}\ngoto Lb0;';
    this.line('L_save:;');
    this.line(`{ u64 *_f = (u64*)porf_coro_frame(porf_fr); ${list.map(put).join(' ')} }`);
    this.line('porf_coro_touch(porf_fr); return JV_UNDEFINED;');
    return s;
  };

  return {
    superResult,
    iterOpen() {
      return this.helper('#iter_open', [ { name: '#v', type: C.u64 } ], C.u64, b => {
        if (this.link.ownArrayIterator()) this.link.include('__Porffor_array_iteratorPatched');
        b.line(`const u64 r = ${b.builtin('__Porffor_iterator_get', [ any('tv') ]).code}; porf_iter_link(porf_unpack(r)); return r;`);
      });
    },
    // an element that is not there can be in the array's object or its prototypes
    iterHole() {
      return this.helper('#iter_hole', [ { name: '#v', type: C.u64 }, { name: '#k', type: C.i32 } ], C.u64, b => b.line(`return ${b.builtin('__Porffor_array_undefinedGet', [ any('tv'), { av: LENGTH, rep: 'i32', code: 'tk' } ]).code};`));
    },
    iterNext() {
      return this.helper('#iter_next', [ { name: '#r', type: C.u64 } ], C.u64, b => b.line(`return ${b.builtin('__Porffor_iterator_step', [ any('tr') ]).code};`));
    },
    iterShut() {
      return this.helper('#iter_shut', [ { name: '#r', type: C.u64 } ], C.none, b => {
        b.line('porf_iter_unlink();');
        b.builtinVoid('__Porffor_iterator_close', [ any('tr') ]);
      });
    }
  };
};
