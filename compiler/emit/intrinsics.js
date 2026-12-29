import { AV, ANY, BOOLEAN, OBJECT, STRING, NUMBER, BIGINT, SYMBOL, UNDEF, INT32, UINT32, PRIMITIVE, NUM, NZ, U, O, N, constOf } from '../analyze/value.js';
import { I32, F64, kind, valueOf, isInt, single, arith } from '../library/annotations.js';
import { TYPES, TYPE_FLAGS } from '../types.js';
import { boxBits, hex } from './heap.js';
import { C, piece, convert } from './c.js';

const LOADS = { __proto__: null, I8: 'i32', U8: 'i32', I16: 'i32', U16: 'i32', I32: 'i32', U32: 'i32', I64: 'i64', U64: 'u64', F32: 'f64', F64: 'f64', Jv: null };
const CTYPES = { __proto__: null, I8: 'int8_t', U8: 'u8', I16: 'int16_t', U16: 'u16', I32: 'i32', U32: 'u32', I64: 'i64', U64: 'u64', F32: 'f32', F64: 'f64' };
const UNALIGNED = { __proto__: null, I16: 'u16', U16: 'u16', I32: 'u32', U32: 'u32', I64: 'u64', U64: 'u64', F32: 'f32', F64: 'f64', Jv: 'u64' };
const ACCESS = /^IR\.(load|store)(Un)?(\w+)$/;
const GIVES = { __proto__: null, char: kind('u32'), 'IR.ptr': kind('u32'), type: I32, 'array.ensure': kind('u32'), 'array.new': valueOf(TYPES.array), malloc: kind('u32'), 'IR.f32ToBits': I32, 'IR.bitsToF32': F64 };
const PLAIN = new Set([ 'fastAnd', 'fastOr', 'as', 'call', 'callThis', 'array.has', 'array.delete', 'array.setLength', 'printStatic', 'IR.copy', 'IR.fill', 'IR.gcBarrier', 'IR.gcBarrierValue' ]);
export const pathOf = c => c.object.type === 'Identifier' ? c.property.name : `${pathOf(c.object)}.${c.property.name}`;
export const isBuiltin = path => ACCESS.test(path) || path in GIVES || PLAIN.has(path);
// null when that can be anything
export const gives = (path, args) => {
  const m = ACCESS.exec(path);
  if (m) return m[1] === 'load' && LOADS[m[3]] ? kind(LOADS[m[3]]) : null;
  if (path === 'as') return args[1].op === 'const' ? valueOf(args[1].x) : null;
  return GIVES[path] ?? null;
};

const KNOWN = new Map([ [ TYPES.undefined, UNDEF ], [ TYPES.number, NUMBER ], [ TYPES.boolean, BOOLEAN ], [ TYPES.string, STRING ], [ TYPES.bytestring, STRING ], [ TYPES.bigint, BIGINT ], [ TYPES.symbol, SYMBOL ] ]);
const RAW = new AV(NUM | NZ, -Infinity, Infinity), OBJECT_OR_NULL = new AV(O | N);
export const known = t => {
  if (t.text) return STRING;
  switch (t.ir) {
    case 'i32': return INT32;
    case 'u32': return UINT32;
    case 'i64': case 'u64': return RAW;
    case 'f64': return NUMBER;
  }
  return KNOWN.get(t.type) ?? (t.type === TYPES.object ? OBJECT_OR_NULL : OBJECT);
};
export const repOf = t => t.ir === 'i32' ? 'i32' : t.ir === 'jsval' ? t.type === TYPES.number ? 'f64' : null : t.ir === 'f64' ? 'f64' : 'i64';

export default Body => {
  const B = Body.prototype;
  B.address = function (v) { return v.rep === 'box' ? `(u32)${v.code}` : v.rep === 'f64' ? `porf_f64_to_u32(${v.code})` : `(u32)(${v.code})`; };
  B.payload = function (v) {
    if (v.rep === 'x') return '0.0';
    if (v.rep === 'ref' || v.rep === 'b') return `(double)(${v.rep === 'ref' ? 0 : v.code})`;
    return v.rep === 'box' ? v.av.f & ~(NUM | NZ) || v.av.o.length ? `porf_unpack(${v.code}).val` : `UD(${v.code})` : v.rep === 'f64' ? v.code : `(double)(${v.code})`;
  };
  B.elemIndex = function (k) {
    const c = constOf(k.av);
    if (c) return Number.isInteger(c.v) && c.v >= 0 && c.v < 2 ** 32 ? `${c.v}u` : '4294967295u';
    if (k.rep === 'i32' || k.rep === 'i64' || k.rep === 'b') return k.rep === 'i64' ? `(u32)(${k.code})` : `(u32)${k.code}`;
    const d = this.temp('double', this.payload(k)), n = this.temp('u32', `porf_f64_to_u32(${d})`);
    return `(${d} == (double)${n} ? ${n} : 4294967295u)`;
  };
  B.integer = function (v, ir = 'i32') {
    if (v.rep === 'i32' || v.rep === 'i64' || v.rep === 'b') return ir === v.rep ? v.code : `(${ir})(${v.code})`;
    if (v.rep === 'x' || v.rep === 'ref') return '0';
    const k = constOf(v.av);
    if (k && Number.isInteger(k.v)) return ir === 'i32' && Math.abs(k.v) < 2 ** 31 ? String(k.v) : ir === 'u32' && k.v >= 0 && k.v < 2 ** 32 ? `${k.v}u` : `(${ir})${k.v}`;
    if (v.rep === 'box' && v.t?.ir === 'jsval' && v.t.type > 5) return `(${ir})(u32)${v.code}`;
    const d = this.payload(v);
    return ir === 'i32' ? `porf_f64_to_i32(${d})` : ir === 'u32' ? `porf_f64_to_u32(${d})` : `(${ir})(${d})`;
  };
  // the same bits as another type
  B.castTo = function (v, t) {
    const av = known(t);
    if (t.text) return { av, rep: 'box', code: v.rep === 'x' ? 'JV_UNDEFINED_BITS' : this.em.conv(v, 'box'), t };
    if (isInt(t)) return { av, rep: repOf(t), code: this.integer(v, t.ir), t };
    if (t.ir === 'f64' || t.type === TYPES.number) return { av, rep: 'f64', code: this.payload(v), t };
    if (t.type === TYPES.boolean) return { av, rep: 'b', code: v.rep === 'b' ? v.code : v.rep === 'box' ? `(int)(u32)${v.code}` : `(${this.integer(v)} != 0)`, t };
    if (t.type <= 4 || v.rep === 'x' || v.rep === 'ref') return { av, rep: 'box', code: v.rep === 'x' ? 'JV_UNDEFINED_BITS' : t.type === TYPES.bigint && v.rep !== 'box' ? `porf_pack(porf_box(${this.payload(v)}, ${TYPES.bigint}))` : this.em.conv(v, 'box'), t };
    const whole = v.t !== t && /^(?:porf_pack|pk_obj|pk_num)\((\w+)\)$/.exec(v.code);
    if (whole) return { av, rep: 'jv', code: `porf_as(${whole[1]}, ${t.type})`, t };
    return { av, rep: 'box', code: v.t === t ? v.code : `(${hex(boxBits(t.type))} | (u64)${this.address(v)})`, t };
  };

  B.packed = function (code, t) {
    if (!t) return { av: ANY, rep: 'box', code: `porf_pack(${code})` };
    if (t.type === TYPES.number) return { av: NUMBER, rep: 'f64', code: `(${code}).val` };
    if (t.type === TYPES.boolean) return { av: BOOLEAN, rep: 'b', code: `((${code}).val != 0.0)`, t };
    const type = single(t);
    return { av: known(t), rep: 'box', code: type === null ? `porf_pack(${code})` : `(${hex(boxBits(type))} | (u64)(u32)(${code}).val)`, t };
  };

  B.rawOp = function (i) {
    switch (i.op) {
      case 'cast': return this.assign(i, this.castTo(this.val(i.a[0]), i.x));
      case 'rawbin': {
        const { op, ir } = i.x, [ l, r ] = i.a.map(x => this.integer(this.val(x), ir));
        return this.assign(i, i.t ? { av: known(i.t), rep: repOf(i.t), code: arith(op, ir, l, r) } : { av: BOOLEAN, rep: 'b', code: arith(op, ir, l, r) });
      }
      case 'rawlen': return this.assign(i, { av: INT32, rep: 'i32', code: `*(i32*)(MEM + ${this.address(this.val(i.a[0]))})` });
      case 'anyelem': {
        const [ o, k ] = i.a.map(x => this.val(x)), b = this.temp('u64', this.em.conv(o, 'box')), at = this.elemIndex(k);
        const x = this.temp('u64', `(${b} >> 43) == (${hex(boxBits(TYPES.array))} >> 43) ? arr_stored((u32)${b}, ${at}) : 0`);
        return this.assign(i, { av: ANY, rep: 'jv', code: `(LIKELY(${x} != 0) ? porf_unpack(${x}) : ${this.link.call('__Porffor_object_get', [ piece(C.jsval, `porf_unpack(${b})`), this.arg(k) ]).text})`, effect: true });
      }
      case 'rawelem': { const [ o, k ] = i.a.map(x => this.val(x)); return this.assign(i, { av: ANY, rep: 'jv', code: `porf_arr_get(${this.address(o)}, ${this.elemIndex(k)})` }); }
      case 'setrawelem': {
        const [ o, k, v ] = i.a.map(x => this.val(x)), at = this.temp('u32', this.elemIndex(k)), x = this.em.conv(v, 'box');
        this.line(`if (LIKELY(${at} <= 2147483646u)) porf_arr_set(${this.address(o)}, ${at}, porf_unpack(${x})); else ${this.link.call('__Porffor_object_setStrict', [ this.arg(o), this.arg(k), this.arg(v) ]).text};`);
        return;
      }
      case 'rawdyn': {
        const [ l, r ] = i.a.map(x => this.val(x)), op = i.x, n = v => v.rep !== 'box' && v.rep !== 'jv' && v.rep !== 'ref' && v.rep !== 'x' && !(v.av.f & ~(NUM | NZ));
        if (n(l) && n(r)) return this.assign(i, op === '+' ? { av: NUMBER, rep: 'f64', code: `(${this.payload(l)} + ${this.payload(r)})` } : { av: BOOLEAN, rep: 'b', code: `(${this.payload(l)} ${op} ${this.payload(r)})` });
        const [ a, b ] = [ l, r ].map(v => `porf_unpack(${this.em.conv(v, 'box')})`);
        if (op === '+') {
          const big = this.link.bigints() && `${a}.type == ${TYPES.bigint} && ${b}.type == ${TYPES.bigint} ? ${this.link.call('__Porffor_bigint_binop', [ piece(C.i32, '0'), piece(C.jsval, a), piece(C.jsval, b) ]).text} : `;
          return this.assign(i, { av: PRIMITIVE, rep: 'jv', code: `(${big || ''}porf_add(${a}, ${b}))`, effect: true });
        }
        if (op[1] === '=' && op !== '<=' && op !== '>=') return this.assign(i, { av: BOOLEAN, rep: 'b', code: `${op === '!=' ? '!' : ''}porf_loose_eq_raw(${a}, ${b})` });
        const c = `porf_cmp(${a}, ${b})`;
        if (op !== '>=') return this.assign(i, { av: BOOLEAN, rep: 'b', code: op === '<' ? `(${c} == -1)` : op === '>' ? `(${c} == 1)` : `(${c} <= 0)` });
        const t = this.temp('i32', c);
        return this.assign(i, { av: BOOLEAN, rep: 'b', code: `(${t} == 0 || ${t} == 1)` });
      }
      case 'setrawlen': if (i.a[0].t.type === TYPES.array) return this.line(`porf_arr_set_len(${this.address(this.val(i.a[0]))}, ${this.integer(this.val(i.a[1]), 'u32')});`);
        return this.line(`*(i32*)(MEM + ${this.address(this.val(i.a[0]))}) = ${this.integer(this.val(i.a[1]))};`);
    }
  };
  B.intrinsic = function (i) {
    const { path } = i.x, v = i.a.map(x => this.val(x)), m = ACCESS.exec(path);
    const give = (av, rep, code, effect = false) => this.assign(i, { av, rep, code, effect });
    if (m) {
      const [ , what, un, type ] = m, off = i.a[1] ? this.v.vals[i.a[1].id].lo : 0, at = `MEM + ${this.address(v[0])}${off ? ` + ${off}u` : ''}`;
      if (what === 'load') {
        const code = un ? `porf_load_un_${UNALIGNED[type]}(${at})` : `*(${type === 'Jv' ? 'u64' : CTYPES[type]}*)(${at})`;
        if (type === 'Jv') return give(ANY, 'box', code);
        const t = i.t;
        return give(known(t), repOf(t), un ? `(${CTYPES[type]})${code}` : code);
      }
      const x = v[2], value = type === 'Jv' ? this.em.conv(x, 'box') : type[0] === 'F' ? this.payload(x) : this.integer(x, type === 'I64' || type === 'U64' ? CTYPES[type] : 'i32');
      return this.line(un ? `porf_store_un_${UNALIGNED[type]}(${at}, ${value});` : `*(${type === 'Jv' ? 'u64' : CTYPES[type]}*)(${at}) = ${value};`);
    }
    switch (path) {
      case 'IR.ptr': return give(UINT32, 'i64', `(i64)${this.address(v[0])}`);
      case 'IR.f32ToBits': return give(INT32, 'i32', `porf_f32_to_bits(${this.payload(v[0])})`);
      case 'IR.bitsToF32': return give(NUMBER, 'f64', `porf_bits_to_f32(${this.integer(v[0])})`);
      case 'IR.copy': return this.line(`memmove(MEM + ${this.address(v[0])}, MEM + ${this.address(v[1])}, ${this.integer(v[2])});`);
      case 'IR.fill': return this.line(`memset(MEM + ${this.address(v[0])}, ${this.integer(v[1])}, ${this.integer(v[2])});`);
      case 'IR.gcBarrier': return this.line(`porf_gc_barrier(${this.address(v[0])}, ${this.integer(v[1])});`);
      case 'IR.gcBarrierValue': {
        const x = v[2];
        if (x.rep !== 'box') return;
        return this.line(`${x.t?.type > 5 ? '' : `if (porf_gc_type_can_reference(porf_unpack(${x.code}).type)) `}porf_gc_barrier(${this.address(v[0])}, ${this.integer(v[1])});`);
      }
      case 'get': { this.asked(i.x.key, v[0], null); return this.assign(i, { ...this.getNamed(v[0], i.x.key), effect: true }); }
      case 'object.maybeUnderlying': return give(BOOLEAN, 'b', `porf_underlying_maybe(porf_unpack(${this.em.conv(v[0], 'box')}))`);
      case 'isPrototype': { const o = this.temp('u64', this.em.conv(v[0], 'box')); return give(BOOLEAN, 'b', `((${o} >> 43) == (NULL_B >> 43) && (u32)${o} != 0 && (u32)${o} == ${this.link.prototypeAddress(i.x.name).text})`); }
      case 'hasLength': return give(BOOLEAN, 'b', `((porf_unpack(${this.em.conv(v[0], 'box')}).type & ${TYPE_FLAGS.length}) != 0)`);
      case 'throw': return this.line(this.throwText(i.x.kind, i.x.text));
      case 'char': return give(UINT32, 'i64', `(i64)porf_char_str(${this.integer(v[0])})`, true);
      case 'argc': return give(INT32, 'i32', '*(i32*)(MEM + (u32)tallargs.val)');
      case 'type': {
        const x = v[0], t = x.t;
        if (t && !t.text) return give(INT32, 'i32', String(t.type));
        return give(INT32, 'i32', x.rep === 'box' ? `(i32)porf_unpack(${x.code}).type` : x.rep === 'b' ? `${TYPES.boolean}` : x.rep === 'ref' ? `(${x.code} == 1u ? ${TYPES.undefined} : ${TYPES.object})` : x.rep === 'f64' && x.av.f & U ? `(BD(${x.code}) == UNDEF_N ? ${TYPES.undefined} : ${TYPES.number})` : `${x.rep === 'x' ? TYPES.undefined : TYPES.number}`);
      }
      case 'as': {
        if (!this.em.main && i.t) this.link.uses(i.t.type);
        if (i.t) return this.assign(i, this.castTo(v[0], i.t));
        return give(ANY, 'box', `porf_pack(porf_box(${this.payload(v[0])}, ${this.integer(v[1])}))`);
      }
      case 'malloc': return give(UINT32, 'i64', `(i64)porf_alloc(${v[0] ? this.integer(v[0]) : 16384}, ${i.x.type ?? 0}u)`, true);
      case 'printStatic': return this.line(`printf("%.*s", ${i.x.text.length}, "${[ ...i.x.text ].map(c => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')).join('')}");`);
      case 'fastAnd': case 'fastOr': return give(BOOLEAN, 'b', `(${v.map(x => `(${this.truth(x)})`).join(path === 'fastAnd' ? ' & ' : ' | ')})`);
      case 'array.new': return give(OBJECT, 'box', `(${hex(boxBits(TYPES.array))} | (u64)porf_arr_new(0, ${this.integer(v[0])}))`, true);
      case 'array.ensure': return give(UINT32, 'i64', `(i64)porf_arr_grow(${this.address(v[0])}, ${this.integer(v[1])})`, true);
      case 'array.has': return give(BOOLEAN, 'b', `porf_arr_has_own(${this.address(v[0])}, ${this.integer(v[1])})`);
      case 'coroutine.value': case 'coroutine.callee': case 'coroutine.raw': case 'coroutine.awaiting': case 'coroutine.resume': {
        this.link.coroutines = true;
        const jv = /value|callee/.test(path), args = v.map((x, n) => n < 2 ? this.arg(x) : piece(C.i32, this.integer(x)));
        return give(jv ? ANY : INT32, jv ? 'jv' : 'i32', `__Porffor_${path.replace('.', '_')}(${args.map((x, n) => convert(n < 2 ? C.jsval : C.i32, x)).join(', ')})`, true);
      }
      case 'coroutine.setRaw': return this.line(`__Porffor_coroutine_setRaw(${this.integer(v[0])});`);
      case 'array.delete': return this.line(`porf_arr_delete(${this.address(v[0])}, ${this.integer(v[1])});`);
      case 'array.setLength': return this.line(`porf_arr_set_len(${this.address(v[0])}, ${this.integer(v[1], 'u32')});`);
      // func, arguments as an array, this, new.target
      case 'call': {
        const [ f, args, thisv, newt ] = v, jv = x => x ? `porf_unpack(${this.em.conv(x, 'box')})` : 'JV_UNDEFINED';
        let self = jv(thisv);
        if (constOf(thisv.av)?.v === null) self = newt === undefined || newt.rep === 'x' || constOf(newt.av) ? 'JV_UNDEFINED' : jv(this.madeFor(newt));
        return give(ANY, 'jv', `porf_call_dynamic_arr(${jv(f)}, ${self}, ${!newt || constOf(newt.av)?.v === null ? 'JV_UNDEFINED' : jv(newt)}, ${jv(args)})`, true);
      }
    }
    throw new Error('intrinsic ' + path);
  };
};
