// porffor IR: one flat structured tree, high- and low-level ops as siblings.
// pipeline: AST -> IR tree -> C text (render.js), no lowering passes between.
// nodes are arrays: [hdr, a, ...], hdr = IR_TAG | kind | (type << 8) | (fx << 16)
// kind: K.* enum. type: T.* value type (T.none for stmts). fx: FX.* effects
// bitmask, OR-merged from operands. a/b/c/...: per-kind operands (documented at
// each constructor). constructors fold at build time - there is NO post-hoc pass.

import { TYPES } from './types.js';

// value types
export const T = {
  none: 0,
  f64: 1,
  i32: 2,
  u32: 3,
  i64: 4,
  u64: 5,
  jsval: 6, // NaN-boxed u64
  ptr: 7 // u32 arena offset, distinct so GC/render reasoning knows it's a ref
};

// effects bitmask
export const FX = {
  none: 0,
  readMem: 1,
  writeMem: 2,
  call: 4, // may call (anything could happen: alloc, throw, suspend)
  readGlobal: 8,
  writeLocal: 16 // assigns (so exprs can't be reordered past it)
};

// bit 30 tells nodes from plain arrays
export const IR_TAG = 0x40000000;
export const irHdr = (kind, type, fx) => 0x40000000 | kind | (type << 8) | (fx << 16);
export const nKind = n => n[0] & 255;
export const nType = n => (n[0] >> 8) & 255;
export const nFx = n => (n[0] >> 16) & 63;
export const isIrNode = n => Array.isArray(n) && typeof n[0] === 'number' && (n[0] & 0x40000000) !== 0;

const fxOf = n => typeof n === 'object' && n !== null ? (n[0] >> 16) & 63 : 0;

// operand slot indices
export const N_A = 1, N_B = 2, N_C = 3, N_D = 4, N_E = 5;

// op kinds: keep grouped + stable, renderer dispatch arrays index by these
let k = 0;
export const K = {
  // constants
  Const: k++,    // a: literal (number/bigint as string when i64)
  JvConst: k++,  // a: typeId, b: payload (u32) - folded to a u64 at render
  DataRef: k++,  // a: data segment id

  // variables
  Local: k++,    // a: name (string)
  Global: k++,   // a: name
  Assign: k++,   // a: Local/Global node, b: value expr

  // arithmetic / compare / bits - op strings are C operators
  Bin: k++,      // a: op string, b: left, c: right  (type = operand type; cmp result i32)
  Un: k++,       // a: op string, b: value
  Select: k++,   // a: cond, b: then, c: else
  Convert: k++,  // type = to; a: from type, b: value, c: signed|rangeKnown flags

  // jsval
  Box: k++,      // a: value expr, b: type expr (Const i32 typeId when static)
  JvType: k++,   // a: jsval
  JvNum: k++,    // a: jsval
  JvPtr: k++,    // a: jsval
  JvBits: k++,   // a: jsval -> u64
  JvIsNum: k++,  // a: jsval -> i32
  Eq: k++,       // a: strict bool, b, c: jsvals -> i32 (JS == / ===)
  Add: k++,      // a, b: jsvals -> jsval (JS +: string concat or numeric)
  Cmp: k++,      // a, b: jsvals -> i32 (relational: -1/0/1, 2=unordered)
  JvTruthy: k++, // a: jsval -> i32

  // memory (ptr = u32 arena offset; renders *(T*)(MEM + p + off))
  Load: k++,     // type = result; a: ctype string, b: ptr expr, c: constOff, d?: unaligned
  Store: k++,    // a: ctype string, b: ptr expr, c: constOff, d: value, e?: unaligned
  MemCopy: k++,  // a: dst, b: src, c: bytes expr, d: mayOverlap
  MemFill: k++,  // a: dst, b: byte expr, c: bytes expr

  // control flow (stmts)
  If: k++,       // a: cond, b: stmts[], c?: stmts[]|null
  Loop: k++,     // a: cond expr|null, b: update expr|null, c: stmts[], d?: label|null
  Break: k++,    // a: label|null
  Continue: k++, // a: label|null
  Block: k++,    // a: stmts[], b?: label|null
  TypeSwitch: k++, // a: subject (jsval expr | i32 type expr), b: cases [[typeIds[], stmts[]]...], c?: default stmts[]|null
  Return: k++,   // a: value expr|null

  // calls
  Call: k++,     // type = return type; a: func ref (index|name), b: args[], c?: rawArgv (coro)
  CallDynamic: k++, // a: fn jsval, b: this jsval, c: args[], d?: newTarget, e?: spreadArr

  // exceptions
  Try: k++,      // a: stmts[], b: catch param name, c: catch stmts[]
  Throw: k++,    // a: jsval
  ThrowNew: k++, // a: error type id, b: msg id (static data)

  // coroutines
  Await: k++,    // a: jsval -> jsval
  Yield: k++,    // a: jsval -> jsval, b: 1 = yield* (throw/return arrive as values)

  // alloc / gc
  Alloc: k++,    // a: bytes expr, b: typeId
  GcBarrier: k++,// a: ptr expr, b: type expr, c: 1 if the container was allocated with its type (card only)

  // JS structure
  ArrGet: k++,   // a: arr ptr, b: index (u32) -> jsval
  ArrSet: k++,   // a: arr ptr, b: index, c: jsval
  ArrLenSet: k++,// a: arr ptr, b: i32
  LenGet: k++,   // a: ptr -> i32
  LenSet: k++,   // a: ptr, b: i32

  // escape hatches
  RawC: k++,     // a: template strings, b: interpolations
  JvFalsy: k++,  // a: jsval -> i32
  JvNullish: k++,// a: jsval -> i32
  FuncIdx: k++,  // a: func ref -> u32 link index
  FuncRec: k++,  // a: func ref -> ptr to its static record
  StrJoin: k++,  // a: jsvals[] -> one string of them all
  ArrInit: k++   // a: arr ptr (inline young), b: index (u32), c: jsval (no grow/barrier)
};

export const KNames = [];
for (const name in K) KNames[K[name]] = name;

// interned singletons (do not mutate nodes, ever)
const constCache = new Map(); // small int key -> node
const jvConstCache = new Map(); // (typeId << 1) | payload (0 or 1) -> node
let localCaches = Array.from({ length: 8 }, () => new Map());
let globalCaches = Array.from({ length: 8 }, () => new Map());
let dataRefCache = [];

export const resetIrCaches = () => {
  for (let i = 0; i < 8; i++) {
    localCaches[i].clear();
    globalCaches[i].clear();
  }
  dataRefCache.length = 0;
};

export const Const = (type, lit) => {
  const key = type * 1000000007 + (typeof lit === 'number' && Number.isInteger(lit) && Math.abs(lit) < 1000000 && !Object.is(lit, -0) ? lit : NaN);
  if (key === key) { // small int fast path
    let node = constCache.get(key);
    if (node === undefined) {
      node = [irHdr(K.Const, type, FX.none), lit];
      constCache.set(key, node);
    }
    return node;
  }
  return [irHdr(K.Const, type, FX.none), lit];
};

export const JvConst = (typeId, payload) => {
  if (payload === 0 || payload === 1) {
    const key = (typeId << 1) | payload;
    let node = jvConstCache.get(key);
    if (node === undefined) {
      node = [irHdr(K.JvConst, T.jsval, FX.none), typeId, payload];
      jvConstCache.set(key, node);
    }
    return node;
  }
  return [irHdr(K.JvConst, T.jsval, FX.none), typeId, payload];
};

export const DataRef = segId => {
  let node = dataRefCache[segId];
  if (node === undefined) dataRefCache[segId] = node = [irHdr(K.DataRef, T.ptr, FX.none), segId];
  return node;
};

export const Local = (name, type) => {
  const map = localCaches[type];
  let node = map.get(name);
  if (node === undefined) {
    node = [irHdr(K.Local, type, FX.none), name];
    map.set(name, node);
  }
  return node;
};

export const Global = (name, type) => {
  const map = globalCaches[type];
  let node = map.get(name);
  if (node === undefined) {
    node = [irHdr(K.Global, type, FX.readGlobal), name];
    map.set(name, node);
  }
  return node;
};

export const Assign = (target, value) =>
  [irHdr(K.Assign, T.none, FX.writeLocal | fxOf(target) | fxOf(value) | (nKind(target) === K.Global ? FX.readGlobal : 0)), target, value];

const CMP_OPS = new Set(['==', '!=', '<', '<=', '>', '>=']);

const isConst = n => (n[0] & 255) === K.Const;

// constant folding for int/float binary ops. i64 consts are bigint.
const foldBin = (op, type, a, b) => {
  if (!isConst(a) || !isConst(b)) return null;
  const x = a[N_A], y = b[N_A];
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  if (type === T.i64 || type === T.u64) return null; // no i64 folding

  let v;
  switch (op) {
    case '+': v = x + y; break;
    case '-': v = x - y; break;
    case '*': v = type === T.f64 ? x * y : Math.imul(x, y); break;
    case '==': return Const(T.i32, x === y ? 1 : 0);
    case '!=': return Const(T.i32, x !== y ? 1 : 0);
    case '<': return Const(T.i32, x < y ? 1 : 0);
    case '<=': return Const(T.i32, x <= y ? 1 : 0);
    case '>': return Const(T.i32, x > y ? 1 : 0);
    case '>=': return Const(T.i32, x >= y ? 1 : 0);
    case '&': v = x & y; break;
    case '|': v = x | y; break;
    case '^': v = x ^ y; break;
    case '<<': v = type === T.u32 ? (x << (y & 31)) >>> 0 : x << (y & 31); break;
    case '>>': v = type === T.u32 ? x >>> (y & 31) : x >> (y & 31); break;
    case '/': if (y === 0) return null; v = type === T.f64 ? x / y : (type === T.u32 ? Math.floor((x >>> 0) / (y >>> 0)) : Math.trunc(x / y)); break;
    case '%': if (y === 0) return null; v = type === T.f64 ? x % y : (type === T.u32 ? (x >>> 0) % (y >>> 0) : x % y); break;
    default: return null;
  }
  if (type !== T.f64) {
    v = type === T.u32 ? v >>> 0 : v | 0;
  }
  return Const(type, v);
};

export const Bin = (op, type, a, b) => {
  const folded = foldBin(op, type, a, b);
  if (folded) return folded;
  const resType = CMP_OPS.has(op) ? T.i32 : type;
  return [irHdr(K.Bin, resType, fxOf(a) | fxOf(b)), op, a, b];
};

export const Un = (op, type, a) => {
  if (isConst(a) && typeof a[N_A] === 'number') {
    const x = a[N_A];
    switch (op) {
      case 'neg': return Const(type, -x);
      case '!': return Const(T.i32, x === 0 ? 1 : 0);
      case '~': return Const(type, ~x);
      case 'abs': return Const(type, Math.abs(x));
      case 'floor': return Const(type, Math.floor(x));
      case 'ceil': return Const(type, Math.ceil(x));
      case 'trunc': return Const(type, Math.trunc(x));
      case 'round': return Const(type, Math.round(x));
      case 'sqrt': return Const(type, Math.sqrt(x));
      case 'touint32': return Const(type, x >>> 0);
    }
  }
  return [irHdr(K.Un, op === '!' ? T.i32 : type, fxOf(a)), op, a];
};

export const Select = (cond, a, b) => {
  if (isConst(cond) && typeof cond[N_A] === 'number') return cond[N_A] !== 0 ? a : b;
  return [irHdr(K.Select, nType(a), fxOf(cond) | fxOf(a) | fxOf(b)), cond, a, b];
};

// drop no-op converts, collapse same-width int chains, fold consts.
// flags: bit 0 = signed, bit 1 = range-known (plain C cast ok), bit 2 = checked (converted back and compared)
export const CONVERT_SIGNED = 1, CONVERT_RANGE_KNOWN = 2, CONVERT_CHECKED = 4;
const intTypes = new Set([T.i32, T.u32, T.i64, T.u64, T.ptr]);

export const Convert = (to, value, flags = CONVERT_SIGNED) => {
  const from = nType(value);
  if (from === to) return value;

  // const folding
  if (isConst(value) && typeof value[N_A] === 'number') {
    const x = value[N_A];
    if (to === T.f64) return Const(T.f64, flags & CONVERT_SIGNED ? x : x >>> 0);
    if (to === T.i32) return Const(T.i32, Math.trunc(x) | 0);
    if (to === T.u32 || to === T.ptr) return Const(to, Math.trunc(x) >>> 0);
  }

  // int<->int same width: retype without a node
  if (intTypes.has(from) && intTypes.has(to)) {
    if (nKind(value) === K.Convert) {
      // collapse Convert(int, Convert(int, x)) where inner from is also int
      const inner = value[N_B];
      if (intTypes.has(nType(inner))) return Convert(to, inner, flags);
    }
  }

  // int -> f64 -> same int is exact
  if ((to === T.i32 || to === T.u32) && nKind(value) === K.Convert && nType(value[N_B]) === to) return value[N_B];

  // f64 -> int -> f64 collapse (when the int conversion was range-known)
  if (to === T.f64 && nKind(value) === K.Convert && nType(value[N_B]) === T.f64 && (value[N_C] & CONVERT_RANGE_KNOWN)) {
    return value[N_B];
  }

  return [irHdr(K.Convert, to, fxOf(value)), from, value, flags];
};

// jsval ops
export const Box = (value, typeExpr) => {
  // const payload of const type folds: f64 number -> raw number jsval, int payload -> JvConst,
  // non-number f64 payload (bigint: may exceed JvConst's u32) stays a runtime Box
  if (isConst(value) && isConst(typeExpr)) {
    if (nType(value) === T.f64) {
      if (typeExpr[N_A] === TYPES.number) return Const(T.jsval, value[N_A]);
    } else return JvConst(typeExpr[N_A], value[N_A]);
  }
  return [irHdr(K.Box, T.jsval, fxOf(value) | fxOf(typeExpr)), value, typeExpr];
};
export const JvType = jv => {
  const k = nKind(jv);
  if (k === K.JvConst) return Const(T.i32, jv[N_A]);
  if (k === K.Const && nType(jv) === T.jsval) return Const(T.i32, TYPES.number);
  if (k === K.Box && isConst(jv[N_B])) return jv[N_B];
  return [irHdr(K.JvType, T.i32, fxOf(jv)), jv];
};
export const JvNum = jv => {
  const k = nKind(jv);
  if (k === K.Const && nType(jv) === T.jsval) return Const(T.f64, jv[N_A]);
  if (k === K.Box && nType(jv[N_A]) === T.f64) return jv[N_A];
  return [irHdr(K.JvNum, T.f64, fxOf(jv)), jv];
};
export const JvPtr = jv => {
  const k = nKind(jv);
  if (k === K.Box && nType(jv[N_A]) === T.ptr) return jv[N_A];
  if (k === K.JvConst) return Const(T.ptr, jv[N_B]);
  return [irHdr(K.JvPtr, T.ptr, fxOf(jv)), jv];
};
export const JvBits = jv => [irHdr(K.JvBits, T.u64, fxOf(jv)), jv];
export const JvIsNum = jv => {
  const k = nKind(jv);
  if (k === K.Const && nType(jv) === T.jsval) return Const(T.i32, 1);
  if (k === K.JvConst) return Const(T.i32, 0);
  return [irHdr(K.JvIsNum, T.i32, fxOf(jv)), jv];
};
// JS equality: strict (===) is pure; loose (==) may run ToPrimitive (valueOf/toString)
export const Eq = (strict, a, b) => [irHdr(K.Eq, T.i32, fxOf(a) | fxOf(b) | (strict ? 0 : FX.call)), strict, a, b];
// JS coercing binary operators (may run valueOf/toString)
export const Add = (a, b) => [irHdr(K.Add, T.jsval, fxOf(a) | fxOf(b) | FX.call), a, b];
// rel: a relational op, giving its result, else -1/0/1, 2 unordered, 3 needs coercion
export const Cmp = (a, b, rel = 0) => [irHdr(K.Cmp, T.i32, fxOf(a) | fxOf(b) | FX.call), a, b, rel];
const foldedJvTruthy = jv => {
  const k = nKind(jv);
  if (k === K.Box && isConst(jv[N_B]) && jv[N_B][N_A] === TYPES.boolean) return jv[N_A];
  if (k === K.JvConst) {
    if (jv[N_A] === TYPES.boolean) return Const(T.i32, jv[N_B] !== 0 ? 1 : 0);
    if (jv[N_A] === TYPES.undefined) return Const(T.i32, 0);
    if (jv[N_A] === TYPES.object) return Const(T.i32, jv[N_B] !== 0 ? 1 : 0);
  }
  return null;
};
export const JvTruthy = jv =>
  foldedJvTruthy(jv) ?? [irHdr(K.JvTruthy, T.i32, fxOf(jv)), jv];
export const JvFalsy = jv => {
  const truthy = foldedJvTruthy(jv);
  if (truthy) return Un('!', T.i32, truthy);
  return [irHdr(K.JvFalsy, T.i32, fxOf(jv)), jv];
};
export const JvNullish = jv => {
  const k = nKind(jv);
  if (k === K.JvConst) return Const(T.i32, jv[N_A] === TYPES.undefined || (jv[N_A] === TYPES.object && jv[N_B] === 0) ? 1 : 0);
  if (k === K.Box && isConst(jv[N_B]) && jv[N_B][N_A] !== TYPES.object) return Const(T.i32, jv[N_B][N_A] === TYPES.undefined ? 1 : 0);
  return [irHdr(K.JvNullish, T.i32, fxOf(jv)), jv];
};

// memory
const ctypeResult = ctype =>
  ctype === 'f64' ? T.f64 :
  ctype === 'f32' ? T.f64 : // f32 widened on load
  ctype === 'u64' || ctype === 'i64' ? T.i64 :
  ctype === 'jsval' ? T.jsval :
  T.i32;

export const Load = (ctype, ptr, off = 0, unaligned = false) => unaligned
  ? [irHdr(K.Load, ctypeResult(ctype), fxOf(ptr) | FX.readMem), ctype, ptr, off, 1]
  : [irHdr(K.Load, ctypeResult(ctype), fxOf(ptr) | FX.readMem), ctype, ptr, off];
export const Store = (ctype, ptr, off, value, unaligned = false) => unaligned
  ? [irHdr(K.Store, T.none, fxOf(ptr) | fxOf(value) | FX.writeMem), ctype, ptr, off, value, 1]
  : [irHdr(K.Store, T.none, fxOf(ptr) | fxOf(value) | FX.writeMem), ctype, ptr, off, value];
export const MemCopy = (dst, src, bytes, mayOverlap = true) =>
  [irHdr(K.MemCopy, T.none, fxOf(dst) | fxOf(src) | fxOf(bytes) | FX.readMem | FX.writeMem), dst, src, bytes, mayOverlap];
export const MemFill = (dst, byte, bytes) =>
  [irHdr(K.MemFill, T.none, fxOf(dst) | fxOf(byte) | fxOf(bytes) | FX.writeMem), dst, byte, bytes];

// control flow
const BREAK_NULL = [irHdr(K.Break, T.none, FX.none), null];
const CONTINUE_NULL = [irHdr(K.Continue, T.none, FX.none), null];

export const If = (cond, then, els = null) => {
  if (isConst(cond) && typeof cond[N_A] === 'number') {
    const taken = cond[N_A] !== 0 ? then : els;
    return taken == null || taken.length === 0 ? null : BlockStmt(taken);
  }
  return els != null ? [irHdr(K.If, T.none, fxOf(cond)), cond, then, els] : [irHdr(K.If, T.none, fxOf(cond)), cond, then];
};
export const Loop = (cond, update, stmts, label = null) => label != null
  ? [irHdr(K.Loop, T.none, FX.none), cond, update, stmts, label]
  : [irHdr(K.Loop, T.none, FX.none), cond, update, stmts];
export const Break = (label = null) => label === null ? BREAK_NULL : [irHdr(K.Break, T.none, FX.none), label];
export const Continue = (label = null) => label === null ? CONTINUE_NULL : [irHdr(K.Continue, T.none, FX.none), label];
export const BlockStmt = (stmts, label = null) => label != null
  ? [irHdr(K.Block, T.none, FX.none), stmts, label]
  : [irHdr(K.Block, T.none, FX.none), stmts];
export const TypeSwitch = (subject, cases, def = null) => def != null
  ? [irHdr(K.TypeSwitch, T.none, fxOf(subject)), subject, cases, def]
  : [irHdr(K.TypeSwitch, T.none, fxOf(subject)), subject, cases];
export const Return = (value = null) => [irHdr(K.Return, T.none, value ? fxOf(value) : 0), value];

// calls
export const Call = (func, args, retType = T.jsval) => {
  let fx = FX.call;
  for (let i = 0; i < args.length; i++) fx |= fxOf(args[i]);
  return [irHdr(K.Call, retType, fx), func, args];
};
// newTarget: expr|null (plain call). spreadArr: array jv expr|null (argv from its entries instead of args)
export const CallDynamic = (fn, thisArg, args, newTarget = null, spreadArr = null) => {
  let fx = FX.call | fxOf(fn) | fxOf(thisArg) | fxOf(newTarget) | fxOf(spreadArr);
  for (let i = 0; i < args.length; i++) fx |= fxOf(args[i]);
  if (spreadArr != null) return [irHdr(K.CallDynamic, T.jsval, fx), fn, thisArg, args, newTarget, spreadArr];
  if (newTarget != null) return [irHdr(K.CallDynamic, T.jsval, fx), fn, thisArg, args, newTarget];
  return [irHdr(K.CallDynamic, T.jsval, fx), fn, thisArg, args];
};

// exceptions
export const Try = (stmts, catchParam, catchStmts) => [irHdr(K.Try, T.none, FX.call), stmts, catchParam, catchStmts];
export const Throw = jv => [irHdr(K.Throw, T.none, FX.call | fxOf(jv)), jv];
export const ThrowNew = (errTypeId, msgId) => [irHdr(K.ThrowNew, T.none, FX.call), errTypeId, msgId];

// coroutines
export const Await = jv => [irHdr(K.Await, T.jsval, FX.call | fxOf(jv)), jv];
export const Yield = (jv, delegate = 0) => [irHdr(K.Yield, T.jsval, FX.call | fxOf(jv)), jv, delegate];

// alloc / gc
export const Alloc = (bytes, typeId) =>
  [irHdr(K.Alloc, T.ptr, FX.call | fxOf(bytes)), bytes, typeId];
export const GcBarrier = (ptr, typeExpr, cardOnly = 0) =>
  [irHdr(K.GcBarrier, T.none, fxOf(ptr) | fxOf(typeExpr) | FX.writeMem), ptr, typeExpr, cardOnly];

// JS structure
export const ArrGet = (arr, idx) => [irHdr(K.ArrGet, T.jsval, fxOf(arr) | fxOf(idx) | FX.readMem), arr, idx];
export const StrJoin = parts => {
  let fx = FX.call;
  for (let i = 0; i < parts.length; i++) fx |= fxOf(parts[i]);
  return [irHdr(K.StrJoin, T.jsval, fx), parts];
};
export const ArrSet = (arr, idx, value, grows = 1) => grows
  ? [irHdr(K.ArrSet, T.none, fxOf(arr) | fxOf(idx) | fxOf(value) | FX.writeMem | FX.call), arr, idx, value]
  : [irHdr(K.ArrInit, T.none, fxOf(arr) | fxOf(idx) | fxOf(value) | FX.writeMem), arr, idx, value];
export const ArrLenSet = (arr, len) => [irHdr(K.ArrLenSet, T.none, fxOf(arr) | fxOf(len) | FX.writeMem), arr, len];
export const LenGet = ptr => [irHdr(K.LenGet, T.i32, fxOf(ptr) | FX.readMem), ptr];
export const LenSet = (ptr, len) => [irHdr(K.LenSet, T.none, fxOf(ptr) | fxOf(len) | FX.writeMem), ptr, len];

// escape hatches
export const RawC = (strings, ...values) => [irHdr(K.RawC, T.none, FX.call), strings, values];
export const FuncIdx = func => [irHdr(K.FuncIdx, T.u32, FX.none), func];
export const FuncRec = func => [irHdr(K.FuncRec, T.ptr, FX.none), func];

export const FN_ASYNC = 1, FN_GENERATOR = 2, FN_ASYNC_GENERATOR = 4;
