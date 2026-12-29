// return annotations as a list of what they can be, null when that is anything:
//   [ 'type', id ]        something of that type
//   [ 'null' ] [ 'object' ]
//   [ 'number' ]          any number, -0 and NaN too
//   [ 'int', lo, hi ]     an integer (never -0): i8 u8 i16 u16 i32 u31 u32, i64 for ones only a number holds exactly
//   [ 'value', x ]        true, false or that text
//   [ 'this' ]            what it was called on, as an object when that is a primitive
//   [ 'element' ]         one of the elements of that, this[number]
//   [ 'arg', n ]          an argument, by a type parameter: <T>(x: T): T
//   [ 'array', list ]     a new array, with what is in it
//   [ 'tuple', lists ]    a new array of so many
// [ 'nan' ]             NaN
// [ 'if', of, is, yes, no ]  this extends any[] ? any[] : object, of is 'this' or the number of an argument
// [ 'typeof', name ]    in is only: a builtin itself
import { TYPES } from '../types.js';

export const INTS = { __proto__: null, i8: [ -128, 127 ], u8: [ 0, 255 ], i16: [ -32768, 32767 ], u16: [ 0, 65535 ], i32: [ -2147483648, 2147483647 ], u31: [ 0, 2147483647 ], u32: [ 0, 4294967295 ], i64: [ -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER ] };
const KEYWORDS = { __proto__: null, TSUndefinedKeyword: 'undefined', TSVoidKeyword: 'undefined', TSBooleanKeyword: 'boolean', TSBigIntKeyword: 'bigint', TSSymbolKeyword: 'symbol' };

const bare = a => {
  while (a.type === 'TSTypeAnnotation' || a.type === 'TSParenthesizedType' || a.type === 'TSOptionalType' || a.type === 'TSTypeOperator' && a.operator === 'readonly') a = a.typeAnnotation;
  return a;
};
const isRef = (a, name) => a?.type === 'TSTypeReference' && a.typeName?.name === name;

// params: the function's own, generics: names of its type parameters
export const resultOf = (annotation, params = [], generics = []) => {
  const fail = a => { throw new Error(`return type not understood: ${a.type} ${a.typeName?.name ?? ''}`); };
  const read = x => {
    const a = bare(x);
    if (a.type in KEYWORDS) return [ [ 'type', TYPES[KEYWORDS[a.type]] ] ];
    switch (a.type) {
      case 'TSAnyKeyword': case 'TSUnknownKeyword': return null;
      case 'TSNeverKeyword': return [];
      case 'TSNullKeyword': return [ [ 'null' ] ];
      case 'TSNumberKeyword': return [ [ 'number' ] ];
      case 'TSStringKeyword': return [ [ 'type', TYPES.string ] ];
      case 'TSObjectKeyword': return [ [ 'object' ] ];
      case 'TSThisType': return [ [ 'this' ] ];
      case 'TSTypePredicate': return [ [ 'type', a.asserts ? TYPES.undefined : TYPES.boolean ] ];
      case 'TSFunctionType': case 'TSConstructorType': return [ [ 'type', TYPES.function ] ];
      case 'TSArrayType': return [ [ 'array', read(a.elementType) ] ];
      case 'TSTupleType': return [ [ 'tuple', a.elementTypes.map(y => y.type === 'TSRestType' ? fail(y) : read(y.type === 'TSNamedTupleMember' ? y.elementType : y)) ] ];
      case 'TSIndexedAccessType': return a.objectType.type === 'TSThisType' && a.indexType.type === 'TSNumberKeyword' ? [ [ 'element' ] ] : fail(a);
      case 'TSLiteralType': {
        const v = a.literal;
        if (v.type === 'UnaryExpression' && v.operator === '-') return [ [ 'int', -v.argument.value, -v.argument.value ] ];
        return typeof v.value === 'number' && Number.isInteger(v.value) ? [ [ 'int', v.value, v.value ] ] : typeof v.value === 'boolean' || typeof v.value === 'string' ? [ [ 'value', v.value ] ] : fail(a);
      }
      case 'TSTypeQuery': return [ [ 'typeof', a.exprName.name ] ];
      case 'TSConditionalType': {
        const of = bare(a.checkType), k = params.findIndex(p => isRef(p && bare(p), of.typeName?.name));
        if (of.type !== 'TSThisType' && (k === -1 || !generics.includes(of.typeName.name))) fail(of);
        return [ [ 'if', of.type === 'TSThisType' ? 'this' : k, read(a.extendsType) ?? fail(a.extendsType), read(a.trueType), read(a.falseType) ] ];
      }
      case 'TSUnionType': {
        const out = [];
        for (const y of a.types) {
          const l = read(y);
          if (l === null) return null;
          for (const z of l) if (!out.some(w => JSON.stringify(w) === JSON.stringify(z))) out.push(z);
        }
        return out;
      }
      case 'TSTypeReference': {
        const name = a.typeName?.name;
        if (generics.includes(name)) {
          const at = params.findIndex(p => isRef(p && bare(p), name));
          return at === -1 ? fail(a) : [ [ 'arg', at ] ];
        }
        if (Object.hasOwn(INTS, name)) return [ [ 'int', ...INTS[name] ] ];
        if (name === 'f64') return [ [ 'number' ] ];
        if (name === 'NaN') return [ [ 'nan' ] ];
        if (name === 'Array') return [ [ 'array', a.typeParameters ? read(a.typeParameters.params[0]) : null ] ];
        const id = TYPES[name?.toLowerCase()];
        return id != null ? [ [ 'type', id ] ] : fail(a);
      }
    }
    return fail(a);
  };
  const list = read(annotation);
  if (argsOf(list).size > 1) throw new Error('return type of more than one argument');
  return list;
};
export const argsOf = (list, out = new Set()) => {
  for (const x of list ?? []) {
    if (x[0] === 'arg') out.add(x[1]);
    if (x[0] === 'if') { if (x[1] !== 'this') out.add(x[1]); argsOf(x[3], out); argsOf(x[4], out); }
  }
  return out;
};

// 'i32' or 'u32' for integers that fit, else 'f64'
export const rawOf = list => !list?.length || list.some(x => x[0] !== 'int' && x[0] !== 'number' && x[0] !== 'nan') ? null :
  list.some(x => x[0] !== 'int') ? 'f64' : list.every(x => x[1] >= INTS.i32[0] && x[2] <= INTS.i32[1]) ? 'i32' : list.every(x => x[1] >= 0 && x[2] <= INTS.u32[1]) ? 'u32' : 'f64';

export const typesOf = list => {
  const out = new Set();
  let all = list !== null;
  for (const [ kind, x, , yes, no ] of list ?? []) switch (kind) {
    case 'if': for (const y of [ typesOf(yes), typesOf(no) ]) { all &&= y.all; for (const z of y.types) out.add(z); } break;
    case 'type': out.add(x); break;
    case 'null': out.add(TYPES.object); break;
    case 'number': case 'int': case 'nan': out.add(TYPES.number); break;
    case 'value': if (typeof x === 'boolean') out.add(TYPES.boolean); else out.add(TYPES.bytestring); break;
    case 'array': case 'tuple': out.add(TYPES.array); break;
    case 'object': out.add(TYPES.object); all = false; break;
    default: all = false;
  }
  return { types: [ ...out ], all };
};
