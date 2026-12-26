import {
  K, T, FX, nKind, nType, nFx, isIrNode, N_A, N_B, N_C, N_D, resetIrCaches,
  Const, JvConst, DataRef, Local, Global, Assign,
  Bin, Un, Select, Convert, CONVERT_SIGNED, StrJoin, CONVERT_RANGE_KNOWN, CONVERT_CHECKED,
  Box, JvType, JvNum, JvPtr, JvBits, JvIsNum, Eq, Add, Cmp, JvTruthy, JvFalsy, JvNullish,
  Load, Store, MemCopy, MemFill,
  If, Loop, Break, Continue, BlockStmt, TypeSwitch, Return,
  Call, CallDynamic, Try, Throw, ThrowNew, Await, Yield,
  Alloc, GcBarrier, ArrGet, ArrSet, ArrLenSet, LenGet, LenSet, RawC, FuncIdx, FuncRec
} from './ir.js';
import { BuiltinFuncs, BuiltinVars, fullPrototypes } from './builtins.js';
import { TYPES, TYPE_FLAGS, TYPE_NAMES, TYPED_ARRAY_TYPES, ITERATOR_TYPES } from './types.js';
import semantic, { knownValue, unknownValue, settleStorage } from './semantic.js';
import parse from './parse.js';
import { patternNames } from './modules.js';
import temporalPolyfillSource from './intl/temporal.js';
import intlPolyfillSource from './intl/intl.js';
import tzSource from './intl/tz.js';
import desugarUsing, { desugarTopLevelUsing } from './using.js';
import { sawUsing } from './parser/index.js';
import './prefs.js';

// jsval constants
const valNum = x => Const(T.jsval, x);
const VAL_UNDEFINED = JvConst(TYPES.undefined, 0);
const VAL_NULL = JvConst(TYPES.object, 0);
const VAL_TRUE = JvConst(TYPES.boolean, 1);
const VAL_FALSE = JvConst(TYPES.boolean, 0);
const valUndefined = () => VAL_UNDEFINED;
const valNull = () => VAL_NULL;
const valBool = b => b ? VAL_TRUE : VAL_FALSE;
const valOf = (payloadExpr, typeExpr) => Box(payloadExpr, typeof typeExpr === 'number' ? Const(T.i32, typeExpr) : typeExpr);
const valNumber = x => nType(x) === T.jsval ? x : Box(x, Const(T.i32, TYPES.number));
const numValue = x => {
  const t = nType(x);
  return t === T.f64 ? x
    : t === T.i32 ? Convert(T.f64, x, CONVERT_SIGNED)
    : t === T.u32 || t === T.ptr ? Convert(T.f64, x)
    : JvNum(x);
};
const isRawNum = x => { const t = nType(x); return t === T.f64 || t === T.i32 || t === T.u32 || t === T.ptr; };
const intLiteralValue = x => {
  const k = nKind(x);
  if (k === K.Const && (nType(x) === T.jsval || nType(x) === T.f64) && Number.isInteger(x[N_A])) return x[N_A];
  if (k === K.Box && x[N_B] && nKind(x[N_B]) === K.Const && x[N_B][N_A] === TYPES.number) return intLiteralValue(x[N_A]);
};
const isIntLiteral = x => intLiteralValue(x) !== undefined;
const isRawInt = x => { const t = nType(x); return t === T.i32 || t === T.u32 || t === T.i64 || t === T.u64 || t === T.ptr; };
// a literal fits a raw int type if representable at that width by EITHER signedness:
// wrapping +/-/* are bit-identical for i32/u32, so e.g. 3266489917 (> INT32_MAX) must stay
// raw i32 (Math.imul / >>> semantics), only genuinely-out-of-width values fall back to f64
const intLiteralFits = (type, value) =>
  type === T.i32 || type === T.u32 || type === T.ptr ? value >= -2147483648 && value <= 4294967295
  : type === T.i64 || type === T.u64 ? value >= -9007199254740991 && value <= 9007199254740991
  : false;
const rawIntType = (left, right) => {
  if (!isRawInt(left) && !isRawInt(right)) return null;
  if (!isRawInt(left) && !isIntLiteral(left)) return null;
  if (!isRawInt(right) && !isIntLiteral(right)) return null;
  const lt = nType(left), rt = nType(right);
  const type =
    lt === T.i64 || rt === T.i64 ? T.i64
    : lt === T.u64 || rt === T.u64 ? T.u64
    : lt === T.ptr || rt === T.ptr ? T.u32
    : lt === T.u32 || rt === T.u32 ? T.u32
    : T.i32;
  const leftLiteral = intLiteralValue(left);
  const rightLiteral = intLiteralValue(right);
  if (leftLiteral !== undefined && !intLiteralFits(type, leftLiteral)) return null;
  if (rightLiteral !== undefined && !intLiteralFits(type, rightLiteral)) return null;
  return type;
};
const rawIntValue = (type, v) => nType(v) === type ? v
  : isIntLiteral(v) ? Const(type, intLiteralValue(v))
  : Convert(type, v, type === T.i32 || type === T.i64 ? CONVERT_SIGNED : 0);
const rawAddType = (left, right) => {
  const rawInt = rawIntType(left, right);
  if (rawInt != null) return nType(left) === T.ptr ? T.ptr : rawInt;
  if (!isRawNum(left) || !isRawNum(right)) return null;
  const lt = nType(left), rt = nType(right);
  if (lt === T.f64 || rt === T.f64) return T.f64;
  if (lt === T.ptr || lt === T.u32) return lt;
  if (rt === T.ptr || rt === T.u32) return rt;
  return T.i32;
};
const coerceValue = (v, type) => {
  const vt = nType(v);
  return type === T.jsval ? (vt === T.jsval ? v : valNumber(v))
    : vt === type ? v
    : type === T.ptr ? (isRawInt(v) ? Convert(T.ptr, v, 0) : JvPtr(v))
    : type === T.f64 ? numValue(v)
    : (type === T.i32 || type === T.u32) && isRawInt(v) ? Convert(type, v, type === T.i32 ? CONVERT_SIGNED : 0)
    : Convert(type, numValue(v), type === T.i32 ? CONVERT_SIGNED : 0);
};
const coerceReturnValue = (scope, v) => {
  if (scope.retType !== T.jsval) return coerceValue(v, scope.retType);
  if (nType(v) === T.jsval) {
    if (scope.returnType > 5) return Box(JvPtr(v), Const(T.i32, scope.returnType));
    return v;
  }
  if (scope.returnType != null && scope.returnType !== TYPES.number) return Box(v, Const(T.i32, scope.returnType));
  return valNumber(v);
};

const initBuilder = scope => {
  scope.body = [];
  scope.blockStack = [ scope.body ];
  scope.locals ??= Object.create(null);
  scope.tmpPool = Object.create(null);
  scope.tmpBusy = [];
  scope.tmpPinnedFloor = 0;
  scope.tmpCount = Object.create(null);
  scope.labelId ??= 0;
};

const curBlock = scope => scope.blockStack[scope.blockStack.length - 1];
const stmt = (scope, node) => { if (node != null) curBlock(scope).push(node); };

// whether IR (a node or list) can reach a collection: calls, allocations and type switches with deferred cases
const mayCollect = node => {
  if (!Array.isArray(node)) return false;
  if (isIrNode(node)) {
    if ((nFx(node) & FX.call) !== 0 || nKind(node) === K.TypeSwitch) return true;
    for (let i = 1; i < node.length; i++) if (mayCollect(node[i])) return true;
    return false;
  }
  for (let i = 0; i < node.length; i++) if (mayCollect(node[i])) return true;
  return false;
};
const CLASS_FIELD_INIT_MARKER = Symbol('class field init');

// evaluate for effects, discard value
const exprStmt = (scope, node) => {
  if (node == null) return;
  if (!isIrNode(node) && Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) exprStmt(scope, node[i]);
    return;
  }
  if (nType(node) === T.none) { stmt(scope, node); return; }
  if ((nFx(node) & (FX.call | FX.writeMem | FX.writeLocal)) !== 0) stmt(scope, node);
};

const collect = (scope, fn) => {
  const list = [];
  const m = mark(scope);
  scope.blockStack.push(list);
  try { fn(); } finally { scope.blockStack.pop(); }
  release(scope, m);
  return list;
};

// scratch temp from the per-type pool, minted on first use
const tmp = (scope, type = T.jsval, init = null) => {
  const pool = scope.tmpPool[type] ??= [];
  let slot;
  // drop slots pinned while pooled
  do slot = pool.pop(); while (slot?.pinned);
  if (!slot) {
    const name = `#${type}${scope.tmpCount[type] = (scope.tmpCount[type] ?? 0) + 1}`;
    slot = scope.locals[name] = { type, temp: true, node: Local(name, type), pinned: false, deferred: false };
  }
  scope.tmpBusy.push(slot);
  if (init != null) stmt(scope, Assign(slot.node, init));
  return slot.node;
};

// release() returns temps taken since mark, only release where provably dead (reuse-while-live miscompiles)
const mark = scope => scope.tmpBusy.length;
const release = (scope, m) => {
  const busy = scope.tmpBusy;
  while (busy.length > m) {
    const slot = busy.pop();
    slot.pinned = false;
    scope.tmpPool[slot.type].push(slot);
  }
  if (m < scope.tmpPinnedFloor) scope.tmpPinnedFloor = m;
};

// named local that survives the whole function, never pooled
const local = (scope, name, type = T.jsval) => {
  const l = scope.locals[name];
  if (l) return Local(name, l.type);
  scope.locals[name] = { type };
  return Local(name, type);
};

// make expr safe to reference twice: consts/locals as-is, the rest into a temp
const reuse = (scope, expr) => {
  const k = nKind(expr);
  if (k === K.Const || k === K.Local || k === K.JvConst || k === K.Global || k === K.DataRef) return expr;
  if (k === K.Box &&
      (nKind(expr[N_A]) === K.Const || nKind(expr[N_A]) === K.DataRef) &&
      nKind(expr[N_B]) === K.Const) return expr;
  return tmp(scope, nType(expr), expr);
};

// reuse but always a named node (Local/Global): callers mint an AST Identifier from N_A
const reuseNamed = (scope, expr) => {
  const k = nKind(expr);
  if (k === K.Local || k === K.Global) return expr;
  return tmp(scope, nType(expr), expr);
};

const assign = (scope, target, value) => stmt(scope, Assign(target, value));

const emitIf = (scope, cond, thenFn, elseFn = null) => {
  inferBranchStart(scope);
  const then = collect(scope, thenFn);
  if (elseFn) inferBranchElse(scope);
  const els = elseFn ? collect(scope, elseFn) : null;
  inferBranchEnd(scope);
  stmt(scope, If(cond, then, els));
};

// a BigInt dispatch: precompiled builtins only keep it for programs that use BigInts
const emitBigIntIf = (scope, cond, bigFn, otherFn) => {
  if (!globalThis.precompile) return emitIf(scope, cond, bigFn, otherFn);
  const dispatch = collect(scope, () => emitIf(scope, cond, bigFn, otherFn));
  stmt(scope, { __porfComptimeFlag: [ 'hasType', TYPES.bigint, dispatch, collect(scope, otherFn) ] });
};

const fresh = scope => `L${scope.labelId++}`;
const identNode = name => typeof name === 'string' ? { type: 'Identifier', name } : name;
const memberNode = (object, property, computed = false, extra = null) => extra
  ? { type: 'MemberExpression', object, property, computed, ...extra }
  : { type: 'MemberExpression', object, property, computed };

// references through with statements check their objects first
const withReference = (scope, decl) => {
  const key = decl.type === 'Identifier' ? null : decl.type === 'AssignmentExpression' ? 'left' :
    decl.type === 'UpdateExpression' || decl.type === 'UnaryExpression' ? 'argument' : decl.type === 'CallExpression' ? 'callee' : null;
  const ident = key ? decl[key] : decl;
  if (ident.type !== 'Identifier' || !ident._withs) return null;

  const { _withs, ...plain } = ident;
  // with objects see the source name
  const name = ident.name.split('#')[0];
  // the innermost object having the name, resolved once
  let found = identNode('undefined');
  for (let i = _withs.length - 1; i >= 0; i--) found = {
    type: 'ConditionalExpression',
    test: { type: 'CallExpression', callee: identNode('__Porffor_with_has'), arguments: [ _withs[i], { type: 'Literal', value: name } ] },
    consequent: _withs[i],
    alternate: found
  };
  const obj = identNode(reuseNamed(scope, generate(scope, found))[N_A]);
  const test = { type: 'BinaryExpression', operator: '!==', left: obj, right: identNode('undefined') };
  const pick = (a, b) => ({ type: 'ConditionalExpression', test, consequent: a, alternate: b });
  const member = memberNode(obj, identNode(name));

  // a direct eval stays a plain call so its source can still be compiled
  if (decl.type === 'CallExpression' && name !== 'eval') return generate(scope, { ...decl, callee: pick(member, plain), _thisArg: obj });
  if (decl.type === 'AssignmentExpression' && decl.operator === '=') {
    const right = identNode(reuseNamed(scope, generate(scope, decl.right))[N_A]);
    return generate(scope, pick({ ...decl, left: member, right }, { ...decl, left: plain, right }));
  }
  return generate(scope, key ? pick({ ...decl, [key]: member }, { ...decl, [key]: plain }) : pick(member, plain));
};

const genStmt = (scope, node) => {
  const m = mark(scope);
  exprStmt(scope, generate(scope, node));
  release(scope, m);
};

// static data lives in its user's unit so each unit's text is self-contained
const unitOf = scope => scope.internal ? 'builtins' : scope.unit ?? 'main';
// render assigns the offsets
const dataSeg = (unit, key, bytes) => {
  if (!modular) unit = 'main';
  if (key != null) {
    // a builtin's copy of a string too, so keys match by pointer
    const cached = dataCache.get(unit + '\0' + key) ?? (key.startsWith('#str:') ? dataCache.get('builtins\0' + key) : undefined);
    if (cached !== undefined) return cached;
  }
  const id = data.push(typeof bytes === 'function' ? bytes() : bytes) - 1;
  dataUnits[id] = unit;
  if (key != null) {
    dataCache.set(unit + '\0' + key, id);
    dataKeys[id] = key;
  }
  return id;
};
const dataRef = (unit, key, bytes) => DataRef(dataSeg(unit, key, bytes));
const zeroSeg = length => globalThis.precompile ? new Array(length).fill(0) : { zero: true, length };
// length then characters, two bytes each if wide
const stringRef = (scope, key, str, wide = false) => dataRef(unitOf(scope), key, () => {
  const len = str.length, size = 4 + (wide ? len * 2 : len);
  const bytes = globalThis.precompile ? new Array(size) : new Uint8Array(size);
  for (let i = 0; i < 4; i++) bytes[i] = (len >>> (i * 8)) & 0xff;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (wide) {
      bytes[4 + i * 2] = c & 0xff;
      bytes[5 + i * 2] = c >>> 8;
    } else bytes[4 + i] = c & 0xff;
  }
  return bytes;
});
let charStringsBytes;
// one character bytestrings are static
const charString = c => Bin('+', T.u32, dataRef('builtins', '#chars', charStringsBytes ??= Array.from({ length: 256 }, (_, i) => [ 1, 0, 0, 0, i, 0, 0, 0 ]).flat()), Bin('*', T.u32, c, Const(T.u32, 8)));

const isFuncType = type =>
  type === 'FunctionDeclaration' || type === 'FunctionExpression' || type === 'ArrowFunctionExpression' ||
  type === 'ClassDeclaration' || type === 'ClassExpression';
const hasFuncWithName = name =>
  name in funcIndex || name in builtinFuncs;

let doNotMarkFuncRef = false;

// an escaping coroutine func can be called dynamically: mark its generator/promise type
// used so prototype dispatch (.next/.then) is included, mirroring generateCall's direct path
const coroTypeUsed = func => {
  if (!func.generator && !func.async) return;
  usedTypes.add(func.async ? (func.generator ? TYPES.__porffor_asyncgenerator : TYPES.promise) : TYPES.__porffor_generator);
  if (func.async && func.generator) usedTypes.add(TYPES.promise);
};

const useFunctionValue = (func, markReferenced = true) => {
  if (markReferenced && !doNotMarkFuncRef) func.referenced = true;
  func.indirect = true;
  coroTypeUsed(func);
  if (markReferenced && !func.ast?._lateBody) func.generate?.();
};

// function value with no env: one static [fnIdx][0] record per func
const funcRef = (func, markReferenced = true) => {
  useFunctionValue(func, markReferenced);
  if (globalThis.precompile) return valOf(FuncRec(func.index), TYPES.function);
  return func._funcRefVal ??= valOf(FuncRec(func.index), TYPES.function);
};

const closureAwareFunc = func =>
  Prefs.closures &&
  !func.internal &&
  !func.noClosureEnv &&
  !func.topLevel &&
  !!(func.closureCaptures || func.closureCapturesThis || func.closurePassThrough);

const hasClosureOwnEnv = scope => closureLayout(scope).count > 0;

const hasClosureCaptures = func =>
  !!(func.closureCaptures || func.closureCapturesThis || func.closurePassThrough);

const directCallOnlyFunctionBinding = (scope, kind, name, node, func) =>
  (kind === 'const' || (kind === 'var' && (node._directCallMinStart ?? -1) > (node._declarator?.end ?? node.end ?? node.start ?? 0))) &&
  !func.selfAware &&
  // a direct call passes the caller's env, not the snapshot per-iteration captures need
  getClosureSnapshotCaptureNames(func).length === 0 &&
  (node._directCallRefs ?? 0) > 0 &&
  (node._valueRefs ?? 0) === 0 &&
  (node._writes ?? 0) === 0 &&
  !scope.closureOwnLocals?.[name];

const directCallOnlyRefs = node =>
  (node?._directCallRefs ?? 0) > 0 &&
  (node?._valueRefs ?? 0) === 0 &&
  (node?._writes ?? 0) === 0;

const nodeHasPerIterationCaptures = node => {
  const captures = node?._captures ?? {};
  for (const name in captures) if (captures[name].perIteration) return true;
  return false;
};

const directCallOnlyFunctionNode = node =>
  isFuncType(node?.type) &&
  !node._selfAware &&
  !node._usesArguments &&
  !nodeHasPerIterationCaptures(node) &&
  directCallOnlyRefs(node);

const closureBindingNeedsSlot = capture =>
  !directCallOnlyFunctionNode(capture?.node);

// own env layout: name -> 1-based slot
const closureLayout = scope => {
  if (scope.closureLayout) return scope.closureLayout;

  const slots = Object.create(null);
  let count = 0;
  for (const name in scope.closureOwnLocals ?? {}) {
    if (closureBindingNeedsSlot(scope.closureOwnLocals[name])) slots[name] = ++count;
  }
  if (scope.closureOwnThis) slots['#this'] = ++count;

  return scope.closureLayout = { slots, count };
};

const getPerIterationClosureCaptureNames = func => {
  if (!func) return [];
  if (func.perIterationClosureCaptureNames) return func.perIterationClosureCaptureNames;

  const out = [];
  for (const name in func.closureCaptures ?? {}) {
    if (func.closureCaptures[name]?.perIteration) out.push(name);
  }

  return func.perIterationClosureCaptureNames = out;
};

const getClosureSnapshotCaptureNames = func => {
  if (!func) return [];
  if (func.closureSnapshotCaptureNames) return func.closureSnapshotCaptureNames;

  const out = new Set(getPerIterationClosureCaptureNames(func));

  for (const name in func.closureCaptures ?? {}) {
    const capture = func.closureCaptures[name];
    const capturedFunc = capture?.node?._func;
    if (!capturedFunc) continue;

    for (const name of getPerIterationClosureCaptureNames(capturedFunc)) {
      out.add(name);
    }
  }

  return func.closureSnapshotCaptureNames = [ ...out ];
};

const closureOwnerMatches = (scope, owner) =>
  scope?.ast === owner ||
  scope?.ast?._closureSource === owner ||
  (
    owner?.type === 'Program' &&
    scope?.ast?.type === 'Program' &&
    scope.ast._variables === owner._variables
  );

const closureEnvNode = (scope, name, owner) => {
  let node = identNode(hasClosureOwnEnv(scope) ? '#closure_env_local' : '#closure_env');
  let slot;
  for (;; scope = scope.parentFunc) {
    if (closureOwnerMatches(scope, owner)) {
      if (name == null) return node;
      slot = closureLayout(scope).slots[name] ?? 0;
      break;
    }
    if (hasClosureOwnEnv(scope)) {
      node = memberNode(node, { type: 'Literal', value: 0 }, true, { _closureSlot: 0 });
    }
    // snapshots sit between a function's own env and its parent's
    const names = getClosureSnapshotCaptureNames(scope);
    slot = names.indexOf(name) + 1;
    if (slot) break;
    if (names.length) {
      node = memberNode(node, { type: 'Literal', value: 0 }, true, { _closureSlot: 0 });
    }
  }
  return memberNode(node, { type: 'Literal', value: slot }, true, {
    _closureSlot: slot,
    _skipChainDepth: true
  });
};
const closureLocalReadNode = (name, markReferenced = true) => ({
  type: 'Identifier',
  name,
  _skipClosureOwnLocals: true,
  _markFunctionReferenced: markReferenced
});

// mirror a binding into the scope's own closure env
const mirrorToClosureEnv = (scope, name, right = closureLocalReadNode(name)) =>
  genStmt(scope, { type: 'AssignmentExpression', operator: '=',
    left: closureEnvNode(scope, name, scope.ast), right });

const closureOwnLocalReadIsLocal = (scope, name) =>
  name in scope.locals &&
  !scope.closureOwnLocals?.[name]?.node?._writes;

const currentClosureEnv = scope => {
  if (hasClosureOwnEnv(scope)) {
    if (!scope.locals['#closure_env_local']) {
      throw new Error(`missing #closure_env_local in ${scope.name}`);
    }
    return Local('#closure_env_local', T.jsval);
  }
  if (scope.closureAware) return valOf(Local('#env', T.ptr), TYPES.__porffor_closureenv);
  return valUndefined();
};

// [parent u32][count u32][payload f64, type u8, padding x7]...
const makeClosureEnv = (scope, parent, count, values = null) => {
  const pointer = reuse(scope, Call('porf_env_new', [ JvPtr(parent), Const(T.u32, count) ], T.u32));
  if (values) {
    for (let i = 0; i < values.length; i++) {
      stmt(scope, Store('f64', pointer, 8 + i * 16, JvNum(values[i])));
      stmt(scope, Store('u8', pointer, 16 + i * 16, JvType(values[i])));
    }
  }
  // a fresh env stays young until something collects
  if (mayCollect(parent) || values?.some(mayCollect)) stmt(scope, GcBarrier(pointer, Const(T.i32, TYPES.__porffor_closureenv), 1));
  typeUsed(scope, TYPES.__porffor_closureenv);
  return valOf(pointer, TYPES.__porffor_closureenv);
};

// per-iteration captures get a snapshot env chained to the parent
const closureEnvFor = (scope, func) => {
  const env = currentClosureEnv(scope);
  const snap = getClosureSnapshotCaptureNames(func);
  if (snap.length === 0) return env;

  const parent = reuse(scope, env);
  const values = [];
  for (const name of snap) {
    values.push(reuse(scope, generate(scope, { type: 'Identifier', name, _closureFunc: func.closureCaptures?.[name]?.func })));
  }
  return reuse(scope, makeClosureEnv(scope, parent, values.length, values));
};

// closure value: heap [fnIdx][env] record
const makeClosureRecord = (scope, func, markReferenced = true) => {
  useFunctionValue(func, markReferenced);

  const env = closureEnvFor(scope, func);
  const fnIdx = globalThis.precompile ? FuncIdx(func.index) : (func._funcIdxNode ??= FuncIdx(func.index));
  return valOf(reuse(scope, Call('porf_fn_new', [ fnIdx, JvPtr(env) ], T.u32)), TYPES.function);
};

// builtins and top-level funcs only ever have one instance, so one static record
const staticFuncIdentity = func =>
  func.internal || !func.parentFunc || func.parentFunc.topLevel;

// non-capturing nested funcs still mint a fresh record per evaluation for identity
const makeFreshFuncRecord = (scope, func, markReferenced = true) => {
  useFunctionValue(func, markReferenced);
  const fnIdx = globalThis.precompile ? FuncIdx(func.index) : (func._funcIdxNode ??= FuncIdx(func.index));
  return valOf(reuse(scope, Call('porf_fn_new', [ fnIdx, Const(T.u32, 0) ], T.u32)), TYPES.function);
};

const makeFunctionValue = (scope, func, markReferenced = true) => {
  if (hasClosureCaptures(func)) return makeClosureRecord(scope, func, markReferenced);
  if (staticFuncIdentity(func)) return funcRef(func, markReferenced);
  return makeFreshFuncRecord(scope, func, markReferenced);
};

// a function expression is a new object each evaluation, never the static record
const materializeFunctionExpr = (scope, func, markReferenced = true) => {
  if (hasClosureCaptures(func)) return makeClosureRecord(scope, func, markReferenced);
  if (func.internal) return funcRef(func, markReferenced);
  return makeFreshFuncRecord(scope, func, markReferenced);
};

const materializeFunctionValue = (scope, func, markReferenced = true) => {
  if (staticFuncIdentity(func) && !hasClosureCaptures(func)) return funcRef(func, markReferenced);
  // per-iteration captures snapshot on every read, a cache can't tell iterations apart
  if (getPerIterationClosureCaptureNames(func).length > 0) return makeFunctionValue(scope, func, markReferenced);
  return cachedFunctionValue(scope, func, markReferenced);
};

// one record per activation: shared within it, fresh next call (cache resets to undefined)
const cachedFunctionValue = (scope, func, markReferenced = true) => {
  const cache = local(scope, `#func_cache_${func.start ?? func.index}`, T.jsval);
  emitIf(scope, Bin('!=', T.i32, JvType(cache), Const(T.i32, TYPES.function)),
    () => assign(scope, cache, makeFunctionValue(scope, func, markReferenced)));
  return cache;
};

const generate = (scope, decl, name = undefined, valueUnused = false) => {
  if (valueUnused && !Prefs.optUnused) valueUnused = false;

  const withRef = withReference(scope, decl);
  if (withRef) return withRef;
  if (scope.inEval && completionResets.has(decl.type)) setCompletion(scope, valUndefined());

  switch (decl.type) {
    case 'BinaryExpression':
      return generateBinaryExp(scope, decl);

    case 'LogicalExpression':
      return generateLogicExp(scope, decl, valueUnused);

    case 'Identifier':
      return generateIdent(scope, decl);

    case 'FunctionDeclaration': {
      const [ func, out ] = generateFunc(scope, decl);
      if (decl._writes && !decl._skipVarUpdate) {
        // after the other hoisted functions, before later code that may use globals its body creates
        if (func.generate) (scope.hoistedGenerates ??= []).push(func);
        const name = decl.id.name, global = scope.topLevel;
        allocVar(scope, name, global);
        func.referenced = true;
        setLocalWithType(scope, name, global, materializeFunctionValue(scope, func, false), false, TYPES.function);
      }
      const capture = scope.closureOwnLocals?.[decl.id?.name];
      if (capture && closureBindingNeedsSlot(capture))
        mirrorToClosureEnv(scope, decl.id.name, closureLocalReadNode(decl.id.name, false));
      return out;
    }

    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return generateFunc(scope, decl)[1];

    case 'BlockStatement':
      return generateBlock(scope, decl);

    case 'ReturnStatement':
      return generateReturn(scope, decl);

    case 'ExpressionStatement':
      return generateExp(scope, decl);

    case 'SequenceExpression':
      return generateSequence(scope, decl);

    case 'ChainExpression':
      return generateChain(scope, decl);

    case 'CallExpression':
    case 'NewExpression':
      return generateCall(scope, decl);

    case 'ThisExpression':
      return generateThis(scope, decl);

    case 'Super':
      return generateSuper(scope, decl);

    case 'Literal':
      return generateLiteral(scope, decl);

    case 'VariableDeclaration':
      return generateVar(scope, decl);

    case 'AssignmentExpression':
      return generateAssign(scope, decl, valueUnused);

    case 'UnaryExpression':
      return generateUnary(scope, decl);

    case 'UpdateExpression':
      return generateUpdate(scope, decl, valueUnused);

    case 'IfStatement':
      return generateIf(scope, decl);

    case 'ForStatement':
      return inLoop(scope, () => genLoop(scope, decl, 'for'));

    case 'WhileStatement':
      return inLoop(scope, () => genLoop(scope, decl, 'while'));

    case 'DoWhileStatement':
      return inLoop(scope, () => genLoop(scope, decl, 'dowhile'));

    case 'ForOfStatement':
      return inLoop(scope, () => generateForOf(scope, decl));

    case 'ForInStatement':
      return inLoop(scope, () => generateForIn(scope, decl));

    case 'SwitchStatement':
      return generateSwitch(scope, decl);

    case 'BreakStatement':
      return generateBreak(scope, decl);

    case 'ContinueStatement':
      return generateContinue(scope, decl);

    case 'LabeledStatement':
      return generateLabel(scope, decl);

    case 'EmptyStatement':
      return valUndefined();

    case 'MetaProperty':
      return generateMeta(scope, decl);

    case 'ConditionalExpression':
      return generateConditional(scope, decl);

    case 'ThrowStatement':
      return generateThrow(scope, decl);

    case 'TryStatement':
      return generateTry(scope, decl);

    case 'DebuggerStatement':
      return valUndefined();

    case 'ArrayExpression':
      return generateArray(scope, decl, name, globalThis.precompile);

    case 'ObjectExpression':
      return generateObject(scope, decl);

    case 'MemberExpression':
      return generateMember(scope, decl);

    case 'ClassExpression':
    case 'ClassDeclaration':
      return generateClass(scope, decl);

    case 'AwaitExpression':
      return generateAwait(scope, decl);

    case 'YieldExpression':
      return generateYield(scope, decl);

    case 'TemplateLiteral':
      return generateTemplate(scope, decl);

    case 'TaggedTemplateExpression':
      return generateTaggedTemplate(scope, decl);

    case 'ExportNamedDeclaration':
      if (!decl.declaration) {
        for (const spec of decl.specifiers ?? []) {
          const local = spec.local?.name;
          if (!local) continue;

          const func = resolveNamedFunction(scope, local);
          if (!func || func.internal) {
            return internalThrow(scope, 'Error', `porffor: unsupported export '${local}'`);
          }

          func.export = true;
          if (spec.exported?.name && spec.exported.name !== local) func.exportName = spec.exported.name;
          func.generate?.();
        }

        return valUndefined();
      }

      {
        const funcsBefore = new Set(funcs);
        generate(scope, decl.declaration);
        for (const x of funcs) {
          if (funcsBefore.has(x) || x.internal) continue;
          x.export = true;
          x.exportName ??= x.name;
          x.generate?.();
        }
      }

      return valUndefined();

    case 'TSAsExpression':
    case 'TSTypeAssertion': {
      const value = generate(scope, decl.expression);
      const type = extractTypeAnnotation(decl);
      if (type.irType) {
        if (nType(value) === type.irType) return value;
        if (type.irType === T.f64) return numValue(value);
        if (type.irType === T.ptr) return JvPtr(value);
        return Convert(type.irType, numValue(value), type.irType === T.i32 ? CONVERT_SIGNED : 0);
      }
      if (type.type === TYPES.bigint) return Box(numValue(value), Const(T.i32, TYPES.bigint));
      if (type.type != null && nType(value) !== T.jsval)
        return Box(type.type === TYPES.number ? numValue(value) : value, Const(T.i32, type.type));
      if (type.type > 5) return Box(JvPtr(value), Const(T.i32, type.type));
      return value;
    }

    case 'WithStatement':
      // declared, not assigned: strict (module) code has no implicit globals
      genStmt(scope, { type: 'VariableDeclaration', kind: 'let', declarations: [ { type: 'VariableDeclarator', id: decl._withWrite, init: { type: 'CallExpression', callee: identNode('__ecma262_ToObject'), arguments: [ decl.object ] } } ] });
      return generate(scope, decl.body);

    default:
      // ignore typescript nodes
      if (decl.type.startsWith('TS') ||
          decl.type === 'ImportDeclaration' && decl.importKind === 'type') {
        return valUndefined();
      }

      return internalThrow(scope, 'Error', `porffor: no generation for ${decl.type}`);
  }
};

const lookupName = (scope, name) => {
  if (name === undefined) return [ undefined, undefined ];
  if (name in scope.locals) return [ scope.locals[name], false ];
  if (name in globals) return [ globals[name], true ];

  return [ undefined, undefined ];
};

// a builtin global shadowed by a user binding (e.g. sta.js `function Test262Error() {}`)
// no longer refers to the builtin: name-based special-casing must not apply
const builtinShadowed = (scope, name) => {
  if (lookupName(scope, name)[0] != null || scope.closureCaptures?.[name] || scope.closureOwnLocals?.[name]) return true;
  const named = resolveNamedFunction(scope, name);
  return named != null && !named.internal;
};

// lightweight throw: a bare error-typed jsval carrying the message bytestring offset (ThrowNew)
const internalThrow = (scope, constructor, message) => {
  message = Prefs.d ? `${message} (in ${scope.name})` : message;
  const msg = message ? stringRef(scope, `#msg:${message}`, message) : Const(T.u32, 0);
  const errType = TYPES[constructor.toLowerCase()] ?? TYPES.error;
  typeUsed(scope, errType);
  stmt(scope, ThrowNew(errType, msg));
  return valUndefined();
};

// a function or class expression's own name, only bound inside it
const expressionNamed = func => func?.ast?.type === 'FunctionExpression' && !func.ast._porfDefaultName && !func.ast._varInit;

// unresolved: a source name with no binding in scope
const lookup = (scope, name, allowImplicitArguments = true, markFunctionReferenced = true, unresolved = false) => {
  if (globalThis.precompile && name === '_argc' && scope.usesArguments)
    return Box(Convert(T.f64, LenGet(JvPtr(Local('#allargs', T.jsval)))), Const(T.i32, TYPES.number));

  if (name in scope.locals) {
    const local = Local(name, scope.locals[name].type);
    return scope.locals[name].type === T.f64 ? valNumber(local) : local;
  }

  // undefined/NaN/Infinity are values, not bindings
  if (name === 'undefined') return valUndefined();
  if (name === 'NaN') return valNum(NaN);
  if (name === 'Infinity') return valNum(Infinity);

  // implicit `arguments`: the #allargs param (render materialises all args, no raw argv access)
  if (allowImplicitArguments && scope.usesArguments && name === 'arguments' && !scope.arrow)
    return Local('#allargs', T.jsval);

  // self-reference reads the function's own value (#callee), preserving identity
  if (scope.selfAware && name === scope.name && !scope.ast._reassigned) return Local('#callee', T.jsval);

  // a function's own var shadows globals and outer functions of its name
  const ownVar = !scope.topLevel && scope.hoists?.get(name) === HOIST_DECL && !scope.namedFuncBindings?.[name];

  // a function declared in an enclosing function shadows a global of the same name
  if (name in globals && !ownVar && !hasScopedNamedFunction(scope, name)) {
    const global = Global(name, globals[name].type ?? T.jsval);
    return (globals[name].type ?? T.jsval) === T.f64 ? valNumber(global) : global;
  }

  const hoisted = (!(name in funcIndex) || ownVar) && lookupHoistedVar(scope, name);
  if (hoisted) return hoisted;

  // Porffor.TYPES.x folds to its id
  if (name.startsWith('__Porffor_TYPES_')) return Const(T.i32, TYPES[name.slice(16)]);

  // %TypedArray% is not a global
  if (name === 'TypedArray' && !globalThis.precompile) return null;

  // a declared function shadows a builtin (function String() {}), included builtins with getters still use them
  const namedFunc = resolveNamedFunction(scope, name);
  if (namedFunc && !(namedFunc.internal && ('#get_' + name) in builtinFuncs) && !(unresolved && expressionNamed(namedFunc))) return materializeFunctionValue(scope, namedFunc, markFunctionReferenced);

  // builtin value globals like Number.MAX_VALUE
  if (name in builtinVars) {
    // a well-known symbol can be used as a key on anything (eg Object.getOwnPropertyDescriptor)
    if (name.startsWith('__Symbol_') && !globalThis.precompile) {
      memberDemands.add(name.slice(2));
      iteratorDemands.add(name.slice(2));
    }

    const v = builtinVars[name];
    return typeof v === 'function' ? v(scope, irBuiltinHelpers(scope, name, {})) : v;
  }

  if (name in builtinFuncs && !(name in funcIndex)) includeBuiltin(scope, name);
  const globalFunc = globalFuncByName(scope, name);
  if (globalFunc && !(unresolved && expressionNamed(globalFunc))) return materializeFunctionValue(scope, globalFunc);

  // missing member of an existing namespace reads as undefined
  if (name.startsWith('__')) {
    if ((name + '$get') in builtinFuncs) {
      // X.prototype.accessor reads with the prototype as receiver
      if (name.includes('_prototype_')) return generate(scope, {
        type: 'CallExpression',
        callee: { type: 'Identifier', name: name + '$get' },
        arguments: [],
        _thisArg: { type: 'Identifier', name: name.slice(0, name.indexOf('_prototype_') + 10) }
      });
      const owner = name.slice(2, name.indexOf('_', 2));
      if (owner in builtinFuncs) return generate(scope, {
        type: 'CallExpression',
        callee: { type: 'Identifier', name: name + '$get' },
        arguments: [],
        _thisArg: { type: 'Identifier', name: owner }
      });
      return internalThrow(scope, 'TypeError', 'Accessor called without object');
    }
    let parent = name.slice(2).split('_').slice(0, -1).join('_');
    if (parent.includes('_')) parent = '__' + parent;
    if (lookup(scope, parent) != null) return valUndefined();
  }

  // the func referencing itself under another name, the static record keeps identity
  if (scope.name === name) return materializeFunctionValue(scope, funcByIndex(scope.index));

  return null;
};

// closures read top-level lexicals through an initialized flag
const tdzFlag = (scope, name) => Global(allocVar(scope, '#init_' + name, true, T.i32), T.i32);
const tdzCheck = (scope, name) => emitIf(scope, Bin('==', T.i32, tdzFlag(scope, name), Const(T.i32, 0)),
  () => internalThrow(scope, 'ReferenceError', `Cannot access '${unhackName(name)}' before initialization`));
const tdzInit = (scope, name) => assign(scope, tdzFlag(scope, name), Const(T.i32, 1));

const generateIdent = (scope, decl) => {
  // TDZ: read before its let/const initializer (static flag from binding resolver)
  if (decl._tdz) return internalThrow(scope, 'ReferenceError', `Cannot access '${unhackName(decl.name)}' before initialization`);
  if (decl._tdzCheck) tdzCheck(scope, decl.name);

  if (decl.name === '#closure_env') {
    if (!scope.closureAware) throw new Error(`missing closure env in ${scope.name}`);
    return currentClosureEnv(scope);
  }

  let closureOwner = null;
  if (decl._closureFunc && !(decl.name in scope.locals)) closureOwner = decl._closureFunc;
  else if (!decl._skipClosureOwnLocals && scope.closureOwnLocals?.[decl.name] && !closureOwnLocalReadIsLocal(scope, decl.name)) closureOwner = scope.ast;
  if (closureOwner) {
    const func = decl._resolvedVariable?.node?._porfforFunc ?? resolveNamedFunction(scope, decl.name);
    if (func) useFunctionValue(func, decl._markFunctionReferenced !== false);
    return sealAppended(decl, generate(scope, closureEnvNode(scope, decl.name, closureOwner)));
  }

  // JSON.parse called indirectly may get a reviver
  if (decl.name === '__JSON_parse' && !globalThis.precompile) includeBuiltin(scope, '__Porffor_json_reviverUsed');
  if (decl._builtinMember && decl.name in builtinFuncs) return materializeFunctionValue(scope, builtinShadow(decl.name) ?? includeBuiltin(scope, decl.name));

  const boundFunc = decl._resolvedVariable?.node?._porfforFunc;
  if (boundFunc && !decl._selfBinding && decl._resolvedVariable.scope.type !== 'Program' && !decl._resolvedVariable.node._writes && !decl._resolvedVariable.node._boxed) return materializeFunctionValue(scope, boundFunc);

  if (decl.name in scope.locals) (scope.locals[decl.name].metadata ??= {}).read = true;
  const out = lookup(scope, decl.name, !(decl.name === 'arguments' && decl._resolvedBinding), decl._markFunctionReferenced !== false,
    decl.start != null && !decl._resolvedBinding && !globalThis.precompile);
  if (out) return sealAppended(decl, out);

  // a variable of a module whose unit comes later
  if (moduleVars.has(decl.name)) return Global(allocVar(scope, decl.name, true), T.jsval);

  // unresolvable names can still be global object properties
  if (globalObjectUsed) return globalGet(scope, decl.name);
  return internalThrow(scope, 'ReferenceError', `${unhackName(decl.name)} is not defined`);
};

const generateYield = (scope, decl) => {
  let arg = decl.argument ?? DEFAULT_VALUE;

  if (decl.delegate) {
    const gen = !scope.async && knownType(scope, getNodeType(scope, arg)) === TYPES.__porffor_generator ? reuse(scope, generate(scope, arg)) : null;
    const rec = gen ? null : reuse(scope, builtinCall(scope, scope.async ? '__Porffor_iterator_getAsync' : '__Porffor_iterator_get', [ generate(scope, arg) ]));
    const received = tmp(scope, T.jsval, valUndefined());
    const mode = tmp(scope, T.i32, Const(T.i32, 0));
    const value = tmp(scope, T.jsval);
    const L = fresh(scope);
    stmt(scope, Loop(null, null, collect(scope, () => {
      let done;
      if (gen) {
        done = reuse(scope, Call('__Porffor_coroutine_resume', [ gen, received, mode ], T.i32));
        stmt(scope, Call('__Porffor_coroutine_setRaw', [ Call('__Porffor_coroutine_raw', [ gen ], T.i32) ], T.none));
        assign(scope, value, Call('__Porffor_coroutine_value', [ gen ]));
      } else {
        assign(scope, value, scope.async
          ? builtinCall(scope, '__Porffor_iterator_complete', [ rec, awaitValue(scope, builtinCall(scope, '__Porffor_iterator_call', [ rec, received, mode ])) ])
          : builtinCall(scope, '__Porffor_iterator_resume', [ rec, received, mode ]));
        done = iteratorDone(rec);

        // sync iterator values are awaited as by CreateAsyncFromSyncIterator, rejections close it unless done
        if (scope.async) emitIf(scope, Bin('!=', T.i32, Convert(T.i32, JvNum(ArrGet(JvPtr(rec), Const(T.i32, 3)))), Const(T.i32, 2)), () => {
          const tmpName = '#catch_tmp' + (scope.catchId = (scope.catchId ?? 0) + 1);
          allocVar(scope, tmpName);
          const caught = Local(tmpName, T.jsval);
          scope.hasTry = true;
          stmt(scope, Try(collect(scope, () => assign(scope, value, awaitValue(scope, value))), tmpName, collect(scope, () => {
            emitIf(scope, Bin('==', T.jsval, caught, JvConst(TYPES.__porffor_generator, 0)), () => stmt(scope, Throw(caught)));
            emitIf(scope, Un('!', T.i32, iteratorDone(rec)), () => exprStmt(scope, builtinCall(scope, '__Porffor_iterator_close', [ rec ])));
            stmt(scope, Throw(caught));
          })));
        });
      }

      emitIf(scope, done, () => {
        emitIf(scope, Bin('==', T.i32, mode, Const(T.i32, 2)), () => generateReturn(scope, { type: 'ReturnStatement', argument: identNode(value[N_A]) }));
        stmt(scope, Break(L));
      });
      assign(scope, received, Yield(value, 1));
      assign(scope, mode, Call('porf_yield_mode', [], T.i32));
    }), L));
    return value;
  }

  // AsyncGeneratorYield(? Await(value))
  if (scope.async) arg = { type: 'AwaitExpression', argument: arg };
  return Yield(coerceValue(generate(scope, arg), T.jsval));
};

// inlined so plain classes don't pull in the object machinery
const jvIsObject = (v, t) => Bin('&&', T.i32,
  Bin('&&', T.i32,
    Bin('>', T.i32, t, Const(T.i32, TYPES.symbol)),
    Bin('||', T.i32, Bin('!=', T.i32, JvPtr(v), Const(T.i32, 0)), Bin('!=', T.i32, t, Const(T.i32, TYPES.object)))),
  Bin('&&', T.i32,
    Bin('!=', T.i32, t, Const(T.i32, TYPES.string)),
    Bin('!=', T.i32, t, Const(T.i32, TYPES.bytestring))));

const generateReturn = (scope, decl) => {
  let arg = decl.argument ?? DEFAULT_VALUE;
  if (scope.async && scope.generator && decl.argument) arg = { type: 'AwaitExpression', argument: arg };

  // inside try/catch with a finally: park the value and let the finalizer complete the return
  const fin = scope.finallyStack?.[scope.finallyStack.length - 1];
  if (fin) {
    if (scope.retType === T.none) {
      if (arg.type !== 'Identifier') exprStmt(scope, generate(scope, arg));
    } else {
      assign(scope, Local(fin.val, T.jsval), coerceValue(generate(scope, arg), T.jsval));
    }
    finallyExit(scope, fin, FIN_RETURN);
    return;
  }

  // void IR retType (distinct from porffor returnType): evaluate arg for effects only
  if (scope.retType === T.none) {
    if (arg.type !== 'Identifier') exprStmt(scope, generate(scope, arg));
    stmt(scope, Return());
    return;
  }

  // builtin constructors take their prototype from new.target
  if (scope.constr && globalThis.precompile && scope.retType === T.jsval && staticFuncIdentity(scope) && !hasClosureCaptures(scope)) {
    const ret = reuse(scope, coerceReturnValue(scope, generate(scope, arg)));
    const newTarget = Local('#newtarget', T.jsval);
    emitIf(scope, Bin('&&', T.i32, JvTruthy(newTarget), Bin('!=', T.i32, JvPtr(newTarget), JvPtr(funcRef(scope, false)))),
      () => exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototypeFromConstructor', [ ret, newTarget ])));
    stmt(scope, Return(ret));
    return;
  }

  // constructors coerce their return value
  if (scope.constr && !globalThis.precompile) {
    const constructing = () => Bin('!=', T.i32, JvType(Local('#newtarget', T.jsval)), Const(T.i32, TYPES.undefined));
    const thisVal = () => scope.ast._thisBinding ? derivedThis(scope, identNode(scope.ast._thisBinding.name)) : Local('#this', T.jsval);
    const retThis = () => stmt(scope, Return(thisVal()));

    // return undefined / return this give back the new instance when constructing
    if ((arg.type === 'Identifier' && arg.name === 'undefined') || arg.type === 'ThisExpression') {
      if (scope._onlyConstr) return void retThis();
      emitIf(scope, constructing(), retThis, () => stmt(scope, Return(generate(scope, arg))));
      return;
    }

    const ret = reuse(scope, generate(scope, arg));
    const returnRet = () => stmt(scope, Return(coerceReturnValue(scope, ret)));
    if (nType(ret) !== T.jsval) {
      const primitiveReturn = () => {
        if (scope.subclass) internalThrow(scope, 'TypeError', 'Subclass can only return an object or undefined');
        else retThis();
      };
      if (scope._onlyConstr) primitiveReturn();
      else emitIf(scope, constructing(), primitiveReturn);
      returnRet();
      return;
    }

    const checks = () => {
      // non-object return -> the new instance
      if (!scope.subclass) return stmt(scope, Return(Call('porf_ctor_ret', [ ret, thisVal() ])));
      // undefined from a subclass gives back the new instance
      emitIf(scope, Bin('==', T.i32, JvType(ret), Const(T.i32, TYPES.undefined)), retThis);
      emitIf(scope, Un('!', T.i32, jvIsObject(ret, reuse(scope, JvType(ret)))),
        () => internalThrow(scope, 'TypeError', 'Subclass can only return an object or undefined'));
    };
    if (scope._onlyConstr) checks();
    else emitIf(scope, constructing(), checks);
    returnRet();
    return;
  }

  stmt(scope, Return(coerceReturnValue(scope, generate(scope, arg))));
};

// a + b: both known primitive strings -> direct strcat, else the coercing concatStrings builtin
const knownStr = ty => ty === TYPES.string || ty === TYPES.bytestring;
// x += y on an append target (see porf_str_append): strings may extend x in place, else a normal +
// numbers append their ToString, out of line so number adds stay inline
const appendOp = (scope, left, right, leftType, rightType) => {
  const numRight = rightType === TYPES.number || (nType(right) !== T.jsval && isRawNum(right));
  if (nType(left) !== T.jsval || leftType === TYPES.number || (nType(right) !== T.jsval && !numRight)) return performOp(scope, '+', left, right, leftType, rightType);
  const l = reuse(scope, left), r = reuse(scope, coerceValue(right, T.jsval));
  if (knownStr(leftType) && knownStr(rightType)) return Call('porf_str_append', [ l, r ]);
  if (knownStr(leftType) && numRight) return Call('porf_str_append', [ l, builtinCall(scope, '__ecma262_ToString', [ r ]) ]);
  if (leftType != null && !knownStr(leftType)) return performOp(scope, '+', l, r, leftType, rightType);
  const add = () => Select(Bin('&&', T.i32, JvIsNum(l), JvIsNum(r)), Box(Bin('+', T.f64, JvNum(l), JvNum(r)), Const(T.i32, TYPES.number)), builtinCall(scope, '__Porffor_numappend', [ l, r ]));
  if (numRight) return add();
  if (rightType != null && !knownStr(rightType)) return performOp(scope, '+', l, r, leftType, rightType);

  const isStrVal = x => Bin('==', T.i32, Bin('|', T.i32, JvType(x), Const(T.i32, 0b10000000)), Const(T.i32, TYPES.bytestring));
  const bothStr = tmp(scope, T.i32, Const(T.i32, 0));
  emitIf(scope, isStrVal(l), () => assign(scope, bothStr, isStrVal(r)));
  const out = tmp(scope, T.jsval);
  emitIf(scope, bothStr,
    () => assign(scope, out, Call('porf_str_append', [ l, r ])),
    () => assign(scope, out, add()));
  return out;
};
// obj[key] += y: strings may become or extend ropes (see porf_rope_add)
const ropeMemberAppend = (scope, obj, key, hash, right, strict, set) => {
  const keyHash = hash != null ? Const(T.i32, hash) : reuse(scope, builtinCall(scope, '__Porffor_object_hash', [ key ], T.i32));
  const ic = hash != null && Prefs.ic && !runsOnce(scope) ? icSlot(scope) : Const(T.i32, 0);
  const cur = reuse(scope, builtinCall(scope, '__Porffor_object_getAppend', [ obj, key, keyHash, ic ]));
  const r = reuse(scope, coerceValue(generate(scope, right), T.jsval));
  return ropeMemberStore(scope, obj, key, keyHash, cur, r, getNodeType(scope, right), strict, set);
};
const ropeMemberStore = (scope, obj, key, keyHash, cur, r, rightType, strict, set) => {
  const t = JvType(cur);
  const value = tmp(scope, T.jsval);
  emitIf(scope, Bin('||', T.i32, Bin('==', T.i32, Bin('|', T.i32, t, Const(T.i32, 0b10000000)), Const(T.i32, TYPES.bytestring)), Bin('==', T.i32, t, Const(T.i32, TYPES.__porffor_rope))),
    () => assign(scope, value, builtinCall(scope, '__Porffor_rope_add', [ cur, r ])),
    () => assign(scope, value, coerceValue(performOp(scope, '+', cur, r, null, rightType), T.jsval)));
  const out = tmp(scope, T.jsval);
  emitIf(scope, Bin('==', T.i32, JvType(value), Const(T.i32, TYPES.__porffor_rope)),
    () => assign(scope, out, builtinCall(scope, '__Porffor_object_setAppend', [ obj, key, keyHash, value, Const(T.i32, strict ? 1 : 0) ])),
    () => assign(scope, out, coerceValue(set(value), T.jsval)));
  return out;
};

// reads of an append target seal it: the string may be held elsewhere from then on
const sealAppended = (decl, value) => {
  if (!decl._resolvedVariable?.node._appended || decl._lengthRead || nType(value) !== T.jsval) return value;
  // statically typed non-strings (eg f64 locals) are never builders
  const t = JvType(value);
  if (nKind(t) === K.Const && t[N_A] !== TYPES.string && t[N_A] !== TYPES.bytestring) return value;
  return Call('porf_str_seal', [ value ]);
};

const concatStrings = (scope, left, right, leftType, rightType) =>
  builtinCall(scope, knownStr(leftType) && knownStr(rightType) ? '__Porffor_strcat' : '__Porffor_concatStrings', [ reuse(scope, left), reuse(scope, right) ]);

// truthiness as i32. JvTruthy is the shared runtime helper, statically-known
// types collapse to the cheap path. `type` = inferred porffor type (TYPES|null)
const truthy = (scope, node, type = null) => {
  const t = nType(node);
  if (t === T.f64) {
    const d = reuse(scope, node);
    return Bin('&', T.i32, Bin('!=', T.f64, d, Const(T.f64, 0)), Bin('==', T.f64, d, d));
  }
  if (t === T.i32 || t === T.u32 || t === T.ptr) return Bin('!=', t, node, Const(t, 0));

  if (type === TYPES.number) {
    const d = reuse(scope, numValue(node));
    return Bin('&', T.i32, Bin('!=', T.f64, d, Const(T.f64, 0)), Bin('==', T.f64, d, d));
  }
  if (type === TYPES.string || type === TYPES.bytestring)
    return Bin('!=', T.i32, LenGet(JvPtr(node)), Const(T.i32, 0));
  if (type === TYPES.undefined) return Const(T.i32, 0);
  // booleans are 0/1, only null objects are falsy
  if (type === TYPES.boolean) return nKind(node) === K.Box || nKind(node) === K.JvConst ? JvTruthy(node) : Bin('!=', T.f64, JvNum(node), Const(T.f64, 0));
  if (type === TYPES.object) return Bin('!=', T.u32, JvPtr(node), Const(T.u32, 0));

  return JvTruthy(node);
};

// a test's truth as i32, && || ! short-circuit without making values
const condOf = (scope, node) => {
  if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||')) {
    const c = tmp(scope, T.i32, condOf(scope, node.left));
    emitIf(scope, node.operator === '&&' ? c : Un('!', T.i32, c), () => assign(scope, c, condOf(scope, node.right)));
    return c;
  }
  if (node.type === 'UnaryExpression' && node.operator === '!') return Un('!', T.i32, condOf(scope, node.argument));
  // new.target is undefined or a constructor
  if (node.type === 'MetaProperty' && node.meta.name === 'new') return Bin('!=', T.i32, JvType(coerceValue(generate(scope, node), T.jsval)), Const(T.i32, TYPES.undefined));
  return truthy(scope, generate(scope, node), getNodeType(scope, node));
};

const falsy = (scope, node, type = null) => {
  const t = nType(node);
  if (t === T.f64 || t === T.i32 || t === T.u32 || t === T.ptr || type === TYPES.number || type === TYPES.string || type === TYPES.bytestring || type === TYPES.undefined)
    return Un('!', T.i32, truthy(scope, node, type));

  return JvFalsy(node);
};

// 1 if null/undefined: both are singletons with fixed bit patterns, so a plain bit compare
const nullish = (scope, node, type = null) => {
  if (type === TYPES.undefined) return Const(T.i32, 1);
  if (type === TYPES.object) return Bin('==', T.jsval, node, valNull());
  if (type != null) return Const(T.i32, 0);
  return JvNullish(node);
};

// exact f64 integer arithmetic (< 2^53) wraps the same in u32: [ u32 value, magnitude bits ]
const exactUint32 = d => {
  if (nKind(d) === K.Convert && (nType(d[N_B]) === T.i32 || nType(d[N_B]) === T.u32)) {
    // a u32 load has an i32 type but stays unsigned in c
    const v = nKind(d[N_B]) === K.Load && d[N_B][N_A] === 'u32' ? Load('i32', d[N_B][N_B], d[N_B][N_C], d[N_B][N_D]) : d[N_B];
    return [ Convert(T.u32, v, 0), 32 ];
  }
  if (nKind(d) === K.Const && nType(d) === T.f64 && Number.isInteger(d[N_A]) && Math.abs(d[N_A]) < 2 ** 32) return [ Const(T.u32, d[N_A] >>> 0), Math.max(1, Math.ceil(Math.log2(Math.abs(d[N_A]) + 1))) ];
  if (nKind(d) !== K.Bin || nType(d) !== T.f64 || (d[N_A] !== '+' && d[N_A] !== '-' && d[N_A] !== '*')) return null;
  const l = exactUint32(d[N_B]), r = l && exactUint32(d[N_C]);
  if (!r) return null;
  const bits = d[N_A] === '*' ? l[1] + r[1] : Math.max(l[1], r[1]) + 1;
  return bits <= 53 ? [ Bin(d[N_A], T.u32, l[0], r[0]), bits ] : null;
};
const toUint32 = (scope, d) => exactUint32(d)?.[0] ?? Un('touint32', T.u32, d);

// bitwise on f64s: ToUint32 both, run it as i32, mask shifts, back to f64
const bitwiseOp = (scope, op, l, r) => {
  const li = toUint32(scope, l), ri = toUint32(scope, r);
  if (op === '>>>')
    return Convert(T.f64, Bin('>>', T.u32, li, Bin('&', T.u32, ri, Const(T.u32, 31))), 0);
  const a = Convert(T.i32, li, CONVERT_RANGE_KNOWN | CONVERT_SIGNED);
  const b = Convert(T.i32, ri, CONVERT_RANGE_KNOWN | CONVERT_SIGNED);
  const shift = op === '<<' || op === '>>';
  return Convert(T.f64, Bin(op, T.i32, a, shift ? Bin('&', T.i32, b, Const(T.i32, 31)) : b), CONVERT_SIGNED);
};

// f64 op f64 for everything but +
const numericOp = (scope, op, l, r) => {
  switch (op) {
    case '-': case '*': case '/': return Bin(op, T.f64, l, r);
    case '%': return Bin('%', T.f64, reuse(scope, l), reuse(scope, r));
    case '**': return JvNum(builtinCall(scope, '__Math_pow', [ Box(l, Const(T.i32, TYPES.number)), Box(r, Const(T.i32, TYPES.number)) ]));
    default: return bitwiseOp(scope, op, l, r);
  }
};

const rawIntOp = (op, left, right) => {
  const type = rawIntType(left, right);
  if (type == null) return null;
  const l = rawIntValue(T.u32, left);
  const r = rawIntValue(T.u32, right);
  // wrapping math in u32, i32 operands get their result back signed
  const signed = v => type === T.i32 ? Convert(T.i32, v, CONVERT_RANGE_KNOWN | CONVERT_SIGNED) : v;
  if (op === '>>>') return Bin('>>', T.u32, l, Bin('&', T.u32, r, Const(T.u32, 31)));
  if (op === '>>' && type === T.i32) return Bin('>>', T.i32, signed(l), signed(Bin('&', T.u32, r, Const(T.u32, 31))));
  if (op === '<<' || op === '>>') return signed(Bin(op, T.u32, l, Bin('&', T.u32, r, Const(T.u32, 31))));
  if (op === '&' || op === '|' || op === '^') return signed(Bin(op, T.u32, l, r));
  // only builtins wrap * and -, js arithmetic does not
  if ((op === '*' || op === '-') && globalThis.precompile) return signed(Bin(op, T.u32, l, r));
  return null;
};

// reuse, but copy variables too: a later operand may reassign them (x < (x = 1))
const snapshot = (scope, expr) => {
  const k = nKind(expr);
  return k === K.Local || k === K.Global ? tmp(scope, nType(expr), expr) : reuse(scope, expr);
};
const reuseBefore = (scope, expr, nodes) => nodes.length > 0 ? snapshot(scope, expr) : reuse(scope, expr);

const bigintOps = { '+': 0, '-': 1, '*': 2, '/': 3, '%': 4, '**': 5, '&': 6, '|': 7, '^': 8, '<<': 9, '>>': 10, '>>>': 11 };

// any binary op on two values, types are inferred TYPES or null, gives a jsval
const performOp = (scope, op, left, right, leftType, rightType, noBigint = false) => {
  const knownLeft = leftType, knownRight = rightType;
  const strict = op === '===' || op === '!==';
  const neg = op === '!=' || op === '!==';
  const eqEq = op === '==' || op === '===' || op === '!=' || op === '!==';
  const relOp = op === '<' || op === '<=' || op === '>' || op === '>=';
  const bothNum = knownLeft === TYPES.number && knownRight === TYPES.number;
  const isStr = ty => ty === TYPES.string || ty === TYPES.bytestring || ty === TYPES.stringobject;
  const boolBox = e => Box(e, Const(T.i32, TYPES.boolean));
  // unknown runtime type: full coercion path (StringToNumber/ToPrimitive)
  const numOperand = (node, ty) => {
    if (isRawNum(node) || ty === TYPES.number || ty === TYPES.bigint) return numValue(node);
    const v = reuse(scope, node);
    return Select(JvIsNum(v), JvNum(v), numValue(builtinCall(scope, '__ecma262_ToNumeric', [ v ])));
  };

  if (eqEq) {
    let r;
    const rawInt = rawIntType(left, right);
    if (rawInt != null) r = Bin(neg ? '!=' : '==', rawInt, rawIntValue(rawInt, left), rawIntValue(rawInt, right));
    else if ((knownLeft === TYPES.number || isRawNum(left)) && (knownRight === TYPES.number || isRawNum(right))) r = Bin(neg ? '!=' : '==', T.f64, numValue(left), numValue(right));
    else if (globalThis.precompile && !strict) {
      // builtins keep raw == (x == 0 pointer checks), see porf_loose_eq_raw
      r = Eq(2, left, right);
      if (neg) r = Un('!', T.i32, r);
    } else if (strict || (knownLeft != null && knownLeft === knownRight) || (isStr(knownLeft) && isStr(knownRight) && knownLeft !== TYPES.stringobject && knownRight !== TYPES.stringobject) ||
      knownLeft === TYPES.undefined || knownRight === TYPES.undefined) {
      r = Eq(strict, left, right);
      if (neg) r = Un('!', T.i32, r);
    } else {
      // porf_loose_eq gives 2 when coercion is needed (objects vs primitives, strings/BigInts vs numbers)
      const l = reuse(scope, left), rr = reuse(scope, right);
      r = tmp(scope, T.i32, Eq(false, l, rr));
      emitIf(scope, Bin('==', T.i32, r, Const(T.i32, 2)),
        () => assign(scope, r, builtinCall(scope, '__Porffor_looseEq', [ l, rr ], T.i32)));
      if (neg) r = Un('!', T.i32, r);
    }
    return boolBox(r);
  }

  // relational: porf_cmp gives -1/0/1, 2 = unordered/NaN so every compare is false
  if (relOp) {
    const rawInt = rawIntType(left, right);
    if (rawInt != null) return boolBox(Bin(op, rawInt, rawIntValue(rawInt, left), rawIntValue(rawInt, right)));
    if ((knownLeft === TYPES.number || isRawNum(left)) && (knownRight === TYPES.number || isRawNum(right))) return boolBox(Bin(op, T.f64, numValue(left), numValue(right)));
    const numish = ty => ty === TYPES.number || ty === TYPES.boolean || ty === TYPES.undefined;
    const strish = ty => ty === TYPES.string || ty === TYPES.bytestring;
    const direct = (numish(knownLeft) && numish(knownRight)) || (strish(knownLeft) && strish(knownRight)) ||
      (knownLeft === TYPES.bigint && knownRight === TYPES.bigint);
    // coercion (objects, string vs number, mixed BigInts) goes through __Porffor_compare
    if (!direct && !globalThis.precompile) {
      includeBuiltin(scope, '__Porffor_compare');
      return boolBox(Cmp(left, right, op));
    }
    // builtins keep raw comparisons: no coercion, 3 compares false like unordered
    const c = reuse(scope, Cmp(left, right));
    let r;
    if (op === '<') r = Bin('==', T.i32, c, Const(T.i32, -1));
    else if (op === '>') r = Bin('==', T.i32, c, Const(T.i32, 1));
    else if (op === '<=') r = Bin('<=', T.i32, c, Const(T.i32, 0));
    else r = Bin('|', T.i32, Bin('==', T.i32, c, Const(T.i32, 0)), Bin('==', T.i32, c, Const(T.i32, 1)));
    return boolBox(r);
  }

  const bigOp = bigintOps[op];
  if (bigOp !== undefined && !noBigint && mayHaveBigInt) {
    const binop = (l, r) => builtinCall(scope, '__Porffor_bigint_binop', [ Const(T.i32, bigOp), l, r ]);
    if (knownLeft === TYPES.bigint || knownRight === TYPES.bigint) return binop(left, right);
    const lMaybe = knownLeft == null && !isRawNum(left), rMaybe = knownRight == null && !isRawNum(right);
    // __Porffor_add takes BigInts itself
    if ((lMaybe || rMaybe) && !(op === '+' && (!globalThis.precompile || isStr(knownLeft) || isStr(knownRight)))) {
      const l = reuse(scope, left), r = reuse(scope, right);
      const isBig = x => Bin('==', T.i32, JvType(x), Const(T.i32, TYPES.bigint));
      const out = tmp(scope, T.jsval);
      emitBigIntIf(scope, lMaybe && rMaybe ? Bin('|', T.i32, isBig(l), isBig(r)) : isBig(lMaybe ? l : r),
        () => assign(scope, out, binop(l, r)),
        () => assign(scope, out, coerceValue(performOp(scope, op, l, r, knownLeft, knownRight, true), T.jsval)));
      return out;
    }
  }

  // +: concat when either side is stringish, else numeric
  if (op === '+') {
    const primitive = t => t === TYPES.number || t === TYPES.boolean || t === TYPES.undefined || t === TYPES.bigint || isStr(t);
    // objects convert with ToPrimitive first
    const operand = (x, known) => {
      const v = reuse(scope, nType(x) === T.jsval ? x : valNumber(x));
      if (globalThis.precompile || primitive(known)) return v;
      const prim = builtinCall(scope, '__ecma262_ToPrimitive', [ v, makeString(scope, 'default') ]);
      return reuse(scope, known == null ? Select(jvIsObject(v, JvType(v)), prim, v) : prim);
    };
    if (isStr(knownLeft) || isStr(knownRight)) return concatStrings(scope, operand(left, knownLeft), operand(right, knownRight), knownLeft, knownRight);
    const rawType = rawAddType(left, right);
    if (rawType != null && (globalThis.precompile || rawType === T.f64 || rawType === T.ptr)) return Bin('+', rawType, Convert(rawType, left, rawType === T.i32 ? CONVERT_SIGNED : 0), Convert(rawType, right, rawType === T.i32 ? CONVERT_SIGNED : 0));
    if ((knownLeft === TYPES.number || isRawNum(left)) && (knownRight === TYPES.number || isRawNum(right))) return Box(Bin('+', T.f64, numValue(left), numValue(right)), Const(T.i32, TYPES.number));
    if (bothNum) return Box(Bin('+', T.f64, numValue(left), numValue(right)), Const(T.i32, TYPES.number));
    if (globalThis.precompile ? knownLeft == null || knownRight == null : !primitive(knownLeft) || !primitive(knownRight)) {
      const l = reuse(scope, nType(left) === T.jsval ? left : valNumber(left));
      const r = reuse(scope, nType(right) === T.jsval ? right : valNumber(right));
      if (globalThis.precompile) return Add(l, r);

      // off the number fast path
      return Select(Bin('&&', T.i32, JvIsNum(l), JvIsNum(r)), Box(Bin('+', T.f64, JvNum(l), JvNum(r)), Const(T.i32, TYPES.number)), builtinCall(scope, '__Porffor_add', [ l, r ]));
    }
    return Box(Bin('+', T.f64, numOperand(left, knownLeft), numOperand(right, knownRight)), Const(T.i32, TYPES.number));
  }

  // arithmetic and bitwise: mixing BigInt with non-BigInt throws
  const lb = knownLeft === TYPES.bigint, rb = knownRight === TYPES.bigint;
  if (lb !== rb && (lb || rb)) {
    if (knownLeft != null && knownRight != null)
      internalThrow(scope, 'TypeError', 'Cannot mix BigInts and non-BigInts in numeric expressions');
    else emitIf(scope, Bin('!=', T.i32, JvType(lb ? right : left), Const(T.i32, TYPES.bigint)),
      () => internalThrow(scope, 'TypeError', 'Cannot mix BigInts and non-BigInts in numeric expressions'));
  }

  const rawInt = rawIntOp(op, left, right);
  if (rawInt) return rawInt;

  return Box(numericOp(scope, op, numOperand(left, knownLeft), numOperand(right, knownRight)), Const(T.i32, TYPES.number));
};

const knownNullish = decl => {
  if (decl.type === 'Literal' && decl.value === null) return true;
  if (decl.type === 'Identifier' && decl.name === 'undefined') return true;

  return false;
};

const generateBinaryExp = (scope, decl) => {
  if (decl.operator === 'in' && decl.left.type === 'PrivateIdentifier')
    return builtinCall(scope, '__Porffor_private_has', [ generate(scope, decl.left._map), generate(scope, decl.right) ]);

  if (decl.operator === 'instanceof') {
    if (definedKeys.has('#hasInstance')) includeBuiltin(scope, '__Porffor_object_hasInstanceUsed');

    const rightName = decl.right.name;
    if (rightName && !decl.right._resolvedVariable) {
      let checkType = TYPES[rightName.toLowerCase()];
      if (checkType != null && rightName === TYPE_NAMES[checkType] && rightName in builtinFuncs && !rightName.endsWith('Error') && rightName !== 'Object') {
        if (checkType === TYPES.number) checkType = TYPES.numberobject;
        else if (checkType === TYPES.boolean) checkType = TYPES.booleanobject;
        else if (checkType === TYPES.string) checkType = TYPES.stringobject;

        const value = reuse(scope, coerceValue(generate(scope, decl.left), T.jsval));
        const isType = builtinCall(scope, '__Porffor_object_instanceofType', [ value, Const(T.i32, checkType), builtinGlobal(`getptr___${rightName}_prototype`, T.ptr) ]);
        if (!definedKeys.has('Proxy')) return isType;

        // proxies have their own type but their target's prototype
        return Select(Bin('==', T.i32, JvType(value), Const(T.i32, TYPES.proxy)), builtinCall(scope, '__Porffor_object_instanceof', [ value, generate(scope, decl.right) ]), isType);
      }
    }

    // copy the left value first: the right side may reassign it
    const left = tmp(scope, T.jsval, coerceValue(generate(scope, decl.left), T.jsval));
    return builtinCall(scope, '__Porffor_object_instanceof', [ left, generate(scope, decl.right) ]);
  }

  if (decl.operator === 'in') {
    // the builtin takes the object first, but the key is evaluated first
    const key = snapshot(scope, coerceValue(generate(scope, decl.left), T.jsval));
    return builtinCall(scope, '__Porffor_object_in', [ generate(scope, decl.right), key ]);
  }

  // opt: x == null|undefined -> nullish(x)
  if (decl.operator === '==' || decl.operator === '!=') {
    const other = knownNullish(decl.right) ? decl.left : knownNullish(decl.left) ? decl.right : null;
    if (other) {
      let r = nullish(scope, generate(scope, other), getNodeType(scope, other));
      if (decl.operator === '!=') r = Un('!', T.i32, r);
      return Box(r, Const(T.i32, TYPES.boolean));
    }
  }

  // === a string literal through porf_str_is
  const strLit = x => x.type === 'Literal' && typeof x.value === 'string';
  // typeof x === 'string' and friends (not object/function, which proxies decide) check the type tag
  const typeofTypes = { string: [ TYPES.string, TYPES.bytestring ], number: [ TYPES.number ], boolean: [ TYPES.boolean ], undefined: [ TYPES.undefined ], symbol: [ TYPES.symbol ], bigint: [ TYPES.bigint ] };
  if ([ '===', '!==', '==', '!=' ].includes(decl.operator) && !globalThis.precompile) {
    const [ lit, t ] = strLit(decl.right) ? [ decl.right, decl.left ] : [ decl.left, decl.right ];
    if (strLit(lit) && t.type === 'UnaryExpression' && t.operator === 'typeof' && Object.hasOwn(typeofTypes, lit.value) && !ifIdentifierErrors(scope, t.argument) && getNodeType(scope, t.argument) == null) {
      const type = reuse(scope, JvType(generate(scope, t.argument)));
      const r = typeofTypes[lit.value].map(x => Bin('==', T.i32, type, Const(T.i32, x))).reduce((a, b) => Bin('||', T.i32, a, b));
      return Box(decl.operator[0] === '!' ? Un('!', T.i32, r) : r, Const(T.i32, TYPES.boolean));
    }
    // typeof x === 'object' / 'function' by tag, proxies at runtime
    if (strLit(lit) && t.type === 'UnaryExpression' && t.operator === 'typeof' && (lit.value === 'object' || lit.value === 'function') && !ifIdentifierErrors(scope, t.argument) && getNodeType(scope, t.argument) == null) {
      const arg = reuse(scope, generate(scope, t.argument));
      const type = reuse(scope, JvType(arg));
      const not = decl.operator[0] === '!';
      const bool = r => Box(not ? Un('!', T.i32, r) : r, Const(T.i32, TYPES.boolean));
      const named = [ TYPES.number, TYPES.boolean, TYPES.string, TYPES.bytestring, TYPES.undefined, TYPES.function, TYPES.symbol, TYPES.bigint ];
      return typeSwitch(scope, arg, null, [
        [ TYPES.proxy, () => bool(Call('porf_str_is', [ builtinCall(scope, '__Porffor_proxy_typeof', [ arg ]), JvPtr(makeString(scope, lit.value)), Const(T.u32, lit.value.length) ], T.i32)) ],
        [ 'default', () => bool(lit.value === 'function' ? Bin('==', T.i32, type, Const(T.i32, TYPES.function)) : Un('!', T.i32, typeIsOneOf(type, named))) ]
      ]);
    }
  }
  if ((decl.operator === '===' || decl.operator === '!==') && (strLit(decl.left) || strLit(decl.right))) {
    const [ lit, otherNode ] = strLit(decl.right) ? [ decl.right, decl.left ] : [ decl.left, decl.right ];
    const otherType = getNodeType(scope, otherNode);
    if ((otherType == null || otherType === TYPES.string || otherType === TYPES.bytestring) && byteStringable(lit.value)) {
      const other = coerceValue(generate(scope, otherNode), T.jsval);
      const r = Call('porf_str_is', [ other, JvPtr(makeString(scope, lit.value)), Const(T.u32, lit.value.length) ], T.i32);
      return Box(decl.operator === '!==' ? Un('!', T.i32, r) : r, Const(T.i32, TYPES.boolean));
    }
  }

  // the right operand may reassign a variable read by the left (x * (x = 1)): evaluate left first
  let left = generate(scope, decl.left);
  const leftType = getNodeType(scope, decl.left);
  const r = decl.right.type;
  if (r !== 'Literal' && !(r === 'Identifier' && !ifIdentifierErrors(scope, decl.right)) && r !== 'ThisExpression') {
    // bitwise ops only read ToUint32 of an exact integer left, so keep that instead
    const exact = [ '|', '&', '^', '<<', '>>', '>>>' ].includes(decl.operator) && nKind(left) === K.Box && exactUint32(JvNum(left));
    left = exact ? valNumber(Convert(T.f64, snapshot(scope, exact[0]), 0)) : snapshot(scope, left);
  }
  const right = generate(scope, decl.right);
  return performOp(scope, decl.operator, left, right, leftType, getNodeType(scope, decl.right));
};

const usesAnyType = types => {
  for (let i = 0; i < types.length; i++) {
    if (usedTypes.has(types[i])) return true;
  }

  return false;
};

const builtinGlobal = (name, type, init) => {
  if (!(name in globals)) globals[name] = { type };
  if (init !== undefined && !includedBuiltinGlobalInits.has(name)) {
    includedBuiltinGlobalInits.add(name);
    builtinGlobalInits.push(Assign(Global(name, type), init));
  }
  return Global(name, type);
};

const irBuiltinHelpers = (scope, name, def) => ({
  includeBuiltin: builtin => includeBuiltin(scope, builtin),
  typeUsed: x => typeUsed(scope, x),
  hasTry: () => { scope.hasTry = true; },
  // a builtin shadow is also the prototype's value
  funcRefPtr: name => JvPtr(funcRef(builtinShadow(name) ?? includeBuiltin(scope, name))),
  hasBuiltin: name => name in builtinFuncs,
  makeString: str => makeString(scope, str),
  charString,
  usesAnyType,
  hasFunc: name => funcIndex[name] != null,
  onFinalize,
  onLateFinalize,
  // strings are shared by content (with the program's too), other data (static arrays, scratch) stays the builtin's own
  remapData: id => {
    if (!def.data || !Object.hasOwn(def.data, id)) throw new Error(`${name}: missing precompiled data segment ${id}`);
    const width = def.dataStrings?.[id], bytes = def.data[id];
    let key = `builtin:${name}:${id}`;
    if (width) {
      let str = '';
      for (let i = 4; i < bytes.length; i += width === 'b' ? 1 : 2) str += String.fromCharCode(width === 'b' ? bytes[i] : bytes[i] | (bytes[i + 1] << 8));
      key = `#str:${width}:${str}`;
    }
    return dataSeg('builtins', key, bytes);
  },
  global: builtinGlobal,
  // define script globals once, then sync only changed bindings on access
  globalThisUserSync: (objJv, initial, sync) => {
    scope._hasFinalizer = true;
    onFinalize(() => {
      initial.length = sync.length = 0;
      const seen = new Set();
      const push = (key, value, appended = false, unset = false) => {
        seen.add(key);
        const exposed = preludeGlobals.get(key);
        if (exposed === false) return;
        const args = [ objJv, makeString(scope, key), appended ? Call('porf_str_seal', [ value ]) : value ];
        const last = builtinGlobal('#gsync_' + key, T.jsval);
        const save = Assign(last, value);
        const define = builtinCall(scope, '__Porffor_object_define', [ ...args, Const(T.i32, exposed ? 0b1010 : 0b1100) ]);
        const write = exposed ? define : builtinCall(scope, '__Porffor_object_set', args);
        const update = If(Bin('!=', T.u64, JvBits(value), JvBits(last)), [ write, save ], null);
        // globalThis.x properties only exist after assignment, eval vars stay configurable
        if (unset) initial.push(update);
          else initial.push(scriptVariables?.[key]?.inEval ? write : define, save);
        sync.push(update);
      };

      for (const name in topLevelFunc?.namedFuncBindings ?? {}) {
        if (name.includes('#') || seen.has(name)) continue;
        const func = topLevelFunc.namedFuncBindings[name];
        if (!func || func.internal || func.varBound) continue;
        push(name, funcRef(func));
      }

      for (const name in globals) {
        if (name.includes('#') || seen.has(name) || globals[name].metadata?.kind !== 'var') continue;
        const type = globals[name].type ?? T.jsval;
        push(name, type === T.jsval ? Global(name, T.jsval) : valNumber(Global(name, type)), globals[name].metadata.appended, globals[name].metadata.globalThisWrite);
      }
    });
  }
});

const includeIRBuiltinCallDeps = (scope, node) => {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    if (isIrNode(node) && nKind(node) === K.Call && typeof node[N_A] === 'string' && node[N_A] in builtinFuncs) {
      includeBuiltin(scope, node[N_A]);
    }

    for (let i = 0; i < node.length; i++) includeIRBuiltinCallDeps(scope, node[i]);
    return;
  }

  for (const x of Object.values(node)) includeIRBuiltinCallDeps(scope, x);
};

const materializeIRBuiltin = (func, name, def) => {
  const params = (def.params ?? []).map(p => Array.isArray(p) ? { name: p[0], type: p[1] } : { name: p.name, type: p.type });
  func.params = params;
  func.retType = def.retType ?? T.jsval;
  func.returnType = def.returnType;
  func.returnTypes = def.returnTypes;
  func.constr = !!def.constr;
  func.async = func.hasAwait = !!def.async;
  func.locals = Object.create(null);
  for (const p of func.params) func.locals[p.name] = { type: p.type, metadata: { param: true } };
  if (def.localTypes) {
    for (let i = 0; i < def.localTypes.length; i++) {
      const localName = def.localNames?.[i] ?? `l${i}`;
      if (!(localName in func.locals)) func.locals[localName] = { type: def.localTypes[i] };
    }
  }
  if (def.localMetadata) {
    for (let i = 0; i < def.localMetadata.length; i += 2) {
      const localName = def.localNames?.[def.localMetadata[i]] ?? `l${def.localMetadata[i]}`;
      func.locals[localName] ??= { type: def.localTypes?.[def.localMetadata[i]] ?? T.jsval };
      func.locals[localName].metadata = { type: def.localMetadata[i + 1] };
    }
  }
  func.jsLength = def.jsLength ?? func.params.filter(p => p.name[0] !== '#').length;
  if (!globalThis.precompile && def.memberReads) for (const x of def.memberReads) memberDemands.add(x);

  const helpers = irBuiltinHelpers(func, name, def);
  const bodyFn = typeof def.body === 'function' ? def.body : null;
  func.body = globalThis.precompile ? [] : bodyFn ? bodyFn(helpers) : def.body;
  if (!globalThis.precompile && def.globalInits) {
    for (const initName in def.globalInits) {
      if (includedBuiltinGlobalInits.has(initName)) continue;
      includedBuiltinGlobalInits.add(initName);
      const initFn = def.globalInits[initName];
      const init = initFn(helpers);
      builtinGlobalInits.push(init);
      if (!initFn.precompiled) includeIRBuiltinCallDeps(func, init);
    }
  }
  if (!bodyFn?.precompiled) includeIRBuiltinCallDeps(func, func.body);
  if (func.returnTypes) {
    for (const x of func.returnTypes) typeUsed(func, x);
  } else if (func.returnType != null) {
    typeUsed(func, func.returnType);
  }
  return func;
};

const irBuiltin = (name, def) => {
  const func = {
    internal: true,
    name,
    index: currentFuncIndex++,
    params: [],
    constr: false,
    locals: Object.create(null)
  };

  addFunc(func);
  funcsByIndex[func.index] = func;
  setFuncIndex(name, func.index);
  return materializeIRBuiltin(func, name, def);
};

const asmFunc = (name, func) => {
  const existing = builtinFuncByName(name);
  if (existing) {
    if (!existing.body && existing.generate) existing.generate();
    return existing;
  }

  if (func.body) return irBuiltin(name, func);

  throw new Error(`${name} has no IR built-in`);
};

const includeBuiltin = (scope, builtin) => {
  // regexps can exist without a literal (RegExp()), generic gets on them need the lazy prototype
  if (builtinFuncs[builtin]?.returnType === TYPES.regexp || builtin === 'RegExp') {
    typeUsed(scope, TYPES.regexp);
    if (!('#get___RegExp_prototype' in funcIndex)) includeBuiltin(scope, '#get___RegExp_prototype');
  }

  const func = asmFunc(builtin, builtinFuncs[builtin]);
  // dynamic calls of proxies go through their apply/construct traps
  if (builtin === 'Proxy') includeBuiltin(scope, '__Porffor_proxy_call').indirect = true;
  // porf_throw hands uncaught errors to it
  if (builtin === '__Porffor_setFatalHook') includeBuiltin(scope, '__Porffor_fatal');
  // these read @@iterator off any iterable
  if ((builtin === '__Porffor_iterator_flattenable' || builtin === '__Porffor_iterator_getSync' || builtin === '__Iterator_concat') && !globalThis.precompile) memberDemands.add('Symbol_iterator');
  return func;
};
const builtinCall = (scope, name, args, retType) => {
  const f = name in builtinFuncs ? includeBuiltin(scope, name) : null;
  if (!f) return Call(name, args, retType ?? T.jsval);

  return Call(f.index, args.map((arg, i) => coerceValue(arg, f.params[i]?.type ?? T.jsval)), retType ?? f.retType ?? T.jsval);
};

const assignmentOp = op => op.slice(0, -1) || '=';
const logicalChecks = { '||': falsy, '&&': truthy, '??': nullish };

// short-circuit && / || / ??: right is generated lazily inside the branch
const generateLogicExp = (scope, decl, valueUnused = false) => {
  const check = logicalChecks[decl.operator];
  const res = tmp(scope, T.jsval, coerceValue(generate(scope, decl.left), T.jsval));
  // the right may not run
  inferBranchStart(scope);
  emitIf(scope, check(scope, res, getNodeType(scope, decl.left)), () => {
    if (valueUnused) exprStmt(scope, generate(scope, decl.right, undefined, true));
      else assign(scope, res, coerceValue(generate(scope, decl.right), T.jsval));
  });
  inferBranchEnd(scope);
  return res;
};

const getInferred = (scope, name, global = false) => {
  const metadata = getVarMetadata(scope, name, global);
  const isConst = metadata?.kind === 'const';
  if (global) {
    // later writes can change it, builtins keep their initial type
    const settled = metadata && (globalThis.precompile || !metadata.writes || (scope.topLevel && !metadata.foreignWrite) || (metadata.storageType === TYPES.number && globalInfer[name] === TYPES.number));
    if (name in globalInfer && (isConst || (settled && inferLoopPrev.length === 0))) return globalInfer[name];
  } else if (scope.inferTree) {
    for (let i = scope.inferTree.length - 1; i >= 0; i--) {
      const x = scope.inferTree[i];
      // todo/opt: do not just wipe the infer tree for loops
      if (name in x) return isConst || i >= (scope.inferLoopStart ?? 0) ? x[name] : null;
    }
  }

  return null;
};

const setInferred = (scope, name, type, global = false) => {
  const isConst = getVarMetadata(scope, name, global)?.kind === 'const';
  scope.inferTree ??= [ Object.create(null) ];

  if (global) {
    // set inferred type in global if not already and not in a loop, else make it null
    globalInfer[name] = name in globalInfer || (!isConst && inferLoopPrev.length > 0) ? null : type;
  } else {
    for (const assigned of inferLoopAssigned) assigned.add(name);
    for (const assigned of inferBranchAssigned) assigned.add(name);

    const top = scope.inferTree.at(-1);
    top[name] = type;

    // invalidate inferred type above if mismatched
    for (let i = scope.inferTree.length - 2; i >= 0; i--) {
      const x = scope.inferTree[i];
      if (name in x && x[name] !== type) x[name] = null;
    }
  }
};

const getType = (scope, name) => {
  if (name in builtinVars) return builtinVars[name].type ?? TYPES.number;

  let metadata, global = false, bound = false;
  if (name in scope.locals) {
    bound = true;
    metadata = scope.locals[name].metadata;
    // raw int locals hold numbers unless annotated otherwise
    if (scope.locals[name].type === T.f64 || (scope.locals[name].type === T.i32 && metadata?.type == null)) return TYPES.number;
  } else if (name in globals) {
    bound = true;
    if (globals[name].type === T.f64) return TYPES.number;
    metadata = globals[name].metadata; global = true;
  }

  if (name === 'arguments' && !scope.arrow) return TYPES.array;
  if (metadata?.type != null) return metadata.type;

  const inferred = getInferred(scope, name, global);
  if (inferred != null) return inferred;

  if (!bound && hasFuncWithName(name)) return TYPES.function;
  return null;
};

// record the compile-time inference on assignment (the runtime type travels with the jsval)
const setType = (scope, name, type, noInfer = false) => {
  const known = knownType(scope, type);
  typeUsed(scope, known);

  let metadata, global = false;
  if (name in scope.locals) metadata = scope.locals[name].metadata;
  else if (name in globals) { metadata = globals[name].metadata; global = true; }

  if (metadata?.type != null) return; // annotated type is fixed
  if (!noInfer) setInferred(scope, name, known, global);
};

// top-level `this` is undefined in modules, scripts get the global object even if strict
const moduleThis = scope => scope.ast?.type === 'Program' && !scope.ast._script && (Prefs.module || scope.ast._module);

const getNodeType = (scope, node) => {
  if (node._type != null) return knownType(scope, node._type);

  let ret = null;
  if (node.type === 'TSAsExpression') ret = extractTypeAnnotation(node).type;
  else if (node.type === 'Literal') {
    if (node.bigint != null) ret = TYPES.bigint;
    else if (node.regex) ret = TYPES.regexp;
    else if (typeof node.value === 'string' && byteStringable(node.value)) ret = TYPES.bytestring;
    else ret = TYPES[typeof node.value] ?? null;
  }
  else if (isFuncType(node.type)) ret = node.type.endsWith('Declaration') ? TYPES.undefined : TYPES.function;
  else if (node.type === 'Identifier') {
    if (node._closureFunc && !(node.name in scope.locals))
      return getNodeType(scope, closureEnvNode(scope, node.name, node._closureFunc));
    if (!node._skipClosureOwnLocals && scope.closureOwnLocals?.[node.name] && !closureOwnLocalReadIsLocal(scope, node.name))
      return getNodeType(scope, closureEnvNode(scope, node.name, scope.ast));
    ret = getType(scope, node.name);
  }
  else if (node.type === 'ObjectExpression' || node.type === 'Super') ret = TYPES.object;
  else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
    let name = node.callee.name;
    if (node.type === 'NewExpression' && (name == null || !builtinShadowed(scope, name))) {
      if (name === 'Number') ret = TYPES.numberobject;
      else if (name === 'Boolean') ret = TYPES.booleanobject;
      else if (name === 'String') ret = TYPES.stringobject;
      else { const tn = name?.toLowerCase(); if (tn != null && TYPES[tn] != null) ret = TYPES[tn]; }
    }
    if (ret == null && node.type === 'CallExpression' && node.callee._builtinThis) ret = TYPES[node.callee._builtinThis.toLowerCase()];
    if (ret == null && node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
        typedArraySameTypeMethods.includes(node.callee.property.name)) {
      const t = knownType(scope, getNodeType(scope, node.callee.object));
      if (TYPED_ARRAY_TYPES.includes(t)) ret = t;
    }
    if (ret == null) {
      // x.call(...) has x's return type, except comptime builtins
      if (name == null && node.callee.type === 'MemberExpression' && node.callee.property.name === 'call' && !builtinFuncs[node.callee.object.name]?.comptime) name = node.callee.object.name;
      if (name != null) {
        const func = resolveNamedFunction(scope, name) ?? funcByName(name);
        if (node.type === 'CallExpression' && (func?.generator || func?.async)) ret = func.async
          ? (func.generator ? TYPES.__porffor_asyncgenerator : TYPES.promise)
          : TYPES.__porffor_generator;
        else if (func?.returnType != null) ret = func.returnType;
        else if (name in builtinFuncs && builtinFuncs[name].returnType != null && !builtinShadowed(scope, name)) ret = builtinFuncs[name].returnType;
      }
    }
  }
  else if (node.type === 'ExpressionStatement') ret = getNodeType(scope, node.expression);
  else if (node.type === 'AssignmentExpression') {
    const op = assignmentOp(node.operator);
    ret = op === '='
      ? getNodeType(scope, node.right)
      : getNodeType(scope, { type: logicalChecks[op] ? 'LogicalExpression' : 'BinaryExpression', left: node.left, right: node.right, operator: op });
  }
  else if (node.type === 'ArrayExpression') ret = TYPES.array;
  else if (node.type === 'BinaryExpression') {
    if (['==', '===', '!=', '!==', '>', '>=', '<', '<=', 'instanceof', 'in'].includes(node.operator)) ret = TYPES.boolean;
    else {
      const stack = [ node ];
      let anyBigint = false, anyKnown = false, anyUnknown = false, anyNumeric = false, anyStringLike = false, anyString = false, allBytes = true, allNumeric = true, allPrimitive = true;
      while (stack.length !== 0) {
        const n = stack.pop();
        if (n.type === 'BinaryExpression' && n.operator === node.operator) {
          stack.push(n.right, n.left);
          continue;
        }

        const known = getNodeType(scope, n);
        if (known === TYPES.bigint) anyBigint = true;
        if (known != null) anyKnown = true;
          else anyUnknown = true;
        // ToNumeric of these is never a BigInt, so the result is a Number (or a mixing TypeError)
        if (known === TYPES.number || known === TYPES.boolean || known === TYPES.undefined || known === TYPES.string || known === TYPES.bytestring) anyNumeric = true;
        if (known === TYPES.string || known === TYPES.bytestring || known === TYPES.stringobject) anyStringLike = true;
        if (known === TYPES.string || known === TYPES.stringobject) anyString = true;
        if (known !== TYPES.bytestring) allBytes = false;
        if (known !== TYPES.number && known !== TYPES.boolean && known !== TYPES.undefined) allNumeric = false;
        if (known !== TYPES.number && known !== TYPES.boolean && known !== TYPES.undefined && known !== TYPES.bigint) allPrimitive = false;
      }

      // + of a BigInt and a string or object may concat instead
      if (anyBigint && (node.operator !== '+' || allPrimitive)) ret = TYPES.bigint;
      else if (node.operator !== '+') ret = anyUnknown && !anyNumeric && mayHaveBigInt && bigintOps[node.operator] !== undefined ? null : TYPES.number; // unknown operands may be BigInts
      // unknown operands and objects may convert to strings
      else if (globalThis.precompile ? anyKnown && !anyStringLike : allNumeric) ret = TYPES.number;
      else if (anyString) ret = TYPES.string;
      else if (allBytes) ret = TYPES.bytestring;
      else ret = null; // string or number, only known at runtime
    }
  }
  else if (node.type === 'UnaryExpression') {
    if (node.operator === '!') ret = TYPES.boolean;
    else if (node.operator === 'void') ret = TYPES.undefined;
    else if (node.operator === 'delete') ret = TYPES.boolean;
    else if (node.operator === 'typeof') ret = TYPES.bytestring;
    else {
      const argType = getNodeType(scope, node.argument);
      ret = argType === TYPES.bigint ? TYPES.bigint : (argType == null && mayHaveBigInt && (node.operator === '-' || node.operator === '~') ? null : TYPES.number);
    }
  }
  else if (node.type === 'UpdateExpression') {
    const argType = getNodeType(scope, node.argument);
    ret = argType === TYPES.bigint ? TYPES.bigint : (argType == null && mayHaveBigInt ? null : TYPES.number);
  }
  else if (node.type === 'MemberExpression' && constMember(node)) ret = getNodeType(scope, constMember(node));
  else if (node.type === 'MemberExpression') {
    const name = node.computed ? null : node.property.name;
    if (name === 'length' && (hasFuncWithName(node.object.name) || Prefs.fastLength)) ret = TYPES.number;
    else {
      const objType = getNodeType(scope, node.object);
      if (objType != null && name === 'length' && (objType & TYPE_FLAGS.length) !== 0) ret = TYPES.number;
    }
  }
  else if (node.type === 'TemplateLiteral') {
    // substitutions can make it a utf-16 string
    const types = node.expressions.map(x => knownType(scope, getNodeType(scope, x)));
    if (types.includes(TYPES.string) || !node.quasis.every(x => byteStringable(x.value.cooked))) ret = TYPES.string;
      else if (types.every(t => t === TYPES.number || t === TYPES.boolean || t === TYPES.undefined || t === TYPES.bigint || t === TYPES.bytestring)) ret = TYPES.bytestring;
  }
  else if (node.type === 'TaggedTemplateExpression') ret = getNodeType(scope, { type: 'CallExpression', callee: node.tag, arguments: [] });
  else if (node.type === 'ThisExpression') {
    if (node._closureThisFunc) return getNodeType(scope, closureEnvNode(scope, '#this', node._closureThisFunc));
    if (scope.overrideThisType) ret = scope.overrideThisType;
    else if (scope.overrideThis) ret = getNodeType(scope, scope.overrideThis);
    else if (moduleThis(scope)) ret = TYPES.undefined;
    else if (!scope.constr && !scope.method) ret = getType(scope, 'globalThis');
    else ret = null; // runtime `this` type
  }
  else if (node.type === 'MetaProperty')
    ret = (scope.constr || node._binding) && node.meta.name === 'new' && node.property.name === 'target' ? null : TYPES.undefined;
  else if (node.type === 'SequenceExpression') ret = getNodeType(scope, node.expressions.at(-1));
  else if (node.type === 'ChainExpression') ret = getNodeType(scope, node.expression);
  else if (node.type === 'BlockStatement') ret = getNodeType(scope, getLastNode(node.body));
  else if (node.type === 'LabeledStatement') ret = getNodeType(scope, node.body);
  else if (node.type.endsWith('Statement') || node.type.endsWith('Declaration')) ret = TYPES.undefined;

  if (!node._doNotMarkTypeUsed) typeUsed(scope, ret);
  return ret;
};

const generateLiteral = (scope, decl) => {
  if (decl.bigint != null) {
    // todo/opt: parse and inline small BigInt literals instead of constructing them at runtime
    return builtinCall(scope, '__Porffor_bigint_fromString', [ makeString(scope, decl.bigint) ]);
  }

  if (decl.value === null) return valNull();

  switch (typeof decl.value) {
    case 'number':
      return valNum(decl.value);

    case 'boolean':
      return valBool(decl.value);

    case 'string':
      // intrinsic paths ('%Date.prototype.getDay%') read the method by a dynamic key
      if (!globalThis.precompile && decl.value.includes('.prototype.')) for (const m of decl.value.matchAll(/\.prototype\.([\w$]+)/g)) memberDemands.add(m[1]);
      return makeString(scope, decl.value);
  }

  if (decl.regex) {
    // todo/opt: aot-compile compile-time-known regexes
    // literals use the intrinsic constructor, not the mutable global RegExp binding
    return builtinCall(scope, '__Porffor_regex_compile', [
      generate(scope, { type: 'Literal', value: decl.regex.pattern }),
      generate(scope, { type: 'Literal', value: decl.regex.flags })
    ]);
  }
};

const generateExp = (scope, decl) => {
  if (decl.directive === 'use strict') {
    scope.strict = true;
    return valUndefined();
  }

  if (!scope.inEval) return generate(scope, decl.expression, undefined, true);

  setCompletion(scope, generate(scope, decl.expression));
  return valUndefined();
};

// eval code's completion value, kept in the scope.inEval local
const completion = scope => {
  allocVar(scope, scope.inEval);
  return Local(scope.inEval, T.jsval);
};
const setCompletion = (scope, value) => assign(scope, completion(scope), coerceValue(value, T.jsval));
// these complete with undefined unless their body has a value
const completionResets = new Set([ 'IfStatement', 'WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'SwitchStatement', 'TryStatement', 'WithStatement' ]);

const generateSequence = (scope, decl) => {
  const exprs = decl.expressions;
  for (let i = 0; i < exprs.length - 1; i++) exprStmt(scope, generate(scope, exprs[i]));
  return generate(scope, exprs[exprs.length - 1]);
};

const generateChain = (scope, decl, expr = x => generate(scope, x)) => {
  const label = fresh(scope);
  const res = tmp(scope, T.jsval);
  const prevLabel = scope.chainLabel, prevRes = scope.chainRes;
  scope.chainLabel = label;
  scope.chainRes = res;

  // the rest may not run
  inferBranchStart(scope);
  const body = collect(scope, () => assign(scope, res, expr(decl.expression)));
  inferBranchEnd(scope);

  scope.chainLabel = prevLabel;
  scope.chainRes = prevRes;

  stmt(scope, BlockStmt(body, label));
  return res;
};

const getObjProp = (obj, prop) => objectHack(memberNode(
  identNode(obj), identNode(prop), false, { optional: false }
));

const setObjProp = (obj, prop, value) => objectHack({
  type: 'AssignmentExpression',
  operator: '=',
  left: memberNode(identNode(obj), identNode(prop), false, { optional: false }),
  right: value
});

const protoOwnerOf = name => name.slice(2, name.indexOf('_prototype'));
const ERROR_TYPES = Object.values(TYPES).filter(x => x >= TYPES.error && x <= TYPES.suppressederror);
const iteratorProtoTypes = [ TYPES.object, TYPES.__porffor_generator, ...ITERATOR_TYPES ];
const inheritedProtoTypes = { Iterator: iteratorProtoTypes, Porffor_AsyncIterator: [ TYPES.object, TYPES.__porffor_asyncgenerator ] };
const protoOwnerTypes = owner => {
  if (owner === 'TypedArray') return TYPED_ARRAY_TYPES;
  if (owner === 'Error') return ERROR_TYPES;
  const t = TYPES[owner.toLowerCase()] ?? TYPES['__' + owner.toLowerCase()];
  return t == null ? [] : [ t ];
};

const typedArraySameTypeMethods = [ 'copyWithin', 'fill', 'filter', 'map', 'reverse', 'slice', 'sort', 'subarray', 'toReversed', 'toSorted', 'with' ];

const aliasPrimObjsBC = bc => {
  const add = (x, y) => {
    if (bc[x] == null) return;

    // intentionally duplicate to avoid extra bc for prim objs as rarely used
    bc[y] ??= bc[x];
  };

  add(TYPES.boolean, TYPES.booleanobject);
  add(TYPES.number, TYPES.numberobject);
  add(TYPES.string, TYPES.stringobject);
};

const iteratorRecord = (scope, value, known, inPlace, getter = '__Porffor_iterator_get', typedInPlace = true) => {
  if (definedKeys.has('#arrayIterator')) {
    includeBuiltin(scope, '__Porffor_array_iteratorPatched');
    inPlace = inPlace.filter(x => x !== TYPES.array);
  }
  if (inPlace.includes(known) || (typedInPlace && known >= TYPES.uint8clampedarray && known <= TYPES.float64array)) return null;

  // linked so a throw leaving the loop or pattern closes it
  const rec = tmp(scope, T.jsval);
  const open = () => {
    assign(scope, rec, builtinCall(scope, getter, [ value ]));
    stmt(scope, Call('porf_iter_link', [ rec ], T.none));
  };
  if (known != null) {
    open();
    return rec;
  }

  assign(scope, rec, valUndefined());
  const t = reuse(scope, JvType(value));
  if (inPlace.length === 0) open();
    else emitIf(scope, Un('!', T.i32, !typedInPlace ? typeIsOneOf(t, inPlace) : Bin('|', T.i32, typeIsOneOf(t, inPlace),
      Bin('&', T.i32,
        Bin('>=', T.i32, t, Const(T.i32, TYPES.uint8clampedarray)),
        Bin('<=', T.i32, t, Const(T.i32, TYPES.float64array))))), open);
  return rec;
};

const closeIterator = (scope, rec, isAwait = false) => emitIf(scope, Bin('!=', T.jsval, rec, valUndefined()), () => {
  stmt(scope, Call('porf_iter_unlink', [], T.none));
  exprStmt(scope, isAwait ? awaitValue(scope, builtinCall(scope, '__Porffor_iterator_closeAsync', [ rec ])) : builtinCall(scope, '__Porffor_iterator_close', [ rec ]));
});
const iteratorDone = rec => JvTruthy(ArrGet(JvPtr(rec), Const(T.i32, 2)));

const getKnownThisSlots = node => {
  const slots = new Set();
  const walk = node => {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'AssignmentExpression' &&
        node.left?.type === 'MemberExpression' &&
        node.left.object?.type === 'ThisExpression' &&
        node.left.property?.type === 'Identifier') {
      slots.add(node.left.property.name);
      return;
    }

    if (isFuncType(node.type)) {
      return;
    }

    for (const key in node) {
      if (key[0] === '_') continue;

      const value = node[key];
      if (value == null || typeof value !== 'object') continue;

      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        continue;
      }

      if (value.type) {
        walk(value);
      }
    }
  };

  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    for (const x of node.body.body) {
      if (x.type === 'PropertyDefinition' && !x.static && x.key?.type === 'Identifier') {
        slots.add(x.key.name);
      }

      if (x.kind === 'constructor' && x.value?.body) walk(x.value.body);
    }
  } else if (isFuncType(node.type)) {
    walk(node.body);
  }

  return slots;
};

const createThisArg = (scope, decl, calleeVal = null) => {
  const name = decl.callee?.name;
  if (decl._new) {
    if (!decl._forceCreateThis && globalThis.precompile) return valNull();

    // a builtin constructor creates its own `this` -> null, unless a user binding
    // shadows it (then it's a plain constructor needing a real `this`)
    if (!decl._forceCreateThis && name in builtinFuncs && !builtinShadowed(scope, name)) return valNull();

    // a fresh object whose prototype is callee.prototype
    const knownSlots = name ? resolveNamedFunction(scope, name)?.knownThisSlots?.size : null;
    let knownSlotCount = knownSlots == null ? 4 : Math.max(knownSlots, 2);
    if (knownSlotCount > 4) {
      let capacity = 8;
      while (capacity < knownSlotCount) capacity *= 2;
      knownSlotCount = capacity;
    }

    const obj = reuse(scope, builtinCall(scope, '__Porffor_object_new', [ Const(T.i32, knownSlotCount) ]));
    const proto = calleeVal ? generateMember(scope, memberNode(decl.callee, identNode('prototype'), false), calleeVal) : generate(scope, getObjProp(decl.callee, 'prototype'));
    exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototype', [ obj, proto ]));
    return obj;
  }

  // primitive receivers of builtin prototype methods get boxed (ToObject)
  if (name && name.startsWith('__')) {
    const obj = decl.callee._builtinThis ?? name.slice(2, name.indexOf('_', 2));
    if (name.includes('_prototype_') && ['Object', 'String', 'Boolean', 'Number'].includes(obj)) {
      return generate(scope, { type: 'NewExpression', callee: { type: 'Identifier', name: obj }, arguments: [] });
    }

    const node = { type: 'Identifier', name: obj };
    if (!ifIdentifierErrors(scope, node)) return generate(scope, node);
  }

  // undefined here, the callee's generateThis lazily falls back to globalThis
  return valUndefined();
};

const isEmptyNode = x => x && (x.type === 'EmptyStatement' || (x.type === 'BlockStatement' && x.body.length === 0));
const getLastNode = body => {
  let offset = 1, node = body[body.length - offset];
  while (isEmptyNode(node)) node = body[body.length - ++offset];

  return node ?? { type: 'EmptyStatement' };
};

const makeArrayFromValues = (scope, values) => {
  const capacity = Math.max(values.length, 2);
  const pointer = reuse(scope, Alloc(Const(T.i32, 16 + capacity * 8), TYPES.array));
  stmt(scope, LenSet(pointer, Const(T.i32, 0)));
  stmt(scope, Store('u32', pointer, 4, Bin('+', T.u32, pointer, Const(T.u32, 16))));
  stmt(scope, Store('i32', pointer, 8, Const(T.i32, capacity)));
  stmt(scope, Store('i32', pointer, 12, Const(T.i32, 0)));
  let collected = false;
  for (let i = 0; i < values.length; i++) {
    collected ||= mayCollect(values[i]);
    stmt(scope, ArrSet(pointer, Const(T.u32, i), values[i], collected));
  }
  stmt(scope, LenSet(pointer, Const(T.i32, values.length)));
  typeUsed(scope, TYPES.array);
  return valOf(pointer, TYPES.array);
};

// positional args for a direct call: walk the callee's params, filling hidden params
// (#callee/#env/#newtarget/#this/#allargs/#rest) and the already-evaluated user args
const buildDirectArgs = (scope, decl, func, userArgs, newTargetVal, thisVal, envVal = null) => {
  const out = [];
  let ui = 0;
  for (const p of func.params) {
    switch (p.name) {
      case '#callee': out.push(materializeFunctionValue(scope, func, false)); break;
      case '#env': out.push(JvPtr(envVal ?? currentClosureEnv(scope))); break;
      case '#newtarget': out.push(newTargetVal ?? valUndefined()); break;
      case '#this': out.push(coerceValue(thisVal ?? createThisArg(scope, decl), p.type)); break;
      case '#allargs': out.push(makeArrayFromValues(scope, userArgs)); break;
      case '#rest': out.push(makeArrayFromValues(scope, userArgs.slice(ui))); break;
      default: {
        const arg = userArgs[ui++] ?? valUndefined();
        out.push(coerceValue(arg, p.type));
      }
    }
  }
  return out;
};

// runtime check: can this jsval hold a GC reference? (not undefined/number/boolean)
const canReferenceCheck = (scope, v) => {
  const t = reuse(scope, JvType(v));
  return Bin('&&', T.i32,
    Bin('&&', T.i32,
      Bin('!=', T.i32, t, Const(T.i32, TYPES.undefined)),
      Bin('!=', T.i32, t, Const(T.i32, TYPES.number))),
    Bin('!=', T.i32, t, Const(T.i32, TYPES.boolean)));
};

const generateIRIntrinsic = (scope, op, args) => {
  const a = i => {
    const v = knownValue(args[i]);
    return v !== unknownValue && typeof v === 'number' ? Const(Number.isInteger(v) ? T.i32 : T.f64, v) : generate(scope, args[i]);
  };
  const rawPtr = v => nType(v) === T.ptr || nType(v) === T.u32 || nType(v) === T.i32 ? v : JvPtr(v);
  const rawI32 = v => nType(v) === T.i32 ? v : Convert(T.i32, numValue(v), CONVERT_SIGNED);
  const rawFor = (ctype, v) => ctype === 'jsval' ? (nType(v) === T.jsval ? v : valNumber(v))
    : ctype === 'f64' || ctype === 'f32' ? numValue(v)
    : ctype === 'u64' || ctype === 'i64' ? (nType(v) === T.i64 || nType(v) === T.u64 ? v : Convert(T.i64, numValue(v), ctype === 'i64' ? CONVERT_SIGNED : 0))
    : Convert(T.i32, numValue(v), ctype[0] === 'i' ? CONVERT_SIGNED : 0);
  let m;
  if (m = /^(load|store)(Un)?(\w+)$/.exec(op)) {
    const ct = m[3] === 'Jv' ? 'jsval' : m[3].toLowerCase();
    const unaligned = m[2] != null;
    const off = args[1] == null ? 0 : knownValue(args[1]);
    if (typeof off !== 'number') throw new Error(`Porffor.IR.${op}: offset must be a compile-time constant`);
    if (m[1] === 'load') return Load(ct, rawPtr(a(0)), off, unaligned);
    const ptr = rawPtr(a(0));
    const value = rawFor(ct, a(2));
    const out = Store(ct, ptr, off, value, unaligned);
    return out;
  }
  if (op === 'bitsToF32') return Un(op, T.f64, rawI32(a(0)));
  if (op === 'f32ToBits') return Un(op, T.i32, numValue(a(0)));
  if (op === 'copy') return MemCopy(rawPtr(a(0)), rawPtr(a(1)), rawI32(a(2)));
  if (op === 'fill') return MemFill(rawPtr(a(0)), rawI32(a(1)), rawI32(a(2)));
  if (op === 'ptr')  return JvPtr(generate(scope, args[0]));
  if (op === 'gcBarrier') return GcBarrier(rawPtr(a(0)), rawI32(a(1)));
  if (op === 'gcBarrierValue') {
    const known = knownType(scope, getNodeType(scope, args[2]));
    if (known === TYPES.number || known === TYPES.boolean || known === TYPES.undefined) return null;
    const ptr = rawPtr(a(0));
    const type = rawI32(a(1));
    if (known != null) return GcBarrier(ptr, type);
    const value = a(2);
    const jv = nType(value) === T.jsval ? value : valNumber(value);
    return If(canReferenceCheck(scope, jv), [ GcBarrier(ptr, type) ]);
  }
  throw new Error(`unknown Porffor.IR.${op}`);
};

const generateMallocIntrinsic = (scope, args, typeId = 0) => {
  const bytes = args.length === 0 ? Const(T.i32, pageSize) : generate(scope, args[0]);
  return Alloc(nType(bytes) === T.i32 ? bytes : Convert(T.i32, nType(bytes) === T.jsval ? JvNum(bytes) : bytes, CONVERT_SIGNED), typeId);
};

// hack: depd's wrapfunction builds its param list only for .length, so drop it (length 0)
const depdWrapperBody = (scope, node) => {
  const parts = [];
  const flatten = x => x.type === 'BinaryExpression' && x.operator === '+' ? (flatten(x.left), flatten(x.right)) : parts.push(x);
  flatten(node);
  const values = parts.map(x => knownValue(x));
  const hole = values.indexOf(unknownValue);
  if (hole === -1 || parts[hole].type !== 'Identifier' || values.some((x, i) => i !== hole && typeof x !== 'string')) return unknownValue;
  const before = values.slice(0, hole).join(''), after = values.slice(hole + 1).join('');
  return before === '"use strict"\nreturn function (' && after === ') {log.call(deprecate, message, site)\nreturn fn.apply(this, arguments)\n}' ? before + after : unknownValue;
};

const generateCall = (scope, decl) => {
  if (decl.type === 'NewExpression') decl._new = true;

  let name = decl.callee.name;

  // opt: virtualize IIFEs -> call the generated func by name
  let iifeEnv = null, iifeFunc = null;
  if (decl.callee.type === 'FunctionExpression' || decl.callee.type === 'ArrowFunctionExpression') {
    [ iifeFunc ] = generateFunc(scope, decl.callee, true);
    name = iifeFunc.name;
    if (getClosureSnapshotCaptureNames(iifeFunc).length > 0) iifeEnv = closureEnvFor(scope, iifeFunc);
  }

  if (name?.startsWith('__Porffor_IR_')) {
    if (Prefs.safe) throw new Error('Porffor.IR is not allowed in --safe');
    return generateIRIntrinsic(scope, name.slice(13), decl.arguments);
  }
  if (name === '__Porffor_malloc') return generateMallocIntrinsic(scope, decl.arguments, decl._porfMallocType ?? 0);

  // literal-key generic gets in builtins are member reads too, except constructor (would pull in every used constructor)
  if (globalThis.precompile && (name === '__Porffor_object_get' || name === '__Porffor_regex_getData')) {
    const key = decl.arguments[1];
    if (key?.type === 'Literal' && typeof key.value === 'string' && key.value !== 'constructor') (scope.memberReads ??= new Set()).add(key.value);
  }

  // Number() of nothing is 0, of undefined NaN
  if (decl.callee.name === 'Number' && !decl.callee._resolvedVariable && decl.arguments.length === 0) decl = { ...decl, arguments: [ { type: 'Literal', value: 0 } ] };

  // inline Math.imul of two numbers
  if (name === '__Math_imul' && !decl._new && decl.arguments.length === 2 && decl.arguments.every(x => x.type !== 'SpreadElement' && knownType(scope, getNodeType(scope, x)) === TYPES.number)) {
    const [ a, b ] = generateArgs(scope, decl.arguments).map(x => toUint32(scope, numValue(x)));
    return Box(Convert(T.f64, Convert(T.i32, Bin('*', T.u32, a, b), CONVERT_RANGE_KNOWN | CONVERT_SIGNED), CONVERT_SIGNED), Const(T.i32, TYPES.number));
  }

  // JSON.parse only compiles its reviver path when a reviver can be passed
  if (name === '__JSON_parse' && !globalThis.precompile && (decl.arguments.length > 1 || decl.arguments.some(x => x.type === 'SpreadElement'))) includeBuiltin(scope, '__Porffor_json_reviverUsed');

  if (name?.startsWith('__Porffor_coroutine_'))
    return Call(name, decl.arguments.map(a => generate(scope, a)),
      name === '__Porffor_coroutine_value' || name === '__Porffor_coroutine_callee' ? T.jsval : name === '__Porffor_coroutine_setRaw' ? T.none : T.i32);

  // eval('known/literal string') -> inline the parsed program
  if (!decl._funcIdx && !decl._new && (name === 'eval' || (decl.callee.type === 'SequenceExpression' && decl.callee.expressions.at(-1)?.name === 'eval'))) {
    // semantic parsed sources it knows
    if (decl._evalParsed || decl._evalSyntaxError) {
      if (decl._evalSyntaxError) return internalThrow(scope, 'SyntaxError', decl._evalSyntaxError);
      const parsed = decl._evalParsed;

      if (decl._indirectEval || decl.callee.type === 'SequenceExpression' || decl.optional) {
        // indirect eval: a separate func + scope
        const [ func ] = generateFunc({}, { type: 'ArrowFunctionExpression', body: parsed, expression: true, _noClosureEnv: true, _evalBody: true }, true);
        func.generate();
        return Call(func.index, [], func.retType);
      }

      const oldInEval = scope.inEval;
      scope.inEval = '#completion' + uniqId(scope);
      setCompletion(scope, valUndefined());
      const out = generate(scope, parsed);
      scope.inEval = oldInEval;
      return out;
    }
  }

  // new Function with compile-time-known strings compiles right here
  if (!decl._funcIdx && name === 'Function') {
    const knowns = decl.arguments.map(x => knownValue(x));
    if (knowns.at(-1) === unknownValue) knowns[knowns.length - 1] = depdWrapperBody(scope, decl.arguments.at(-1));
    if (knowns.every(x => x !== unknownValue)) {
      const code = knowns.length ? String(knowns[knowns.length - 1]) : '';
      const fnArgs = knowns.slice(0, -1).map(x => String(x));
      let parsed;
      try {
        parsed = semantic(objectHack(parse(`(function(${fnArgs.join(',')}){${code}})`)), decl._semanticScopes);
        settleStorage(mayHaveBigInt);
      } catch (e) {
        if (e.name === 'SyntaxError') return internalThrow(scope, 'SyntaxError', e.message);
        throw e;
      }
      const fn = parsed.body[0].expression;
      fn.strict = false;
      fn._jsName = 'anonymous';
      return generate(scope, fn);
    }
  }

  // split __X_prototype_method into method name + target
  let protoName, target;
  if (!decl._new && name && name.startsWith('__')) {
    const spl = name.slice(2).split('_');
    protoName = spl[spl.length - 1];
    target = { ...decl.callee };
    target.name = spl.slice(0, -1).join('_');

    if (builtinFuncs['__' + target.name + '_' + protoName]) protoName = null;
    else if (lookupName(scope, target.name)[0] == null && !(target.name in builtinFuncs)) {
      if (lookupName(scope, '__' + target.name)[0] != null || builtinFuncs['__' + target.name]) target.name = '__' + target.name;
      else protoName = null;
    }
  }

  const member = decl.callee;
  if (!decl._new && !name && member.type === 'MemberExpression' && member.object.type !== 'Super' && member.property.type !== 'PrivateIdentifier') {
    protoName = member.computed ? null : member.property.name;
    target = member.object;
  }

  // super.method(): the receiver is this, not the home object's prototype, so no builtin dispatch on it
  if (protoName && target && target.type !== 'Super') {
    const targetKnownType = knownType(scope, getNodeType(scope, target));

    const builtinProtoCands = builtinPrototypeFuncs.get(protoName) ?? [];
    if (!globalThis.precompile && mayBeIterator(targetKnownType)) iteratorDemands.add(protoName);
    if (!decl._protoInternalCall && builtinProtoCands.length > 0) {
      const targetVal = generate(scope, target);
      const runs = decl.arguments.some(runsCode), spreads = decl.arguments.some(x => x.type === 'SpreadElement');
      const targetTmp = reuseNamed(scope, runs && !unwrittenIn(target, decl.arguments[0].start, decl.arguments.at(-1).end) ? snapshot(scope, targetVal) : targetVal);
      const targetIdent = { type: 'Identifier', name: targetTmp[N_A] };

      let calleeMember = decl.callee.type === 'MemberExpression' ? decl.callee : null;
      if (calleeMember?.optional) {
        emitIf(scope, nullish(scope, targetTmp, targetKnownType), () => {
          assign(scope, scope.chainRes, valUndefined());
          stmt(scope, Break(scope.chainLabel));
        });
        calleeMember = { ...calleeMember, optional: false };
      }

      // look the method up before running the arguments, builtins cannot tell if it is replaced
      if (decl.optional && (runs || spreads || globalThis.precompile) && targetKnownType == null && calleeMember) return generate(scope, { ...decl, callee: { ...calleeMember, object: targetIdent }, _protoInternalCall: true });

      // don't duplicate arguments in typeSwitch
      const once = targetKnownType == null && runs && !spreads;
      if (calleeMember && targetKnownType == null && (spreads ? !decl._sharedDispatch : runs)) emitIf(scope, nullish(scope, targetTmp), () => internalThrow(scope, 'TypeError', propertyErrorMessage('read', 'null or undefined', calleeMember)));
      const argIdent = (value, type) => ({ type: 'Identifier', name: reuseNamed(scope, value)[N_A], _type: type });
      const args = once ? generateArgs(scope, decl.arguments).map((x, i) => argIdent(nType(x) === T.f64 ? x : coerceValue(x, T.jsval), getNodeType(scope, decl.arguments[i])))
        : decl.arguments.map(x => isFuncType(x.type) ? argIdent(generate(scope, x), TYPES.function) : x);

      // charCodeAt of a byte string at a number index in range reads the byte inline
      const byteAt = protoName === 'charCodeAt' && args.length === 1 && args[0].type !== 'SpreadElement' && !decl.optional && !decl._sharedDispatch &&
        (targetKnownType == null || targetKnownType === TYPES.bytestring) && !objectHackAssigned.has('__ByteString_prototype_charCodeAt')
        ? reuseNamed(scope, generate(scope, args[0])) : null;
      if (byteAt) args[0] = { type: 'Identifier', name: byteAt[N_A] };

      // the target is already evaluated (targetTmp), so the generic call must not evaluate it again
      const fallbackCall = !calleeMember ? { ...decl, _protoInternalCall: true }
        : { ...decl, callee: { ...calleeMember, object: targetIdent }, arguments: args, _protoInternalCall: true };

      const protoBC = {};
      let typedArrayCall;
      for (const x of builtinProtoCands) {
        // a builtin method the program overwrites is looked up dynamically
        if (objectHackAssigned.has(x)) continue;

        const owner = protoOwnerOf(x);
        // f.call(t, ...args) without a rest array or a Function.prototype.call frame
        const builtinCallNode = x === '__Function_prototype_call' && !args.some(a => a?.type === 'SpreadElement') ? {
          type: 'CallExpression',
          optional: decl.optional,
          callee: targetIdent,
          arguments: args.slice(1),
          _thisArg: args[0] ?? DEFAULT_VALUE
        } : {
          type: 'CallExpression',
          optional: decl.optional,
          callee: { type: 'Identifier', name: x },
          arguments: args,
          _thisArg: targetIdent,
          _protoInternalCall: true,
          _sharedDispatch: decl._sharedDispatch
        };
        // receivers with own state (regexps, typed arrays, maps/sets, functions, generators, wrappers) can shadow their methods
        const shadowable = calleeMember && !globalThis.precompile && definedKeys.has(protoName);
        const shadowed = () => generate(scope, {
          type: 'ConditionalExpression',
          test: { type: 'CallExpression', callee: { type: 'Identifier', name: '__Porffor_object_underlyingIfAny' }, arguments: [ targetIdent ] },
          consequent: fallbackCall,
          alternate: builtinCallNode
        });
        const call = (owner === 'RegExp' || owner === 'TypedArray' || owner === 'Map' || owner === 'Set' || owner === 'Function' || owner === 'Porffor_Generator' || owner === 'Porffor_AsyncGenerator') && shadowable ? shadowed : () => generate(scope, builtinCallNode);

        if (owner === 'TypedArray') {
          typedArrayCall = call;
          continue;
        }

        const t = protoOwnerTypes(owner)[0];
        if (t == null) continue;
        // own props win over Object.prototype methods
        if (t === TYPES.object) {
          includeBuiltin(scope, x);
          continue;
        }
        protoBC[t] = call;
        if (shadowable && primObjAlias[t] && t !== TYPES.bytestring) protoBC[primObjAlias[t]] = shadowed;
      }

      aliasPrimObjsBC(protoBC);

      const dispatch = () => {
        // dispatch on an unknown receiver is shared per method and argument count
        if (targetKnownType == null && calleeMember && !calleeMember.computed && !decl.optional && !decl._sharedDispatch && !globalThis.precompile && (spreads || Object.keys(protoBC).length > 1)) {
          if (spreads) {
            const func = sharedFunc(`((r, a) => r.${protoName}(...a))`);
            return Call(func.index, [ targetTmp, generate(scope, { type: 'ArrayExpression', elements: args, _doNotMarkTypeUsed: true }) ], func.retType);
          }
          const params = decl.arguments.map((_, i) => 'a' + i);
          const func = sharedFunc(`((${[ 'r', ...params ].join(', ')}) => r.${protoName}(${params.join(', ')}))`);
          return Call(func.index, [ targetTmp, ...generateArgs(scope, args).map(x => coerceValue(x, T.jsval)) ], func.retType);
        }

        const entries = Object.keys(protoBC).map(x => [ +x, protoBC[x] ]).sort((a, b) => a[0] - b[0]);
        if (typedArrayCall) entries.push([ TYPED_ARRAY_TYPES, typedArrayCall ]);
        entries.push([ 'default', () => Prefs.neverFallbackBuiltinProto && !decl.optional
          ? internalThrow(scope, 'TypeError', `'${protoName}' proto func tried to be called on a type without an impl`)
          : generate(scope, fallbackCall) ]);

        return typeSwitch(scope, JvType(targetTmp), targetKnownType, entries);
      };
      if (!byteAt) return dispatch();

      const at = numValue(byteAt);
      let inRange = Bin('&&', T.i32, Bin('>=', T.f64, at, Const(T.f64, 0)), Bin('<', T.f64, at, Convert(T.f64, LenGet(JvPtr(targetTmp)))));
      if (!isRawNum(byteAt)) inRange = Bin('&&', T.i32, JvIsNum(byteAt), inRange);
      const out = tmp(scope, T.jsval);
      emitIf(scope, Bin('&&', T.i32, Bin('==', T.i32, JvType(targetTmp), Const(T.i32, TYPES.bytestring)), inRange),
        () => assign(scope, out, valNumber(Convert(T.f64, Load('u8', Bin('+', T.u32, JvPtr(targetTmp), Convert(T.u32, at, CONVERT_RANGE_KNOWN)), 4)))),
        () => assign(scope, out, coerceValue(dispatch(), T.jsval)));
      return out;
    }
  }

  const hasSpread = decl.arguments.some(x => x?.type === 'SpreadElement');
  // spread args go in one array, built after the callee
  const spreadArgs = () => !hasSpread ? null : decl._sharedDispatch ? generate(scope, decl.arguments[0].argument)
    : generate(scope, { type: 'ArrayExpression', elements: decl.arguments, _doNotMarkTypeUsed: true });
  const userArgs = hasSpread ? [] : decl.arguments;

  // super(): construct with the parent, field initializers follow the marker
  if (decl.callee.type === 'Super') {
    const superCtor = reuse(scope, decl.callee._home ? generateSuper(scope, decl.callee) : generate(scope, scope.ast._superClassExpr));
    const spreadArr = spreadArgs();
    const argVals = generateArgs(scope, userArgs);
    emitIf(scope, JvFalsy(builtinCall(scope, '__ecma262_IsConstructor', [ superCtor ])),
      () => internalThrow(scope, 'TypeError', 'Super constructor is not a constructor'));
    const newTarget = reuse(scope, generate(scope, decl.callee._newTarget ?? { type: 'MetaProperty', meta: { name: 'new' }, property: { name: 'target' } }));

    // arrows have no preallocated this, the parent gets a fresh one from new.target
    let thisArg = Local('#this', T.jsval);
    if (!scope.subclass) {
      thisArg = reuse(scope, builtinCall(scope, '__Porffor_object_new', [ Const(T.i32, 4) ]));
      exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototypeFromConstructor', [ thisArg, newTarget ]));
    }

    const res = reuseNamed(scope, CallDynamic(superCtor, thisArg, argVals, newTarget, spreadArr));
    const binding = scope.subclass ? scope.ast._thisBinding && identNode(scope.ast._thisBinding.name) : decl.callee._this._derivedThis;
    if (binding) {
      emitIf(scope, Bin('!=', T.i32, JvType(generate(scope, binding)), Const(T.i32, TYPES.undefined)),
        () => internalThrow(scope, 'ReferenceError', 'Super constructor may only be called once'));
      genStmt(scope, { type: 'AssignmentExpression', operator: '=', left: binding, right: identNode(res[N_A]) });
    }

    if (scope.constr && scope.subclass && !globalThis.precompile) {
      const thisRef = Local('#this', T.jsval);
      const t = reuse(scope, JvType(res));
      emitIf(scope, Bin('&&', T.i32, jvIsObject(res, t), Un('!', T.i32, Eq(true, res, thisRef))), () => {
        const sup = reuseNamed(scope, superCtor);
        const parentProto = generate(scope, getObjProp({ type: 'Identifier', name: sup[N_A] }, 'prototype'));
        const builtinInstance = Bin('&&', T.i32, Bin('&&', T.i32, Bin('!=', T.i32, t, Const(T.i32, TYPES.object)), Bin('!=', T.i32, t, Const(T.i32, TYPES.function))), Bin('!=', T.i32, t, Const(T.i32, TYPES.proxy)));
        emitIf(scope, Bin('||', T.i32, builtinInstance, Eq(true, builtinCall(scope, '__Object_getPrototypeOf', [ res ]), parentProto)), () =>
          exprStmt(scope, builtinCall(scope, '__Object_setPrototypeOf', [ res, builtinCall(scope, '__Object_getPrototypeOf', [ thisRef ]) ])));
        stmt(scope, Assign(thisRef, res));
      });
    }
    if (scope.subclass && hasClosureOwnEnv(scope) && scope.closureOwnThis) mirrorToClosureEnv(scope, '#this', { type: 'ThisExpression' });

    stmt(scope, CLASS_FIELD_INIT_MARKER);
    return res;
  }

  if (name && name in builtinFuncs && builtinFuncs[name].comptime && !decl._noComptime) {
    return builtinFuncs[name].comptime(scope, decl, { generate, getNodeType, knownType, makeString, printStaticStr, createThisArg, exprStmt });
  }

  // resolve the callee to a known user func for a direct call
  let func, directCallEnv = iifeEnv, isBuiltin = false;
  if (decl._funcIdx) func = funcByIndex(decl._funcIdx);
  else {
    const isBuiltinMember = decl.callee._builtinMember && name in builtinFuncs;
    const [ variable, isGlobal ] = decl.callee.type === 'Identifier' && !isBuiltinMember ? lookupName(scope, name) : [];
    // a function bound in an enclosing function is nearer than a global of the same (#N) name
    const isLocal = variable != null && !(isGlobal && hasScopedNamedFunction(scope, name));
    const closureBacked = decl.callee.type === 'Identifier' && (decl.callee._closureFunc || scope.closureCaptures?.[name] || (!decl.callee._skipClosureOwnLocals && scope.closureOwnLocals?.[name]));
    const binding = decl.callee._resolvedVariable?.node ?? scope.closureCaptures?.[name]?.node ?? scope.closureOwnLocals?.[name]?.node;
    if (!isBuiltinMember && closureBacked && name && isFuncType(binding?.type) && directCallOnlyRefs(binding)) {
      func = resolveNamedFunction(scope, name);
      // per-iteration snapshot envs can't be recomputed from the caller's env
      if (getPerIterationClosureCaptureNames(func).length > 0) func = null;
      const owner = decl.callee._closureFunc ?? scope.closureCaptures?.[name]?.func;
      // a fully elided env chain leaves the caller envless; the callee then only has
      // elided captures itself, so it never reads the env
      if (func?.closureAware && owner && (hasClosureOwnEnv(scope) || scope.closureAware)) directCallEnv = generate(scope, closureEnvNode(scope, undefined, owner));
    }
    if (isBuiltinMember) {
      isBuiltin = true;
    } else if (!func && !isLocal && !closureBacked && name) {
      func = resolveNamedFunction(scope, name) ?? globalFuncByName(scope, name);
      if (decl.callee.start != null && !decl.callee._resolvedBinding && !globalThis.precompile && expressionNamed(func)) func = null;
      if (getClosureSnapshotCaptureNames(func).length > 0) directCallEnv = closureEnvFor(scope, func);
      if (!func && name in builtinFuncs) isBuiltin = true;
    }
    if (!func && !isBuiltin && !isLocal && !closureBacked && scope.name === name) func = scope;
    // a named iife's name can resolve to another function of that name
    if (iifeFunc && func) {
      func = iifeFunc;
      directCallEnv = iifeEnv;
    }
  }

  if (isBuiltin && !hasSpread) {
    const f = includeBuiltin(scope, name);
    const argv = generateArgs(scope, userArgs);
    if (decl._new && f.constr === false) return internalThrow(scope, 'TypeError', `${unhackName(name)} is not a constructor`);
    const newTargetVal = decl._new ? materializeFunctionValue(scope, f, false) : null;
    return Call(f.index, buildDirectArgs(scope, decl, f, argv, newTargetVal, decl._thisArg ? reuse(scope, generate(scope, decl._thisArg)) : null), f.retType ?? T.jsval);
  }

  if (func && !hasSpread) {
    // a late body is generated after everything else, so it can see every module's declarations
    if (func.ast?._lateBody) func.referenced = true;
      else func.generate?.();
    if (!decl._new) func.onlyNew = false;

    coroTypeUsed(func);

    // evaluate every arg left-to-right up front, before #this creation (C doesn't order
    // call args), args beyond the callee's arity still run
    const argv = generateArgs(scope, userArgs);
    if (decl._new && func.constr === false) return internalThrow(scope, 'TypeError', `${unhackName(name)} is not a constructor`);
    const newTargetVal = decl._new ? materializeFunctionValue(scope, func, false) : null;
    const args = buildDirectArgs(scope, decl, func, argv, newTargetVal, decl._thisArg ? reuse(scope, generate(scope, decl._thisArg)) : null, directCallEnv);
    const call = Call(func.index, args, func.retType ?? T.jsval);
    if (func.async || func.generator) call[N_C] = argv;
    return call;
  }

  let calleeVal, thisVal = null;
  const callee = decl.callee;
  if (!decl._new && callee.type === 'MemberExpression' && callee.object.type === 'Super') {
    thisVal = reuse(scope, generate(scope, callee.object._this));
    calleeVal = generateSuperMember(scope, callee, thisVal);
  } else if (!decl._new && callee.type === 'MemberExpression') {
    thisVal = reuseBefore(scope, generate(scope, callee.object), decl.arguments);
    calleeVal = generateMember(scope, callee, thisVal);
  } else if (callee.type === 'ChainExpression' && callee.expression.type === 'MemberExpression') {
    // (a?.b)() still calls with a as this
    thisVal = tmp(scope, T.jsval);
    calleeVal = generateChain(scope, callee, member => {
      assign(scope, thisVal, coerceValue(generate(scope, member.object), T.jsval));
      return generateMember(scope, member, thisVal);
    });
  } else {
    calleeVal = generate(scope, decl.callee);
    if (!decl._new) thisVal = decl._thisArg ? reuse(scope, generate(scope, decl._thisArg)) : createThisArg(scope, decl);
  }
  calleeVal = reuseBefore(scope, calleeVal, decl.arguments);

  if (decl.optional) {
    emitIf(scope, nullish(scope, calleeVal), () => {
      assign(scope, scope.chainRes, valUndefined());
      stmt(scope, Break(scope.chainLabel));
    });
  }

  const spreadArr = spreadArgs();
  const argVals = generateArgs(scope, userArgs);

  if (decl._new) {
    emitIf(scope, JvFalsy(builtinCall(scope, '__ecma262_IsConstructor', [ calleeVal ])),
      () => internalThrow(scope, 'TypeError', `${Prefs.d ? exprText(callee) : 'value'} is not a constructor`));
    thisVal = decl._thisArg ? reuse(scope, generate(scope, decl._thisArg)) : createThisArg(scope, decl, calleeVal);
  } else if (Prefs.d) {
    emitIf(scope, Bin('!=', T.i32, JvType(calleeVal), Const(T.i32, TYPES.function)),
      () => internalThrow(scope, 'TypeError', `${exprText(callee)} is not a function`));
  }

  return CallDynamic(calleeVal, coerceValue(thisVal, T.jsval), argVals, decl._new ? calleeVal : null, spreadArr);
};

// derived constructors have no this until super() returns
const derivedThis = (scope, binding) => {
  const value = reuse(scope, generate(scope, binding));
  emitIf(scope, Bin('==', T.i32, JvType(value), Const(T.i32, TYPES.undefined)),
    () => internalThrow(scope, 'ReferenceError', 'Must call super constructor before accessing this'));
  return value;
};

const generateThis = (scope, decl) => {
  // static initializers see the decorated class
  if (decl._classThis) return generate(scope, scope.overrideThis ?? decl._classThis);

  // arrows read the enclosing `this` out of the closure env
  if (decl._closureThisFunc) return generate(scope, closureEnvNode(scope, '#this', decl._closureThisFunc));

  if (scope.overrideThis) return generate(scope, scope.overrideThis);

  if (decl._derivedThis) return derivedThis(scope, decl._derivedThis);
  if (scope.ast?._thisBinding) return derivedThis(scope, identNode(scope.ast._thisBinding.name));

  // ordinary direct calls have a fixed receiver
  if (scope.directCallOnly) return scope.strict
    ? valUndefined()
    : generate(scope, { type: 'Identifier', name: 'globalThis' });

  if (moduleThis(scope)) return valUndefined();

  // a non-constructor, non-method function: `this` is globalThis
  if (!scope.constr && !scope.method) return generate(scope, { type: 'Identifier', name: 'globalThis' });

  // when `this` can't be globalThis, read #this directly
  if (
    (!globalThis.precompile && scope.strict) || // strict mode
    scope._onlyConstr || // inside func that is only constructed
    scope._noGlobalThis || // inside func known to never use globalThis
    decl._noGlobalThis // this generation known to not be globalThis
  ) return Local('#this', T.jsval);

  // defaulted once at entry
  if (scope.thisDefault) return Local('#this', T.jsval);
  const block = scope.body;
  const marker = scope.thisDefault = Symbol('this default');
  block.unshift(marker);
  onFinalize(() => {
    const i = block.indexOf(marker);
    if (i === -1) return;
    const thisv = Local('#this', T.jsval);
    block.splice(i, 1, ...(scope.onlyNew !== false && !scope.referenced ? [] : [
      If(JvNullish(thisv),
        [ Assign(thisv, generate(scope, { type: 'Identifier', name: 'globalThis' })) ],
        [ If(Un('!', T.i32, jvIsObject(thisv, JvType(thisv))), [ Assign(thisv, builtinCall(scope, '__ecma262_ToObject', [ thisv ])) ], null) ])
    ]));
  });
  return Local('#this', T.jsval);
};

// super's base is the prototype of the [[HomeObject]]
const generateSuper = (scope, decl) => builtinCall(scope, '__Object_getPrototypeOf', [
  generate(scope, decl._homeProto ? getObjProp(decl._home, 'prototype') : decl._home)
]);

// super[key] looks up from the base but getters see this
const generateSuperMember = (scope, decl, thisVal = reuse(scope, generate(scope, decl.object._this))) => {
  const key = reuse(scope, generate(scope, getProperty(decl)));
  return builtinCall(scope, '__Porffor_object_getWithReceiver', [ generate(scope, decl.object), key, thisVal ]);
};

// o.#x reads the name's WeakMap, throwing without the element
const privateGet = (scope, prop, obj) =>
  builtinCall(scope, prop._private.kind === 'accessor' ? '__Porffor_private_getAccessor' : '__Porffor_private_get', [ generate(scope, prop._map), obj ]);

const privateSet = (scope, prop, obj, value) => {
  const map = generate(scope, prop._map);
  if (prop._private.kind === 'method') return builtinCall(scope, '__Porffor_private_setMethod', [ map, obj ]);
  return builtinCall(scope, prop._private.kind === 'accessor' ? '__Porffor_private_setAccessor' : '__Porffor_private_set', [ map, obj, value ]);
};

const writeBinding = (scope, binding, value, type) => {
  // classes in field initializers are generated inside the constructor
  const global = binding._variable.func.type === 'Program';
  allocVar(scope, binding.name, global);
  setLocalWithType(scope, binding.name, global, value, false, type);
  if (scope.closureOwnLocals?.[binding.name]) mirrorToClosureEnv(scope, binding.name);
};

const DEFAULT_VALUE = { type: 'Identifier', name: 'undefined' };

const unhackName = name => {
  if (!name) return name;

  if (name.startsWith('__')) return name.slice(2).replaceAll('_', '.');
  return name.replace(/(?!^)#(m\w+|\d+)$/, '');
};

const knownType = (scope, type) => typeof type === 'number' ? type : null;

const typeUsed = (scope, x) => {
  // no BigInt value can exist then, so its type switch cases are dead
  if (x == null || (x === TYPES.bigint && !mayHaveBigInt)) return;
  usedTypes.add(x);
};

// one function for a dispatch many sites would otherwise inline, whose own body takes the inline path
let sharedFuncs;
const sharedFunc = (src, strict = true) => {
  const cacheKey = strict ? src : '#sloppy:' + src;
  if (sharedFuncs.has(cacheKey)) return sharedFuncs.get(cacheKey);
  const fn = semantic(parse(src)).body[0].expression;
  fn.body._sharedDispatch = true;
  fn.strict = strict;
  fn._noClosureEnv = true;
  const [ func ] = generateFunc({}, fn, true);
  func.generate();
  sharedFuncs.set(cacheKey, func);
  return func;
};

const collectAssign = (scope, res, target, value) => {
  const m = mark(scope);
  scope.blockStack.push(target);
  try {
    scope.locals[res[N_A]].pinned = true;
    assign(scope, res, typeof value === 'function' ? value() : value);
  } finally {
    scope.blockStack.pop();
  }
  release(scope, m);
};

// true once no cases are left
const finalizeTypeSwitch = rec => {
  if (rec.types === usedTypes.size) return false;
  rec.types = usedTypes.size;

  const { scope } = rec;
  const prevLabel = scope.chainLabel, prevRes = scope.chainRes;
  scope.chainLabel = rec.chainLabel;
  scope.chainRes = rec.chainRes;
  for (const slot of rec.pinned) slot.pinned = true;
  rec.pinned = [];
  rec.pending = rec.pending.filter(x => {
    if (x.typeIds && !globalThis.precompile && !usesAnyType(x.typeIds)) return true;
    collectAssign(scope, rec.res, x.body, x.value);
    return false;
  });
  scope.chainLabel = prevLabel;
  scope.chainRes = prevRes;
  return rec.pending.length === 0;
};

const typeSwitch = (scope, subject, staticType, bc, fallthrough = false) => {
  if (typeof bc === 'function') bc = bc();
  if (!Array.isArray(bc)) bc = Object.keys(bc)
    .sort((a, b) => a === 'default' ? 1 : b === 'default' ? -1 : +a - +b)
    .map(k => [ k === 'default' ? k : +k, bc[k] ]);

  if (staticType != null) {
    const entry = bc.find(([ types ]) => types === staticType || (Array.isArray(types) && types.includes(staticType))) ?? bc.find(([ types ]) => types === 'default');
    if (!entry) return valUndefined();
    return typeof entry[1] === 'function' ? entry[1]() : entry[1];
  }

  const res = tmp(scope, T.jsval);
  const cases = [], pending = [];
  let def;
  for (const [ types, value ] of bc) {
    const typeIds = types === 'default' ? null : Array.isArray(types) ? types : [ types ];
    const body = [];
    if (typeIds) cases.push([ typeIds, body, fallthrough ]);
      else def = body;
    if (typeIds && !globalThis.precompile && usesAnyType(typeIds)) collectAssign(scope, res, body, value);
      else pending.push({ typeIds, body, value });
  }

  if (pending.length > 0) {
    // deferred case bodies reference temps live now, so branch scratch cannot reuse them
    const pinned = scope.tmpBusy.slice(scope.tmpPinnedFloor).filter(x => !x.deferred);
    if (!globalThis.precompile) {
      for (const slot of pinned) slot.deferred = true;
      scope.tmpPinnedFloor = scope.tmpBusy.length;
    }
    const rec = { scope, res, pending, pinned, chainLabel: scope.chainLabel, chainRes: scope.chainRes, types: -1 };
    if (globalThis.precompile) finalizeTypeSwitch(rec);
    else {
      scope._hasFinalizer = true;
      onFinalize(() => finalizeTypeSwitch(rec));
    }
  }

  stmt(scope, TypeSwitch(subject, cases, def));
  return res;
};

const typeIsOneOf = (type, types) =>
  types.map(t => Bin('==', T.i32, type, Const(T.i32, t))).reduce((a, b) => Bin('|', T.i32, a, b));

const allocVar = (scope, name, global = false, valType = T.jsval, redecl = false) => {
  const target = global ? globals : scope.locals;

  // already declared
  if (name in target) {
    if (redecl) {
      // a redeclaration shadows the old binding: move it aside under a unique name
      target['#redecl_' + name + uniqId(scope)] = target[name];
    } else {
      return name;
    }
  }

  target[name] = { type: valType };
  return name;
};

const getVarMetadata = (scope, name, global = false) => {
  const target = global ? globals : scope.locals;
  return target[name]?.metadata;
};

const setVarMetadata = (scope, name, global = false, metadata = {}) => {
  const target = global ? globals : scope.locals;
  target[name].metadata = metadata;
};

const addVarMetadata = (scope, name, global = false, metadata = {}) => {
  const target = global ? globals : scope.locals;

  target[name].metadata ??= {};
  for (const x in metadata) {
    if (metadata[x] != null) target[name].metadata[x] = metadata[x];
  }
};

const HOIST_DECL = 1;
// module let/const: seen by inner functions only, the module body keeps its tdz
const HOIST_LEXICAL = 2;
const markVarHoists = (scope, body, moduleTop = false) => {
  scope.hoists ??= new Map();

  const mark = (pattern, kind = HOIST_DECL) => {
    if (!pattern) return;
    const add = name => {
      if (scope.topLevel && name in builtinVars) return;
      scope.hoists.set(name, kind);
    };
    if (typeof pattern === 'string') return void add(pattern);

    switch (pattern.type) {
      case 'Identifier': return void add(pattern.name);
      case 'AssignmentPattern': return mark(pattern.left, kind);
      case 'RestElement': return mark(pattern.argument, kind);
      case 'ArrayPattern':
        for (const x of pattern.elements) mark(x, kind);
        return;
      case 'ObjectPattern':
        for (const x of pattern.properties) mark(x.type === 'RestElement' ? x.argument : x.value, kind);
        return;
    }
  };

  const scan = node => {
    if (!node || typeof node !== 'object') return;

    switch (node.type) {
      case 'FunctionDeclaration':
        if (node._writes && node.id) mark(node.id);
        return;

      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'ClassDeclaration':
      case 'ClassExpression':
        return;

      case 'VariableDeclaration':
        if (node.kind === 'var') for (const x of node.declarations) mark(x.id);
        return;
    }

    for (const k in node) {
      if (k[0] === '_') continue;
      const v = node[k];
      if (Array.isArray(v)) for (const x of v) scan(x);
      else scan(v);
    }
  };

  const stmts = body.type === 'Program' || body.type === 'BlockStatement' ? body.body : null;
  if (stmts) for (const x of stmts) {
    if (moduleTop && x.type === 'VariableDeclaration' && x.kind !== 'var') {
      for (const d of x.declarations) mark(d.id, HOIST_LEXICAL);
    }
    // a decorated class's binding holds what its decorators return
    if (moduleTop && x.type === 'ClassDeclaration' && x.decorators.length > 0) mark(x.id, HOIST_LEXICAL);
    scan(x);
  }
};

const materializeHoistedVar = (scope, name) => {
  const global = scope.topLevel;
  allocVar(scope, name, global);
  return global ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval);
};

const lookupHoistedVar = (scope, name) => {
  if (scope.hoists?.get(name) === HOIST_DECL) return materializeHoistedVar(scope, name);

  for (let cursor = scope.parentFunc; cursor; cursor = cursor.parentFunc) {
    if (cursor.topLevel && cursor.hoists?.has(name)) return materializeHoistedVar(cursor, name);
  }
};

const typeAnnoToPorfType = x => {
  if (!x) return null;
  if (TYPES[x.toLowerCase()] != null) return TYPES[x.toLowerCase()];

  switch (x) {
    case 'i32':
    case 'i64':
    case 'f64':
      return TYPES.number;
  }

  return null;
};
const typeAnnoToIrType = x => {
  switch (x) {
    case 'i32': return T.i32;
    case 'i64': return T.i64;
    case 'f64': return T.f64;
  }
  return null;
};

const extractTypeAnnotation = (decl, unwrapPromise = false) => {
  let a = decl;
  // a function type's annotation is its return type, a type predicate's the narrowed type
  while (a.typeAnnotation && a.type !== 'TSFunctionType' && a.type !== 'TSConstructorType' && a.type !== 'TSTypePredicate') a = a.typeAnnotation;
  if (unwrapPromise && a.type === 'TSTypeReference' && a.typeName?.name === 'Promise') a = a.typeParameters?.params?.[0];
  if (!a) return {};

  let types = null, type = null, irType = null;
  if (a.typeName) {
    type = a.typeName.name;
  }
  if (a.type === 'TSFunctionType' || a.type === 'TSConstructorType') type = 'function';
  if (a.type === 'TSTypePredicate') type = a.asserts ? 'undefined' : 'boolean';
  if (type == null && a.type.endsWith('Keyword')) {
    type = a.type.slice(2, -7).toLowerCase();
    if (type === 'void') type = 'undefined';
  } else if (a.type === 'TSArrayType') {
    type = 'array';
  } else if (a.type === 'TSUnionType') {
    types = [];
    for (const x of a.types) {
      const inner = extractTypeAnnotation(x);
      if (inner.types) for (const t of inner.types) {
        if (!types.includes(t)) types.push(t);
      }
    }
  }

  irType = typeAnnoToIrType(type);
  type = typeAnnoToPorfType(type);

  if (!types && type != null) types = [ type ];

  // outside precompile, string means string|bytestring and object any non-primitive (arrays, functions, proxies)
  if (!globalThis.precompile && type === TYPES.string) {
    type = null;
    types = [ TYPES.string, TYPES.bytestring ];
  }
  if (!globalThis.precompile && type === TYPES.object) type = types = null;

  return { type, types, irType };
};

const setLocalWithType = (scope, name, isGlobal, decl, tee = false, overrideType = undefined) => {
  const metadata = scope.locals[name]?.metadata;
  // assigning to an annotated local is `value as T`
  if (metadata?.typeAnnotation && !Array.isArray(decl) && decl.type !== 'TSAsExpression')
    decl = { type: 'TSAsExpression', expression: decl, typeAnnotation: metadata.typeAnnotation };
  const known = overrideType ?? metadata?.type ?? (Array.isArray(decl) ? null : getNodeType(scope, decl));
  if (!Array.isArray(decl) && known != null && known !== TYPES.undefined && known !== TYPES.number && known !== TYPES.boolean &&
      decl.type === 'CallExpression' && (decl.callee.name === '__Porffor_malloc' ||
        (decl.callee.type === 'MemberExpression' && decl.callee.object.name === 'Porffor' && decl.callee.property.name === 'malloc')))
    decl._porfMallocType = known;
  // promote to raw f64 only when semantic write analysis proved every visible write numeric
  if (!isGlobal && known === TYPES.number && scope.locals[name]?.type === T.jsval &&
      (metadata?.type === TYPES.number || metadata?.storageType === TYPES.number) &&
      !scope.closureOwnLocals?.[name] && !scope.closureCaptures?.[name] && !metadata?.read && !metadata?.param) {
    scope.locals[name].type = metadata.storageInt ? T.i32 : T.f64;
  }
  // a jsval write fixes the representation, later writes must not promote it
  if (metadata && scope.locals[name]?.type === T.jsval) metadata.read = true;
  const ref = isGlobal ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval);
  const value = Array.isArray(decl) ? decl : generate(scope, decl, name);
  if (known != null && known !== TYPES.undefined && known !== TYPES.number && known !== TYPES.boolean) {
    const alloc = nKind(value) === K.Alloc ? value :
      (nKind(value) === K.Box && nKind(value[N_A]) === K.Alloc ? value[N_A] : null);
    if (alloc != null && alloc[N_B] === 0) alloc[N_B] = known;
  }
  setType(scope, name, known);
  assign(scope, ref, nType(ref) === T.jsval ? (nType(value) === T.jsval ? value : known != null && known !== TYPES.number ? valOf(value, known) : valNumber(value))
    : nType(ref) === nType(value) ? value
    : nType(ref) === T.f64 ? numValue(value)
    : nType(ref) === T.ptr ? JvPtr(value)
    : coerceValue(value, nType(ref)));
  return tee ? (nType(ref) === T.f64 ? valNumber(ref) : ref) : undefined;
};

const setDefaultFuncName = (decl, name) => {
  if (decl.id) return;

  if (decl.type === 'ClassExpression') {
    for (const x of decl.body.body) {
      if (x.static && x.key.name === 'name') return;
    }
  }

  name = name.split('#')[0];
  decl.id = { type: 'Identifier', name };
  decl._porfDefaultName = true;
};

const generatePatternDstr = (scope, tmpPrefix, pattern, init, defaultValue, emit) => {
  const tmpName = tmpPrefix + uniqId(scope);
  generateVarDstr(scope, 'const', tmpName, init, defaultValue, false);

  const tmpRef = Local(tmpName, scope.locals[tmpName]?.type ?? T.jsval);
  if (pattern.type === 'ArrayPattern') {
    const known = knownType(scope, getType(scope, tmpName));
    // (utf-16) strings iterate code points, so are not indexed directly
    const rec = iteratorRecord(scope, tmpRef, known, [ TYPES.array, TYPES.bytestring ]);
    const recNode = rec && identNode(rec[N_A]);
    const iterCall = name => ({ type: 'CallExpression', callee: identNode(name), arguments: [ recNode ] });
    const read = (indexed, iterated) => {
      if (!rec) return indexed;
      if (known != null) return iterated;
      const test = { type: 'BinaryExpression', operator: '!==', left: recNode, right: identNode('undefined') };
      return { type: 'ConditionalExpression', test, consequent: iterated, alternate: indexed };
    };

    // defaults and non-name targets can grow the array, stay done once past its end
    const doneName = pattern.elements.some(e => e && e.type !== 'Identifier' && !(e.type === 'RestElement' && e.argument.type === 'Identifier')) ? '#dstr_done' + uniqId(scope) : null;
    if (doneName) generateVarDstr(scope, 'let', doneName, { type: 'Literal', value: false }, undefined, false);
    const indexedAt = i => {
      const element = memberNode(identNode(tmpName), { type: 'Literal', value: i }, true);
      if (!doneName) return element;
      return {
        type: 'ConditionalExpression',
        test: { type: 'LogicalExpression', operator: '||', left: identNode(doneName), right: { type: 'BinaryExpression', operator: '>=', left: { type: 'Literal', value: i }, right: memberNode(identNode(tmpName), identNode('length')) } },
        consequent: { type: 'SequenceExpression', expressions: [ { type: 'AssignmentExpression', operator: '=', left: identNode(doneName), right: { type: 'Literal', value: true } }, identNode('undefined') ] },
        alternate: element
      };
    };

    let i = 0;
    const elements = pattern.elements.slice();
    for (const e of elements) {
      if (!e) {
        if (rec) genStmt(scope, read(identNode('undefined'), iterCall('__Porffor_iterator_skip')));
        i++;
        continue;
      }

      if (e.type === 'RestElement') {
        if (e.argument.type === 'ArrayPattern' && !rec) {
          elements.push(...e.argument.elements);
        } else {
          const slice = {
            type: 'CallExpression',
            callee: { type: 'Identifier', name: '__Array_prototype_slice' },
            arguments: [
              { type: 'Literal', value: i }
            ],
            _thisArg: identNode(tmpName),
            _protoInternalCall: true
          };
          emit(e.argument, read(doneName ? { type: 'ConditionalExpression', test: identNode(doneName), consequent: { type: 'ArrayExpression', elements: [] }, alternate: slice } : slice,
            iterCall('__Porffor_iterator_rest')));
        }

        continue;
      }

      emit(e.type === 'AssignmentPattern' ? e.left : e,
        read(indexedAt(i), iterCall('__Porffor_iterator_step')),
        e.type === 'AssignmentPattern' ? e.right : undefined);

      i++;
    }

    if (rec) closeIterator(scope, rec);
  } else if (pattern.type === 'ObjectPattern') {
    emitIf(scope, nullish(scope, tmpRef, getType(scope, tmpName)),
      () => internalThrow(scope, 'TypeError', 'Cannot object destructure undefined or null'));

    const usedProps = [];
    const hasRest = pattern.properties.at(-1)?.type === 'RestElement';
    for (const prop of pattern.properties) {
      if (prop.type == 'Property') {
        let key = prop.key;
        // the rest excludes computed keys as property keys, evaluated once
        if (hasRest && prop.computed) {
          const keyName = '#dstr_key' + uniqId(scope);
          generateVarDstr(scope, 'const', keyName, { type: 'CallExpression', callee: identNode('__ecma262_ToPropertyKey'), arguments: [ key ] }, undefined, false);
          key = identNode(keyName);
        }
        usedProps.push(prop.computed ? key : getProperty(prop, true));

        const memberComputed = prop.computed || prop.key.type === 'Literal';
        emit(prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value,
          memberNode(identNode(tmpName), key, memberComputed),
          prop.value.type === 'AssignmentPattern' ? prop.value.right : undefined);
      } else if (prop.type === 'RestElement') {
        emit(prop.argument, {
          type: 'CallExpression',
          callee: { type: 'Identifier', name: '__Porffor_object_rest' },
          arguments: [
            { type: 'ObjectExpression', properties: [] },
            identNode(tmpName),
            ...usedProps
          ]
        });
      }
    }
  }
};

const generateVarDstr = (scope, kind, pattern, init, defaultValue, global) => {
  pattern = identNode(pattern);

  const topLevel = scope.topLevel;
  if (pattern.type === 'Identifier') {
    const name = pattern.name;
    if (pattern._boxed) {
      // the box exists before the initializer runs, closures in it snapshot the box too
      generateVarDstr(scope, kind, { ...pattern, _boxed: false }, { type: 'ObjectExpression', properties: [] }, undefined, global);
      const value = memberNode(pattern, identNode('v'));
      const write = x => {
        if (isFuncType(x.type)) setDefaultFuncName(x, name);
        genStmt(scope, { type: 'AssignmentExpression', operator: '=', left: value, right: x });
      };
      if (init) write(init);
      if (defaultValue) emitIf(scope, Bin('==', T.jsval, generate(scope, value), valUndefined()), () => write(defaultValue));
      return valUndefined();
    }

    // redeclarations share the last one's writes
    const binding = pattern._variable?.node ?? pattern;

    if (init?.type === 'ClassExpression' && (init.decorators.length > 0 || init._inLoop)) setDefaultFuncName(init, name);
    else if (init && isFuncType(init.type)) {
      // opt: declare directly from the function expression
      setDefaultFuncName(init, name);
      init._varInit = true;
      // static elements may use the var before it is assigned
      if (kind === 'var' && init.type === 'ClassExpression') allocVar(scope, name, global);
      const [ func ] = generateFunc(scope, init, true);
      pattern._func = func;
      if (pattern._tdzCheck) tdzInit(scope, name);
      // direct calls resolve the binding through its scope, not a program-wide name another function may share
      bindNamedFunction(scope, name, func);

      const funcName = init.id?.name;
      if (name !== funcName && funcName in funcIndex) {
        setFuncIndex(name, funcIndex[funcName]);
        delete funcIndex[funcName];
      }

      // an earlier-generated function already read the hoisted global
      const hoistRead = global && name in globals;
      // globalThis gets a var's function as is when it has no global, let/const never
      if (!hoistRead && directCallOnlyFunctionBinding(scope, kind, name, pattern, func)) {
        func.varBound = kind !== 'var';
        return valUndefined();
      }
      func.varBound = true;

      // var/let function exprs need their binding value immediately (e.g. constructor .prototype reads), const stays lazy
      if (kind !== 'const' || hoistRead || hasClosureCaptures(func) || scope.closureOwnLocals?.[name]) {
        allocVar(scope, name, global);
        setVarMetadata(scope, name, global, { kind, writes: binding._writes, foreignWrite: binding._foreignWrite });
        setLocalWithType(scope, name, global, materializeFunctionValue(scope, func), false, TYPES.function);
      }

      // mirror the binding into the closure env when an inner closure captures it
      if (scope.closureOwnLocals?.[name]) mirrorToClosureEnv(scope, name);

      return valUndefined();
    }

    if (defaultValue && isFuncType(defaultValue.type)) {
      setDefaultFuncName(defaultValue, name);
    }

    if (topLevel && name in builtinVars) {
      if (kind !== 'var') return internalThrow(scope, 'SyntaxError', `Identifier '${unhackName(name)}' has already been declared`);
      if (!init) return valUndefined();

      allocVar(scope, name, global);
      setVarMetadata(scope, name, global, { kind });
      setLocalWithType(scope, name, global, init);
      return valUndefined();
    }

    const typed = typedInput && pattern.typeAnnotation && extractTypeAnnotation(pattern);
    const redecl = name in (global ? globals : scope.locals);
    allocVar(scope, name, global, typed?.irType ?? T.jsval);

    const metadata = { kind, writes: binding._writes, foreignWrite: binding._foreignWrite };
    if (pattern._appended) metadata.appended = true;
    // read before any write it can observe undefined, so no raw slot
    if (pattern._storageType != null && !(pattern._uninitialized && pattern._storageHazardRef)) {
      metadata.storageType = pattern._storageType;
      if (pattern._storageInt) metadata.storageInt = true;
    }
    if (redecl) {
      // a redeclaration is a new binding sharing the slot: drop stale type info, but pin
      // the value type (read) as earlier IR may already reference the local
      const oldMd = (global ? globals : scope.locals)[name].metadata;
      if (oldMd) {
        delete oldMd.type;
        delete oldMd.types;
        delete oldMd.typeAnnotation;
        delete oldMd.storageType;
      }
      addVarMetadata(scope, name, global, { ...metadata, read: true });
    } else {
      setVarMetadata(scope, name, global, metadata);
    }
    if (typed) addVarMetadata(scope, name, global, { ...typed, typeAnnotation: pattern.typeAnnotation });

    if (init) {
      setLocalWithType(scope, name, global, init, false, typed?.type);

      if (defaultValue) {
        const ref = global ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval);
        const doDefault = () => {
          assign(scope, ref, coerceValue(generate(scope, defaultValue, name), nType(ref)));
          setType(scope, name, getNodeType(scope, defaultValue), true);
        };
        const st = getType(scope, name);
        if (st === TYPES.undefined) doDefault();
        else if (st == null) emitIf(scope, Bin('==', T.jsval, ref, valUndefined()), doDefault);
      }
    } else {
      // a let is undefined at its declaration, again on every loop iteration
      const ref = global ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval);
      if (kind === 'let' && !typed && nType(ref) === T.jsval) assign(scope, ref, valUndefined());
      setInferred(scope, name, null, global);
    }

    if (scope.closureOwnLocals?.[name] && (init || (!redecl && kind !== 'var'))) {
      mirrorToClosureEnv(scope, name, init ? closureLocalReadNode(name) : DEFAULT_VALUE);
    }
    if (pattern._tdzCheck) tdzInit(scope, name);

    return valUndefined();
  }

  if (pattern.type === 'ArrayPattern') {
    generatePatternDstr(scope, '#destructure', pattern, init, defaultValue,
      (target, value, def) => generateVarDstr(scope, kind, target, value, def, global));
    return valUndefined();
  }

  if (pattern.type === 'ObjectPattern') {
    generatePatternDstr(scope, '#destructure', pattern, init, defaultValue,
      (target, value, def) => generateVarDstr(scope, kind, target, value, def, global));
    return valUndefined();
  }
};

const generatePatternAssign = (scope, pattern, init, defaultValue) => {
  pattern = identNode(pattern);

  if (pattern.type === 'Identifier' && defaultValue && isFuncType(defaultValue.type)) {
    setDefaultFuncName(defaultValue, pattern.name);
  }

  if (pattern.type === 'MemberExpression' && init?.type === 'MemberExpression' &&
      pattern.object.type !== 'Super' && pattern.property.type !== 'PrivateIdentifier') {
    // a.b = c.d: bind source key, target object and property up-front for evaluation order
    const id = uniqId(scope);
    const sourceKeyName = '#assign_source_key' + id;
    const targetObjectName = '#assign_target_obj' + id;
    const targetPropertyName = '#assign_target_prop' + id;
    const rhsName = '#assign_value' + id;

    generateVarDstr(scope, 'const', sourceKeyName, {
      type: 'CallExpression',
      callee: { type: 'Identifier', name: '__ecma262_ToPropertyKey' },
      arguments: [ getProperty(init) ]
    }, undefined, false);
    generateVarDstr(scope, 'const', targetObjectName, pattern.object, undefined, false);
    generateVarDstr(scope, 'const', targetPropertyName, getProperty(pattern), undefined, false);
    generateVarDstr(scope, 'const', rhsName,
      memberNode(init.object, identNode(sourceKeyName), true), defaultValue, false);
    genStmt(scope, {
      type: 'AssignmentExpression',
      operator: '=',
      left: memberNode(identNode(targetObjectName), identNode(targetPropertyName), true),
      right: identNode(rhsName)
    });
    return valUndefined();
  }

  if (pattern.type === 'Identifier' || pattern.type === 'MemberExpression') {
    let right = init;

    if (defaultValue) {
      const tmpName = '#assign' + uniqId(scope);
      generateVarDstr(scope, 'const', tmpName, init, undefined, false);
      right = {
        type: 'ConditionalExpression',
        test: {
          type: 'BinaryExpression',
          operator: '===',
          left: identNode(tmpName),
          right: identNode('undefined')
        },
        consequent: defaultValue,
        alternate: identNode(tmpName)
      };
    }

    genStmt(scope, {
      type: 'AssignmentExpression',
      operator: '=',
      left: pattern,
      right
    });
    return valUndefined();
  }

  if (pattern.type === 'ArrayPattern') {
    generatePatternDstr(scope, '#assign_dstr', pattern, init, defaultValue,
      (target, value, def) => generatePatternAssign(scope, target, value, def));
    return valUndefined();
  }

  if (pattern.type === 'ObjectPattern') {
    generatePatternDstr(scope, '#assign_dstr', pattern, init, defaultValue,
      (target, value, def) => generatePatternAssign(scope, target, value, def));
    return valUndefined();
  }
};

const generateVar = (scope, decl) => {
  const global = scope.topLevel;

  for (const x of decl.declarations) {
    const m = mark(scope);
    // var initializers inside with statements assign through them
    generateVarDstr(scope, decl.kind, x.id, x.id._withs ? undefined : x.init, undefined, global);
    if (x.id._withs && x.init) genStmt(scope, { type: 'AssignmentExpression', operator: '=', left: x.id, right: x.init });
    release(scope, m);
  }

  return valUndefined();
};

const getProperty = (decl, forceValueStr = false) => {
  const prop = decl.property ?? decl.key;
  if (decl.computed) return prop;

  if (prop.name != null) return {
    type: 'Literal',
    value: prop.name,
  };

  if (forceValueStr && prop.value != null) return {
    ...prop,
    value: prop.value.toString()
  };

  return prop;
};

const propertyNameForError = decl => {
  const prop = getProperty(decl, true);
  if (prop.type === 'Literal' && prop.value !== undefined) return String(prop.value);

  const value = knownValue(prop);
  if (value !== unknownValue && value !== undefined) return String(value);
};

const exprText = node => {
  if (node.type === 'Identifier') return unhackName(node.name);
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression' && !node.computed) return `${exprText(node.object)}.${node.property.name}`;
  if (node.type === 'MemberExpression' && node.property.type === 'Literal') return `${exprText(node.object)}[${JSON.stringify(node.property.value)}]`;
  return '(intermediate value)';
};

const propertyErrorMessage = (action, target, decl) => {
  if (Prefs.d && decl) {
    const name = propertyNameForError(decl);
    const object = exprText(decl.object);
    return `Cannot ${action} property ${name != null ? `'${name}' ` : ''}of ${target}` + (object !== '(intermediate value)' ? ` (${object})` : '');
  }
  return `Cannot ${action} property of ${target}`;
};

const globalThisBindingName = (scope, decl) => {
  if (decl.type !== 'MemberExpression') return;
  const viaThis = decl.object.type === 'ThisExpression' && scope.topLevel && !Prefs.module;
  if (!viaThis && (decl.object.type !== 'Identifier' || decl.object.name !== 'globalThis' || decl.object._resolvedBinding)) return;

  const name = propertyNameForError(decl);
  // top-level this only reaches declared globals, the rest stay plain properties
  if (viaThis && name != null && lookupName(scope, name)[0] == null && lookupHoistedVar(scope, name) == null) return;
  // only script vars and functions are global object properties
  if (name == null || moduleVars.has(name)) return;
  const kind = scriptVariables?.[name]?.kind ?? lookupName(scope, name)[0]?.metadata?.kind;
  if (kind != null && kind !== 'var') return;
  if (/^[A-Za-z_$][0-9A-Za-z_$]*$/.test(name) && !(name in builtinVars)) return name;
};

const bindMemberTarget = (scope, member, prefix, coerceKey = false) => {
  const id = uniqId(scope);
  const objName = prefix + 'obj' + id;
  if (member.object.type !== 'Super') generateVarDstr(scope, 'const', objName, member.object, undefined, false);

  let property = member.property;
  if (member.computed && member._closureSlot == null) {
    const keyName = prefix + 'key' + id;
    generateVarDstr(scope, 'const', keyName, member.property, undefined, false);
    property = identNode(keyName);
    if (coerceKey && knownType(scope, getType(scope, keyName)) !== TYPES.number) {
      // a nullish base throws before its key is converted
      if (member.object.type !== 'Super') emitIf(scope, nullish(scope, generate(scope, identNode(objName)), knownType(scope, getType(scope, objName))), () => internalThrow(scope, 'TypeError', 'Cannot read properties of null or undefined'));
      generateVarDstr(scope, 'const', keyName + 'p', {
        type: 'ConditionalExpression',
        test: { type: 'BinaryExpression', operator: '===', left: { type: 'UnaryExpression', operator: 'typeof', prefix: true, argument: property }, right: { type: 'Literal', value: 'number' } },
        consequent: property,
        alternate: { type: 'CallExpression', callee: identNode('__ecma262_ToPropertyKey'), arguments: [ property ] }
      }, undefined, false);
      property = identNode(keyName + 'p');
    }
  }

  return memberNode(member.object.type === 'Super' ? member.object : identNode(objName), property, member.computed, {
    _closureSlot: member._closureSlot,
    _skipChainDepth: member._skipChainDepth
  });
};

const isIdentAssignable = (scope, name, op = '=') => {
  if (!scope.strict && op === '=') return true;

  if (lookupName(scope, name)[0] != null || scope.closureCaptures?.[name] || scope.closureOwnLocals?.[name]) return true;

  if (lookupHoistedVar(scope, name) != null) return true;

  if (hasFuncWithName(name) && scope.name !== name) return true;

  return false;
};

// todo: generate this array procedurally
const builtinPrototypeGets = ['size', 'description', 'byteLength', 'byteOffset', 'buffer', 'detached', 'resizable', 'growable', 'maxByteLength', 'name', 'message', 'constructor', 'source', 'flags', 'global', 'ignoreCase', 'multiline', 'dotAll', 'unicode', 'sticky', 'hasIndices', 'unicodeSets', 'lastIndex', 'disposed'];

const ctHash = prop => {
  if (!Prefs.ctHash || !prop || prop.computed || prop.optional) return null;

  prop = prop.property.name;
  // typed arrays treat Infinity and NaN as numeric keys
  if (!prop || prop === '__proto__' || prop === 'Infinity' || prop === 'NaN' || !byteStringable(prop)) return null;

  let i = 0;
  const len = prop.length;
  let hash = 374761393;

  const rotl = (n, k) => (n << k) | (n >>> (32 - k));
  const read = () => (prop.charCodeAt(i + 3) << 24 | prop.charCodeAt(i + 2) << 16 | prop.charCodeAt(i + 1) << 8 | prop.charCodeAt(i));

  for (; i + 4 <= len; i += 4) {
    hash = Math.imul(rotl(hash + Math.imul(read(), 3266489917), 17), 668265263);
  }

  let tail = 0;
  if (i < len) tail |= prop.charCodeAt(i);
  if (i + 1 < len) tail |= prop.charCodeAt(i + 1) << 8;
  if (i + 2 < len) tail |= prop.charCodeAt(i + 2) << 16;
  if (i < len) hash = Math.imul(rotl(hash + Math.imul(tail, 3266489917), 17), 668265263);

  hash = Math.imul(hash ^ (hash >>> 15), 2246822519);
  hash = Math.imul(hash ^ (hash >>> 13), 3266489917);
  return (hash ^ (hash >>> 16));
};


// node can't change a variable
const runsNoCode = (scope, node) => {
  const t = node.type;
  return t === 'Literal' || (t === 'Identifier' && !ifIdentifierErrors(scope, node)) || t === 'ThisExpression';
};

// a binding only its own function writes is unchanged by from..to unless it writes it or suspends
let dynamicScope, suspendAt;
const unwrittenIn = (ident, from, to) => {
  const v = !dynamicScope && ident?.type === 'Identifier' && ident._resolvedVariable;
  if (!v || v.node._foreignWrite || v.inParams || typeof from !== 'number' || typeof to !== 'number') return false;
  if (v.kind !== 'let' && (v.kind !== 'var' || v.scope?.type === 'Program')) return false;
  return !v.node._writeAt?.some(x => x >= from && x < to) && !suspendAt.some(x => x >= from && x < to);
};

// x @= y reads x before y, which may reassign it (x += (x = 1))
const readBeforeRight = (scope, cur, right, target = null) => runsNoCode(scope, right) || unwrittenIn(target, right.start, right.end) ? cur : snapshot(scope, cur);

// copy reads a later argument may change (f(x, x++))
const generateArgs = (scope, args) => {
  let last = args.length - 1;
  while (last >= 0 && runsNoCode(scope, args[last])) last--;
  return args.map((a, i) => i < last && !unwrittenIn(a, args[i + 1].start, args[last].end) ? snapshot(scope, generate(scope, a)) : reuse(scope, generate(scope, a)));
};

// too big or stateful to repeat per type
const CODE_NODES = new Set([ 'CallExpression', 'NewExpression', 'ImportExpression', 'TaggedTemplateExpression', 'AssignmentExpression', 'UpdateExpression', 'AwaitExpression', 'YieldExpression',
  'FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression' ]);
const runsCode = node => findAny(node, n => CODE_NODES.has(n.type));

// obj[key] op= right, with right generated once
const generateSplitAssign = (scope, decl, op, object, property, objectKnown, propertyKnown) => {
  const obj = tmp(scope, T.jsval, coerceValue(object, T.jsval)), key = tmp(scope, T.jsval, coerceValue(property, T.jsval));
  if (propertyKnown !== TYPES.number) {
    // a nullish base throws before its key is converted
    emitIf(scope, nullish(scope, obj, objectKnown), () => internalThrow(scope, 'TypeError', 'Cannot read properties of null or undefined'));
    emitIf(scope, Un('!', T.i32, JvIsNum(key)), () => assign(scope, key, builtinCall(scope, '__ecma262_ToPropertyKey', [ key ])));
  }
  const name = (value, type) => ({ type: 'Identifier', name: reuseNamed(scope, value)[N_A], _type: type });
  const target = memberNode(name(obj, objectKnown), name(key, propertyKnown), true);

  const cur = tmp(scope, T.jsval), res = tmp(scope, T.jsval);
  const read = () => assign(scope, cur, coerceValue(generate(scope, target), T.jsval));
  const write = value => generate(scope, { type: 'AssignmentExpression', operator: '=', left: target, right: name(value) });
  const rightType = knownType(scope, getNodeType(scope, decl.right));
  const right = () => reuse(scope, coerceValue(generate(scope, decl.right), T.jsval));

  // only plain objects hold ropes
  if (op === '+' && objectKnown == null && rightType !== TYPES.number) {
    const isObject = Bin('==', T.i32, JvType(obj), Const(T.i32, TYPES.object));
    const hash = tmp(scope, T.i32);
    emitIf(scope, isObject, () => {
      assign(scope, key, builtinCall(scope, '__ecma262_ToPropertyKey', [ key ]));
      assign(scope, hash, builtinCall(scope, '__Porffor_object_hash', [ key ], T.i32));
      assign(scope, cur, builtinCall(scope, '__Porffor_object_getAppend', [ obj, key, hash, Const(T.i32, 0) ]));
    }, read);
    const r = right();
    emitIf(scope, isObject,
      () => assign(scope, res, ropeMemberStore(scope, obj, key, hash, cur, r, rightType, scope.strict, value => builtinCall(scope, scope.strict ? '__Porffor_object_setStrict' : '__Porffor_object_set', [ obj, key, value ]))),
      () => assign(scope, res, coerceValue(write(performOp(scope, op, cur, r, null, rightType)), T.jsval)));
    return builtinCall(scope, '__Porffor_rope_flat', [ res ]);
  }

  read();
  return write(performOp(scope, op, cur, right(), null, rightType));
};

const generateAssign = (scope, decl, valueUnused = false) => {
  // NamedEvaluation, not for parenthesized targets
  if (decl.left.type === 'Identifier' && decl.left._resolvedVariable && decl.left.start === decl.start && isFuncType(decl.right.type) && [ '=', '||=', '&&=', '??=' ].includes(decl.operator)) setDefaultFuncName(decl.right, decl.left.name);

  if (decl.left._tdz) {
    if (decl.operator === '=') exprStmt(scope, generate(scope, decl.right));
    return internalThrow(scope, 'ReferenceError', `Cannot access '${unhackName(decl.left.name)}' before initialization`);
  }
  if (decl.left._tdzCheck) tdzCheck(scope, decl.left.name);

  // const assignment throws after the right side runs
  if (decl.left.type === 'Identifier' && decl.left._resolvedVariable?.kind === 'const') {
    const op = assignmentOp(decl.operator), check = logicalChecks[op];
    const fail = () => internalThrow(scope, 'TypeError', `Cannot assign to constant variable ${unhackName(decl.left.name)}`);
    if (check) {
      const cur = reuse(scope, coerceValue(generate(scope, decl.left), T.jsval));
      emitIf(scope, check(scope, cur, getNodeType(scope, decl.left)), () => {
        exprStmt(scope, generate(scope, decl.right));
        fail();
      });
      return cur;
    }
    exprStmt(scope, op === '=' ? generate(scope, decl.right)
      : performOp(scope, op, readBeforeRight(scope, generate(scope, decl.left), decl.right), generate(scope, decl.right), getNodeType(scope, decl.left), getNodeType(scope, decl.right)));
    return fail();
  }

  if (decl.left.type === 'Identifier' && decl.left._selfBinding) {
    if (scope.strict || decl.left._classBinding) return internalThrow(scope, 'TypeError', `Cannot assign to constant variable ${decl.left.name}`);

    const v = generate(scope, decl.right);
    if (valueUnused) { exprStmt(scope, v); return valUndefined(); }
    return v;
  }

  if (decl.left.type === 'Identifier' && ((decl.left._closureFunc && !(decl.left.name in scope.locals)) || scope.closureOwnLocals?.[decl.left.name])) {
    return generateAssign(scope, {
      ...decl,
      left: closureEnvNode(scope, decl.left.name, decl.left._closureFunc ?? scope.ast),
      _appended: decl.left._resolvedVariable?.node._appended
    }, valueUnused);
  }

  const { type, name } = decl.left;
  let [ local, isGlobal ] = lookupName(scope, name);
  if (local === undefined && type === 'Identifier' && lookupHoistedVar(scope, name)) {
    [ local, isGlobal ] = lookupName(scope, name);
  }
  // a variable of a module whose unit comes later
  if (local === undefined && type === 'Identifier' && moduleVars.has(name)) {
    allocVar(scope, name, true);
    [ local, isGlobal ] = lookupName(scope, name);
  }

  const op = assignmentOp(decl.operator);
  const compound = (cur, curType = null) => performOp(scope, op, readBeforeRight(scope, cur, decl.right), generate(scope, decl.right), curType, getNodeType(scope, decl.right));

  // logical assignment ops short-circuit: x @= y is x @ (x = y), NOT x = x @ y
  // (the store only happens on the branch that evaluates the right)
  const check = logicalChecks[op];
  if (check) {
    if (local !== undefined) {
      // fast path: conditional in-place store, the var itself is the result: if (check(x)) x = y
      const ref = isGlobal ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval);
      const cond = check(scope, ref, getType(scope, name));
      const type = knownType(scope, getNodeType(scope, decl));
      emitIf(scope, cond, () => setLocalWithType(scope, name, isGlobal, decl.right));
      // the store is conditional, so the right's type isn't the variable's
      setInferred(scope, name, type, isGlobal);
      return valueUnused ? valUndefined() : (isGlobal ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval));
    }

    // member/other: x @= y -> x @ (x = y), bases/keys evaluated once before the RHS via temp-backed member nodes
    let left = decl.left;
    let rightLeft = left;
    if (type === 'MemberExpression') {
      left = bindMemberTarget(scope, decl.left, '#logical_');
      rightLeft = { ...left };
    }

    return generate(scope, {
      type: 'LogicalExpression',
      operator: op,
      left,
      right: { type: 'AssignmentExpression', operator: '=', left: rightLeft, right: decl.right }
    }, undefined, valueUnused);
  }

  if (type === 'MemberExpression' && decl.left.object.type === 'Super') {
    const thisVal = reuse(scope, generate(scope, decl.left.object._this));
    let key = reuse(scope, generate(scope, getProperty(decl.left)));
    const base = reuse(scope, generate(scope, decl.left.object));
    if (op !== '=') key = reuse(scope, toPropertyKey(scope, key, decl.left.computed));

    const value = reuse(scope, coerceValue(op === '=' ? generate(scope, decl.right) : compound(builtinCall(scope, '__Porffor_object_getWithReceiver', [ base, key, thisVal ])), T.jsval));
    const ok = builtinCall(scope, '__Porffor_object_setWithReceiver', [ base, key, value, thisVal ]);
    if (scope.strict) emitIf(scope, JvFalsy(ok), () => internalThrow(scope, 'TypeError', 'Cannot assign to super property'));
      else exprStmt(scope, ok);
    return valueUnused ? valUndefined() : value;
  }

  if (type === 'MemberExpression' && decl.left.property.type === 'PrivateIdentifier') {
    const obj = reuse(scope, generate(scope, decl.left.object));
    const value = reuse(scope, coerceValue(op === '=' ? generate(scope, decl.right) : compound(privateGet(scope, decl.left.property, obj)), T.jsval));
    exprStmt(scope, privateSet(scope, decl.left.property, obj, value));
    return valueUnused ? valUndefined() : value;
  }

  if (type === 'MemberExpression' && decl.left._closureSlot != null) {
    const slot = decl.left._closureSlot - 1;
    const env = reuse(scope, generate(scope, decl.left.object));
    const previous = op === '=' ? null : reuse(scope, generateMember(scope, decl.left, env));
    const right = generate(scope, decl.right);
    const value = reuse(scope, coerceValue(op === '=' ? right
      : op === '+' && decl._appended ? appendOp(scope, previous, right, null, getNodeType(scope, decl.right))
      : performOp(scope, op, previous, right, null, getNodeType(scope, decl.right)), T.jsval));
    stmt(scope, Store('f64', JvPtr(env), 8 + slot * 16, JvNum(value)));
    stmt(scope, Store('u8', JvPtr(env), 16 + slot * 16, JvType(value)));
    stmt(scope, If(canReferenceCheck(scope, value), [
      GcBarrier(JvPtr(env), Const(T.i32, TYPES.__porffor_closureenv), 1)
    ]));
    return valueUnused ? valUndefined() : decl._appended ? Call('porf_str_seal', [ value ]) : value;
  }

  if (type === 'MemberExpression' && !decl.left.computed && decl.left.property.name === 'length' && !decl._internalAssign) {
    const known = knownType(scope, getNodeType(scope, decl.left.object));

    const storeLength = (p, ensureArray = null) => {
      const ptr = reuse(scope, p);
      const newVal = reuse(scope, op === '=' ? generate(scope, decl.right) : compound(Box(Convert(T.f64, LenGet(ptr)), Const(T.i32, TYPES.number)), TYPES.number));
      const lenValue = Convert(T.u32, numValue(newVal));
      // user arrays go through ArraySetLength (RangeError, non-writable length, non-configurable elements)
      const arrLenSet = () => globalThis.precompile ? stmt(scope, ArrLenSet(ptr, lenValue))
        : exprStmt(scope, builtinCall(scope, '__Porffor_array_setLengthValue', [ Box(ptr, Const(T.i32, TYPES.array)), newVal, Box(Const(T.i32, scope.strict ? 1 : 0), Const(T.i32, TYPES.boolean)) ]));
      if (ensureArray === true) {
        arrLenSet();
      } else if (ensureArray) {
        emitIf(scope, ensureArray,
          arrLenSet,
          () => stmt(scope, LenSet(ptr, lenValue)));
      } else {
        stmt(scope, LenSet(ptr, lenValue));
      }
      return newVal;
    };

    // only array lengths are writable, builtins write others directly
    if (globalThis.precompile ? known != null && (known & TYPE_FLAGS.length) !== 0 : known === TYPES.array) {
      const v = storeLength(JvPtr(generate(scope, decl.left.object)), known === TYPES.array);
      return valueUnused ? valUndefined() : v;
    }

    const obj = tmp(scope, T.jsval, coerceValue(generate(scope, decl.left.object), T.jsval));
    decl = { ...decl, left: { ...decl.left, object: identNode(obj[N_A]) } };
    if (runsCode(decl.right)) {
      const value = op === '=' ? decl.right : { type: 'BinaryExpression', operator: op, left: decl.left, right: decl.right };
      return generateAssign(scope, { ...decl, operator: '=', right: identNode(tmp(scope, T.jsval, coerceValue(generate(scope, value), T.jsval))[N_A]) }, valueUnused);
    }
    const res = tmp(scope, T.jsval);
    const isArray = Bin('==', T.i32, JvType(obj), Const(T.i32, TYPES.array));
    emitIf(scope, globalThis.precompile ? Bin('!=', T.i32, Bin('&', T.i32, JvType(obj), Const(T.i32, TYPE_FLAGS.length)), Const(T.i32, 0)) : isArray,
      () => assign(scope, res, coerceValue(storeLength(JvPtr(obj), !globalThis.precompile || isArray), T.jsval)),
      () => assign(scope, res, generate(scope, { ...decl, _internalAssign: true })));
    return valueUnused ? valUndefined() : res;
  }

  if (type === 'MemberExpression') {
    const object = decl.left.object;
    const property = getProperty(decl.left);
    const propertyType = getNodeType(scope, property);
    const propertyKnown = knownType(scope, propertyType);
    const canFastComputedIndex = decl.left.computed && propertyKnown === TYPES.number;
    const globalThisName = op === '=' && globalThisBindingName(scope, decl.left);
    const objectType = getNodeType(scope, object);
    const objectKnown = knownType(scope, objectType);
    const objectKnownValue = knownValue(object);

    // opt: do not mark prototype funcs as referenced to optimize this in them
    if (object?.property?.name === 'prototype' && isFuncType(decl.right.type)) decl.right._doNotMarkFuncRef = true;

    const snapshotRef = v => nKind(v) === K.Local || nKind(v) === K.Global ? tmp(scope, nType(v), v) : reuse(scope, v);
    const needSnapshot = op === '=' ? decl.right.type !== 'Literal' && decl.right.type !== 'Identifier' : runsCode(decl.right);
    const obj = needSnapshot ? snapshotRef(generate(scope, object)) : reuse(scope, generate(scope, object));
    const prop = needSnapshot ? snapshotRef(generate(scope, property)) : reuse(scope, generate(scope, property));
    if (op !== '=' && decl.left.computed && (objectKnown == null || objectKnown === TYPES.array) && (propertyKnown == null || canFastComputedIndex) && runsCode(decl.right))
      return generateSplitAssign(scope, decl, op, obj, prop, objectKnown, propertyKnown);
    const simpleValue = op === '=' ? reuse(scope, generate(scope, decl.right)) : null;

    const hash = ctHash(decl.left);
    // writes can reach inherited setters
    if (!globalThis.precompile) demandMemberRead(scope, decl.left);

    // compound ops reuse one converted key for their get + set
    const keyOf = () => {
      if (!decl.left.computed || op === '=') return prop;
      // a nullish base throws before its key is converted
      emitIf(scope, nullish(scope, obj, knownType(scope, getNodeType(scope, object))), () => internalThrow(scope, 'TypeError', 'Cannot read properties of null or undefined'));
      return builtinCall(scope, '__ecma262_ToPropertyKey', [ prop ]);
    };
    const setBuiltin = scope.strict ? '__Porffor_object_setStrict' : '__Porffor_object_set';

    if (globalThisName) {
      // globalThis.x writes both the global binding and the object property
      const declared = globals[globalThisName]?.metadata?.kind === 'var';
      allocVar(scope, globalThisName, true);
      if (!declared) setVarMetadata(scope, globalThisName, true, { kind: 'var', globalThisWrite: true });

      const v = simpleValue;
      assign(scope, Global(globalThisName, T.jsval), v);
      exprStmt(scope, builtinCall(scope, setBuiltin, [ obj, keyOf(), v ]));
      return valueUnused ? valUndefined() : v;
    }

    const genericMemberSet = () => {
      const key = reuse(scope, keyOf());
      const set = value => {
        if (hash == null) return builtinCall(scope, setBuiltin, [ obj, key, value ]);
        if (Prefs.ic && !runsOnce(scope) && (objectKnown == null || objectKnown === TYPES.object)) return icSet(scope, obj, key, value, icSlot(scope), object.type === 'ThisExpression');
        return builtinCall(scope, setBuiltin + '_withHash', [ obj, key, value, Const(T.i32, hash) ]);
      };
      if (op === '+' && knownType(scope, getNodeType(scope, decl.right)) !== TYPES.number) return ropeMemberAppend(scope, obj, key, hash, decl.right, setBuiltin === '__Porffor_object_setStrict', set);
      return set(op === '=' ? simpleValue
        : compound(hash != null ? builtinCall(scope, '__Porffor_object_get_withHash', [ obj, key, Const(T.i32, hash) ]) : builtinCall(scope, '__Porffor_object_get', [ obj, key ])));
    };

    const arraySet = () => {
      const arr = reuse(scope, JvPtr(obj));
      const { idx, valid } = denseArrayIndexKey(scope, prop);
      const res = tmp(scope, T.jsval);
      // holes can be accessors
      emitIf(scope, decl._update ? Bin('&&', T.i32, valid, Call('porf_arr_has_own', [ arr, idx ], T.i32)) : valid, () => {
        const v = reuse(scope, op === '=' ? simpleValue
          : compound(ArrGet(arr, idx)));
        stmt(scope, ArrSet(arr, idx, v));
        assign(scope, res, nType(v) === T.jsval ? v : valNumber(v));
      }, () => assign(scope, res, genericMemberSet()));
      return res;
    };

    const taSet = t => () => {
      const v = reuse(scope, op === '=' ? simpleValue
        : compound(typedArrayGet(scope, obj, prop, t)));
      typedArraySet(scope, obj, prop, t, v);
      return nType(v) === T.jsval ? v : valNumber(v);
    };

    const taSetCall = () => {
      const v = reuse(scope, op === '=' ? simpleValue
        : compound(builtinCall(scope, '__Porffor_typedArray_getIndex', [ obj, prop ])));
      return builtinCall(scope, '__Porffor_typedArray_setIndex', [ obj, prop, v ]);
    };

    // unknown receivers inline only Uint8Array (Buffer), other typed arrays share one call
    const indexedMemberSetBC = [
      [ TYPES.array, arraySet ],
      ...(sharesTypedArrays(scope, objectKnown) ? [
        [ TYPES.uint8array, taSet(TYPES.uint8array) ],
        [ TYPED_ARRAY_TYPES.filter(t => t !== TYPES.uint8array), taSetCall ]
      ] : TYPED_ARRAY_TYPES.map(t => [ t, taSet(t) ]))
    ];

    const genericMemberSetBC = [
      [ TYPES.undefined, () => internalThrow(scope, 'TypeError', propertyErrorMessage('set', 'undefined', decl.left)) ],
      ...(objectKnownValue === null ? [ [ TYPES.object, () => {
        if (op === '=') exprStmt(scope, simpleValue);
        return internalThrow(scope, 'TypeError', propertyErrorMessage(op === '=' ? 'set' : 'read', 'null', decl.left));
      } ] ] : Prefs.d ? [ [ TYPES.object, () => {
        emitIf(scope, Bin('==', T.i32, JvPtr(obj), Const(T.u32, 0)), () => internalThrow(scope, 'TypeError', propertyErrorMessage(op === '=' ? 'set' : 'read', 'null', decl.left)));
        return genericMemberSet();
      } ] ] : []),
      [ 'default', genericMemberSet ]
    ];

    const memberSetBC = canFastComputedIndex ? [ ...indexedMemberSetBC, ...genericMemberSetBC ] : genericMemberSetBC;

    // unknown receivers outside loops share one dispatch
    if (op === '=' && decl.left.computed && objectKnown == null && objectKnownValue !== null && (propertyKnown == null || propertyKnown === TYPES.number) &&
      !scope.loops && !globalThis.precompile && !Prefs.d && !decl._sharedDispatch && !decl._update) {
      const func = sharedFunc('((o, k, v) => o[k] = v)', !!scope.strict);
      const res = Call(func.index, [ coerceValue(obj, T.jsval), coerceValue(prop, T.jsval), coerceValue(simpleValue, T.jsval) ], func.retType);
      if (valueUnused) {
        exprStmt(scope, res);
        return valUndefined();
      }
      return res;
    }

    let res;
    if (decl.left.computed && propertyKnown == null) {
      res = typeSwitch(scope, prop, null, {
        [TYPES.number]: () => typeSwitch(scope, obj, objectKnown, [ ...indexedMemberSetBC, ...genericMemberSetBC ]),
        default: () => typeSwitch(scope, obj, objectKnown, genericMemberSetBC)
      });
    } else {
      res = typeSwitch(scope, obj, objectKnown, memberSetBC);
    }
    if (valueUnused) {
      exprStmt(scope, res);
      return valUndefined();
    }
    return op === '+' ? builtinCall(scope, '__Porffor_rope_flat', [ res ]) : res;
  }

  if ((type === 'ArrayPattern' || type === 'ObjectPattern') && op === '=') {
    const tmpName = '#rhs' + uniqId(scope);
    generateVarDstr(scope, 'const', tmpName, decl.right, undefined, false);
    generatePatternAssign(scope, decl.left, identNode(tmpName));
    return valueUnused ? valUndefined() : generate(scope, identNode(tmpName));
  }

  if (local === undefined) {
    if (name === 'arguments' && !scope.arrow) {
      allocVar(scope, name, false);
      setVarMetadata(scope, name, false, { kind: 'var' });

      if (valueUnused) { setLocalWithType(scope, name, false, decl.right); return valUndefined(); }
      return setLocalWithType(scope, name, false, decl.right, true);
    }

    // only allow = for this, or if in strict mode always throw
    const assignable = isIdentAssignable(scope, name, op);

    if (name in builtinVars) {
      if (scope.strict) return internalThrow(scope, 'TypeError', `Cannot assign to non-writable global ${name}`);

      // just return rhs (eg `NaN = 2`)
      return generate(scope, decl.right);
    }

    // undeclared names are global object properties (eg a = 2)
    if (globalObjectUsed && (!assignable || (lookupHoistedVar(scope, name) == null && !hasFuncWithName(name)))) {
      if (!assignable) exprStmt(scope, globalGet(scope, name));
      if (op === '=') return builtinCall(scope, '__Porffor_object_set_withHash', [ generate(scope, identNode('globalThis')), makeString(scope, name), generate(scope, decl.right), globalHash(scope, name) ]);
      return generate(scope, { ...decl, left: memberNode(identNode('globalThis'), identNode(name)) }, undefined, valueUnused);
    }
    if (!assignable) return internalThrow(scope, 'ReferenceError', `${unhackName(name)} is not defined`);

    generateVarDstr(scope, 'var', name, decl.right, undefined, true);
    return valueUnused ? valUndefined() : generate(scope, decl.left);
  }

  if (local.metadata?.kind === 'const') return internalThrow(scope, 'TypeError', `Cannot assign to constant variable ${unhackName(name)}`);

  if (op === '=') {
    if (valueUnused) { setLocalWithType(scope, name, isGlobal, decl.right); return valUndefined(); }
    return setLocalWithType(scope, name, isGlobal, decl.right, true);
  }

  // compound assignment: left @= right -> left = left @ right
  const cur = readBeforeRight(scope, isGlobal ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval), decl.right, decl.left);
  const appended = op === '+' && decl.left._resolvedVariable?.node._appended;
  const leftType = getType(scope, name), resultType = getNodeType(scope, decl);
  const right = generate(scope, decl.right), rightType = getNodeType(scope, decl.right);
  const newVal = appended
    ? appendOp(scope, cur, right, leftType, rightType)
    : performOp(scope, op, cur, right, leftType, rightType);
  const value = setLocalWithType(scope, name, isGlobal, newVal, !valueUnused, resultType);
  if (valueUnused) return valUndefined();
  return appended ? sealAppended(decl.left, value) : value;
};

// without these the global object can't be observed, so undeclared names stay static globals
let globalObjectUsed;
const usesGlobalObject = (node, top) => {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) if (usesGlobalObject(node[i], top)) return true;
    return false;
  }
  if (node.type === 'ThisExpression') return top;
  if (node.type === 'Identifier') return node.name === 'globalThis' || node.name === 'Function';
  if (node.type === 'WithStatement' || node._evalParsed || (node.operator === 'delete' && node.argument.type === 'Identifier')) return true;
  // an unread capture (var global = this) observes nothing
  if (node.type === 'VariableDeclarator' && node.id._refs === 0 && node.init?.type === 'ThisExpression') return false;
  const inner = top && node.type !== 'FunctionDeclaration' && node.type !== 'FunctionExpression' && node.type !== 'ClassBody';
  for (const k in node) if (k[0] !== '_' && usesGlobalObject(node[k], inner)) return true;
  return false;
};

// an assigned class declaration becomes let K = class K {}, K inside stays the class
const letAssignedClasses = program => {
  const assigned = new Set();
  const scan = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) scan(node[i]); return; }
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') assigned.add(node.left.name);
    if (node.type === 'UpdateExpression' && node.argument.type === 'Identifier') assigned.add(node.argument.name);
    for (const k in node) if (k[0] !== '_') scan(node[k]);
  };
  scan(program);
  if (assigned.size === 0) return;

  const asLet = x => x?.type === 'ClassDeclaration' && assigned.has(x.id?.name) && !x.decorators?.length ? {
    type: 'VariableDeclaration', kind: 'let', start: x.start, end: x.end, _unit: x._unit,
    declarations: [ { type: 'VariableDeclarator', start: x.start, end: x.end, id: { ...x.id }, init: { ...x, type: 'ClassExpression' } } ]
  } : x;
  const rewrite = node => {
    if (!node || typeof node !== 'object' || node.type === 'ExportDefaultDeclaration') return;
    for (const k in node) {
      if (k[0] === '_') continue;
      const v = node[k];
      if (Array.isArray(v)) for (let i = 0; i < v.length; i++) rewrite(v[i] = asLet(v[i]));
        else if (v && typeof v === 'object') rewrite(node[k] = asLet(v));
    }
  };
  rewrite(program);
};

// with or direct eval anywhere, and where code can suspend
const scanDynamicScope = node => {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) scanDynamicScope(node[i]); return; }
  if (node.type === 'WithStatement' || node._evalParsed || (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'eval')) dynamicScope = true;
  if (node.type === 'YieldExpression' || node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) suspendAt.push(node.start);
  for (const k in node) if (k[0] !== '_') scanDynamicScope(node[k]);
};

const globalHash = (scope, name) => {
  const hash = ctHash({ property: { name } });
  return hash != null ? Const(T.i32, hash) : builtinCall(scope, '__Porffor_object_hash', [ makeString(scope, name) ], T.i32);
};
const globalGet = (scope, name) => builtinCall(scope, '__Porffor_global_get', [ makeString(scope, name), globalHash(scope, name) ]);

const ifIdentifierErrors = (scope, decl) => {
  if (decl.type === 'Identifier') {
    if (decl._resolvedBinding || decl._closureFunc || (!decl._skipClosureOwnLocals && scope.closureOwnLocals?.[decl.name])) return false;
    if (lookup(scope, decl.name, true, true, decl.start != null && !globalThis.precompile) == null) return true;
  }

  return false;
};

const generateUnary = (scope, decl) => {
  // numeric value of the argument (ToNumeric), skipping the call if already a number
  const toNumeric = () => knownType(scope, getNodeType(scope, decl.argument)) === TYPES.number
    ? generate(scope, decl.argument)
    : generate(scope, { type: 'CallExpression', callee: { type: 'Identifier', name: '__ecma262_ToNumeric' }, arguments: [ decl.argument ] });

  switch (decl.operator) {
    case '+':
      if (knownType(scope, getNodeType(scope, decl.argument)) === TYPES.number) return generate(scope, decl.argument);
      return generate(scope, { type: 'CallExpression', callee: { type: 'Identifier', name: '__ecma262_ToNumber' }, arguments: [ decl.argument ] });

    case '-':
      if (decl.prefix && decl.argument.type === 'Literal') {
        if (decl.argument.bigint != null)
          return generate(scope, { type: 'Literal', bigint: `-${decl.argument.bigint}` });
        if (typeof decl.argument.value === 'number')
          return generate(scope, { type: 'Literal', value: -decl.argument.value });
      }
      {
        const argType = knownType(scope, getNodeType(scope, decl.argument));
        if (argType === TYPES.bigint) return builtinCall(scope, '__Porffor_bigint_arith', [ Const(T.i32, 1), Const(T.f64, 0), generate(scope, decl.argument) ]);
        if (argType == null && mayHaveBigInt) {
          const v = reuse(scope, coerceValue(toNumeric(), T.jsval));
          const out = tmp(scope, T.jsval);
          emitBigIntIf(scope, Bin('==', T.i32, JvType(v), Const(T.i32, TYPES.bigint)),
            () => assign(scope, out, builtinCall(scope, '__Porffor_bigint_arith', [ Const(T.i32, 1), Const(T.f64, 0), v ])),
            () => assign(scope, out, Box(Un('neg', T.f64, JvNum(v)), Const(T.i32, TYPES.number))));
          return out;
        }
      }
      return Box(Un('neg', T.f64, numValue(toNumeric())), Const(T.i32, TYPES.number));

    case '~': {
      // ~x is -x - 1n for BigInts
      const bigNot = v => builtinCall(scope, '__Porffor_bigint_arith', [ Const(T.i32, 1), builtinCall(scope, '__Porffor_bigint_arith', [ Const(T.i32, 1), Const(T.f64, 0), v ]), Const(T.f64, 1) ]);
      const numNot = v => Box(Convert(T.f64, Un('~', T.i32, Convert(T.i32, toUint32(scope, v), CONVERT_RANGE_KNOWN | CONVERT_SIGNED)), CONVERT_SIGNED), Const(T.i32, TYPES.number));
      const argType = knownType(scope, getNodeType(scope, decl.argument));
      if (argType === TYPES.bigint) return bigNot(generate(scope, decl.argument));
      if (argType == null && mayHaveBigInt) {
        const v = reuse(scope, coerceValue(toNumeric(), T.jsval));
        const out = tmp(scope, T.jsval);
        emitBigIntIf(scope, Bin('==', T.i32, JvType(v), Const(T.i32, TYPES.bigint)),
          () => assign(scope, out, bigNot(v)),
          () => assign(scope, out, numNot(JvNum(v))));
        return out;
      }
      return numNot(numValue(toNumeric()));
    }

    case '!': {
      const arg = decl.argument;
      // opt: !!x -> is x truthy
      if (arg.type === 'UnaryExpression' && arg.operator === '!')
        return Box(truthy(scope, generate(scope, arg.argument), getNodeType(scope, arg.argument)), Const(T.i32, TYPES.boolean));
      return Box(falsy(scope, generate(scope, arg), getNodeType(scope, arg)), Const(T.i32, TYPES.boolean));
    }

    case 'void':
      exprStmt(scope, generate(scope, decl.argument));
      return valUndefined();

    case 'delete': {
      // a short-circuited delete o?.a is true
      if (decl.argument.type === 'ChainExpression' && decl.argument.expression.type === 'MemberExpression') {
        const res = generateChain(scope, { ...decl.argument, expression: { ...decl, argument: decl.argument.expression } });
        emitIf(scope, Bin('==', T.i32, JvType(res), Const(T.i32, TYPES.undefined)), () => assign(scope, res, valBool(true)));
        return res;
      }
      if (decl.argument.type === 'MemberExpression') {
        const object = decl.argument.object;
        if (object.type === 'Super') return internalThrow(scope, 'ReferenceError', 'Cannot delete super property');
        // script vars and functions are non-configurable
        const globalName = globalThisBindingName(scope, decl.argument);
        if (globalName && scriptVariables?.[globalName]?.kind === 'var' && !scriptVariables[globalName].inEval) return scope.strict ? internalThrow(scope, 'TypeError', `Cannot delete property '${globalName}' of #<Object>`) : valBool(false);

        const property = getProperty(decl.argument);
        const obj = reuse(scope, generate(scope, object));
        if (decl.argument.optional) emitIf(scope, nullish(scope, obj, knownType(scope, getNodeType(scope, object))), () => {
          assign(scope, scope.chainRes, valUndefined());
          stmt(scope, Break(scope.chainLabel));
        });
        const key = decl.argument.computed ? builtinCall(scope, '__ecma262_ToPropertyKey', [ generate(scope, property) ]) : generate(scope, property);
        return builtinCall(scope, scope.strict ? '__Porffor_object_deleteStrict' : '__Porffor_object_delete', [ obj, key ]);
      }

      // sloppy delete of an unresolvable name deletes a global object property
      if (globalObjectUsed && !scope.strict && ifIdentifierErrors(scope, decl.argument)) return generate(scope, { ...decl, argument: memberNode(identNode('globalThis'), identNode(decl.argument.name)) });
      let toReturn = true, toGenerate = true;
      if (decl.argument.type === 'Identifier') {
        if (ifIdentifierErrors(scope, decl.argument)) { toReturn = true; toGenerate = false; }
        else toReturn = false;
      }
      if (toGenerate) exprStmt(scope, generate(scope, decl.argument));
      return valBool(toReturn);
    }

    case 'typeof': {
      if (ifIdentifierErrors(scope, decl.argument)) return globalObjectUsed ? generate(scope, { ...decl, argument: memberNode(identNode('globalThis'), identNode(decl.argument.name)) }) : makeString(scope, 'undefined');

      const arg = reuse(scope, generate(scope, decl.argument));
      return typeSwitch(scope, arg, knownType(scope, getNodeType(scope, decl.argument)), [
        [ TYPES.number, () => makeString(scope, 'number') ],
        [ TYPES.boolean, () => makeString(scope, 'boolean') ],
        [ [ TYPES.string, TYPES.bytestring ], () => makeString(scope, 'string') ],
        [ TYPES.undefined, () => makeString(scope, 'undefined') ],
        [ TYPES.function, () => makeString(scope, 'function') ],
        [ TYPES.symbol, () => makeString(scope, 'symbol') ],
        [ TYPES.bigint, () => makeString(scope, 'bigint') ],
        [ TYPES.proxy, () => builtinCall(scope, '__Porffor_proxy_typeof', [ arg ]) ],

        [ 'default', () => makeString(scope, 'object') ]
      ]);
    }
  }
};

const generateUpdate = (scope, decl, valueUnused = false) => {
  if (decl.argument.type === 'Identifier' && decl.argument._resolvedVariable?.kind === 'const') {
    exprStmt(scope, generate(scope, decl.argument));
    return internalThrow(scope, 'TypeError', `Cannot assign to constant variable ${unhackName(decl.argument.name)}`);
  }
  if (decl.argument.type === 'Identifier' && (decl.argument._closureFunc || scope.closureOwnLocals?.[decl.argument.name])) {
    return generateUpdate(scope, {
      ...decl,
      argument: closureEnvNode(scope, decl.argument.name, decl.argument._closureFunc ?? scope.ast)
    }, valueUnused);
  }

  const { name } = decl.argument;
  if (decl.argument._tdzCheck) tdzCheck(scope, name);
  const [ local, isGlobal ] = lookupName(scope, name);
  if (local?.metadata?.kind === 'const') return internalThrow(scope, 'TypeError', `Cannot assign to constant variable ${unhackName(name)}`);
  if (local != null) {
    // fast path: a local/global. todo: not as compliant as the slow path (non-numbers)
    const ref = isGlobal ? Global(name, globals[name]?.type ?? T.jsval) : Local(name, scope.locals[name]?.type ?? T.jsval);
    const inc = v => Bin(decl.operator === '++' ? '+' : '-', T.f64, numValue(v), Const(T.f64, 1));
    // ints step as ints, saturating
    const intLimit = nType(ref) === T.i32 ? (decl.operator === '++' ? 2147483647 : -2147483648) : (decl.operator === '++' ? 4294967295 : 0);
    const incForRef = v => nType(ref) === T.jsval ? valNumber(inc(v))
      : nType(ref) === T.f64 ? inc(v)
      : nType(ref) !== T.i32 && nType(ref) !== T.u32 && nType(ref) !== T.ptr ? Convert(nType(ref), inc(v), 0)
      : Select(Bin('==', nType(ref), v, Const(nType(ref), intLimit)), v, Bin(decl.operator === '++' ? '+' : '-', nType(ref), v, Const(nType(ref), 1)));

    const argType = knownType(scope, getNodeType(scope, decl.argument));
    if (nType(ref) === T.jsval && argType !== TYPES.number) {
      if (argType !== TYPES.bigint) emitIf(scope, Bin('!=', T.i32, JvType(ref), Const(T.i32, TYPES.number)),
        () => assign(scope, ref, builtinCall(scope, '__ecma262_ToNumeric', [ ref ])));
      const stepBig = v => builtinCall(scope, '__Porffor_bigint_binop', [ Const(T.i32, decl.operator === '++' ? 0 : 1), v, generate(scope, { type: 'Literal', bigint: '1' }) ]);
      const update = (big, wantOld) => {
        const old = wantOld ? tmp(scope, T.jsval, ref) : ref;
        assign(scope, ref, big ? stepBig(old) : incForRef(old));
        return old;
      };
      const wantOld = !decl.prefix && !valueUnused;
      if (argType === TYPES.bigint) {
        const old = update(true, wantOld);
        setType(scope, name, TYPES.bigint);
        return valueUnused ? valUndefined() : wantOld ? old : ref;
      }
      if (argType == null && mayHaveBigInt) {
        const out = tmp(scope, T.jsval);
        emitBigIntIf(scope, Bin('==', T.i32, JvType(ref), Const(T.i32, TYPES.bigint)),
          () => assign(scope, out, update(true, wantOld)),
          () => assign(scope, out, wantOld ? valNumber(update(false, true)) : update(false, false)));
        setType(scope, name, null);
        return valueUnused ? valUndefined() : out;
      }
    }
    setType(scope, name, TYPES.number);

    if (!decl.prefix && !valueUnused) {
      const old = tmp(scope, nType(ref), ref);
      assign(scope, ref, incForRef(old));
      return valNumber(old);
    }

    assign(scope, ref, incForRef(ref));
    return valueUnused ? valUndefined() : valNumber(ref);
  }

  let target = decl.argument;
  if (target.type === 'MemberExpression') {
    target = bindMemberTarget(scope, target, '#update', true);
  }

  let tmpName, one = { type: 'Literal', value: 1 };
  if (mayHaveBigInt) {
    // ToNumeric, then step by 1n for bigints
    const old = tmp(scope, T.jsval);
    tmpName = old[N_A];
    assign(scope, old, coerceValue(generate(scope, { type: 'CallExpression', callee: identNode('__ecma262_ToNumeric'), arguments: [ target ] }), T.jsval));
    one = {
      type: 'ConditionalExpression',
      test: { type: 'BinaryExpression', operator: '===', left: { type: 'UnaryExpression', operator: 'typeof', prefix: true, argument: identNode(tmpName) }, right: { type: 'Literal', value: 'bigint' } },
      consequent: { type: 'Literal', bigint: '1' },
      alternate: one
    };
  } else {
    tmpName = tmp(scope, T.f64)[N_A];
    addVarMetadata(scope, tmpName, false, { type: TYPES.number });
    setLocalWithType(scope, tmpName, false, { type: 'UnaryExpression', operator: '+', prefix: true, argument: target }, false, TYPES.number);
  }

  const assignNode = {
    type: 'AssignmentExpression',
    _update: true,
    operator: '=',
    left: target,
    right: {
      type: 'BinaryExpression',
      operator: decl.operator[0],
      left: { type: 'Identifier', name: tmpName },
      right: one
    }
  };

  if (decl.prefix) return generate(scope, assignNode, undefined, valueUnused);
  genStmt(scope, assignNode);
  return valueUnused ? valUndefined() : generate(scope, identNode(tmpName));
};

const inferBranchAssigned = [];
const inferBranchStart = scope => {
  scope.inferTree ??= [ Object.create(null) ];
  inferBranchAssigned.push(new Set());
  scope.inferTree.push(Object.create(null));
};

const inferBranchEnd = scope => {
  const assigned = inferBranchAssigned.pop();
  scope.inferTree.pop();

  for (const name of assigned) {
    for (const tree of scope.inferTree) {
      if (name in tree) tree[name] = null;
    }
  }
};

const inferBranchElse = scope => {
  // todo/opt: at end of else, find inferences in common and keep them?
  inferBranchEnd(scope);
  inferBranchStart(scope);
};

const inferLoopPrev = [];
const inferLoopAssigned = [];
const inferLoopStart = scope => {
  scope.inferTree ??= [ Object.create(null) ];
  inferLoopPrev.push(scope.inferLoopStart);
  inferLoopAssigned.push(new Set());
  scope.inferLoopStart = scope.inferTree.length;
  scope.inferTree.push(Object.create(null));
};

const inferLoopEnd = scope => {
  const assigned = inferLoopAssigned.pop();
  scope.inferLoopStart = inferLoopPrev.pop();
  scope.inferTree.pop();

  for (const name of assigned) {
    for (const tree of scope.inferTree) {
      if (name in tree) tree[name] = null;
    }
  }
};

const generateLoopBinding = (scope, left, valNode) => {
  if (left.type === 'VariableDeclaration') generateVarDstr(scope, left.kind, left.declarations[0]?.id ?? left, valNode, undefined, scope.topLevel);
  else generatePatternAssign(scope, left, valNode);
};

const getComptimeFlag = (scope, node) => {
  if (!globalThis.precompile || node?.type !== 'TaggedTemplateExpression') return null;

  if (node.tag.name !== '__Porffor_comptime_flag') return null;

  const { quasis, expressions } = node.quasi;
  let out = quasis[0].value.raw;
  for (let i = 0; i < expressions.length; i++) {
    const value = knownValue(expressions[i]);
    if (value === unknownValue) return null;
    out += value + quasis[i + 1].value.raw;
  }

  return out;
};

const generateIf = (scope, decl) => {
  const comptimeFlag = getComptimeFlag(scope, decl.test);
  if (comptimeFlag) {
    const [ kind, value ] = comptimeFlag.split('.');

    inferBranchStart(scope);
    const then = collect(scope, () => genStmt(scope, decl.consequent));
    let els = [];
    if (decl.alternate) {
      inferBranchElse(scope);
      els = collect(scope, () => genStmt(scope, decl.alternate));
      inferBranchEnd(scope);
    } else inferBranchEnd(scope);

    stmt(scope, { __porfComptimeFlag: [ kind, kind === 'hasType' ? TYPES[value] : value, then, els ] });
    return valUndefined();
  }

  const cond = condOf(scope, decl.test);

  inferBranchStart(scope);
  const then = collect(scope, () => genStmt(scope, decl.consequent));
  let els = null;
  if (decl.alternate) {
    inferBranchElse(scope);
    els = collect(scope, () => genStmt(scope, decl.alternate));
    inferBranchEnd(scope);
  } else inferBranchEnd(scope);

  stmt(scope, If(cond, then, els));
  return valUndefined();
};

const generateConditional = (scope, decl) => {
  const cond = condOf(scope, decl.test);
  const resType = getNodeType(scope, decl) === TYPES.number ? T.f64 : T.jsval;
  const res = tmp(scope, resType);

  inferBranchStart(scope);
  const then = collect(scope, () => assign(scope, res, coerceValue(generate(scope, decl.consequent), resType)));
  inferBranchElse(scope);
  const els = collect(scope, () => assign(scope, res, coerceValue(generate(scope, decl.alternate), resType)));
  inferBranchEnd(scope);

  stmt(scope, If(cond, then, els));
  return resType === T.f64 ? valNumber(res) : res;
};

// types from before a loop only hold in it while its writes keep them
const inferLoopWrites = (scope, loop) => {
  let changed;
  do {
    changed = false;
    for (const [ node, value ] of loop._loopWrites ?? []) {
      const name = node.name ?? node.id.name;
      for (const tree of scope.topLevel ? [ ...scope.inferTree, globalInfer ] : scope.inferTree) {
        if (tree[name] == null || (value && getNodeType(scope, value) === tree[name])) continue;
        tree[name] = null;
        changed = true;
      }
    }
  } while (changed);
};

const genLoop = (scope, decl, type) => {
  if (type === 'for' && decl.init) genStmt(scope, decl.init);

  scope.inferTree ??= [ Object.create(null) ];
  inferLoopWrites(scope, decl);
  let cond = null;
  const condStmts = [];
  if (decl.test) {
    scope.blockStack.push(condStmts);
    try { cond = condOf(scope, decl.test); }
    finally { scope.blockStack.pop(); }
  }

  inferLoopWrites(scope, decl);
  // may not run
  scope.inferTree.push(Object.create(null));
  const updateStmts = type === 'for' && decl.update ? collect(scope, () => genStmt(scope, decl.update)) : [];
  scope.inferTree.pop();
  const testInBody = condStmts.length > 0 || type === 'dowhile';
  const updateInClause = type === 'for' && (updateStmts.length === 0 || (updateStmts.length === 1 &&
    (nKind(updateStmts[0]) === K.Assign || nType(updateStmts[0]) !== T.none)));
  const bodyUpdate = type === 'for' && !updateInClause;

  const L = fresh(scope);
  const C = bodyUpdate || type === 'dowhile' ? fresh(scope) : null;
  const d = { type, brk: L, cont: C ?? L, contViaBreak: C != null };
  consumePendingLabels(scope, d);
  depth.push(d);
  inferLoopStart(scope);

  const testBreak = () => {
    for (const s of condStmts) stmt(scope, s);
    emitIf(scope, Un('!', T.i32, cond), () => stmt(scope, Break(L)));
  };
  const userBody = () => C != null
    ? stmt(scope, BlockStmt(collect(scope, () => genStmt(scope, decl.body)), C))
    : genStmt(scope, decl.body);

  const body = collect(scope, () => {
    if (type === 'dowhile') {
      userBody();
      testBreak();
    } else {
      if (testInBody) testBreak();
      userBody();
      if (bodyUpdate) for (const s of updateStmts) stmt(scope, s);
    }
  });

  inferLoopEnd(scope);
  depth.pop();
  stmt(scope, Loop(testInBody ? null : cond, updateInClause ? (updateStmts[0] ?? null) : null, body, L));
  return valUndefined();
};

// top-level await: synchronously drain promise jobs as there is no coroutine to suspend
const awaitValue = (scope, value) => {
  if (scope.topLevel) return builtinCall(scope, '__Porffor_promise_awaitSync', [ value ]);
  scope.hasAwait = true;
  return Await(builtinCall(scope, '__Porffor_promise_awaitValue', [ value ]));
};

const generateForOf = (scope, decl) => {
  const root = tmp(scope, T.jsval, coerceValue(generate(scope, decl.right), T.jsval));
  const rootKnown = knownType(scope, getNodeType(scope, decl.right));
  const isAwait = decl.await === true;
  // unknown iterables step arrays inline, the rest through their record
  const shared = !isAwait && rootKnown == null && !(globalThis.precompile && /^__(TypedArray_prototype|Porffor_typedArray|Porffor_iterator)_/.test(scope.name));
  const rec = iteratorRecord(scope, root, rootKnown, shared ? [ TYPES.array ] : [ TYPES.array, TYPES.set, TYPES.map, TYPES.string, TYPES.bytestring ], isAwait ? '__Porffor_iterator_getAsync' : '__Porffor_iterator_get', !shared);

  if (decl.left.type === 'Identifier' && !isIdentAssignable(scope, decl.left.name))
    return internalThrow(scope, 'ReferenceError', `${decl.left.name} is not defined`);

  const counter = tmp(scope, T.i32);
  const pointer = tmp(scope, T.u32);
  const length = tmp(scope, T.i32);
  assign(scope, counter, Const(T.i32, 0));

  assign(scope, pointer, JvPtr(root));
  assign(scope, length, LenGet(pointer));
  // maps and sets start at their first live entry
  if (rootKnown === TYPES.map || rootKnown === TYPES.set) assign(scope, counter, Load('i32', pointer, 20));

  const L = fresh(scope);
  const d = { type: 'forof', brk: L, cont: L, contViaBreak: false };
  consumePendingLabels(scope, d);
  const fin = rec ? finallyStart(scope) : null;
  depth.push(d);
  inferLoopStart(scope);

  const taNext = t => () => {
    // length is rechecked each step as a resizable buffer can change it
    emitIf(scope, Bin('>=', T.i32, counter, typedArrayLength(scope, root, '__Porffor_typedArray_validate')), () => stmt(scope, Break(L)));
    const v = reuse(scope, typedArrayLoad(scope, root, counter, t));
    assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
    return v;
  };
  const strNext = (ctype, size, strType) => () => {
    emitIf(scope, Bin('==', T.i32, counter, length), () => stmt(scope, Break(L)));
    if (size === 1) {
      const out = reuse(scope, charString(Load('u8', Bin('+', T.u32, Bin('+', T.u32, JvPtr(root), Const(T.u32, 4)), counter), 0)));
      assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
      return valOf(out, strType);
    }

    const out = reuse(scope, Alloc(Const(T.i32, 8), strType));
    stmt(scope, Store('u32', out, 0, Const(T.u32, 1)));
    const src = reuse(scope, Bin('+', T.u32, Bin('+', T.u32, JvPtr(root), Const(T.u32, 4)), Bin('*', T.u32, counter, Const(T.u32, size))));
    const c = reuse(scope, Load(ctype, src, 0));
    stmt(scope, Store(ctype, out, 4, c));
    assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));

    emitIf(scope, Bin('==', T.i32, Bin('&', T.i32, c, Const(T.i32, 0xFC00)), Const(T.i32, 0xD800)), () =>
      emitIf(scope, Bin('<', T.i32, counter, length), () => {
        const d = reuse(scope, Load(ctype, src, 2));
        emitIf(scope, Bin('==', T.i32, Bin('&', T.i32, d, Const(T.i32, 0xFC00)), Const(T.i32, 0xDC00)), () => {
          stmt(scope, Store('u32', out, 0, Const(T.u32, 2)));
          stmt(scope, Store(ctype, out, 6, d));
          assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
        });
      }));
    return valOf(out, strType);
  };
  // compacting or clearing a map or set replaces its keys
  const followKeys = () => emitIf(scope, Bin('!=', T.u32, Load('u32', pointer, 0), length), () => {
    assign(scope, counter, builtinCall(scope, '__Porffor_hashtableForward', [ root, Box(length, Const(T.i32, TYPES.array)), counter ], T.i32));
    assign(scope, length, Load('u32', pointer, 0));
  });
  const skipTombstones = (count, entries) => {
    const sk = fresh(scope);
    stmt(scope, Loop(Bin('<', T.u32, counter, count), null, [
      If(Bin('!=', T.u64, Load('u64', Bin('+', T.u32, entries, Bin('*', T.u32, counter, Const(T.u32, 8))), 0), Const(T.u64, -1)), [ Break(sk) ], null),
      Assign(counter, Bin('+', T.i32, counter, Const(T.i32, 1)))
    ], sk));
  };

  const valName = tmp(scope, T.jsval)[N_A];
  const body = collect(scope, () => {
    const cases = [
      [ [ TYPES.array ], () => {
        emitIf(scope, Bin('>=', T.i32, counter, LenGet(pointer)), () => stmt(scope, Break(L)));
        const v = reuse(scope, arrayIndexGet(scope, pointer, counter));
        assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
        return v;
      } ],

      [ TYPES.__porffor_generator, () => {
        const done = reuse(scope, Call('__Porffor_coroutine_resume', [ root, valUndefined(), Const(T.i32, 0) ], T.i32));
        emitIf(scope, done, () => stmt(scope, Break(L)));
        const v = tmp(scope, T.jsval, Call('__Porffor_coroutine_value', [ root ]));
        emitIf(scope, Call('__Porffor_coroutine_raw', [ root ], T.i32), () => assign(scope, v, builtinCall(scope, '__Porffor_Generator_value', [ root ])));
        return v;
      } ],

      [ TYPES.string, strNext('u16', 2, TYPES.string) ],
      [ TYPES.bytestring, strNext('u8', 1, TYPES.bytestring) ],

      // unknown iterables share one typed array step
      ...(sharesTypedArrays(scope, rootKnown) ? [ [ TYPED_ARRAY_TYPES, () => {
        emitIf(scope, Bin('>=', T.i32, counter, typedArrayLength(scope, root, '__Porffor_typedArray_validate')), () => stmt(scope, Break(L)));
        const v = reuse(scope, builtinCall(scope, '__Porffor_typedArray_getIndex', [ root, valNumber(counter) ]));
        assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
        return v;
      } ] ] : TYPED_ARRAY_TYPES.map(t => [ t, taNext(t) ])),

      [ TYPES.set, () => {
        followKeys();
        const count = reuse(scope, Load('u32', length, 0));
        const entries = reuse(scope, Load('u32', length, 4));
        skipTombstones(count, entries);
        emitIf(scope, Bin('>=', T.i32, counter, count), () => stmt(scope, Break(L)));
        const v = reuse(scope, Load('jsval', Bin('+', T.u32, entries, Bin('*', T.u32, counter, Const(T.u32, 8))), 0));
        assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
        return v;
      } ],

      [ TYPES.map, () => {
        followKeys();
        const count = reuse(scope, Load('u32', length, 0));
        const keysEnt = reuse(scope, Load('u32', length, 4));
        const valsEnt = reuse(scope, Load('u32', Load('u32', pointer, 4), 4));
        skipTombstones(count, keysEnt);
        emitIf(scope, Bin('>=', T.i32, counter, count), () => stmt(scope, Break(L)));
        const off = Bin('*', T.u32, counter, Const(T.u32, 8));
        const kName = tmp(scope, T.jsval)[N_A], vName = tmp(scope, T.jsval)[N_A];
        setLocalWithType(scope, kName, false, Load('jsval', Bin('+', T.u32, keysEnt, off), 0));
        setLocalWithType(scope, vName, false, Load('jsval', Bin('+', T.u32, valsEnt, off), 0));
        assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
        // a fresh entry each step, even where precompiled array literals are static
        return generateArray(scope, { type: 'ArrayExpression', elements: [ { type: 'Identifier', name: kName }, { type: 'Identifier', name: vName } ] });
      } ],

      [ 'default', () => {
        const v = tmp(scope, T.jsval);
        const step = () => {
          assign(scope, v, builtinCall(scope, '__Porffor_iterator_step', [ rec ]));
          emitIf(scope, iteratorDone(rec), () => stmt(scope, Break(L)));
          if (isAwait) assign(scope, v, awaitValue(scope, v));
        };
        // async iterators' values are not awaited
        if (isAwait) emitIf(scope, Bin('==', T.jsval, ArrGet(JvPtr(rec), Const(T.i32, 3)), valNum(2)), () => {
          assign(scope, v, builtinCall(scope, '__Porffor_iterator_stepAsync', [ rec, awaitValue(scope, builtinCall(scope, '__Porffor_iterator_nextAsync', [ rec ])) ]));
          emitIf(scope, iteratorDone(rec), () => stmt(scope, Break(L)));
        }, step);
          else step();
        return v;
      } ]
    ];

    // a replaced Array.prototype[Symbol.iterator] iterates arrays through the record
    if (definedKeys.has('#arrayIterator')) cases.shift();
    const steps = shared ? cases.filter(([ types ]) => types === 'default' || types[0] === TYPES.array) : cases;

    // values from sync sources are awaited
    const nextVal = typeSwitch(scope, root, rootKnown, !isAwait ? steps
      : steps.map(([ types, next ]) => [ types, types === 'default' ? next : () => awaitValue(scope, next()) ]));

    setLocalWithType(scope, valName, false, nextVal);
    generateLoopBinding(scope, decl.left, identNode(valName));
    genStmt(scope, decl.body);
  });

  inferLoopEnd(scope);
  depth.pop();
  const loop = Loop(null, null, body, L);
  if (!fin) {
    stmt(scope, loop);
    return valUndefined();
  }

  finallyEnd(scope, fin, [ loop ], () => closeIterator(scope, rec, isAwait), false);
  return valUndefined();
};

const generateForIn = (scope, decl) => {
  const obj = tmp(scope, T.jsval, coerceValue(generate(scope, decl.right), T.jsval));

  if (decl.left.type === 'Identifier' && !isIdentAssignable(scope, decl.left.name))
    return internalThrow(scope, 'ReferenceError', `${decl.left.name} is not defined`);

  const objKnown = knownType(scope, getNodeType(scope, decl.right));
  const mayBeObject = objKnown == null || objKnown === TYPES.object;
  // shape is listed when walking a list of keys
  const listed = Const(T.u32, 0x10000);
  const objPtr = tmp(scope, T.u32), shape = tmp(scope, T.u32), pointer = tmp(scope, T.u32);
  const keys = tmp(scope, T.jsval);
  const counter = tmp(scope, T.i32), length = tmp(scope, T.i32);
  const listKeys = () => {
    assign(scope, shape, listed);
    assign(scope, keys, builtinCall(scope, '__Porffor_object_forInKeys', [ obj ]));
    assign(scope, length, LenGet(JvPtr(keys)));
  };
  assign(scope, objPtr, Const(T.u32, 0));
  if (mayBeObject) {
    assign(scope, shape, Const(T.u32, 0));
    emitIf(scope, Bin('==', T.i32, JvType(obj), Const(T.i32, TYPES.object)), () => {
      assign(scope, objPtr, JvPtr(obj));
      assign(scope, shape, Load('u16', objPtr, 6));
    });
    // inherited keys come after own ones, array index keys before others
    emitIf(scope, Bin('||', T.i32, Bin('||', T.i32, Bin('==', T.u32, shape, Const(T.u32, 0)),
      builtinCall(scope, '__Porffor_object_hasInheritedEnumerable', [ obj ], T.i32)),
      builtinCall(scope, '__Porffor_object_shapeHasIndexKey', [ shape ], T.i32)), listKeys, () => {
      assign(scope, length, Load('u16', objPtr, 0));
      assign(scope, pointer, Bin('+', T.u32, builtinCall(scope, '__Porffor_object_shapeDescriptors', [ shape ], T.i32), Const(T.u32, 8)));
    });
  } else listKeys();
  assign(scope, counter, Const(T.i32, 0));
  const deletes = () => builtinCall(scope, '__Porffor_object_deleteCount', [], T.i32);
  const startDeletes = globalThis.precompile ? null : reuse(scope, deletes());

  const L = fresh(scope), C = fresh(scope);
  const d = { type: 'forin', brk: L, cont: C, contViaBreak: true };
  consumePendingLabels(scope, d);
  depth.push(d);
  inferLoopStart(scope);

  const key = tmp(scope, T.jsval);
  const body = collect(scope, () => {
    stmt(scope, BlockStmt(collect(scope, () => {
      const listKey = () => assign(scope, key, ArrGet(JvPtr(keys), counter));
      const shapeKey = () => {
        emitIf(scope, Bin('||', T.i32, Bin('==', T.i32, Bin('&', T.i32, Load('u8', pointer, 8), Const(T.i32, 0b0100)), Const(T.i32, 0)), Bin('==', T.i32, Load('u8', pointer, 9), Const(T.i32, TYPES.symbol))),
          () => stmt(scope, Break(C)));
        assign(scope, key, Box(Load('u32', pointer, 4), Load('u8', pointer, 9)));
      };
      if (mayBeObject) emitIf(scope, Bin('==', T.u32, shape, listed), listKey, shapeKey);
        else listKey();

      // skip keys deleted since, builtins want the initial ones
      if (!globalThis.precompile) {
        let mayBeDeleted = Bin('||', T.i32, Bin('!=', T.i32, JvType(obj), Const(T.i32, TYPES.object)), Bin('!=', T.i32, deletes(), startDeletes));
        if (mayBeObject) mayBeDeleted = Bin('&&', T.i32, Bin('!=', T.u32, Load('u16', objPtr, 6), shape), mayBeDeleted);
        emitIf(scope, mayBeDeleted, () =>
          emitIf(scope, JvFalsy(builtinCall(scope, '__Porffor_object_forInHas', [ obj, key ])), () => stmt(scope, Break(C))));
      }

      generateLoopBinding(scope, decl.left, identNode(key[N_A]));
      const outerSlot = scope.forInSlot;
      const left = decl.left.type === 'VariableDeclaration' ? decl.left.declarations[0].id : decl.left;
      if (mayBeObject && decl.right.type === 'Identifier' && left.type === 'Identifier') scope.forInSlot = { obj: decl.right.name, key: left, objPtr, shape, counter, pointer };
      genStmt(scope, decl.body);
      scope.forInSlot = outerSlot;
    }), C));
    assign(scope, counter, Bin('+', T.i32, counter, Const(T.i32, 1)));
    if (mayBeObject) assign(scope, pointer, Bin('+', T.u32, pointer, Const(T.u32, 12)));
  });

  inferLoopEnd(scope);
  depth.pop();
  stmt(scope, Loop(Bin('!=', T.i32, counter, length), null, body, L));
  return valUndefined();
};

const generateSwitch = (scope, decl) => {
  // fast path: switch (Porffor.type(x)) over type literals -> a typeSwitch
  if (decl.discriminant.type === 'CallExpression' && decl.discriminant.callee.type === 'Identifier' && decl.discriminant.callee.name === '__Porffor_type') {
    const cases = [];
    let canTypeCheck = true;
    for (const x of decl.cases) {
      let type;
      if (!x.test) type = 'default';
      else if (x.test.type === 'Literal') type = x.test.value;
      else if (x.test.type === 'Identifier' && x.test.name.startsWith('__Porffor_TYPES_')) type = TYPES[x.test.name.slice('__Porffor_TYPES_'.length)];
      if (type !== undefined) cases.push([ type, x.consequent ]);
      else { canTypeCheck = false; break; }
    }

    if (canTypeCheck) {
      const xv = reuse(scope, generate(scope, decl.discriminant.arguments[0]));
      const xKnown = knownType(scope, getNodeType(scope, decl.discriminant.arguments[0]));
      const dd = { type: 'switch_typeswitch', brk: null, cont: null };
      consumePendingLabels(scope, dd);
      depth.push(dd);
      typeSwitch(scope, xv, xKnown, () => {
        const bc = [];
        let types = [];
        for (const [ type, consequent ] of cases) {
          types.push(type);
          if (consequent.length !== 0) {
            const ts = types;
            bc.push([ ts.includes('default') ? 'default' : ts, () => { genStmt(scope, { type: 'BlockStatement', body: consequent }); return valUndefined(); } ]);
            types = [];
          }
        }
        return bc;
      });
      depth.pop();
      return valUndefined();
    }
  }

  const discName = '#switch' + uniqId(scope);
  allocVar(scope, discName, false);
  setLocalWithType(scope, discName, false, decl.discriminant);

  const cases = decl.cases.slice();
  if (!cases.some(x => x.test == null)) cases.push({ test: null, consequent: [] });
  const N = cases.length;

  const switchL = fresh(scope);
  const dd = { type: 'switch', brk: switchL, cont: null };
  consumePendingLabels(scope, dd);
  depth.push(dd);

  const labels = cases.map(() => fresh(scope));

  // all string literal cases: only strings of a case's length can match it
  const stringCases = N > 4 && scope.locals[discName].type === T.jsval && cases.every(x => x.test == null || (x.test.type === 'Literal' && typeof x.test.value === 'string'));
  const comparisons = stringCases ? collect(scope, () => {
    const disc = Local(discName, T.jsval);
    const type = reuse(scope, JvType(disc));
    emitIf(scope, Bin('||', T.i32, Bin('==', T.i32, type, Const(T.i32, TYPES.string)), Bin('==', T.i32, type, Const(T.i32, TYPES.bytestring))), () => {
      const ptr = reuse(scope, JvPtr(disc));
      const length = reuse(scope, Load('i32', ptr, 0));
      const lengths = [ ...new Set(cases.filter(x => x.test).map(x => x.test.value.length)) ];
      for (const len of lengths) emitIf(scope, Bin('==', T.i32, length, Const(T.i32, len)), () => {
        // first code unit decides most cases, all of single character ones
        const first = len > 0 ? reuse(scope, Select(Bin('==', T.i32, type, Const(T.i32, TYPES.bytestring)), Load('u8', ptr, 4), Load('u16', ptr, 4))) : null;
        for (let i = 0; i < N; i++) {
          const value = cases[i].test?.value;
          if (value?.length !== len) continue;
          const match = len === 0 ? Const(T.i32, 1) : Bin('==', T.i32, first, Const(T.i32, value.charCodeAt(0)));
          emitIf(scope, len > 1 ? Bin('&&', T.i32, match, Call('porf_str_eq', [ disc, generate(scope, cases[i].test) ], T.i32)) : match, () => stmt(scope, Break(labels[N - 1 - i])));
        }
      });
    });
    stmt(scope, Break(labels[N - 1 - cases.findIndex(x => x.test == null)]));
  }) : collect(scope, () => {
    inferBranchStart(scope);
    for (let i = 0; i < N; i++) {
      if (cases[i].test) emitIf(scope, JvTruthy(generate(scope, { type: 'BinaryExpression', operator: '===', left: { type: 'Identifier', name: discName }, right: cases[i].test })),
        () => stmt(scope, Break(labels[N - 1 - i])));
    }
    inferBranchEnd(scope);
    // default is taken last, wherever it is
    stmt(scope, Break(labels[N - 1 - cases.findIndex(x => x.test == null)]));
  });

  let cur = BlockStmt(comparisons, labels[N - 1]);
  for (let j = 1; j < N; j++) {
    const caseBody = collect(scope, () => genStmt(scope, { type: 'BlockStatement', body: cases[j - 1].consequent }));
    cur = BlockStmt([ cur, ...caseBody ], labels[N - 1 - j]);
  }
  const lastBody = collect(scope, () => genStmt(scope, { type: 'BlockStatement', body: cases[N - 1].consequent }));

  depth.pop();
  stmt(scope, BlockStmt([ cur, ...lastBody ], switchL));
  return valUndefined();
};

const LOOP_TYPES = [ 'while', 'dowhile', 'for', 'forof', 'forin' ];
const getNearestLoop = (types = [ ...LOOP_TYPES, 'switch', 'switch_typeswitch' ]) => {
  for (let i = depth.length - 1; i >= 0; i--) {
    if (types.includes(depth[i].type)) return depth[i];
  }

  return null;
};

let pendingLabels = [];
const consumePendingLabels = (scope, d) => {
  if (pendingLabels.length === 0) return;
  scope.labels ??= new Map();
  for (const name of pendingLabels) scope.labels.set(name, d);
  pendingLabels = [];
};

const generateBreak = (scope, decl) => {
  const target = decl.label ? scope.labels.get(decl.label.name) : getNearestLoop();
  const fin = finallyCrossing(scope, target);
  if (fin) {
    finallyExit(scope, fin, fin.exits.push(() => generateBreak(scope, decl)));
    return valUndefined();
  }
  stmt(scope, Break(target.brk));
  return valUndefined();
};

const generateContinue = (scope, decl) => {
  const target = decl.label ? scope.labels.get(decl.label.name) : getNearestLoop(LOOP_TYPES);
  const fin = finallyCrossing(scope, target);
  if (fin) {
    finallyExit(scope, fin, fin.exits.push(() => generateContinue(scope, decl)));
    return valUndefined();
  }
  stmt(scope, target.contViaBreak ? Break(target.cont) : Continue(target.cont));
  return valUndefined();
};

const LOOP_STMTS = [ 'ForStatement', 'WhileStatement', 'DoWhileStatement', 'ForOfStatement', 'ForInStatement' ];
const generateLabel = (scope, decl) => {
  const name = decl.label.name;

  // every label directly on a loop can be continued to
  let target = decl.body;
  while (target.type === 'LabeledStatement') target = target.body;
  if (LOOP_STMTS.includes(target.type)) {
    pendingLabels.push(name);
    return generate(scope, decl.body);
  }

  const brk = fresh(scope);
  const d = { type: 'label', brk, cont: null };
  (scope.labels ??= new Map()).set(name, d);
  depth.push(d);
  const body = collect(scope, () => genStmt(scope, decl.body));
  depth.pop();
  stmt(scope, BlockStmt(body, brk));
  return valUndefined();
};

const generateThrow = (scope, decl) => {
  // precompile: `throw new SomeError('literal')` lowers to a pattern throw (no error object), same shape as ThrowNew
  if (globalThis.precompile && decl.argument.callee != null) {
    let constructor = decl.argument.callee.name;
    if (constructor && constructor.startsWith('__')) constructor = constructor.split('_').pop();

    const arg = decl.argument.arguments[0];
    if (constructor && (arg == null || arg.value != null)) {
      const message = arg == null ? '' : String(arg.value);
      const msg = message ? stringRef(scope, `#msg:${message}`, message) : Const(T.u32, 0);
      stmt(scope, ThrowNew(TYPES[constructor.toLowerCase()] ?? TYPES.error, msg));
      return;
    }
  }

  stmt(scope, Throw(generate(scope, decl.argument)));
};

// exits inside a try with a finalizer record themselves in #fin_pend and jump to the finalizer, which then completes them
// #fin_pend is 0 for normal completion, else 1 + index into fin.exits
const FIN_THROW = 1, FIN_RETURN = 2;
const finallyCrossing = (scope, target) => {
  const fin = scope.finallyStack?.[scope.finallyStack.length - 1];
  return fin && depth.indexOf(target) < fin.depthIndex ? fin : null;
};
const finallyExit = (scope, fin, kind) => {
  fin.taken.add(kind);
  assign(scope, Local(fin.pend, T.i32), Const(T.i32, kind));
  stmt(scope, Break(fin.brk));
};

const generateTry = (scope, decl) => {
  scope.hasTry = true;
  const fin = decl.finalizer ? finallyStart(scope) : null;
  const tryBody = collect(scope, () => genStmt(scope, decl.block));

  let protectedStmts;
  if (decl.handler) {
    const tmpName = '#catch_tmp' + (scope.catchId = (scope.catchId ?? 0) + 1);
    allocVar(scope, tmpName);
    const param = decl.handler.param;
    const catchBody = collect(scope, () => {
      if (scope.generator) emitIf(scope, Bin('==', T.jsval, Local(tmpName, T.jsval), JvConst(TYPES.__porffor_generator, 0)),
        () => stmt(scope, Throw(Local(tmpName, T.jsval))));
      if (param) generateVarDstr(scope, 'let', param, { type: 'Identifier', name: tmpName }, undefined, false);
      genStmt(scope, decl.handler.body);
    });
    protectedStmts = [ Try(tryBody, tmpName, catchBody) ];
  } else protectedStmts = tryBody;

  if (!fin) {
    for (const s of protectedStmts) stmt(scope, s);
    return;
  }

  // a finally block's value never completes the try
  finallyEnd(scope, fin, protectedStmts, () => {
    const inEval = scope.inEval;
    scope.inEval = null;
    genStmt(scope, decl.finalizer);
    scope.inEval = inEval;
  });
};

// exits generated between finallyStart and finallyEnd run the finalizer first
const finallyStart = scope => {
  const id = scope.catchId = (scope.catchId ?? 0) + 1;
  const fin = { brk: fresh(scope), pend: '#fin_pend' + id, val: '#fin_val' + id, catchName: '#catch_tmp' + id, depthIndex: depth.length, taken: new Set() };
  fin.exits = [
    () => stmt(scope, Throw(Local(fin.val, T.jsval))),
    () => generateReturn(scope, { type: 'ReturnStatement', argument: scope.retType === T.none ? null : identNode(fin.val) })
  ];
  allocVar(scope, fin.pend, false, T.i32);
  allocVar(scope, fin.val);
  assign(scope, Local(fin.pend, T.i32), Const(T.i32, 0));
  (scope.finallyStack ??= []).push(fin);
  return fin;
};

const finallyEnd = (scope, fin, protectedStmts, finalize, catchThrows = true) => {
  scope.finallyStack.pop();

  // anything thrown out of the protected region is held while the finalizer runs
  if (catchThrows) {
    allocVar(scope, fin.catchName);
    const catchAll = collect(scope, () => {
      assign(scope, Local(fin.val, T.jsval), Local(fin.catchName, T.jsval));
      assign(scope, Local(fin.pend, T.i32), Const(T.i32, FIN_THROW));
    });
    protectedStmts = [ Try(protectedStmts, fin.catchName, catchAll) ];
    fin.taken.add(FIN_THROW);
  }
  stmt(scope, BlockStmt(protectedStmts, fin.brk));

  finalize();

  let code = 1;
  for (const exit of fin.exits) {
    if (fin.taken.has(code)) emitIf(scope, Bin('==', T.i32, Local(fin.pend, T.i32), Const(T.i32, code)), exit);
    code++;
  }
};

const generateMeta = (scope, decl) => {
  if (decl.meta.name === 'new' && decl.property.name === 'target') {
    // new.target: the hidden #newtarget param (the constructor when invoked via `new`)
    if (decl._undefined) return valUndefined();
    if (decl._binding) return generate(scope, decl._binding);
    if (scope.constr) return Local('#newtarget', T.jsval);

    // todo: access upper-scoped new.target
    return valUndefined();
  }

  // todo: import.meta
  return internalThrow(scope, 'Error', `porffor: meta property ${decl.meta.name}.${decl.property.name} is not supported yet`);
};

const printStaticStr = (scope, str) => {
  if (str.length === 0) return [];
  let literal = '';
  for (let i = 0; i < str.length; i++) literal += '\\' + str.charCodeAt(i).toString(8).padStart(3, '0');
  return [ RawC`printf("%.*s", ${str.length}, "${literal}");` ];
};

const byteStringable = str => {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0xFF) return false;
  }

  return true;
};

// big regexp unicode tables and v-mode classes are only linked in when some string could name them / be v flags
const hasVFlag = str => {
  if (str.length === 0 || !str.includes('v')) return false;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c !== 100 && c !== 103 && c !== 105 && c !== 109 && c !== 115 && c !== 117 && c !== 118 && c !== 121) return false;
  }
  return true;
};

const makeString = (scope, str) => {
  if (!globalThis.precompile) {
    if (!('__Porffor_regex_ucdScUsed' in funcIndex) && (str.includes('sc=') || str.includes('scx=') || str.includes('Script'))) {
      includeBuiltin(scope, '__Porffor_regex_ucdScUsed');
    }
    if (!('__Porffor_regex_ucdStrsUsed' in funcIndex) && str.includes('Emoji')) {
      includeBuiltin(scope, '__Porffor_regex_ucdStrsUsed');
    }
    if (!('__Porffor_regex_vUsed' in funcIndex) && hasVFlag(str)) {
      includeBuiltin(scope, '__Porffor_regex_vUsed');
    }
  }
  const bytestring = byteStringable(str);
  const strType = bytestring ? TYPES.bytestring : TYPES.string;
  typeUsed(scope, strType);

  if (str.length === 0) return valOf(Const(T.u32, 0), strType);

  return valOf(stringRef(scope, `#str:${bytestring ? 'b' : 's'}:${str}`, str, !bytestring), strType);
};

// static template items of an all-constant array literal, else null
const constArrayItems = (scope, decl) => {
  const items = [];
  for (const x of decl.elements) {
    if (x == null) { items.push({ hole: true }); continue; }
    if (x.type === 'ArrayExpression') {
      const inner = constArrayItems(scope, x);
      if (inner == null) return null;
      items.push({ items: inner });
      continue;
    }
    let value = x.type === 'Literal' && x.regex == null && x.bigint == null ? x.value : undefined;
    if (x.type === 'UnaryExpression' && x.operator === '-' && x.argument.type === 'Literal' && typeof x.argument.value === 'number') value = -x.argument.value;
    if (typeof value === 'number') items.push({ num: value });
      else if (typeof value === 'boolean') items.push({ jvType: TYPES.boolean, payload: value ? 1 : 0 });
      else if (value === null && x.type === 'Literal') items.push({ jvType: TYPES.object, payload: 0 });
      else if (typeof value === 'string') {
        const str = makeString(scope, value);
        if (nKind(str) === K.JvConst) items.push({ jvType: str[N_A], payload: str[N_B] });
          else if (nKind(str) === K.Box && nKind(str[N_A]) === K.DataRef && nKind(str[N_B]) === K.Const) items.push({ str: str[N_A][N_A], jvType: str[N_B][N_A] });
          else return null;
      } else return null;
  }
  return items;
};

const staticArraySeg = (scope, items) => {
  const mapped = items.map(x => x.items ? { arr: staticArraySeg(scope, x.items) } : x);
  const byteLen = 16 + items.length * 8;
  const seg = globalThis.precompile ? new Array(byteLen).fill(0) : { length: byteLen, staticArray: mapped };
  if (globalThis.precompile) seg.staticArray = mapped;
  return dataSeg(unitOf(scope), null, seg);
};

// c compilers are quadratic on huge functions, split top-level code past this
const INIT_SIZE = 32;
const isData = node => node?.type === 'Literal' || (node?.type === 'UnaryExpression' && isData(node.argument)) || (node?.type === 'ArrayExpression' && node.elements.every(isData)) ||
  (node?.type === 'ObjectExpression' && node.properties.every(x => !x.computed && isData(x.value)));
// whether a literal's items only use globals, or for huge ones in functions, are all literals
const splitsLiteral = (scope, items) => !scope.inEval && !globalThis.precompile && (scope.topLevel && !scope.loops ?
  items.length > INIT_SIZE && !scope.overrideThis && !findAny(items, n => n.type === 'Identifier' && (n.name in scope.locals || n._closureFunc?.type === 'Program')) :
  items.length > 1024 && items.every(x => isData(x?.type === 'Property' ? x.value : x)));
// the first items stay in the literal, spread adds the rest
const generateSplitLiteral = (scope, decl, key, spread) => {
  const items = decl[key];
  const literal = reuse(scope, generate(scope, { ...decl, [key]: items.slice(0, INIT_SIZE) }));
  for (let i = INIT_SIZE; i < items.length; i += INIT_SIZE) {
    const part = { type: 'CallExpression', callee: identNode(spread), arguments: [ identNode('#literal'), { type: decl.type, [key]: items.slice(i, i + INIT_SIZE) } ] };
    const func = generateInit(scope, [ { type: 'ExpressionStatement', expression: part } ], scope.unit, scope.strict, scope.namedFuncBindings, [ identNode('#literal') ]);
    stmt(scope, Call(func.index, [ literal ], T.none));
  }
  return literal;
};

const generateArray = (scope, decl, name = '$undeclared', staticAlloc = false) => {
  const elements = decl.elements;
  if (!globalThis.precompile && !staticAlloc && !decl._staticAlloc && elements.length > 0) {
    const items = constArrayItems(scope, decl);
    if (items) {
      typeUsed(scope, TYPES.array);
      return valOf(reuse(scope, Call('porf_arr_clone_static', [ DataRef(staticArraySeg(scope, items)) ], T.u32)), TYPES.array);
    }
  }
  if (splitsLiteral(scope, elements) && elements.every(x => x && x.type !== 'SpreadElement') && !definedKeys.has('#arrayIterator')) return generateSplitLiteral(scope, decl, 'elements', '__Porffor_array_spread');
  const length = elements.length;
  const capacity = Math.max(length, 2);

  const allocSize = 16 + capacity * 8;

  let pointer;
  const isStatic = staticAlloc || decl._staticAlloc;
  const denseFixed = !isStatic && length >= 2 && elements.every(e => e != null && e.type !== 'SpreadElement');
  if (isStatic) {
    const uniqueName = name === '$undeclared' ? name + uniqId(scope) : name;
    pointer = dataRef(unitOf(scope), `#staticarr:${uniqueName}`, zeroSeg(allocSize));
  } else if (denseFixed) {
    pointer = reuse(scope, Call('porf_arr_new_raw', [ Const(T.i32, length) ], T.u32));
  } else {
    pointer = reuse(scope, Call('porf_arr_new', [ Const(T.i32, 0), Const(T.i32, capacity) ], T.u32));
  }
  if (isStatic) {
    stmt(scope, LenSet(pointer, Const(T.i32, 0)));
    stmt(scope, Store('u32', pointer, 4, Bin('+', T.u32, pointer, Const(T.u32, 16))));
    stmt(scope, Store('i32', pointer, 8, Const(T.i32, capacity)));
  }

  // fast path: store leading non-spread elements straight into their slots (a jsval each)
  // a collection while evaluating elements can make the array old
  let i = 0, collected = false;
  for (; i < length; i++) {
    if (elements[i] == null) continue;
    if (elements[i].type === 'SpreadElement') break;

    const before = curBlock(scope).length;
    const value = elements[i].type === 'Literal' && typeof elements[i].value === 'number'
      ? valNum(elements[i].value)
      : generate(scope, elements[i]);
    collected ||= mayCollect(value) || mayCollect(curBlock(scope).slice(before));
    stmt(scope, ArrSet(pointer, Const(T.u32, i), value, collected));
  }

  // direct length = number of leading elements stored
  if (!denseFixed) stmt(scope, LenSet(pointer, Const(T.i32, i)));

  for (; i < length; i++) {
    if (elements[i] == null) {
      stmt(scope, ArrLenSet(pointer, Bin('+', T.i32, LenGet(pointer), Const(T.i32, 1))));
      continue;
    }

    const element = elements[i];
    if (element.type === 'SpreadElement') {
      exprStmt(scope, builtinCall(scope, '__Porffor_array_spread', [ valOf(pointer, TYPES.array), generate(scope, element.argument) ]));
      continue;
    }

    const push = includeBuiltin(scope, '__Array_prototype_push');
    exprStmt(scope, Call(push.index, buildDirectArgs(scope, decl, push, [ generate(scope, element) ], null, valOf(pointer, TYPES.array)), push.retType ?? T.jsval));
  }

  typeUsed(scope, TYPES.array);
  return valOf(pointer, TYPES.array);
};

// only computed keys need ToPropertyKey, static ones already are keys
const toPropertyKey = (scope, key, computed = false) =>
  computed ? builtinCall(scope, '__ecma262_ToPropertyKey', [ nType(key) === T.jsval ? key : valNumber(key) ]) : key;

// unknown receivers share typed array access, but not in typed array builtins
const sharesTypedArrays = (scope, known) => known == null && !(globalThis.precompile && /^__(TypedArray_prototype|Porffor_typedArray)_/.test(scope.name));

// views on resizable buffers have length -1 and compute it from their buffer
const typedArrayLength = (scope, obj, slow = '__Porffor_typedArray_length') => {
  const len = reuse(scope, LenGet(JvPtr(obj)));
  return Select(Bin('==', T.i32, len, Const(T.i32, -1)), builtinCall(scope, slow, [ obj ], T.i32), len);
};

const typedArrayElements = {
  [TYPES.uint8array]: [ 'u8', 1, false ],
  [TYPES.uint8clampedarray]: [ 'u8', 1, false ],
  [TYPES.int8array]: [ 'i8', 1, true ],
  [TYPES.uint16array]: [ 'u16', 2, false ],
  [TYPES.int16array]: [ 'i16', 2, true ],
  [TYPES.uint32array]: [ 'u32', 4, false ],
  [TYPES.int32array]: [ 'i32', 4, true ],
  [TYPES.float16array]: [ 'u16', 2, false ],
  [TYPES.float32array]: [ 'f32', 4, true ],
  [TYPES.float64array]: [ 'f64', 8, true ],
  [TYPES.bigint64array]: [ 'i64', 8, true ],
  [TYPES.biguint64array]: [ 'i64', 8, false ]
};

const typedArrayElementAddr = (obj, idx, size) =>
  Bin('+', T.u32, Load('u32', JvPtr(obj), 4), size === 1 ? idx : Bin('*', T.u32, idx, Const(T.u32, size)));

// stores also need a writable (not immutable) buffer
// behind a BigInt merge only the c conversion folds
const indexConvert = () => mayHaveBigInt && !globalThis.precompile ? CONVERT_CHECKED : 0;

const typedArrayIndex = (scope, obj, prop, write = false) => {
  const num = reuse(scope, numValue(prop));
  const idx = reuse(scope, Convert(T.u32, num, indexConvert()));
  return {
    idx,
    valid: Bin('&&', T.i32,
      Bin('==', T.i32, num, Convert(T.f64, idx, 0)),
      Bin('<', T.u32, idx, Convert(T.u32, typedArrayLength(scope, obj, write ? '__Porffor_typedArray_writeLength' : '__Porffor_typedArray_length'))))
  };
};

// idx must be in bounds
const typedArrayLoad = (scope, obj, idx, t) => {
  const [ ctype, size, signed ] = typedArrayElements[t];
  const loaded = Load(ctype, typedArrayElementAddr(obj, idx, size), 4);
  if (t === TYPES.float16array) return coerceValue(builtinCall(scope, '__Porffor_dataview_f16ToF64', [ loaded ]), T.jsval);
  const big = ctype === 'i64' ? builtinCall(scope, signed ? '__Porffor_bigint_fromS64' : '__Porffor_bigint_fromU64', [ loaded ]) : null;
  return big
    ? (nType(big) === T.jsval ? big : Box(big, Const(T.i32, TYPES.bigint)))
    : Box(ctype === 'f32' || ctype === 'f64' ? loaded : Convert(T.f64, loaded, signed ? CONVERT_SIGNED : 0), Const(T.i32, TYPES.number));
};

const typedArrayGet = (scope, obj, prop, t) => {
  const { idx, valid } = typedArrayIndex(scope, obj, prop);
  const res = tmp(scope, T.jsval);
  emitIf(scope, valid, () => assign(scope, res, typedArrayLoad(scope, obj, idx, t)), () => assign(scope, res, valUndefined()));
  return res;
};

const typedArraySet = (scope, obj, prop, t, v) => {
  const [ ctype, size ] = typedArrayElements[t];
  let n;
  if (ctype === 'i64') {
    n = reuse(scope, builtinCall(scope, '__ecma262_ToBigInt', [ v ]));
  } else if (isRawNum(v)) {
    n = reuse(scope, numValue(v));
  } else {
    n = tmp(scope, T.f64);
    emitIf(scope, JvIsNum(v),
      () => assign(scope, n, JvNum(v)),
      () => assign(scope, n, numValue(builtinCall(scope, '__ecma262_ToNumber', [ v ]))));
  }

  const { idx, valid } = typedArrayIndex(scope, obj, prop, true);
  emitIf(scope, valid, () => {
    const addr = reuse(scope, typedArrayElementAddr(obj, idx, size));
    let stored;
    if (ctype === 'i64') stored = builtinCall(scope, '__Porffor_bigint_toI64', [ n ]);
      else if (ctype === 'f32' || ctype === 'f64') stored = n;
      else if (t === TYPES.float16array) stored = coerceValue(builtinCall(scope, '__Porffor_dataview_f64ToF16', [ n ]), T.u32);
      else if (t === TYPES.uint8clampedarray) stored = Convert(T.u32, Un('nearest', T.f64, Bin('min', T.f64, n, Const(T.f64, 255))), 0);
      else stored = toUint32(scope, n);
    stmt(scope, Store(ctype, addr, 4, stored));
  });
};

// array holes may be shadowed by underlying object accessors or inherited indexed props
const arrayIndexGet = (scope, ptr, idx) => {
  if (globalThis.precompile) return ArrGet(ptr, idx);

  // holes read as undefined, so only an undefined result needs the slow check
  const res = tmp(scope, T.jsval);
  assign(scope, res, ArrGet(ptr, idx));
  emitIf(scope, Bin('==', T.i32, JvType(res), Const(T.i32, TYPES.undefined)),
    () => assign(scope, res, builtinCall(scope, '__Porffor_array_undefinedGet', [ Box(ptr, Const(T.i32, TYPES.array)), idx ])));
  return res;
};

const denseArrayIndexKey = (scope, prop) => {
  const num = reuse(scope, numValue(prop));
  const idx = reuse(scope, Convert(T.u32, num, indexConvert()));
  return {
    idx,
    valid: Bin('&&', T.i32,
      Bin('==', T.i32, num, Convert(T.f64, idx, 0)),
      Bin('<=', T.i32, idx, Const(T.u32, 2147483646)))
  };
};

// anonymous functions under computed keys are named at runtime (SetFunctionName)
const nameByKey = (scope, value, key, computed, kind) => {
  if (!computed || !isFuncType(value.type) || value.id) return generate(scope, value);

  const fn = reuse(scope, generate(scope, value));
  exprStmt(scope, builtinCall(scope, '__Porffor_function_setName', [ fn, key, makeString(scope, kind === 'get' || kind === 'set' ? kind + ' ' : '') ]));
  return fn;
};

const generateObject = (scope, decl) => {
  if (splitsLiteral(scope, decl.properties) && !decl._home?._refs && decl.properties.every(x => x.kind === 'init' && !x.computed && x.key.name !== '__proto__' && x.key.value !== '__proto__'))
    return generateSplitLiteral(scope, decl, 'properties', '__Porffor_object_spread');

  // static keys are stored as values (inline, the capacity covers them) and their shape cached per site
  // values first: stores right after the allocation take no barrier
  let obj;
  const vals = [], keys = new Set();
  // a shape per key is not worth it for big literals
  let slot = decl.properties.length > 1024 ? -1 : 0;
  const put = (i, val) => {
    stmt(scope, Store('f64', JvPtr(obj), 16 + 8 + i * 8 + ((i >> 3) << 3), JvNum(val)));
    stmt(scope, Store('u8', JvPtr(obj), 16 + i + ((i >> 3) << 6), JvType(val)));
  };
  const alloc = () => {
    obj = reuse(scope, builtinCall(scope, '__Porffor_object_new', [ Const(T.i32, slot < 0 ? 2 : Math.max(decl.properties.length, 2)) ]));
    for (let i = 0; i < vals.length; i++) put(i, vals[i]);
    if (vals.length > 0) stmt(scope, Store('u16', JvPtr(obj), 0, Const(T.i32, vals.length)));
  };
  // methods read the home object binding
  if (decl._home?._refs) {
    alloc();
    writeBinding(scope, decl._home, obj, TYPES.object);
  }
  const setShape = () => {
    if (runsOnce(scope)) {
      exprStmt(scope, builtinCall(scope, '__Porffor_object_literalShape', [ obj, dataRef(unitOf(scope), '#shapescratch', zeroSeg(4)),
        generate(scope, { type: 'ArrayExpression', elements: [ ...keys ].map(k => ({ type: 'Literal', value: k })) }) ]));
      return;
    }
    const site = reuse(scope, icSlot(scope));
    emitIf(scope, Bin('==', T.u32, Load('u32', site, 0), Const(T.u32, 0)),
      () => exprStmt(scope, builtinCall(scope, '__Porffor_object_literalShape', [ obj, site,
        generate(scope, { type: 'ArrayExpression', elements: [ ...keys ].map(k => ({ type: 'Literal', value: k })) }) ])),
      () => stmt(scope, Store('u16', JvPtr(obj), 6, Load('u32', site, 0))));
  };
  // end the inline run
  const settle = () => {
    if (!obj) alloc();
    if (slot > 0) setShape();
    slot = -1;
  };

  for (const x of decl.properties) {
    let { type, argument, computed, kind, value, method } = x;

    // accessors are method definitions too
    if (method || kind === 'get' || kind === 'set') {
      value._method = true;
      value._noGlobalThis = true;
    }

    if (type === 'SpreadElement') {
      settle();
      exprStmt(scope, builtinCall(scope, '__Porffor_object_spread', [ obj, generate(scope, argument) ]));
      continue;
    }

    const key = getProperty(x, true);
    // the prototype re-roots the shape, keys after it are added one by one
    if (!computed && !x.shorthand && !method && kind === 'init' && key.value === '__proto__') {
      settle();
      exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototype', [ obj, generate(scope, value) ]));
      continue;
    }

    if (isFuncType(value.type)) {
      let id = value.id;
      let noFuncIndex = false, jsName;

      // todo: support computed names properly
      if (typeof key.value === 'string' && !id) {
        id = { type: 'Identifier', name: kind === 'get' || kind === 'set' ? `${kind} ${key.value}` : key.value };
        noFuncIndex = true;
        // internal names have a #
        if (key.value.includes('#')) jsName = id.name;
      }

      // keep closure owner identity for semantic capture resolution
      value = { ...value, id, _noFuncIndex: noFuncIndex, _jsName: jsName, _closureSource: value._closureSource ?? value };
    }

    const hash = slot >= 0 && !computed && kind === 'init' && !keys.has(key.value)
      ? ctHash({ property: { name: key.value } }) : null;
    if (hash != null) {
      keys.add(key.value);
      // a later value may reassign a variable this one read
      const val = snapshot(scope, coerceValue(generate(scope, value), T.jsval));
      if (obj) {
        put(slot, val);
        stmt(scope, Store('u16', JvPtr(obj), 0, Const(T.i32, slot + 1)));
        stmt(scope, If(canReferenceCheck(scope, val), [ GcBarrier(JvPtr(obj), Const(T.i32, TYPES.object), 1) ]));
      } else vals.push(val);
      slot++;
    } else {
      settle();
      const k = reuse(scope, toPropertyKey(scope, generate(scope, key), computed));
      exprStmt(scope, builtinCall(scope, `__Porffor_object_expr_${kind}`, [ obj, k, nameByKey(scope, value, k, computed, kind) ]));
    }
  }

  settle();

  typeUsed(scope, TYPES.object);
  return obj;
};

// ic keys are bytestrings, passed as their pointer
const icGet = (scope, obj, key, slot, inline) => {
  const call = builtinCall(scope, '__Porffor_object_get_ic', [ obj, JvPtr(key), slot ]);
  if (inline) call[N_C] = 1;
  return call;
};
const icSet = (scope, obj, key, value, slot, inline) => {
  const call = builtinCall(scope, '__Porffor_object_set_ic', [ obj, JvPtr(key), value, slot, Const(T.i32, scope.strict ? 1 : 0) ]);
  if (inline) call[N_C] = 1;
  return call;
};
// top-level code outside loops runs once, so a cache there only costs memory
const runsOnce = scope => scope.topLevel && !scope.loops;
const inLoop = (scope, gen) => {
  scope.loops = (scope.loops ?? 0) + 1;
  try {
    return gen();
  } finally {
    scope.loops--;
  }
};

// per-site inline cache: 16 words then the key's hash
const IC_SLOT = 72;
const icSlot = scope => {
  const unit = unitOf(scope);
  const ic = icSites[unit] ??= { site: 0, chunk: null };
  const index = ic.site++ % 256;
  if (index === 0)
    ic.chunk = dataSeg(unit, `#ic:${unit}:${ic.site}`, zeroSeg(256 * IC_SLOT));

  const chunk = DataRef(ic.chunk);
  return index === 0 ? chunk : Bin('+', T.i32, chunk, Const(T.i32, index * IC_SLOT));
};

let memberDemands, globalDemands;
// values that can be the global object: globalThis, this, a param such as (function (global) {})(this)
// alias chains can loop (var a = a)
const mayBeGlobal = (node, depth = 0) => node?.type === 'ThisExpression' || node?.name === 'globalThis' || !!node?._resolvedVariable?.node._param ||
  (node?.type === 'Identifier' && depth < 8 && mayBeGlobal(node._resolvedVariable?.node._declarator?.init, depth + 1));

// precompiled builtins keep theirs, demanded once they are included
const demandMemberRead = (scope, decl) => {
  const propName = decl.computed
    ? (decl.property.type === 'Literal' && typeof decl.property.value === 'string' ? decl.property.value
      : decl.property.name?.startsWith('__Symbol_') ? decl.property.name.slice(2) : null)
    : decl.property.name;
  if (!propName || propName === '__proto__') return null;
  if (globalThis.precompile) (scope.memberReads ??= new Set()).add(propName);
    else memberDemands.add(propName);
  if (!globalThis.precompile && !propName.startsWith('__') && mayBeGlobal(decl.object)) globalDemands.add(propName);
  return propName;
};

// %Iterator.prototype% members are only included for reads on possible iterators
let iteratorDemands;
const mayBeIterator = known => known == null || known === TYPES.proxy || iteratorProtoTypes.includes(known);

const primObjAlias = {
  [TYPES.boolean]: TYPES.booleanobject,
  [TYPES.number]: TYPES.numberobject,
  [TYPES.string]: TYPES.stringobject,
  [TYPES.bytestring]: TYPES.stringobject
};

const resolveMemberDemands = scope => {
  // builtin iterators are iterated generically without member reads, generators only by helpers or a reachable prototype
  for (const t of [ TYPES.__porffor_generator, TYPES.__porffor_asyncgenerator, ...ITERATOR_TYPES ]) {
    const getter = '#get_' + TYPE_NAMES[t] + '_prototype';
    if (!usedTypes.has(t) || !(getter in builtinFuncs)) continue;
    if (t === TYPES.__porffor_asyncgenerator) {
      if (funcIndex[getter] != null) fullPrototypes.add(getter);
      continue;
    }
    if (t === TYPES.__porffor_generator && funcIndex['__Porffor_iterator_direct'] == null && funcIndex[getter] == null) continue;

    fullPrototypes.add(getter);
    includeBuiltin(scope, getter);
    includeBuiltin(scope, '__Iterator_prototype_Symbol_iterator');
  }

  // globals read off a materialized globalThis
  if (funcIndex['#get_globalThis'] != null) for (const propName of globalDemands) {
    if (('#get_' + propName) in builtinFuncs) includeBuiltin(scope, '#get_' + propName);
      else if (propName in builtinFuncs) includeBuiltin(scope, propName);
  }

  for (const propName of memberDemands) {
    for (const x of builtinStaticFuncs.get(propName) ?? []) {
      if (funcIndex['#get_' + x.slice(2, x.indexOf('_', 2))] != null) includeBuiltin(scope, x);
    }

    const getterOnly = propName === 'constructor';
    for (const x of getterOnly ? builtinPrototypeObjectGetters.values() : [ ...(builtinPrototypeFuncs.get(propName) ?? []), ...(builtinPrototypeGetters.get(propName) ?? []) ]) {
      const tn = getterOnly ? x.slice(7, -'_prototype'.length) : protoOwnerOf(x);
      if (getterOnly && tn === 'TypedArray') continue;

      // any object can inherit from %Iterator.prototype%
      if (tn === 'Iterator' && !getterOnly && !iteratorDemands.has(propName)) continue;
      const used = (inheritedProtoTypes[tn] ?? protoOwnerTypes(tn)).filter(t => usesAnyType([ t, primObjAlias[t] ]) || (t === TYPES.string && usedTypes.has(TYPES.bytestring)));
      if (used.length === 0) continue;
      includeBuiltin(scope, x);
      if (!getterOnly) {
        const getter = '#get___' + tn + '_prototype';
        if (getter in builtinFuncs) includeBuiltin(scope, getter);

        if (tn === 'TypedArray') for (const t of used) includeBuiltin(scope, '#get___' + TYPE_NAMES[t] + '_prototype');
      }
    }

    // error instances inherit name, message and Error.prototype methods through their own prototype
    if (propName === 'name' || propName === 'message' || propName === 'constructor' || (builtinPrototypeFuncs.get(propName) ?? []).some(x => protoOwnerOf(x) === 'Error')) {
      for (const t of ERROR_TYPES) {
        if (!usedTypes.has(t)) continue;
        includeBuiltin(scope, '#get___Error_prototype');
        includeBuiltin(scope, '#get___' + TYPE_NAMES[t] + '_prototype');
        if (propName === 'constructor') includeBuiltin(scope, TYPE_NAMES[t]);
      }
    }

    // accessors on included prototypes are reachable by generic gets, eg flags read by RegExp.prototype.flags
    for (const x of builtinPrototypeGetters.get(propName) ?? []) {
      if (funcIndex['#get___' + protoOwnerOf(x) + '_prototype'] != null) includeBuiltin(scope, x);
    }

    const shared = '__TypedArray_' + propName;
    if (shared in builtinFuncs && TYPED_ARRAY_TYPES.some(t => TYPE_NAMES[t] in funcIndex)) includeBuiltin(scope, shared);
  }
};

let icSites, templateSites;

// the literal x.k reads when x is a const object literal never written or escaping
const constMember = decl => {
  if (decl.computed || decl.object.type !== 'Identifier' || decl.object._tdz || decl.object._withs) return null;
  const node = decl.object._resolvedVariable?.node;
  if (!node || node._objEscapes || !node._constObj || decl.object._resolvedVariable.kind !== 'const') return null;
  return node._constObj.get(decl.property.name) ?? null;
};

const generateMember = (scope, decl, objValue = null) => {
  if (!objValue) {
    const lit = constMember(decl);
    if (lit) {
      // tdz still throws
      if (decl.object._tdzCheck) exprStmt(scope, generate(scope, decl.object));
      return generate(scope, lit);
    }
  }
  const demanded = globalThis.precompile ? null : demandMemberRead(scope, decl);
  if (decl.object.type === 'Super') return generateSuperMember(scope, decl);

  // obj[key] in a for..in over obj reads the loop's slot while obj keeps the shape the loop walks
  const slot = scope.forInSlot;
  if (slot && !objValue && decl.computed && !decl.optional && decl.object.type === 'Identifier' && decl.property.type === 'Identifier' &&
    decl.object.name === slot.obj && decl.property.name === slot.key.name) {
    const obj = reuse(scope, generate(scope, decl.object)), key = reuse(scope, generate(scope, decl.property));
    if (nType(obj) === T.jsval && nType(key) === T.jsval) {
      const and = (...xs) => xs.reduce((a, b) => Bin('&&', T.i32, a, b));
      const out = tmp(scope, T.jsval);
      emitIf(scope, and(
        Bin('==', T.i32, JvType(obj), Const(T.i32, TYPES.object)),
        Bin('==', T.u32, JvPtr(obj), slot.objPtr),
        Bin('==', T.u32, Load('u16', slot.objPtr, 6), slot.shape),
        ...(decl.property._resolvedVariable?.node === slot.key && decl.property._resolvedVariable.kind !== 'var' && !slot.key._writes ? [] : [
          Bin('==', T.u32, JvPtr(key), Load('u32', slot.pointer, 4)),
          Bin('==', T.i32, JvType(key), Load('u8', slot.pointer, 9))
        ]),
        Bin('==', T.i32, Bin('&', T.i32, Load('u8', slot.pointer, 8), Const(T.i32, 0b0001)), Const(T.i32, 0))),
        () => assign(scope, out, builtinCall(scope, '__Porffor_object_slotValue', [ obj, slot.counter ], T.jsval)),
        () => {
          scope.forInSlot = null;
          assign(scope, out, coerceValue(generateMember(scope, decl), T.jsval));
          scope.forInSlot = slot;
        });
      return out;
    }
  }
  // builtins unless reassigned via globalThis
  const globalName = decl.object.name === 'globalThis' && !decl.computed && decl.property.name;
  if (globalName && !globalName.startsWith('__') && globalName !== 'null' && globalName !== 'TypedArray' && !(globalName in globals)) {
    const v = builtinVars[globalName];
    if (v) return typeof v === 'function' ? v(scope, irBuiltinHelpers(scope, globalName, {})) : v;
    if (globalName in builtinFuncs) return materializeFunctionValue(scope, includeBuiltin(scope, globalName));
  }
  const closureSlot = decl._closureSlot;
  if (closureSlot != null) {
    const pointer = JvPtr(reuse(scope, objValue ?? generate(scope, decl.object)));
    if (closureSlot === 0) return valOf(Load('u32', pointer, 0), TYPES.__porffor_closureenv);
    return Box(Load('f64', pointer, 8 + (closureSlot - 1) * 16), Load('u8', pointer, 16 + (closureSlot - 1) * 16));
  }

  const object = decl.object;
  const property = getProperty(decl);

  let objectValue = objValue;
  if (!objectValue) {
    doNotMarkFuncRef = true;
    objectValue = generate(scope, object); // generate first so getNodeType sees the inferred type
    doNotMarkFuncRef = false;
  }

  const type = getNodeType(scope, object);
  const known = knownType(scope, type);
  // reads in builtins of unknown objects can reach any prototype
  if (globalThis.precompile && (known == null || known === TYPES.object)) demandMemberRead(scope, decl);
  if (demanded && mayBeIterator(known)) iteratorDemands.add(demanded);
  const propertyType = getNodeType(scope, property);
  const propertyKnown = knownType(scope, propertyType);
  const objectKnownValue = knownValue(object);

  const obj = reuse(scope, objectValue);

  // a?.b / a?.[b] : a nullish base short-circuits the whole chain to undefined
  if (decl.optional) {
    emitIf(scope, nullish(scope, obj, known), () => {
      assign(scope, scope.chainRes, valUndefined());
      stmt(scope, Break(scope.chainLabel));
    });
  }

  if (decl.property.type === 'PrivateIdentifier') return privateGet(scope, decl.property, obj);

  const prop = reuse(scope, generate(scope, property));

  // builtin prototype getters dispatch to __X_prototype_NAME$get by the object's runtime type
  let extraBC = [];
  if (builtinPrototypeGets.includes(decl.property.name)) {
    const bc = [];
    const cands = builtinPrototypeGetters.get(decl.property.name) ?? [];
    for (const x of cands) {
      const types = protoOwnerTypes(protoOwnerOf(x));
      if (types.length === 0) continue;

      const getter = includeBuiltin(scope, x);
      const callGetter = recv => Call(getter.index, buildDirectArgs(scope, decl, getter, [], null, recv), getter.retType ?? T.jsval);

      if (types.includes(known)) return callGetter(obj);
      bc.push([ types, () => callGetter(obj) ]);
    }

    if (known == null) extraBC = bc;
  }

  const hash = ctHash(decl);

  const genericMemberGet = () => {
    const key = nType(prop) === T.jsval ? prop : valNumber(prop);
    if (hash == null) return builtinCall(scope, '__Porffor_object_get', [ obj, key ]);

    if (Prefs.ic && !runsOnce(scope) && (known == null || known === TYPES.object)) return icGet(scope, obj, key, icSlot(scope), decl.object.type === 'ThisExpression');

    return builtinCall(scope, '__Porffor_object_get_withHash', [ obj, key, Const(T.i32, hash) ]);
  };

  const genericMemberGetBC = [
    ...extraBC,
    [ 'default', () => genericMemberGet() ]
  ];

  // -d: nullish errors include the property name
  if (Prefs.d) genericMemberGetBC.unshift(
    [ TYPES.undefined, () => internalThrow(scope, 'TypeError', propertyErrorMessage('read', 'undefined', decl)) ],
    [ TYPES.object, () => {
      emitIf(scope, Bin('==', T.i32, JvPtr(obj), Const(T.u32, 0)), () => internalThrow(scope, 'TypeError', propertyErrorMessage('read', 'null', decl)));
      return genericMemberGet();
    } ]);

  const lengthMemberGet = () => {
    const lengthVal = () => Box(Convert(T.f64, known != null && !TYPED_ARRAY_TYPES.includes(known) ? LenGet(JvPtr(obj)) : typedArrayLength(scope, obj)), Const(T.i32, TYPES.number));
    const arrayLengthVal = () => Box(Convert(T.f64, Load('u32', JvPtr(obj), 0)), Const(T.i32, TYPES.number));
    if (known === TYPES.array) return arrayLengthVal();
    if (Prefs.fastLength || (known != null && (known & TYPE_FLAGS.length) !== 0)) return lengthVal();
    if (known != null) return genericMemberGet();

    const res = tmp(scope, T.jsval);
    // arrays inline, the rest through one shared dispatch
    const shared = !globalThis.precompile && !Prefs.d && !decl._sharedDispatch ? sharedFunc('((o) => o.length)') : null;
    emitIf(scope, Bin('==', T.i32, JvType(obj), Const(T.i32, TYPES.array)),
      () => assign(scope, res, arrayLengthVal()),
      () => shared ? assign(scope, res, Call(shared.index, [ coerceValue(obj, T.jsval) ], shared.retType))
        : emitIf(scope, Bin('!=', T.i32, Bin('&', T.i32, JvType(obj), Const(T.i32, TYPE_FLAGS.length)), Const(T.i32, 0)),
          () => assign(scope, res, lengthVal()),
          () => assign(scope, res, genericMemberGet())));
    return res;
  };

  const indexedMemberGetBC = [
    [ TYPES.array, () => {
      const { idx, valid } = denseArrayIndexKey(scope, prop);
      const res = tmp(scope, T.jsval);
      emitIf(scope, valid,
        () => assign(scope, res, arrayIndexGet(scope, reuse(scope, JvPtr(obj)), idx)),
        () => assign(scope, res, genericMemberGet()));
      return res;
    } ],
    [ [ TYPES.string, TYPES.bytestring ], () => builtinCall(scope, '__Porffor_string_get', [ obj, prop ]) ],
    // unknown receivers inline only Uint8Array (Buffer), other typed arrays share one call
    ...(sharesTypedArrays(scope, known) ? [
      [ TYPES.uint8array, () => typedArrayGet(scope, obj, prop, TYPES.uint8array) ],
      [ TYPED_ARRAY_TYPES.filter(t => t !== TYPES.uint8array), () => builtinCall(scope, '__Porffor_typedArray_getIndex', [ obj, prop ]) ]
    ] : TYPED_ARRAY_TYPES.map(t => [ t, () => typedArrayGet(scope, obj, prop, t) ])),
    ...genericMemberGetBC
  ];

  if (!decl.optional && objectKnownValue === null)
    return internalThrow(scope, 'TypeError', propertyErrorMessage('read', 'null', decl));

  if (!decl.computed && decl.property.name === 'length') return lengthMemberGet();

  // unknown receivers share one dispatch, loops keep array and string reads inline
  if (decl.computed && known == null && (propertyKnown == null || propertyKnown === TYPES.number) && !globalThis.precompile && !Prefs.d && !decl._sharedDispatch) {
    const func = sharedFunc('((o, k) => o[k])');
    if (!scope.loops) return Call(func.index, [ obj, coerceValue(prop, T.jsval) ], func.retType);

    const o = reuse(scope, coerceValue(obj, T.jsval)), k = reuse(scope, coerceValue(prop, T.jsval));
    const res = tmp(scope, T.jsval);
    const shared = () => assign(scope, res, Call(func.index, [ o, k ], func.retType));
    const t = reuse(scope, JvType(o));
    emitIf(scope, Bin('&&', T.i32, Bin('==', T.i32, t, Const(T.i32, TYPES.array)), JvIsNum(k)), () => {
      const { idx, valid } = denseArrayIndexKey(scope, k);
      emitIf(scope, valid, () => assign(scope, res, arrayIndexGet(scope, reuse(scope, JvPtr(o)), idx)), shared);
    }, () => emitIf(scope, Bin('&&', T.i32, Bin('==', T.i32, Bin('|', T.i32, t, Const(T.i32, 0b10000000)), Const(T.i32, TYPES.bytestring)), JvIsNum(k)),
      () => assign(scope, res, builtinCall(scope, '__Porffor_string_get', [ o, k ])), shared));
    return res;
  }
  if (decl.computed) return typeSwitch(scope, prop, propertyKnown, {
    [TYPES.number]: () => typeSwitch(scope, obj, known, indexedMemberGetBC),
    default: () => typeSwitch(scope, obj, known, genericMemberGetBC)
  });

  return typeSwitch(scope, obj, known, genericMemberGetBC);
};

const generateAwait = (scope, decl) =>
  awaitValue(scope, generate(scope, decl.argument));

const bindClassFieldInitializer = (node, owner, currentArrow = null, root = node) => {
  if (!node || typeof node !== 'object') return;

  if (node.type === 'Identifier') {
    // captures of bindings declared inside the initializer stay within it
    if (node._closureFunc && !(node._closureFunc.start >= root.start && node._closureFunc.end <= root.end)) owner._closurePassThrough = true;
    if (node._perIteration) owner._captures = { ...owner._captures, [node.name]: node._perIteration };
    return;
  }

  if (node.type === 'ThisExpression') {
    if (!currentArrow) return;
    node._closureThisFunc = owner;
    currentArrow._capturesThis = owner;
    owner._capturedThis = true;

    let cursor = currentArrow?._parentFunc;
    while (cursor && cursor !== owner) {
      cursor._closurePassThrough = true;
      cursor = cursor._parentFunc;
    }
    return;
  }

  if (node.type === 'ArrowFunctionExpression') {
    currentArrow = node;
  } else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
    return;
  } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    // decorators, heritage, computed keys and static elements run where the class is evaluated
    for (const x of [ ...node.decorators, node.superClass, ...node.body.body.flatMap(x => [ ...x.decorators ?? [], x.computed ? x.key : null, x.static ? x.value : x.type === 'StaticBlock' ? x.body : null ]) ])
      bindClassFieldInitializer(x, owner, currentArrow, root);
    return;
  }

  if (node._evalParsed) bindClassFieldInitializer(node._evalParsed, owner, currentArrow, root);
  if (node._home) bindClassFieldInitializer(node._home, owner, currentArrow, root);

  for (const key in node) {
    if (key[0] === '_') continue;

    const value = node[key];
    if (value == null || typeof value !== 'object') continue;

    if (Array.isArray(value)) {
      for (const item of value) bindClassFieldInitializer(item, owner, currentArrow, root);
      continue;
    }

    if (value.type) {
      bindClassFieldInitializer(value, owner, currentArrow, root);
    }
  }
};

const classHasDefinitionSideEffects = decl => {
  if (decl.superClass || decl.decorators.length > 0) return true;

  for (const x of decl.body.body) {
    if (x.type === 'StaticBlock') return true;
    if (x.computed || x.decorators.length > 0) return true;
    if ((x.type === 'PropertyDefinition' || x.type === 'AccessorProperty') && x.static && x.value) return true;
  }

  return false;
};

const classSuperExpr = () => ({
  type: 'CallExpression',
  callee: { type: 'Identifier', name: '__Porffor_object_getPrototype' },
  arguments: [
    { type: 'Identifier', name: '#callee' }
  ]
});

const declareClass = (scope, decl) => {
  const expr = decl.type === 'ClassExpression';
  const name = decl.id.name;
  const body = decl.body.body;
  const root = { type: 'Identifier', name };

  const constructor = body.find(x => x.kind === 'constructor')?.value;
  const constructorDecl = {
    ...(constructor ?? (decl.superClass ? {
      type: 'FunctionExpression',
      params: [ { type: 'RestElement', argument: { type: 'Identifier', name: 'args' } } ],
      body: {
        type: 'ExpressionStatement',
        expression: {
          type: 'CallExpression',
          callee: { type: 'Super', _this: { type: 'ThisExpression', _noGlobalThis: true } },
          arguments: [ { type: 'SpreadElement', argument: { type: 'Identifier', name: 'args' } } ]
        }
      }
    } : {
      type: 'FunctionExpression',
      params: [],
      body: { type: 'BlockStatement', body: [] }
    })),
    id: root,
    strict: true,
    type: (!expr || decl._porfDefaultName) ? 'FunctionDeclaration' : 'FunctionExpression',
    _selfAware: !!decl.superClass,
    _onlyConstr: true,
    _subclass: !!decl.superClass,
    _superClassExpr: decl.superClass ? classSuperExpr() : null,
    _baseClassFieldInit: !decl.superClass && body.some(x => ((x.type === 'PropertyDefinition' || x.type === 'AccessorProperty') && !x.static) || x.decorators.length > 0),
    _noFuncIndex: !expr && decl.decorators.length > 0 && decl._variable.scope.type === 'Program',
    ...(constructor ? { _closureSource: constructor } : {})
  };

  for (const x of body) {
    if ((x.type === 'PropertyDefinition' || x.type === 'AccessorProperty') && !x.static && x.value) {
      bindClassFieldInitializer(x.value, constructorDecl);
    }
  }
  for (const name in decl._privates) {
    const x = decl._privates[name];
    if (x.ctorMap) bindClassFieldInitializer(x.ctorMap, constructorDecl);
    if (x.ctorFn) bindClassFieldInitializer(x.ctorFn, constructorDecl);
  }
  // classes in loops snapshot their private names and decorations like a loop's lets
  if (decl._inLoop) {
    const captures = constructorDecl._captures = { ...constructorDecl._captures };
    for (const x of [ ...Object.values(decl._privates).flatMap(x => x.fn ? [ x.map, x.fn ] : [ x.map ]), decl._decorations ]) {
      if (x?._variable && x._variable.scope.type !== 'Program') captures[x.name] = { func: x._variable.func, kind: 'let', node: x, perIteration: true };
    }
  }
  if (decl._decorationsCtor) bindClassFieldInitializer(decl._decorationsCtor, constructorDecl);

  const [ func ] = generateFunc(scope, constructorDecl);
  if (expr && name.includes('#')) func.jsName = name.split('#')[0];
  if (!expr && !constructorDecl._noFuncIndex) bindNamedFunction(scope, name, func);
  func.knownThisSlots = getKnownThisSlots(decl);
  decl._porfforFunc = func;
  return decl._classFunc = func;
};

const generateClass = (scope, decl) => {
  const expr = decl.type === 'ClassExpression';
  if (!expr && !classHasDefinitionSideEffects(decl) && (decl._refs ?? 0) === 0) {
    return valUndefined();
  }

  if (!decl.id) decl.id = { type: 'Identifier', name: anonymousName(decl) };
  const name = decl.id.name;
  const body = decl.body.body;
  const root = { type: 'Identifier', name };
  const decorated = decl.decorators.length > 0 || body.some(x => x.decorators.length > 0);

  const privates = Object.values(decl._privates);

  // the constructor may read the home and private bindings, a class expression's is generated as it is declared
  const bindings = privates.flatMap(x => x.fn ? [ x.map, x.fn ] : [ x.map ]);
  if (decl._home._refs) bindings.push(decl._home);
  if (decl._decorations) bindings.push(decl._decorations);
  for (const x of bindings) allocVar(scope, x.name, x._variable.func.type === 'Program');
  const func = decl._classFunc ?? declareClass(scope, decl);
  func.generate?.();

  // a class in static code keeps the outer class's this
  const outerThis = scope.overrideThis;
  const thisNode = () => ({ type: 'ThisExpression', _noGlobalThis: true });
  const named = (x, i = null) => {
    const node = { type: 'Identifier', name: x[N_A] };
    return i == null ? node : memberNode(node, { type: 'Literal', value: i }, true);
  };

  // [ receiver, decorator ] pairs in order, outside the class's this
  const evalDecorators = list => {
    const overrideThis = scope.overrideThis;
    scope.overrideThis = outerThis;
    const elements = list.flatMap(({ expression: x, _parenthesized }) => {
      if (x.type !== 'MemberExpression' || _parenthesized) return [ DEFAULT_VALUE, named(reuseNamed(scope, generate(scope, x))) ];
      const object = reuseNamed(scope, generate(scope, x.object.type === 'Super' ? thisNode() : x.object));
      return [ named(object), named(reuseNamed(scope, generate(scope, x.object.type === 'Super' ? x : { ...x, object: named(object) }))) ];
    });
    const out = reuseNamed(scope, generate(scope, { type: 'ArrayExpression', elements }));
    scope.overrideThis = overrideThis;
    return out;
  };
  const classDecorators = decl.decorators.length > 0 ? evalDecorators(decl.decorators) : null;
  // the binding holds the decorated class, boxed in loops
  if (classDecorators && !expr && decl._variable.scope.type === 'Program') allocVar(scope, name, true);
  if (decl._boxed) generateVarDstr(scope, 'let', decl.id, { type: 'ObjectExpression', properties: [] }, undefined, scope.topLevel);

  // before the class so loops snapshot them, decorations are filled in later
  for (const x of privates) writeBinding(scope, x.map, builtinCall(scope, '__Porffor_private_new', []), TYPES.symbol);
  if (decl._decorations) writeBinding(scope, decl._decorations, generate(scope, { type: 'ArrayExpression', elements: [] }));
  const classRoot = reuseNamed(scope, decl._inLoop ? materializeFunctionExpr(scope, func) : materializeFunctionValue(scope, func));
  const rootIdent = { type: 'Identifier', name: classRoot[N_A] };
  // a binding written elsewhere holds the class like a var, in loops before methods snapshot it
  const bindClass = value => {
    allocVar(scope, name, scope.topLevel);
    setLocalWithType(scope, name, scope.topLevel, value, false, TYPES.function);
    if (scope.closureOwnLocals?.[name]) mirrorToClosureEnv(scope, name);
  };
  const bindsClass = decl._writes && !classDecorators && !expr && !decl._boxed;
  if (bindsClass && decl._inLoop) bindClass(classRoot);

  const classProto = reuse(scope, generate(scope, getObjProp(rootIdent, 'prototype')));
  // static elements already see the class binding
  if (!expr && scope.closureOwnLocals?.[name]) mirrorToClosureEnv(scope, name);

  if (decl._home._refs) writeBinding(scope, decl._home, classRoot, TYPES.function);

  // wire constructor + prototype chains to the superclass, null superclass included
  let sup = null;
  if (decl.superClass) {
    sup = reuseNamed(scope, generate(scope, decl.superClass));
    const supIdent = { type: 'Identifier', name: sup[N_A] };

    emitIf(scope, Bin('&&', T.i32, Bin('==', T.i32, JvType(sup), Const(T.i32, TYPES.object)), Un('!', T.i32, JvTruthy(sup))),
      () => exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototype', [ classProto, valNull() ])),
      () => {
        emitIf(scope, JvFalsy(builtinCall(scope, '__ecma262_IsConstructor', [ sup ])),
          () => internalThrow(scope, 'TypeError', 'Class extends value is not a constructor or null'));
        const supProto = reuse(scope, generate(scope, getObjProp(supIdent, 'prototype')));
        emitIf(scope, JvFalsy(builtinCall(scope, '__Porffor_object_isObjectOrNull', [ supProto ])),
          () => internalThrow(scope, 'TypeError', 'Class extends value does not have a valid prototype'));
        exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototype', [ classRoot, sup ]));
        exprStmt(scope, builtinCall(scope, '__Porffor_object_setPrototype', [ classProto, supProto ]));
      });
  }

  exprStmt(scope, builtinCall(scope, '__Porffor_object_define', [ classRoot, makeString(scope, 'prototype'), classProto, Const(T.i32, 0) ]));

  const metadata = decorated ? reuse(scope, builtinCall(scope, '__Porffor_decorate_metadata', [ sup ?? valUndefined() ])) : null;

  // `this` in the (static) class body refers to the class itself
  scope.overrideThis = rootIdent;

  const elementValue = (x, value) => {
    if (x.type === 'MethodDefinition') { value._method = true; value._noGlobalThis = true; }
    if (!isFuncType(value.type)) return value;

    const name = x.key.type === 'PrivateIdentifier' ? '#' + x.key.name : !x.computed ? getProperty(x, true).value : null;
    let id = value.id;
    let noFuncIndex = false;
    if (typeof name === 'string' && !id) { id = { type: 'Identifier', name: x.kind === 'get' || x.kind === 'set' ? `${x.kind} ${name}` : name }; noFuncIndex = true; }
    // private names start with # which internal names reserve
    const jsName = x.key.type === 'PrivateIdentifier' && !value.id ? id.name : undefined;
    return { ...value, id, _noFuncIndex: noFuncIndex, strict: true, _noGlobalThis: true, _jsName: jsName, _closureSource: value._closureSource ?? value };
  };

  // private methods: static ones on the class, instance ones via the constructor
  const privateMethods = Object.create(null), privateValues = Object.create(null);
  for (const x of body) {
    if (x.type !== 'MethodDefinition' || x.key.type !== 'PrivateIdentifier') continue;

    const fn = elementValue(x, x.value);
    if (x.kind === 'method') privateMethods[x.key.name] = fn;
      else (privateMethods[x.key.name] ??= { type: 'ArrayExpression', elements: [ DEFAULT_VALUE, DEFAULT_VALUE ] }).elements[x.kind === 'get' ? 0 : 1] = fn;
  }
  for (const name in privateMethods) {
    const x = decl._privates[name];
    const value = privateValues[name] = reuseNamed(scope, generate(scope, privateMethods[name]));
    if (x.static) exprStmt(scope, builtinCall(scope, '__Porffor_private_add', [ generate(scope, identNode(x.map.name)), classRoot, value ]));
      else writeBinding(scope, x.fn, value);
  }

  const fieldInits = [];
  for (const x of privates) if (x.ctorFn) fieldInits.push(() => exprStmt(func, builtinCall(func, '__Porffor_private_add', [ generate(func, x.ctorMap), generate(func, thisNode()), generate(func, x.ctorFn) ])));
  const elementInits = fieldInits.length;

  // static then instance methods, then static then instance fields
  const decorations = [ [], [], [], [] ], defines = [];
  const define = fn => decorated ? defines.push(fn) : fn();
  let staticExtra = null, instanceExtra = null;
  // [ instance extra initializers, ...field records ]
  const instanceDecorations = [ { type: 'Literal', value: null } ];

  const staticInits = [];
  let classValue = classRoot;
  for (const x of body) {
    let { type, value, kind, static: _static, computed } = x;
    if (kind === 'constructor') continue;

    if (type === 'StaticBlock') {
      staticInits.push(() => genStmt(scope, { type: 'BlockStatement', body: x.body }));
      continue;
    }

    const isPrivate = x.key.type === 'PrivateIdentifier';
    const priv = isPrivate ? decl._privates[x.key.name] : null;
    const decorators = x.decorators.length > 0 ? evalDecorators(x.decorators) : null;
    const key = isPrivate ? null : getProperty(x, true);
    const k = isPrivate ? makeString(scope, '#' + x.key.name) : reuse(scope, toPropertyKey(scope, generate(scope, key), computed));
    const target = _static ? classRoot : classProto;

    const decoratorKind = type === 'PropertyDefinition' ? 'field' : type === 'AccessorProperty' ? 'accessor' : kind === 'method' ? 'method' : kind === 'get' ? 'getter' : 'setter';
    const decorate = (value, then) => decorators && decorations[(decoratorKind === 'field' ? 2 : 0) + (_static ? 0 : 1)].push(() => {
      let extra = valUndefined();
      if (type === 'MethodDefinition') extra = _static ? staticExtra ??= reuse(scope, generate(scope, { type: 'ArrayExpression', elements: [] }))
        : instanceExtra ??= reuseNamed(scope, generate(scope, { type: 'ArrayExpression', elements: [] }));
      then(reuseNamed(scope, builtinCall(scope, '__Porffor_decorate', [ decorators, makeString(scope, decoratorKind), value(), k,
        valBool(_static), isPrivate ? generate(scope, identNode(priv.map.name)) : valUndefined(), metadata, extra ])));
    });

    if (type !== 'MethodDefinition' && !_static && value) bindClassFieldInitializer(value, func.ast);
    value = elementValue(x, value ?? DEFAULT_VALUE);

    if (type === 'MethodDefinition' && isPrivate) {
      // get and set share one pair
      const holder = privateValues[x.key.name], slot = kind === 'get' ? 0 : 1;
      if (kind !== 'method') decorate(() => generate(scope, named(holder, slot)), fn => exprStmt(scope, generate(scope, {
        type: 'AssignmentExpression', operator: '=', left: named(holder, slot), right: named(fn) })));
        else decorate(() => holder, fn => _static ? exprStmt(scope, builtinCall(scope, '__Porffor_private_set', [ generate(scope, identNode(priv.map.name)), classRoot, fn ]))
          : writeBinding(scope, priv.fn, fn));
      continue;
    }

    if (type === 'MethodDefinition') {
      let fn = null;
      if (decorators) {
        const original = reuse(scope, nameByKey(scope, value, k, computed, kind));
        decorate(() => original, r => { fn = r; });
      }
      define(() => exprStmt(scope, builtinCall(scope, `__Porffor_object_class_${kind === 'method' ? 'method' : kind}`, [ target, k, fn ?? nameByKey(scope, value, k, computed, kind) ])));
      continue;
    }

    let pair = null;
    const storage = type === 'AccessorProperty' ? decl._privates[x._storage] : priv;
    if (type === 'AccessorProperty') {
      pair = reuseNamed(scope, builtinCall(scope, '__Porffor_accessor', [ generate(scope, identNode(storage.map.name)), k ]));
      if (isPrivate) {
        if (_static) exprStmt(scope, builtinCall(scope, '__Porffor_private_add', [ generate(scope, identNode(priv.map.name)), classRoot, pair ]));
          else writeBinding(scope, priv.fn, pair);
      } else define(() => {
        exprStmt(scope, builtinCall(scope, '__Porffor_object_class_get', [ target, k, generate(scope, named(pair, 0)) ]));
        exprStmt(scope, builtinCall(scope, '__Porffor_object_class_set', [ target, k, generate(scope, named(pair, 1)) ]));
      });
    }

    let record = null, slot = null;
    decorate(() => pair ?? valUndefined(), r => {
      record = r;
      if (!_static) slot = instanceDecorations.push(named(r)) - 1;
    });

    const init = (f, receiver, map, key, decorations) => {
      let v = nameByKey(f, value, key, computed, kind);
      if (decorations) v = builtinCall(f, '__Porffor_decorate_init', [ receiver, generate(f, decorations()), v ]);
      exprStmt(f, storage ? builtinCall(f, '__Porffor_private_add', [ map, receiver, v ]) : builtinCall(f, '__Porffor_object_class_value', [ receiver, key, v ]));
      if (decorations) exprStmt(f, builtinCall(f, '__Porffor_decorate_extra', [ receiver, generate(f, memberNode(decorations(), { type: 'Literal', value: 1 }, true)) ]));
    };
    if (_static) {
      staticInits.push(() => init(scope, classValue, storage && generate(scope, identNode(storage.map.name)), k, record && (() => named(record))));
      continue;
    }

    // computed keys are evaluated once
    let keyNode = () => !storage && generate(func, key);
    if (computed) {
      const keyGlobal = `#class_computed_prop${scope.start ?? scope.index}` + uniqId(scope);
      allocVar(scope, keyGlobal, true);
      assign(scope, Global(keyGlobal, T.jsval), k);
      keyNode = () => Global(keyGlobal, T.jsval);
    }
    fieldInits.push(() => init(func, generate(func, thisNode()), storage && generate(func, storage.ctorMap), keyNode(), decorators && (() => memberNode({ ...decl._decorationsCtor }, { type: 'Literal', value: slot }, true))));
  }

  for (const group of decorations) for (const x of group) x();
  for (const x of defines) x();
  if (instanceExtra) instanceDecorations[0] = named(instanceExtra);
  if (decl._decorations) {
    const list = reuse(scope, generate(scope, identNode(decl._decorations.name)));
    for (const x of instanceDecorations) exprStmt(scope, builtinCall(scope, '__Porffor_array_fastPush', [ list, x ? generate(scope, x) : valUndefined() ]));
  }
  // instance extra initializers run before the fields
  if (instanceExtra) fieldInits.splice(elementInits, 0, () => exprStmt(func, builtinCall(func, '__Porffor_decorate_extra', [ generate(func, thisNode()),
    generate(func, memberNode({ ...decl._decorationsCtor }, { type: 'Literal', value: 0 }, true)) ])));

  const classExtra = classDecorators ? reuse(scope, generate(scope, { type: 'ArrayExpression', elements: [] })) : null;
  if (classDecorators) {
    classValue = reuseNamed(scope, builtinCall(scope, '__Porffor_decorate', [ classDecorators, makeString(scope, 'class'), classRoot,
      name.startsWith('#') ? valUndefined() : makeString(scope, name.split('#')[0]), valBool(false), valUndefined(), metadata, classExtra ]));
    if (decl._boxed) genStmt(scope, { type: 'AssignmentExpression', operator: '=', left: memberNode(decl.id, identNode('v')), right: named(classValue) });
      else if (!expr) bindClass(classValue);
  }
  // C[Symbol.metadata] is only configurable
  if (decorated) exprStmt(scope, builtinCall(scope, '__Porffor_object_define', [ classValue, generate(scope, getObjProp('Symbol', 'metadata')), metadata, Const(T.i32, 0b0010) ]));
  if (staticExtra) exprStmt(scope, builtinCall(scope, '__Porffor_decorate_extra', [ classValue, staticExtra ]));

  scope.overrideThis = named(classValue);
  if (decl._staticThis?._refs) writeBinding(scope, decl._staticThis, classValue, TYPES.function);
  for (const x of staticInits) x();
  if (classExtra) exprStmt(scope, builtinCall(scope, '__Porffor_decorate_extra', [ classValue, classExtra ]));
  if (bindsClass && !decl._inLoop) bindClass(classValue);
  if (decl._tdzCheck) tdzInit(scope, name);

  scope.overrideThis = outerThis;

  // the constructor must be invoked via `new`; field initialisers run after super() in a
  // subclass (at the marker generateCall left), else at the top of the body
  const guard = collect(func, () => emitIf(func, Un('!', T.i32, JvTruthy(Local('#newtarget', T.jsval))),
    () => internalThrow(func, 'TypeError', `Class constructor ${unhackName(name)} requires 'new'`)));
  const inits = fieldInits.flatMap(x => collect(func, x));
  if (!spliceClassFieldInits(func.body, inits)) func.body.unshift(...inits);
  func.body.unshift(...guard);

  return expr ? classValue : valUndefined();
};

// super() can be nested (try, if), so its markers can be too
const spliceClassFieldInits = (list, inits) => {
  let found = false;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === CLASS_FIELD_INIT_MARKER) {
      list.splice(i, 1, ...inits);
      i += inits.length - 1;
      found = true;
    } else if (Array.isArray(list[i]) && spliceClassFieldInits(list[i], inits)) found = true;
  }
  return found;
};

const generateTemplate = (scope, decl) => {
  const parts = [];
  const { expressions, quasis } = decl;
  for (let i = 0; i < quasis.length; i++) {
    const value = quasis[i].value.cooked;
    if (!byteStringable(value)) decl._type = TYPES.string;
    parts.push({ type: 'Literal', value });

    // substitutions use ToString, not the ToPrimitive of +
    if (i < expressions.length) {
      const t = knownType(scope, getNodeType(scope, expressions[i]));
      const primitive = t === TYPES.number || t === TYPES.boolean || t === TYPES.undefined || t === TYPES.string || t === TYPES.bytestring;
      parts.push(primitive ? expressions[i] : { type: 'CallExpression', callee: identNode('__ecma262_ToString'), arguments: [ expressions[i] ] });
    }
  }

  // primitives and strings join in one allocation
  if (parts.length > 2) {
    const values = parts.map((x, i) => {
      const v = generate(scope, x);
      return i < parts.length - 1 && nKind(v) !== K.Const && nKind(v) !== K.JvConst ? snapshot(scope, v) : v;
    });
    if (values.every(v => nType(v) === T.jsval || nType(v) === T.f64)) return StrJoin(values);
    return values.slice(1).reduce((a, b) => builtinCall(scope, '__Porffor_concatStrings', [ a, b ]), values[0]);
  }

  return generate(scope, parts[0]);
};

const generateTaggedTemplate = (scope, decl) => {
  const isRawCDefinitionBlock = str => /^\s*(?:static\s+)?(?:[A-Za-z_][A-Za-z0-9_]*\s+)+(?:\*\s*)?[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\)\s*\{/.test(str);
  const { quasis, expressions } = decl.quasi;
  if (decl.tag.name === '__Porffor_c') {
    if (Prefs.safe) throw new Error('Porffor.c is not allowed in --safe');
    const strings = quasis.map(x => x.value.raw);
    if (!expressions.length && (scope.topLevel || isRawCDefinitionBlock(strings[0]))) {
      rawHead.push(strings[0]);
      rawHeadUnits.push(unitOf(scope));
      return valUndefined();
    }

    const refs = expressions.map(expr => {
      const [ binding, global ] = lookupName(scope, expr.name);
      if (expr.type !== 'Identifier' || !binding) throw new Error('Porffor.c expects a local or global variable');
      return global ? Global(expr.name, binding.type) : Local(expr.name, binding.type);
    });
    stmt(scope, RawC(strings, ...refs));
    return valUndefined();
  }

  if (decl.tag.name === '__Porffor_link') {
    if (Prefs.safe) throw new Error('Porffor.link is not allowed in --safe');
    if (expressions.length) throw new Error('Porffor.link expects a literal');
    linkLibs.add(quasis[0].value.raw.trim());
    return valUndefined();
  }

  // one frozen strings array per site
  const unit = unitOf(scope);
  const name = decl.quasi._site ??= allocVar(scope, `#template_${unit}_${templateSites[unit] = (templateSites[unit] ?? 0) + 1}`, true);
  const site = Global(name, T.jsval);
  emitIf(scope, Bin('==', T.i32, JvType(site), Const(T.i32, TYPES.undefined)), () => {
    const array = values => reuse(scope, generate(scope, { type: 'ArrayExpression', elements: values.map(x => x == null ? DEFAULT_VALUE : { type: 'Literal', value: x }) }));
    const strings = array(quasis.map(x => x.value.cooked)), raw = array(quasis.map(x => x.value.raw));
    exprStmt(scope, builtinCall(scope, '__Object_freeze', [ raw ]));
    exprStmt(scope, builtinCall(scope, '__Porffor_object_define', [ strings, makeString(scope, 'raw'), raw, Const(T.i32, 0) ]));
    assign(scope, site, builtinCall(scope, '__Object_freeze', [ strings ]));
  });

  return generate(scope, {
    type: 'CallExpression',
    callee: decl.tag,
    arguments: [ { type: 'Identifier', name, _type: TYPES.array }, ...expressions ]
  });
};

// anonymous functions are named by source position so a unit's text is stable
let anonymousId = 0;
const anonymousName = decl => globalThis.precompile || decl.start == null ? `#${globalThis.precompile ? 'builtin_' : ''}anonymous${anonymousId++}` : `#anonymous_${decl.start}`;
const uniqId = scope => '_' + (scope.uniqId = (scope.uniqId ?? 0) + 1);
let objectHackers = [], allObjectHackers = [], objectHackersSet = new Set();
// builtin members the program writes (eg RegExp.prototype.exec = f) stay real member accesses
let objectHackAssigned = new Set();
// builtin names the program binds itself (function String() {}) are its own, never the builtin's
let objectHackShadowed = new Set();

// without bigint literals or these names no BigInt can exist, so untyped values need no BigInt dispatch
let mayHaveBigInt = true;
const BIGINT_NAMES = new Set([ 'BigInt', 'BigInt64Array', 'BigUint64Array', 'getBigInt64', 'getBigUint64' ]);
const usesBigInt = node => {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) if (usesBigInt(node[i])) return true;
    return false;
  }
  if (node.type === 'Literal') return node.bigint != null || BIGINT_NAMES.has(node.value);
  if (node.type === 'Identifier') return BIGINT_NAMES.has(node.name);
  // new Function sources are only parsed while generating
  if ((node.type === 'CallExpression' || node.type === 'NewExpression') && node.callee.name === 'Function' &&
    node.arguments.some(x => /\d[\d_]*n\b/.test(x.value ?? x.quasis?.map(q => q.value.cooked).join('') ?? ''))) return true;
  if (node._evalParsed && usesBigInt(node._evalParsed)) return true;
  for (const k in node) if (k[0] !== '_' && k !== 'start' && k !== 'end' && usesBigInt(node[k])) return true;
  return false;
};

const find = (node, f, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) find(node[i], f, out);
    return out;
  }
  if (f(node)) out.push(node);
  for (const k in node) if (k[0] !== '_') find(node[k], f, out);
  return out;
};

const findAny = (node, f) => {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    for (const x of node) if (findAny(x, f)) return true;
    return false;
  }
  if (f(node)) return true;
  for (const k in node) if (k[0] !== '_' && findAny(node[k], f)) return true;
  return false;
};

// specialize literal-arg calls to functions whose new Function sources use their params
const specializeFunctionSources = program => {
  const funcs = new Map();
  for (const x of program.body) {
    if (x.type !== 'FunctionDeclaration' || !x.params.every(p => p.type === 'Identifier')) continue;
    const names = x.params.map(p => p.name);
    if (!findAny(x.body, n => (n.type === 'CallExpression' || n.type === 'NewExpression') && n.callee.name === 'Function') ||
      findAny(x.body, n => n.name === 'arguments' || names.includes(n.type === 'AssignmentExpression' ? n.left.name : n.type === 'UpdateExpression' && n.argument.name))) continue;
    // only names that are nothing but this declaration and its direct calls
    if (find(program, n => n.name === x.id.name).length === find(program, n => n.type === 'CallExpression' && n.callee.name === x.id.name).length + 1) funcs.set(x.id.name, x);
  }
  if (funcs.size === 0) return;

  for (const call of find(program, n => n.type === 'CallExpression' && funcs.has(n.callee.name))) {
    const func = funcs.get(call.callee.name);
    if (call.arguments.length !== func.params.length || !call.arguments.every(x => x.type === 'Literal')) continue;
    call.callee = { ...structuredClone(func), type: 'FunctionExpression', id: null, params: [] };
    call.callee.body.body.unshift({ type: 'VariableDeclaration', kind: 'const', declarations: func.params.map((p, i) => ({ type: 'VariableDeclarator', id: identNode(p.name), init: call.arguments[i] })) });
    call.arguments = [];
  }
};

// node:ffi type codes, as runtime/node/ffi.js encodes signatures
const FFI_CODES = {
  __proto__: null,
  void: 0, int8: 1, i8: 1, uint8: 2, u8: 2, bool: 2, int16: 3, i16: 3, uint16: 4, u16: 4, int32: 5, i32: 5, uint32: 6, u32: 6,
  int64: 7, i64: 7, uint64: 8, u64: 8, float32: 9, f32: 9, float: 9, float64: 10, f64: 10, double: 10,
  pointer: 11, ptr: 11, string: 11, str: 11, buffer: 11, arraybuffer: 11, function: 11, char: 12
};

// a wrapper factory compiling a literal { arguments, return } signature to a typed call
const ffiWrapper = node => {
  if (node?.type !== 'ObjectExpression') return null;
  let ret = 'void', args = [];
  for (const x of node.properties) {
    const key = x.key?.name ?? x.key?.value;
    if (x.type !== 'Property' || x.computed) return null;
    if (key === 'return' && typeof x.value.value === 'string') ret = x.value.value;
      else if (key === 'arguments' && x.value.type === 'ArrayExpression' && x.value.elements.every(y => typeof y?.value === 'string')) args = x.value.elements.map(y => y.value);
      else return null;
  }
  if (!(ret in FFI_CODES) || args.length > 8 || !args.every(x => FFI_CODES[x])) return null;

  const codes = [ ret, ...args ].map(x => FFI_CODES[x]);
  let sig = codes.reduceRight((acc, x) => acc << 4n | BigInt(x), 0n);
  if (codes.some(x => x === 9 || x === 10)) sig |= 1n << 40n;

  const params = args.map((_, i) => 'a' + i).join(', ');
  const cArgs = Array.from({ length: 8 }, (_, i) => i < args.length ? '${a' + i + '}' : 'JV_UNDEFINED').join(', ');
  return parse(`(ptr, generic) => {
  let fn = ptr;
  return [ (${params}) => {
    const f = fn;
    let out, done = 0;
    Porffor.c\`\${done} = porf_ffi_direct((u64)\${f}.val, 0x${sig.toString(16)}ull, ${cArgs}, &\${out});\`;
    return done ? out : generic(${params});
  }, () => { fn = 0; } ];
}`).body[0].expression;
};

// literal signatures to dlopen, getFunctions and getFunction get a compiled wrapper as an extra argument
const specializeFfi = program => {
  if (Prefs.safe || !program.body.some(x => x.type === 'ClassDeclaration' && x.id?.name.startsWith('DynamicLibrary#m'))) return;
  for (const call of find(program, n => n.type === 'CallExpression')) {
    const callee = call.callee;
    const name = callee.type === 'Identifier' ? callee.name.split('#')[0] : callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : null;
    const args = call.arguments;
    if (name === 'getFunction' && args.length === 2) {
      const wrapper = ffiWrapper(args[1]);
      if (wrapper) args.push(wrapper);
      continue;
    }

    const defs = name === 'dlopen' && args.length === 2 ? args[1] : name === 'getFunctions' && args.length === 1 ? args[0] : null;
    if (defs?.type !== 'ObjectExpression') continue;
    const properties = [];
    for (const x of defs.properties) {
      const wrapper = x.type === 'Property' && !x.computed && ffiWrapper(x.value);
      if (wrapper) properties.push({ type: 'Property', kind: 'init', key: x.key, value: wrapper, computed: false, method: false, shorthand: false });
    }
    if (properties.length > 0) args.push({ type: 'ObjectExpression', properties });
  }
};

// property names the program may define (keys, uncalled members, strings), so builtin method calls know what can shadow them
let definedKeys = new Set();
let preludeGlobals = new Map();
// linked modules' top-level variables, global storage even before their unit is generated
let moduleVars = new Set(), scriptVariables;
const collectDefinedKeys = program => {
  const out = new Set();
  const walk = (node, called = false) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x);
      return;
    }
    switch (node.type) {
      case 'Literal':
        if (typeof node.value === 'string') out.add(node.value);
        break;
      case 'VariableDeclarator':
        if (node.id.type === 'ObjectPattern' && !globalThis.precompile && mayBeGlobal(node.init))
          for (const x of node.id.properties) if (x.key?.name) globalDemands.add(x.key.name);
        break;
      case 'CallExpression':
        if (!globalThis.precompile && mayBeGlobal(node.arguments[0]))
          for (const x of node.arguments) if (typeof x.value === 'string') globalDemands.add(x.value);
        // string keys passed after an object or listed in an array can name builtin members (verifyProperty(o, 'key'), for (const k of ['a', 'b']) o[k])
        if (!globalThis.precompile && (node.arguments.length > 1 ? typeof node.arguments[0].value !== 'string' :
          node.callee.property?.name === 'hasOwnProperty' || node.callee.property?.name === 'propertyIsEnumerable'))
          for (const x of node.arguments) if (typeof x.value === 'string') memberDemands.add(x.value);
        // falls through
      case 'NewExpression':
        // new Function sources are only parsed while generating
        if (node.callee.name === 'Function')
          for (const x of node.arguments) for (const w of (x.value ?? x.quasis?.map(q => q.value.cooked).join('') ?? '').match?.(/[\w$]+/g) ?? []) out.add(w);
        break;
      case 'ArrayExpression':
        if (!globalThis.precompile) for (const x of node.elements) if (typeof x?.value === 'string') memberDemands.add(x.value);
        break;
      case 'TemplateElement':
        out.add(node.value.cooked);
        break;
      case 'Property':
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (!node.computed) out.add(node.key.name ?? String(node.key.value));
        break;
      case 'MemberExpression':
        if (!node.computed && !called) out.add(node.property.name);
        break;
    }
    // writes to Array.prototype[Symbol.iterator] make arrays iterate through it
    const target = node.type === 'AssignmentExpression' ? node.left : node.operator === 'delete' ? node.argument : null;
    if (target?.object?.name === '__Array_prototype' && target.property.name === '__Symbol_iterator') out.add('#arrayIterator');
    if (node.name === '__Symbol_hasInstance') out.add('#hasInstance');
    if (node.name === 'Proxy' || node.name === '__Proxy_revocable' || node.value === 'Proxy') out.add('Proxy');
    if (node._evalParsed) walk(node._evalParsed);
    for (const k in node) if (k[0] !== '_' && k !== 'start' && k !== 'end') walk(node[k], node.type === 'CallExpression' && k === 'callee');
  };
  walk(program);
  return out;
};

// builtin names the program binds and builtin members it writes (__X_y)
const builtinShadowsAndWrites = program => {
  const shadowed = new Set(), assigned = new Set();
  const bind = id => { if (id?.type === 'Identifier' && objectHackersSet.has(id.name)) shadowed.add(id.name); };
  const path = node => {
    if (node.type === 'Identifier') return node.name;
    if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return null;
    const obj = path(node.object);
    return obj == null ? null : obj + '_' + node.property.name;
  };
  const write = target => {
    if (target?.type !== 'MemberExpression') return;
    let p = path(target);
    if (p?.startsWith('globalThis_')) p = p.slice(11);
    if (p != null && p.includes('_')) assigned.add('__' + p);
  };
  // polyfill guards (Math.x = Math.x || ..., Math.x ||= ...) keep the builtin
  const sameMember = (a, b) => a?.type === 'MemberExpression' && b?.type === 'MemberExpression' && path(a) != null && path(a) === path(b);
  const keepsBuiltin = node => {
    const p = path(node.left);
    if (p == null || !hasFuncWithName('__' + p)) return false;
    if (node.operator === '||=' || node.operator === '??=') return true;
    return node.operator === '=' && node.right.type === 'LogicalExpression' && (node.right.operator === '||' || node.right.operator === '??') && sameMember(node.left, node.right.left);
  };
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i]);
      return;
    }
    switch (node.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        if (node.type === 'FunctionDeclaration') bind(node.id);
        for (const x of node.params) bind(x);
        break;
      case 'ClassDeclaration':
      case 'VariableDeclarator':
        bind(node.id);
        break;
      case 'AssignmentExpression':
        if (!keepsBuiltin(node)) write(node.left);
        break;
      case 'UpdateExpression':
        write(node.argument);
        break;
      case 'UnaryExpression':
        if (node.operator === 'delete') write(node.argument);
        break;
    }
    for (const key in node) if (key !== 'start' && key !== 'end' && key[0] !== '_') walk(node[key]);
  };
  walk(program);
  return { shadowed, assigned };
};

// builtin namespace names (Math, JSON, ...) bound per scope, X.y stays a property access where X is bound
let hackScopeStack = null;
const hackShadowed = name => hackScopeStack ? hackScopeStack.some(x => x.has(name)) : objectHackShadowed.has(name);
const hackScopeNames = node => {
  let out = null;
  const add = id => { if (id?.type === 'Identifier' && objectHackersSet.has(id.name)) (out ??= new Set()).add(id.name); };
  const pattern = p => {
    if (!p) return;
    if (p.type === 'Identifier') return add(p);
    if (p.type === 'ObjectPattern') for (const x of p.properties) pattern(x.type === 'RestElement' ? x.argument : x.value);
    else if (p.type === 'ArrayPattern') for (const x of p.elements) pattern(x);
    else if (p.type === 'AssignmentPattern') pattern(p.left);
    else if (p.type === 'RestElement') pattern(p.argument);
  };
  // var and function declarations, not in nested functions or classes
  const hoisted = n => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (let i = 0; i < n.length; i++) hoisted(n[i]); return; }
    if (n.type === 'FunctionDeclaration') return add(n.id);
    if (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression' || n.type === 'ClassDeclaration' || n.type === 'ClassExpression') return;
    if (n.type === 'VariableDeclaration' && n.kind === 'var') for (const d of n.declarations) pattern(d.id);
    for (const k in n) if (k[0] !== '_' && k !== 'start' && k !== 'end') hoisted(n[k]);
  };
  const lexical = body => {
    for (const x of body) {
      const d = x?.type === 'ExportNamedDeclaration' || x?.type === 'ExportDefaultDeclaration' ? x.declaration : x;
      if (d?.type === 'VariableDeclaration') for (const y of d.declarations) pattern(y.id);
        else if (d?.type === 'ClassDeclaration' || d?.type === 'FunctionDeclaration') add(d.id);
    }
  };
  switch (node.type) {
    case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression':
      if (node.type === 'FunctionExpression') add(node.id);
      for (const x of node.params) pattern(x);
      hoisted(node.body);
      break;
    case 'Program': hoisted(node.body); lexical(node.body); break;
    case 'BlockStatement': case 'StaticBlock': lexical(node.body); break;
    case 'SwitchStatement': for (const c of node.cases) lexical(c.consequent); break;
    case 'ForStatement': if (node.init?.type === 'VariableDeclaration') lexical([ node.init ]); break;
    case 'ForInStatement': case 'ForOfStatement': if (node.left.type === 'VariableDeclaration') lexical([ node.left ]); break;
    case 'CatchClause': pattern(node.param); break;
    case 'ClassExpression': add(node.id); break;
  }
  return out;
};

const objectHack = node => {
  if (!node) return node;

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const v = node[i], out = objectHack(v);
      if (out !== v) node[i] = out;
    }
    return node;
  }

  if (node.type === 'MemberExpression') {
    return (() => {
      if (node.computed || node.optional || node.property.type === 'PrivateIdentifier') return;

      let objectName = node.object.name;
      if (node.object.object?.name === 'globalThis' && !node.object.computed) objectName = node.object.property.name;

      // block length/name: accessible on functions / need method receivers. 'call' passes:
      // the checks below only rewrite when a __X_call builtin exists (only Function.prototype.call)
      if (node.object.name !== 'Porffor' && (node.property.name === 'length' || node.property.name === 'name')) {
        return;
      }
      if (node.property.name === '__proto__') return;
      if (node.property.name === 'propertyIsEnumerable' || node.property.name === 'hasOwnProperty' || node.property.name === 'isPrototypeOf') return;

      if (node.object.type !== 'Identifier' && node.object.type !== 'MemberExpression') return;
      if (objectName === 'undefined' || objectName === 'null' || objectName === 'NaN' || objectName === 'Infinity') return;
      if (node.object.type === 'Identifier' && hackShadowed(objectName)) return;

      let objectOut;
      if (!objectName) {
        objectOut = objectHack(node.object);
        objectName = objectOut?.name?.slice?.(2);
      }
      if (!objectName) return;
      if (!objectHackersSet.has(objectName)) {
        const u = objectName.indexOf('_');
        if (u <= 0 || !objectHackersSet.has(objectName.slice(0, u))) return;
      }

      const name = '__' + objectName + '_' + node.property.name;
      if (objectHackAssigned.has(name)) return;
      const inherited = '__TypedArray_' + node.property.name;
      if (TYPED_ARRAY_TYPES.some(t => TYPE_NAMES[t] === objectName) && hasFuncWithName(inherited)) return {
        type: 'Identifier',
        name: inherited,
        _builtinMember: true,
        _builtinThis: objectName
      };
      // accessors with a setter stay real member accesses, so assignments reach the setter
      if (!hasFuncWithName(name) && hasFuncWithName(name + '$set')) return;
      if ((!hasFuncWithName(name) && !(name in builtinVars) && !hasFuncWithName(name + '$get')) && (hasFuncWithName(objectName) || objectName in builtinVars || hasFuncWithName('__' + objectName) || ('__' + objectName) in builtinVars)) return;

      return {
        type: 'Identifier',
        name,
        _builtinMember: true
      };
    })() ?? {
      ...node,
      object: objectHack(node.object),
      property: node.computed ? objectHack(node.property) : node.property
    };
  }

  const names = hackScopeStack && hackScopeNames(node);
  if (names) hackScopeStack.push(names);
  for (const x in node) {
    if (x[0] === '_') continue;
    const value = node[x];
    if (value != null && typeof value === 'object') {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const v = value[i], out = objectHack(v);
          if (out !== v) value[i] = out;
        }
      } else if (value.type) {
        const out = objectHack(value);
        if (out !== value) node[x] = out;
      }
    }
  }
  if (names) hackScopeStack.pop();

  return node;
};

const funcByIndex = idx => idx == null ? null : funcsByIndex[idx];
const funcByName = name => funcByIndex(funcIndex[name]);
// a closure is only callable from within its defining function
const globalFuncByName = (scope, name) => {
  const func = funcByName(name);
  // a function expression's own name is only bound inside it, unless a declaration binds it (or a class's methods)
  if (func?.ast?.type === 'FunctionExpression' && !func.ast._porfDefaultName && !func.ast._varInit && !func.ast._onlyConstr) {
    for (let cursor = scope; cursor; cursor = cursor.parentFunc) if (cursor === func) return func;
    return null;
  }
  // one declared in a function is only bound inside it
  if (!func?.closureAware && (!func || func.internal || !func.parentFunc || func.parentFunc.topLevel || func.parentFunc.ast._evalBody)) return func;
  for (let cursor = scope; cursor; cursor = cursor.parentFunc) if (cursor === func.parentFunc) return func;
  return null;
};
const hasAmbiguousFuncName = name => funcNameCollisions?.[name] === true;
const setFuncIndex = (name, index) => {
  if (funcIndex[name] != null && funcIndex[name] !== index) {
    funcNameCollisions[name] = true;
  }

  funcIndex[name] = index;
};
const bindNamedFunction = (scope, name, func) => {
  if (!scope || !name || !func) return;

  scope.namedFuncBindings ??= Object.create(null);
  scope.namedFuncBindings[name] = func;
};
const hasScopedNamedFunction = (scope, name) => {
  for (let cursor = scope; cursor && !cursor.topLevel; cursor = cursor.parentFunc) {
    if (cursor.namedFuncBindings?.[name]) return true;
  }
  return false;
};
const resolveNamedFunction = (scope, name) => {
  for (let cursor = scope; cursor; cursor = cursor.parentFunc) {
    const func = cursor.namedFuncBindings?.[name];
    if (func) return func;
  }

  if (!hasAmbiguousFuncName(name)) return globalFuncByName(scope, name);
  return null;
};

// a user top-level function of the same name replaces the builtin prototype method (eg from the Intl polyfill)
const builtinShadow = name => name.includes('_prototype_') && funcIndex[name] != null ? userFuncByName.get(name) : null;

const builtinFuncByName = name => {
  const normal = funcByName(name);
  if (!normal || normal.internal) return normal;

  return internalFuncByName.get(name);
};

// by name: the first user and first internal function
const addFunc = func => {
  funcs.push(func);
  const byName = func.internal ? internalFuncByName : userFuncByName;
  if (!byName.has(func.name)) byName.set(func.name, func);
};
let irFinalizers;
let irFinalizerCount = 0;
const onFinalize = fn => { (irFinalizers ??= []).push(fn); irFinalizerCount++; };

// run once everything else converged, eg comptime hasFunc flags which cannot be revisited
let irLateFinalizers = [];
const onLateFinalize = fn => { irLateFinalizers.push(fn); };

// [ name, type, ... ]
const flatLocals = locals => {
  const out = [];
  for (const name in locals) out.push(name, locals[name].type);
  return out;
};

const MAX_GENERATE_DEPTH = 32;
let generateDepth = 0, deferredFuncs = [];
const generateDeferred = () => {
  for (const func of deferredFuncs) func.generate?.();
  deferredFuncs = [];
};

const generateFunc = (scope, decl, forceNoExpr = false) => {
  doNotMarkFuncRef = false;

  if (!decl.id) decl.id = { type: 'Identifier', name: anonymousName(decl) };
  const name = decl.id.name;
  const topLevel = !!decl._topLevel || decl.type === 'Program';
  const directCallOnly =
    // top-level functions are globals, but a module's are renamed
    (!scope.topLevel || (name.includes('#m') && !globalThis.precompile)) &&
    decl.type === 'FunctionDeclaration' &&
    directCallOnlyFunctionNode(decl);
  if (decl.type.startsWith('Class')) {
    const cls = { ...decl, id: { name } };
    const out = generateClass(scope, cls);
    return [ cls._classFunc, out ];
  }

  const params = decl.params ?? [];
  const arrow = decl.type === 'ArrowFunctionExpression' || decl.type === 'Program';

  const func = {
    start: decl.start,
    locals: Object.create(null),
    name,
    index: currentFuncIndex++,
    arrow,
    topLevel,
    isModule: !!decl._module && decl._unit != null,
    constr: !directCallOnly && !arrow && !decl.generator && !decl.async && !decl._method && !decl._builtinShadow,
    method: !arrow && (decl._method || decl._builtinShadow || decl.generator || decl.async),
    async: decl.async,
    generator: decl.generator,
    subclass: decl._subclass, _onlyConstr: decl._onlyConstr, _noGlobalThis: decl._noGlobalThis, jsName: decl._jsName,
    strict: decl.strict ?? scope.strict,
    usesArguments: decl._usesArguments,
    ast: decl,
    unit: decl._unit ?? decl._hoistedUnit ?? scope.unit,
    parentFunc: scope.name ? scope : null,
    namedFuncBindings: decl._bindings ?? null,
    selfAware: !!decl._selfAware,
    directCallOnly,
    inEval: decl._evalBody ? '#completion' : null,
    closureCaptures: decl._captures && Object.keys(decl._captures).length > 0 ? decl._captures : null,
    closureOwnLocals: decl._capturedVars && Object.keys(decl._capturedVars).length > 0 ? decl._capturedVars : null,
    closureCapturesThis: decl._capturesThis ?? null,
    closurePassThrough: !!decl._closurePassThrough,
    closureAware: decl.type !== 'Program' && closureAwareFunc({
      internal: false,
      name,
      topLevel,
      noClosureEnv: decl._noClosureEnv,
      closureCaptures: decl._captures && Object.keys(decl._captures).length > 0 ? decl._captures : null,
      closureCapturesThis: decl._capturesThis ?? null,
      closurePassThrough: !!decl._closurePassThrough
    }),
    closureOwnThis: !!decl._capturedThis,
    knownThisSlots: !arrow && !decl.generator && !decl.async && !decl._method && !decl._builtinShadow ? getKnownThisSlots(decl) : null,

    // render's C signature return type (IR T.*), porffor TYPES inference type rides in
    // `returnType`, coroutine kind in `flags` (async/generator bodies are otherwise plain)
    retType: topLevel ? T.none : T.jsval,
    returnType: topLevel ? TYPES.undefined : undefined,

    generate() {
      if (func.body) return;
      // past this depth functions wait for generateDeferred instead of recursing
      if (generateDepth === MAX_GENERATE_DEPTH) return void deferredFuncs.push(func);
      generateDepth++;
      try { func.generateBody(); } finally { generateDepth--; }
    },

    generateBody() {
      initBuilder(func);
      for (const p of func.params) func.locals[p.name] = { type: p.type, metadata: { param: true } };

      let body = decl.body;
      if (decl.type === 'ArrowFunctionExpression' && decl.expression) {
        // expression body desugars to a return
        body = { type: 'ReturnStatement', argument: decl.body };
      }

      if (globalThis.precompile) {
        globalThis.funcBodies ??= {};
        globalThis.funcBodies[name] = body;
      }

      markVarHoists(func, body, !!decl._module || (decl.type === 'Program' && !globalThis.precompile));

      // pick numeric var storage before emitting refs
      if (!func.topLevel) {
        for (const [localName, variable] of Object.entries(decl._variables ?? {})) {
          if (func.hoists?.get(localName) !== HOIST_DECL) continue;
          if (variable.node?._storageType !== TYPES.number) continue;
          if (!variable.node._storageInitSeen || variable.node._storageHazardRef) continue;
          if (func.closureOwnLocals?.[localName] || func.closureCaptures?.[localName]) continue;
          allocVar(func, localName, false, variable.node._storageInt ? T.i32 : T.f64);
        }
      }

      // hoist function decls so earlier calls stay direct (module inits hoist their own)
      const moduleInits = decl.type === 'Program' && !decl._module && body.body.some(x => x._unit != null);
      // with module units only the program's own (unitless) declarations: the units hoist theirs in their inits
      if (body.type === 'BlockStatement') {
        let b = body.body, j = 0;
        if (b[0]?.directive) j++;
        for (let i = 0; i < b.length; i++) {
          if (b[i].type === 'FunctionDeclaration' && (!moduleInits || b[i]._unit == null)) b.splice(j++, 0, b.splice(i, 1)[0]);
        }
      }
      // module units' classes too, so earlier units can reach them
      if (body.type === 'BlockStatement') for (const x of body.body) if (x.type === 'ClassDeclaration' && x._refs && !x._classFunc) declareClass(func, x);

      if (hasClosureOwnEnv(func)) {
        const count = closureLayout(func).count;
        const parent = reuse(func, func.closureAware ? valOf(Local('#env', T.ptr), TYPES.__porffor_closureenv) : valUndefined());
        allocVar(func, '#closure_env_local');
        setLocalWithType(func, '#closure_env_local', false, makeClosureEnv(func, parent, count), false, TYPES.__porffor_closureenv);
      }

      // a named function expression sees its own name
      if (decl.type === 'FunctionExpression' && decl.id?.name && func.selfAware) {
        const selfName = decl._variable?.internalName ?? func.name;
        allocVar(func, selfName);
        setVarMetadata(func, selfName, false, { kind: 'function-name' });
        setLocalWithType(func, selfName, false, Local('#callee', T.jsval), false, TYPES.function);
        if (func.closureOwnLocals?.[selfName]?.node === decl) mirrorToClosureEnv(func, selfName);
      }

      // dynamic calls can deliver any receiver: prototype builtins coerce or type-guard #this by annotated type
      if (globalThis.precompile && func.overrideThisType != null && name.includes('_prototype_') && !name.startsWith('__Porffor_')) {
        const t = func.overrideThisType;
        const thisRef = () => Local('#this', T.jsval);
        const prettyName = name.slice(2).replace('_prototype_', '.prototype.');
        if (t === TYPES.string) {
          emitIf(func, Bin('!=', T.i32, JvType(thisRef()), Const(T.i32, TYPES.string)), () => {
            const nonNullish = () => internalThrow(func, 'TypeError', `${prettyName} expects 'this' to be non-nullish`);
            emitIf(func, Bin('==', T.i32, JvType(thisRef()), Const(T.i32, TYPES.undefined)), nonNullish);
            emitIf(func, Bin('==', T.i32, JvType(thisRef()), Const(T.i32, TYPES.object)),
              () => emitIf(func, Bin('==', T.i32, JvPtr(thisRef()), Const(T.u32, 0)), nonNullish));
            assign(func, thisRef(), builtinCall(func, '__ecma262_ToString', [ thisRef() ]));
            emitIf(func, Bin('==', T.i32, JvType(thisRef()), Const(T.i32, TYPES.bytestring)),
              () => assign(func, thisRef(), builtinCall(func, '__Porffor_bytestringToString', [ thisRef() ])));
          });
        } else if ([
          TYPES.number, TYPES.boolean, TYPES.promise, TYPES.symbol, TYPES.function,
          TYPES.set, TYPES.map, TYPES.weakref, TYPES.weakset, TYPES.weakmap,
          TYPES.arraybuffer, TYPES.sharedarraybuffer, TYPES.dataview
        ].includes(t)) {
          const guard = () => internalThrow(func, 'TypeError', `${prettyName} expects 'this' to be a ${TYPE_NAMES[t]}`);
          emitIf(func, Bin('!=', T.i32, JvType(thisRef()), Const(T.i32, t)),
            t === TYPES.number || t === TYPES.boolean
              ? () => {
                emitIf(func, Bin('!=', T.i32, JvType(thisRef()), Const(T.i32, primObjAlias[t])), guard);
                assign(func, thisRef(), Load('jsval', JvPtr(thisRef()), 0));
              }
              : t === TYPES.function
                ? () => emitIf(func, Bin('!=', T.i32, JvType(thisRef()), Const(T.i32, TYPES.proxy)), guard)
                : guard);
        }
      }

      if (hasClosureOwnEnv(func) && func.closureOwnThis && !func.subclass) mirrorToClosureEnv(func, '#this', { type: 'ThisExpression' });
      if (decl._thisBinding) writeBinding(func, decl._thisBinding, valUndefined());
      if (decl._newTargetBinding?._refs) writeBinding(func, decl._newTargetBinding, func.constr ? Local('#newtarget', T.jsval) : valUndefined());
      if (func.closureOwnLocals?.arguments) mirrorToClosureEnv(func, 'arguments');

      for (let i = 0; i < args.length; i++) {
        const { name: argName, def, destr, type, inferredType } = args[i];
        if (args[i].rest) allocVar(func, argName);
        if (type) {
          const typeAnno = extractTypeAnnotation(type);
          addVarMetadata(func, argName, false, typeAnno);
          if (typeAnno.types) for (const x of typeAnno.types) typeUsed(func, x);
        } else if (inferredType != null) {
          addVarMetadata(func, argName, false, { type: inferredType });
          typeUsed(func, inferredType);
        }

        if (args[i].rest) {
          setLocalWithType(func, argName, false, Local('#rest', T.jsval), false, TYPES.array);
        } else if (def) {
          const ref = Local(argName, func.locals[argName]?.type ?? T.jsval);
          if (nType(ref) === T.jsval) emitIf(func, Bin('==', T.i32, JvType(ref), Const(T.i32, TYPES.undefined)), () => {
            const known = getNodeType(func, def);
            const value = generate(func, def, argName);
            assign(func, ref, nType(value) === T.jsval ? value : known != null && known !== TYPES.number ? valOf(value, known) : valNumber(value));
          });
        }

        if (destr) generateVarDstr(func, 'var', destr, { type: 'Identifier', name: argName }, undefined, false);

        // mirror as each param settles, a later default may be a closure reading it
        if (hasClosureOwnEnv(func) && func.closureOwnLocals?.[argName]) mirrorToClosureEnv(func, argName);
      }

      if (func.coroInit) exprStmt(func, Yield(valUndefined()));

      if (decl._baseClassFieldInit) stmt(func, CLASS_FIELD_INIT_MARKER);

      if (moduleInits || (decl.type === 'Program' && !decl._module && !globalThis.precompile && body.body.length > INIT_SIZE)) generateModules(func, body.body);
      else genStmt(func, body);

      if (func.topLevel && !decl._module) {
        func.export = true;

        // drain the microtask queue at program end when promises exist
        if (('Promise' in funcIndex) || ('__Porffor_promise_create' in funcIndex) || ('__Promise_resolve' in funcIndex) || ('__Promise_reject' in funcIndex) || funcs.some(f => f.async && !f.generator)) {
          exprStmt(func, builtinCall(func, '__Porffor_promise_runJobs', []));
        }
      }

      // implicit return on fall-off, via generateReturn so constructor coercion and void handling apply
      const lastStmt = func.body[func.body.length - 1];
      if (!isIrNode(lastStmt) || nKind(lastStmt) !== K.Return) generateReturn(func, {});

      if (!globalThis.precompile) {
        if (!func.topLevel && !func._hasFinalizer && !func.thisDefault && !decl._baseClassFieldInit && !func.subclass && !decl._onlyConstr) {
          func.locals = flatLocals(func.locals);
          func.tmpPool = func.tmpBusy = func.tmpCount = func.blockStack = func.hoists = null;
        }
        func.generate = func.generateBody = null;
      }
    }
  };
  decl._porfforFunc = func;

  if (!decl._method && !decl._noFuncIndex) setFuncIndex(name, func.index);
  if (decl.type === 'FunctionDeclaration' && !decl._onlyConstr) bindNamedFunction(scope, name, func);
  if (func.topLevel && !decl._module) topLevelFunc = func;
  addFunc(func);
  funcsByIndex[func.index] = func;

  if (typedInput && decl.returnType) {
    // unwrap Promise<T> for async functions
    const { type, types, irType } = extractTypeAnnotation(decl.returnType, func.async && !func.generator);
    if (irType != null) {
      func.retType = irType;
      // a raw return type cannot carry the constructed object
      if (irType !== T.jsval) func.constr = false;
    }
    if (type != null) { typeUsed(func, type); func.returnType = type; }
    else if (types != null) { func.returnTypes = types; for (const x of types) typeUsed(func, x); }
  }

  const args = [];
  // .length counts params before the first default or rest
  let jsLength;
  for (let i = 0; i < params.length; i++) {
    let argName, def, destr, typeAnnotation;
    const x = params[i];
    switch (x.type) {
      case 'Identifier': {
        argName = x.name;
        // x?: T may be undefined
        typeAnnotation = x.optional ? null : x.typeAnnotation;
        if (globalThis.precompile && argName === '_argc') { func.usesArguments = true; continue; }
        if (globalThis.precompile && i === 0 && argName === 'this' && !arrow) {
          // a TS this-param types the receiver, it is not a real argument
          func.method = true;
          func.constr = false;
          func._noGlobalThis = true;
          if (typeAnnotation) func.overrideThisType = extractTypeAnnotation(x).type;
          continue;
        }
        break;
      }
      case 'AssignmentPattern': {
        jsLength ??= args.length;
        def = x.right;
        typeAnnotation = x.typeAnnotation ?? x.left.typeAnnotation;
        if (x.left.name) argName = x.left.name;
        else { argName = '#arg_dstr' + i; destr = x.left; }
        break;
      }
      case 'RestElement': {
        jsLength ??= args.length;
        argName = x.argument.name ?? ('#arg_dstr' + i);
        if (!x.argument.name) destr = x.argument;
        func.hasRestArgument = true;
        args.push({ name: argName, destr, rest: true, type: typedInput && (x.typeAnnotation ?? x.argument.typeAnnotation) });
        continue;
      }
      default:
        argName = '#arg_dstr' + i; destr = x; break;
    }
    args.push({ name: argName, def, destr, type: typedInput && typeAnnotation,
      inferredType: !def && !destr ? decl._directParamTypes?.[args.length] : null });
  }

  // sloppy duplicate params: the last is the visible binding, earlier ones become hidden
  // slots so they still receive their positional argument without redeclaring the C param
  for (let i = 0; i < args.length; i++) {
    if (args[i].name[0] === '#') continue;
    for (let j = i + 1; j < args.length; j++) {
      if (args[j].name === args[i].name) {
        args[i].name = '#dupe_arg' + i + '_' + args[i].name;
        break;
      }
    }
  }

  func.coroInit = func.generator && args.some(a => a.def || a.destr);

  func.params = [];
  if (func.selfAware) func.params.push({ name: '#callee', type: T.jsval });
  if (func.closureAware) func.params.push({ name: '#env', type: T.ptr });
  if (func.constr) func.params.push({ name: '#newtarget', type: T.jsval }, { name: '#this', type: T.jsval });
  if (func.method) func.params.push({ name: '#this', type: T.jsval });
  for (const a of args) func.params.push(a.rest ? { name: '#rest', type: T.jsval } : {
    name: a.name,
    type: a.type ? (extractTypeAnnotation(a.type).irType ?? T.jsval) : (a.inferredType === TYPES.number ? T.f64 : T.jsval)
  });
  if (func.usesArguments) func.params.push({ name: '#allargs', type: T.jsval });

  for (const p of func.params) func.locals[p.name] = { type: p.type, metadata: { param: true } };

  func.jsLength = jsLength ?? args.length;

  if (func.topLevel) func.generate();
  if (globalThis.precompile) func.generate();

  if (decl._doNotMarkFuncRef) doNotMarkFuncRef = true;
  const out = decl.type.endsWith('Expression') && !forceNoExpr ? materializeFunctionExpr(scope, func) : valUndefined();
  doNotMarkFuncRef = false;
  return [ func, out ];
};

const generateInit = (scope, body, unit, strict, bindings, params = []) => generateFunc(scope, {
  type: 'Program', id: { name: unit == null ? '#main_part' : `#mod_${unit}` }, _module: true, _script: unit == null && !Prefs.module, _unit: unit, strict, _bindings: bindings, params,
  _capturedVars: scope.ast._capturedVars, _capturedThis: scope.ast._capturedThis, _variables: scope.ast._variables,
  body: { type: 'BlockStatement', body }
})[0];

// each module's top level becomes init functions, short unitless code stays in #main
const generateModules = (scope, body) => {
  let unit = null, group = [];
  const flush = () => {
    if (unit == null && group.length <= INIT_SIZE) {
      for (const x of group) genStmt(scope, x);
      group = [];
      return;
    }

    let parts = [ group ];
    if (group.length > INIT_SIZE) {
      const funcs = group.filter(x => x.type === 'FunctionDeclaration'), rest = group.filter(x => x.type !== 'FunctionDeclaration');
      parts = [ funcs.concat(rest.splice(0, INIT_SIZE)) ];
      while (rest.length > 0) parts.push(rest.splice(0, INIT_SIZE));
    }

    const strict = scope.strict || group[0].directive === 'use strict';
    // later parts call functions the first declares
    const bindings = unit == null ? scope.namedFuncBindings ??= Object.create(null) : Object.create(null);
    for (const part of parts) stmt(scope, Call(generateInit(scope, part, unit, strict, bindings).index, [], T.none));
    group = [];
  };
  for (let i = 0; i < body.length; i++) {
    const x = body[i];
    if (!globalThis.precompile) body[i] = null;
    if (x._unit != unit) {
      flush();
      unit = x._unit;
    }
    group.push(x);
  }
  flush();
};

const identifierNames = (node, names) => {
  if (node == null || typeof node !== 'object') return names;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) identifierNames(node[i], names);
    return names;
  }
  if (node.type === 'Identifier') return names.add(node.name);
  for (const key in node) {
    if (key[0] !== '_' && key !== 'start' && key !== 'end') identifierNames(node[key], names);
  }
  return names;
};

const generateBlock = (scope, decl) => {
  inferBranchStart(scope);
  // strict block functions exist on entry: move one used earlier to just before that use (not the top, closures snapshot loop bindings)
  if (scope.strict && decl.body.some(x => x.type === 'FunctionDeclaration')) {
    const names = decl.body.map(x => identifierNames(x, new Set()));
    for (let j = 0; j < decl.body.length; j++) {
      const fn = decl.body[j];
      if (fn.type !== 'FunctionDeclaration') continue;
      const i = names.findIndex((x, k) => k < j && x.has(fn.id.name));
      if (i === -1) continue;
      decl.body.splice(i, 0, decl.body.splice(j, 1)[0]);
      names.splice(i, 0, names.splice(j, 1)[0]);
    }
  }
  for (let i = 0; i < decl.body.length; i++) {
    if (!isEmptyNode(decl.body[i])) genStmt(scope, decl.body[i]);
    if (scope.hoistedGenerates && decl.body[i + 1]?.type !== 'FunctionDeclaration') {
      for (const func of scope.hoistedGenerates.splice(0)) func.generate?.();
    }
  }
  inferBranchEnd(scope);
  return scope.inEval ? completion(scope) : valUndefined();
};

const staticDirectArgType = node => {
  if (!node) return null;
  if (typeof node._type === 'number') return node._type;
  if (node.type === 'Literal') {
    if (node.bigint != null) return TYPES.bigint;
    if (node.value === null) return TYPES.object;
    if (node.regex) return TYPES.regexp;
    if (typeof node.value === 'string') return byteStringable(node.value) ? TYPES.bytestring : TYPES.string;
    return TYPES[typeof node.value] ?? null;
  }
  if (node.type === 'Identifier') {
    if (node.name === 'undefined') return TYPES.undefined;
    if (node.name === 'NaN' || node.name === 'Infinity') return TYPES.number;
    if (node._resolvedVariable?.node?._directInferredType != null)
      return node._resolvedVariable.node._directInferredType;
    if (!node._noStorageInfer && node._resolvedVariable?.node?._storageType === TYPES.number) return TYPES.number;
    return null;
  }
  if (node.type === 'UnaryExpression') {
    if (node.operator === '!') return TYPES.boolean;
    if (node.operator === 'void') return TYPES.undefined;
    if (node.operator === 'typeof') return TYPES.bytestring;
    if (node.operator === 'delete') return TYPES.boolean;
    const t = staticDirectArgType(node.argument);
    if (node.operator === '+') return TYPES.number;
    return t === TYPES.bigint || t === TYPES.number ? t : null;
  }
  if (node.type === 'BinaryExpression') {
    if (['==', '===', '!=', '!==', '>', '>=', '<', '<=', 'instanceof', 'in'].includes(node.operator)) return TYPES.boolean;
    const l = staticDirectArgType(node.left), r = staticDirectArgType(node.right);
    if (l === TYPES.bigint || r === TYPES.bigint)
      return l === TYPES.bigint && r === TYPES.bigint ? TYPES.bigint : null;
    // mixing with a BigInt throws
    if (node.operator !== '+' && (!mayHaveBigInt || l === TYPES.number || r === TYPES.number)) return TYPES.number;
    return l === TYPES.number && r === TYPES.number ? TYPES.number : null;
  }
  if (node.type === 'UpdateExpression') {
    const t = staticDirectArgType(node.argument);
    return t === TYPES.bigint || t === TYPES.number ? t : null;
  }
  if (node.type === 'AssignmentExpression') {
    if (node.operator === '=') return staticDirectArgType(node.right);
    if (['||=', '&&=', '??='].includes(node.operator)) return null;
    const l = staticDirectArgType(node.left), r = staticDirectArgType(node.right);
    if (node.operator !== '+=') {
      if (l === TYPES.bigint || r === TYPES.bigint)
        return l === TYPES.bigint && r === TYPES.bigint ? TYPES.bigint : null;
      return !mayHaveBigInt || l === TYPES.number || r === TYPES.number ? TYPES.number : null;
    }
    return l === TYPES.number && r === TYPES.number ? TYPES.number : null;
  }
  if (node.type === 'SequenceExpression') return staticDirectArgType(node.expressions.at(-1));
  if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
    const l = staticDirectArgType(node.consequent ?? node.left);
    const r = staticDirectArgType(node.alternate ?? node.right);
    return l != null && l === r ? l : null;
  }
  if (node.type === 'ArrayExpression') return TYPES.array;
  if (node.type === 'ObjectExpression') return TYPES.object;
  return null;
};

const directArgType = (call, i) => call.arguments.slice(0, i + 1).some(x => x.type === 'SpreadElement') ? null :
  i < call.arguments.length ? staticDirectArgType(call.arguments[i]) : TYPES.undefined;

const inferDirectCallParamTypes = root => {
  const infos = new Map();
  for (const decl of root._directCallDecls ?? []) {
    if (directCallOnlyFunctionNode(decl)) infos.set(decl, decl._directCalls);
  }

  // propagate argument types through direct-only call chains
  let changed;
  do {
    changed = false;
    for (const [decl, calls] of infos) {
      for (let i = 0; i < (decl.params?.length ?? 0); i++) {
        const param = decl.params[i];
        if (param?.type !== 'Identifier' || param._directInferredType != null || param._funcOverwrite) continue;

        let inferred = null;
        let valid = calls.length > 0;
        for (const call of calls) {
          const type = directArgType(call, i);
          if (type == null || (inferred != null && inferred !== type)) { valid = false; break; }
          inferred = type;
        }
        if (valid && inferred != null) {
          param._directInferredType = inferred;
          changed = true;
        }
      }
    }
  } while (changed);

  // unless a write gives another type
  do {
    changed = false;
    for (const [decl, calls] of infos) {
      for (let i = 0; i < (decl.params?.length ?? 0); i++) {
        const { _directInferredType: type, _variable: variable } = decl.params[i];
        if (type == null || (variable.paramWrites.every(x => staticDirectArgType(x) === type) && calls.every(x => directArgType(x, i) === type))) continue;
        decl.params[i]._directInferredType = null;
        changed = true;
      }
    }
  } while (changed);

  for (const [decl] of infos) {
    // only number has a specialized user-function ABI
    const inferred = (decl.params ?? []).map(param =>
      param._directInferredType === TYPES.number ? TYPES.number : undefined);
    if (inferred.some(type => type != null)) decl._directParamTypes = inferred;
  }
};

let userFuncByName, internalFuncByName, rawHeadUnits, globals, funcs, funcsByIndex, funcIndex, funcNameCollisions, currentFuncIndex, depth, data, dataUnits, dataKeys, dataCache, modular, rawHead, linkLibs, builtinGlobalInits, includedBuiltinGlobalInits, usedTypes, globalInfer, builtinFuncs, builtinVars, builtinPrototypeFuncs, builtinStaticFuncs, builtinPrototypeGetters, builtinPrototypeObjectGetters, topLevelFunc;

export default (program, opts = {}) => {
  resetIrCaches();
  const entryName = opts.entryName ?? '#main';
  globals = Object.create(null);
  funcs = []; funcsByIndex = []; userFuncByName = new Map(); internalFuncByName = new Map();
  funcIndex = Object.create(null);
  funcNameCollisions = Object.create(null);
  depth = [];
  data = [];
  dataUnits = [];
  dataKeys = [];
  dataCache = new Map();
  modular = !!program._units;
  rawHead = [];
  rawHeadUnits = [];
  linkLibs = new Set();
  builtinGlobalInits = [];
  includedBuiltinGlobalInits = new Set();
  irFinalizers = [];
  irFinalizerCount = 0;
  irLateFinalizers = [];
  memberDemands = new Set();
  globalDemands = new Set();
  iteratorDemands = new Set();
  fullPrototypes.clear();
  topLevelFunc = null;
  onFinalize(() => resolveMemberDemands(topLevelFunc));
  currentFuncIndex = 0;
  icSites = Object.create(null);
  templateSites = Object.create(null);
  sharedFuncs = new Map();
  usedTypes = new Set([ TYPES.undefined, TYPES.number, TYPES.boolean, TYPES.function ]);
  globalInfer = Object.create(null);

  if (!builtinFuncs) {
    builtinFuncs = BuiltinFuncs();
    builtinVars = BuiltinVars({ builtinFuncs });

    builtinPrototypeFuncs = new Map();
    builtinStaticFuncs = new Map();
    builtinPrototypeGetters = new Map();
    builtinPrototypeObjectGetters = new Map();
    for (const x in builtinFuncs) {
      const ind = x.indexOf('_prototype_');
      if (x.startsWith('__') && ind !== -1) {
        let name = x.slice(ind + '_prototype_'.length);
        if (name.endsWith('$set')) continue;
        const getters = name.endsWith('$get');
        if (getters) name = name.slice(0, -'$get'.length);
        const map = getters ? builtinPrototypeGetters : builtinPrototypeFuncs;
        const entries = map.get(name);
        if (entries) entries.push(x);
        else map.set(name, [ x ]);
      } else if (x.startsWith('#get___') && x.endsWith('_prototype')) {
        builtinPrototypeObjectGetters.set(x.slice(7, -'_prototype'.length), x);
      } else if (/^__[A-Z][A-Za-z0-9]*_[A-Za-z$][A-Za-z0-9$]*$/.test(x) && !x.startsWith('__Porffor_') && !builtinFuncs[x].comptime) {
        const name = x.slice(x.indexOf('_', 2) + 1);
        const entries = builtinStaticFuncs.get(name);
        if (entries) entries.push(x);
        else builtinStaticFuncs.set(name, [ x ]);
      }
    }

    const getObjectName = x => x.startsWith('__') && x.slice(2, x.indexOf('_', 2));
    allObjectHackers = [ ...new Set(Object.keys(builtinFuncs).map(getObjectName).concat(Object.keys(builtinVars).map(getObjectName)).filter(x => x && (globalThis.precompile || x !== 'TypedArray'))) ];
    semantic.objectHack = objectHack;
  }

  // a user top-level decl shadowing a builtin name disables the object hack for it:
  // its member accesses are real property accesses
  {
    const userDecls = new Set();
    for (const x of program.body) {
      if (x.type === 'FunctionDeclaration' || x.type === 'ClassDeclaration') {
        if (x.id?.name) userDecls.add(x.id.name);
      } else if (x.type === 'VariableDeclaration') {
        for (const d of x.declarations) if (d.id?.type === 'Identifier') userDecls.add(d.id.name);
      }
    }
    objectHackers = userDecls.size > 0 ? allObjectHackers.filter(x => !userDecls.has(x)) : allObjectHackers;
    objectHackersSet = new Set(objectHackers);
    semantic.objectHackers = objectHackers;
    semantic.objectHackersSet = objectHackersSet;
  }
  if (program._usesTemporal) {
    const polyfill = parse(temporalPolyfillSource).body;
    for (const x of polyfill) { x._polyfill = true; if (program._units) x._unit = 'temporal'; }
    program.body = polyfill.concat(program.body);
  }
  if (program._usesIntl) {
    let polyfill = parse(intlPolyfillSource).body;
    if (program._usesIntl !== true) {
      // unregistered services and hooks are never referenced, so never compiled
      const { services, hooks } = program._usesIntl;
      polyfill = polyfill.filter(x => x.expression?.callee?.name !== 'I$defineService' || services.has(x.expression.arguments[2].value));
      const hookObject = polyfill.find(x => x.expression?.left?.name === '$IntlHooks$').expression.right;
      hookObject.properties = hookObject.properties.filter(x => hooks.has(x.key.name));
    }
    for (const x of polyfill) { x._polyfill = true; if (program._units) x._unit = 'intl'; }
    // its replacements of builtin prototype methods are methods: not constructors, no prototype
    for (const x of polyfill) if (x.type === 'FunctionDeclaration' && x.id.name.includes('_prototype_')) x._builtinShadow = true;
    program.body = polyfill.concat(program.body);
  }
  if (program._usesTemporal || program._usesIntl) {
    const tz = parse(tzSource).body;
    for (const x of tz) { x._polyfill = true; if (program._units) x._unit = 'tz'; }
    program.body = tz.concat(program.body);
  }

  // module declarations are not global object properties, polyfill ones are not enumerable
  preludeGlobals = new Map();
  moduleVars = new Set();
  for (const x of program.body) {
    if (x._unit == null && !x._polyfill) continue;
    const names = x.type === 'VariableDeclaration' ? x.declarations.flatMap(d => patternNames(d.id, [])) : x.id ? [ x.id.name ] : [];
    for (const name of names) preludeGlobals.set(name, !!x._polyfill);
    if (x._unit != null && x.type === 'VariableDeclaration') for (const name of names) moduleVars.add(name);
  }

  // todo/perf: make this lazy per func (again)
  // semantic relies on object hack happening before
  if (sawUsing()) program = desugarUsing(program);
  letAssignedClasses(program);
  specializeFunctionSources(program);
  specializeFfi(program);
  const builtinUses = builtinShadowsAndWrites(program);
  objectHackAssigned = builtinUses.assigned;
  objectHackShadowed = globalThis.precompile ? new Set() : builtinUses.shadowed;
  hackScopeStack = globalThis.precompile ? null : [];
  program = objectHack(program);
  hackScopeStack = null;
  if (Prefs.closures) program = semantic(program);
  if (sawUsing()) program.body = desugarTopLevelUsing(program.body);
  // module classes are declared before their unit runs, their hidden bindings with them
  for (const x of program.body) if (x._unit != null && x._home && x.type === 'ClassDeclaration') {
    moduleVars.add(x._home.name);
    for (const { map, fn } of Object.values(x._privates)) {
      moduleVars.add(map.name);
      if (fn) moduleVars.add(fn.name);
    }
  }
  mayHaveBigInt = globalThis.precompile || usesBigInt(program);
  if (mayHaveBigInt) usedTypes.add(TYPES.bigint);
  settleStorage(mayHaveBigInt);
  definedKeys = collectDefinedKeys(program);
  globalObjectUsed = usesGlobalObject(program, !Prefs.module);
  dynamicScope = false, suspendAt = [];
  scanDynamicScope(program);
  if (Prefs.p) {
    // skip statements the linker appends
    const last = getLastNode(program.body.filter(x => !x._linkerAppended));
    const lastIndex = program.body.indexOf(last);
    if (lastIndex !== -1 && last.type === 'ExpressionStatement') {
      program.body.splice(lastIndex, 1,
        {
          type: 'VariableDeclaration', kind: 'const',
          declarations: [ { type: 'VariableDeclarator', id: identNode('#repl_result'), init: last.expression } ]
        },
        {
          type: 'ExpressionStatement',
          expression: { type: 'CallExpression', callee: identNode('__Porffor_promise_runJobs'), arguments: [] }
        },
        {
          ...last,
          // the repl pipes output back to its terminal, so colors are always on
          expression: { type: 'CallExpression', callee: identNode(Prefs.repl ? '__Porffor_print' : '__console_log'), arguments: [ identNode('#repl_result'), ...(Prefs.repl ? [ { type: 'Literal', value: true } ] : []) ] }
        }
      );
    }
  }
  inferDirectCallParamTypes(program);
  scriptVariables = program._variables;

  generateFunc({}, {
    type: 'Program',
    id: { name: entryName },
    _topLevel: true,
    // linked modules' statements can come before the script's own directives
    strict: Prefs.module || program.body.some(x => x._unit == null && x.directive === 'use strict'),
    _captures: program._captures,
    _capturedVars: program._capturedVars,
    _capturesThis: program._capturesThis,
    _capturedThis: program._capturedThis,
    _variables: program._variables,
    _variableIds: program._variableIds,
    _usesArguments: program._usesArguments,
    body: {
      type: 'BlockStatement',
      body: program.body
    }
  });
  if (!globalThis.precompile) {
    program.body = null;
    program._variableIds = null;
  }

  if (!globalThis.precompile && funcs.some(f => f.async && !f.generator)) {
    includeBuiltin(topLevelFunc, '__Porffor_promise_resolve');
    includeBuiltin(topLevelFunc, '__ecma262_RejectPromise');
  }

  for (const f of funcs.slice()) if (f.referenced || f.export) f.generate?.();
  generateDeferred();

  for (let pass = 0; pass < 64; pass++) {
    const beforeFinalizers = irFinalizerCount;
    const beforeFuncs = funcs.length;
    const beforeTypes = usedTypes.size;

    let w = 0;
    for (let i = 0; i < irFinalizers.length; i++) {
      const fn = irFinalizers[i];
      if (!fn()) irFinalizers[w++] = fn;
    }
    irFinalizers.length = w;
    for (const f of funcs.slice()) if (f.referenced || f.export) f.generate?.();
    generateDeferred();

    if (irFinalizerCount === beforeFinalizers && funcs.length === beforeFuncs && usedTypes.size === beforeTypes) {
      if (irLateFinalizers.length === 0) break;
      const late = irLateFinalizers;
      irLateFinalizers = [];
      for (const f of late) f();
    }
    if (pass === 63) throw new Error('IR finalizers did not converge');
  }
  irFinalizers.length = 0;

  // a unit's last ic chunk only needs its sites
  for (const unit in icSites) data[icSites[unit].chunk].length = ((icSites[unit].site - 1) % 256 + 1) * IC_SLOT;

  if (builtinGlobalInits.length !== 0) topLevelFunc.body.unshift(...builtinGlobalInits);

  // render input: funcs indexed by func.index, ungenerated ones null (tree-shaken to a trapping stub), globals as {name, type}
  const renderFuncs = [];
  if (globalThis.precompile) {
    for (const f of funcs) renderFuncs[f.index] = f.body ? f : null;
  } else {
    // only what render reads, the rest pins the ast
    for (const f of funcs) {
      if (!f.body) { renderFuncs[f.index] = null; continue; }
      renderFuncs[f.index] = {
        name: f.name,
        index: f.index,
        unit: f.unit,
        params: f.params,
        locals: Array.isArray(f.locals) ? f.locals : flatLocals(f.locals),
        body: f.body,
        retType: f.retType,
        returnType: f.returnType,
        async: f.async,
        generator: f.generator,
        hasAwait: f.hasAwait,
        constr: f.constr,
        _onlyConstr: f._onlyConstr,
        strict: f.strict,
        internal: f.internal,
        indirect: f.indirect,
        isModule: f.isModule,
        jsLength: f.jsLength,
        jsName: f.jsName,
        start: f.start,
        coroInit: f.coroInit,
        hasTry: f.hasTry
      };
    }
  }

  const renderGlobals = [];
  for (const name in globals) {
    renderGlobals.push({ name, type: globals[name].type ?? T.jsval });
  }

  const out = {
    funcs: renderFuncs,
    data,
    dataUnits,
    dataKeys,
    units: program._units ?? null,
    linkLibs: [ ...linkLibs ],
    globals: renderGlobals,
    entry: entryName,
    prefs: rawHead.length ? { ...Prefs, rawHead: [ Prefs.rawHead, ...rawHead ].filter(Boolean).join('\n'), rawHeadBlocks: [ ...(Prefs.rawHead ? [ Prefs.rawHead ] : []), ...rawHead ], rawHeadUnits: [ ...(Prefs.rawHead ? [ null ] : []), ...rawHeadUnits ] } : Prefs,
    usedTypes,
    bigints: mayHaveBigInt
  };

  // let the ast and codegen tables be collected before render
  resetIrCaches();
  globals = funcs = funcsByIndex = userFuncByName = internalFuncByName = funcIndex = funcNameCollisions = depth = null;
  data = dataUnits = dataKeys = dataCache = null;
  rawHead = linkLibs = builtinGlobalInits = includedBuiltinGlobalInits = usedTypes = globalInfer = topLevelFunc = null;
  sharedFuncs = suspendAt = memberDemands = globalDemands = iteratorDemands = icSites = templateSites = scriptVariables = null;
  irFinalizers = irLateFinalizers = null;
  objectHackAssigned = objectHackShadowed = definedKeys = preludeGlobals = moduleVars = null;
  pendingLabels.length = 0;

  return out;
};
