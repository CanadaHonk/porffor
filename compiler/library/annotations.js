// annotations in runtime sources say how a value is kept, i32 and such wrap like C's integers
import { TYPES } from '../types.js';

const INTS = { __proto__: null, i8: 'i32', u8: 'i32', i16: 'i32', u16: 'i32', u31: 'i32', i32: 'i32', u32: 'u32', i64: 'i64', u64: 'u64' };
const of = (ir, type = null) => ({ ir, type });
const KINDS = new Map([ 'i32', 'u32', 'i64', 'u64', 'f64' ].map(x => [ x, of(x, TYPES.number) ]));
export const I32 = KINDS.get('i32'), F64 = KINDS.get('f64');
export const kind = ir => KINDS.get(ir);
const values = new Map();
export const valueOf = type => { let t = values.get(type); if (!t) values.set(type, t = of('jsval', +type)); return t; };

export const single = t => t?.ir === 'jsval' && t.type != null && t.type !== TYPES.undefined && t.type !== TYPES.number && t.type !== TYPES.bigint ? t.type : null;

// not declared as it, so methods still have to be looked up
const found = new Map();
export const narrowed = type => { let t = found.get(type); if (!t) found.set(type, t = { ir: 'jsval', type: +type, narrowed: true }); return t; };
export const TEXT = { __proto__: null, ir: 'jsval', type: null, text: true };
// null for what can be anything
export const declared = a => {
  while (a && (a.type === 'TSTypeAnnotation' || a.type === 'TSParenthesizedType')) a = a.typeAnnotation;
  if (!a) return null;
  if (a.type === 'TSUnionType' && a.types.every(x => [ TYPES.string, TYPES.bytestring ].includes(declared(x)?.type))) return TEXT;
  if (a.type === 'TSArrayType') return valueOf(TYPES.array);
  if (a.type === 'TSFunctionType' || a.type === 'TSConstructorType') return valueOf(TYPES.function);
  const name = a.type === 'TSTypeReference' ? a.typeName.name : a.type.endsWith('Keyword') ? a.type.slice(2, -7).toLowerCase() : null;
  if (name === null || name === 'any' || name === 'unknown') return null;
  if (name in INTS) return KINDS.get(INTS[name]);
  if (name === 'f64') return F64;
  const type = TYPES[name === 'void' ? 'undefined' : name.toLowerCase()];
  return type == null ? null : valueOf(type);
};

export const isInt = t => t != null && t.ir !== 'jsval' && t.ir !== 'f64';
const LIMITS = { __proto__: null, i32: [ -(2 ** 31), 2 ** 32 - 1 ], u32: [ -(2 ** 31), 2 ** 32 - 1 ], i64: [ -Infinity, Infinity ], u64: [ -Infinity, Infinity ] };
// null when that is JS's. lit: a constant whole number
export const common = (l, r) => {
  if (!isInt(l.t) && !isInt(r.t) || !isInt(l.t) && l.lit === undefined || !isInt(r.t) && r.lit === undefined) return null;
  const has = ir => l.t?.ir === ir || r.t?.ir === ir;
  const ir = has('i64') ? 'i64' : has('u64') ? 'u64' : has('u32') ? 'u32' : 'i32';
  return [ l, r ].every(x => isInt(x.t) || x.lit >= LIMITS[ir][0] && x.lit <= LIMITS[ir][1]) ? ir : null;
};
export const COMPARES = new Set([ '==', '!=', '===', '!==', '<', '>', '<=', '>=' ]);
const WRAPS = new Set([ '+', '-', '*', '&', '|', '^', '<<', '>>', '>>>' ]);
export const onInts = op => COMPARES.has(op) || WRAPS.has(op);

const plain = x => /^-?[\w.]+$/.test(x) ? x : `(${x})`;
export const arith = (op, ir, l, r) => {
  l = plain(l); r = plain(r);
  if (COMPARES.has(op)) return `(${l} ${op.slice(0, 2 - (op.length === 1))} ${r})`;
  const wide = ir === 'i64' || ir === 'u64', U = wide ? 'u64' : 'u32', bits = wide ? 63 : 31, by = /^\d+u?$/.test(r) ? String(parseInt(r) & bits) : `(${r} & ${bits})`;
  if (op === '&' || op === '|' || op === '^') return `(${l} ${op} ${r})`;
  if (op === '>>>') return `(${ir})((${U})${l} >> ${by})`;
  if (op === '>>') return `(${l} >> ${by})`;
  if (op === '<<') return `(${ir})((${U})${l} << ${by})`;
  // signed overflow is undefined
  return `(${ir})((${U})${l} ${op} (${U})${r})`;
};

// inline C variables: as annotated, a double when only numbers are written, a value otherwise
const isNumber = (x, seen) => {
  switch (x?.type) {
    case 'Literal': return typeof x.value === 'number';
    case 'Identifier': return x.name === 'NaN' || x.name === 'Infinity' || !!x._b && doubles(x._b, seen);
    case 'UnaryExpression': return [ '-', '+', '~' ].includes(x.operator);
    case 'UpdateExpression': return true;
    case 'BinaryExpression': return x.operator === '+' ? isNumber(x.left, seen) && isNumber(x.right, seen) : /^([-*/%&|^]|\*\*|<<|>>>?)$/.test(x.operator);
    case 'AssignmentExpression': return x.operator === '=' ? isNumber(x.right, seen) : isNumber({ type: 'BinaryExpression', operator: x.operator.slice(0, -1), left: x.left, right: x.right }, seen);
    case 'SequenceExpression': return isNumber(x.expressions.at(-1), seen);
  }
  return false;
};
const writesOf = fn => {
  if (fn._writes) return fn._writes;
  const out = fn._writes = new Map(), add = (b, v, top = false) => { if (b) { const l = out.get(b); if (l) l.push(v); else out.set(b, Object.assign([ v ], { top })); } };
  const top = new Set(fn.node.body?.body ?? []);
  const visit = x => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) { for (const y of x) visit(y); return; }
    if (x.type === 'VariableDeclaration') for (const d of x.declarations) if (d.id.type === 'Identifier' && d.init) add(d.id._b, d.init, top.has(x));
    if (x.type === 'AssignmentExpression' && x.left.type === 'Identifier') add(x.left._b, x);
    if (x.type === 'UpdateExpression' && x.argument.type === 'Identifier') add(x.argument._b, x);
    if (x.type === 'ForOfStatement' || x.type === 'ForInStatement') for (const id of x.left.declarations?.map(d => d.id) ?? [ x.left ]) if (id.type === 'Identifier') add(id._b, null);
    if (x.type === 'ArrayPattern' || x.type === 'ObjectPattern' || x.type === 'AssignmentPattern' || x.type === 'RestElement') {
      const ids = p => { if (!p) return; if (p.type === 'Identifier') add(p._b, null); else for (const y of p.elements ?? p.properties ?? [ p.left ?? p.argument ?? p.value ]) ids(y?.type === 'Property' ? y.value : y); };
      ids(x);
    }
    for (const k in x) if (k[0] !== '_') visit(x[k]);
  };
  visit(fn.node.body);
  return out;
};
export const doubles = (b, seen = new Set()) => {
  if (b.captured || b.scope.func.program || ![ 'let', 'var', 'const' ].includes(b.kind) || b.type) return false;
  if (seen.has(b)) return true;
  seen.add(b);
  const l = writesOf(b.scope.func).get(b);
  return !!l && l.top && l.every(x => isNumber(x, seen));
};
