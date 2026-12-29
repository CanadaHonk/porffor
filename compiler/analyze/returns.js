// return annotations of builtins (../library/results.js) as values of the analysis
import * as V from './value.js';
import { known } from './index.js';
import { ERRORS } from './realm.js';
import { list, arr } from './effects.js';
import { libraryName } from '../library/names.js';
import { TYPES } from '../types.js';
import { AV, BOT, U, N, S, I, D, NAN, NZ, O, BIG, SYM, ANY, OBJECT, UNDEF, NULL, STRING, NUMBER, BOOLEAN, join, objOf, constAV, int } from './value.js';

const HOSTS = [ 'Date', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Promise', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
  'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array' ];
export const isHost = name => HOSTS.includes(name);
const TYPE = new Map([ [ TYPES.undefined, () => UNDEF ], [ TYPES.boolean, () => BOOLEAN ], [ TYPES.number, () => NUMBER ], [ TYPES.string, () => STRING ], [ TYPES.bytestring, () => STRING ],
  [ TYPES.bigint, () => V.BIGINT ], [ TYPES.symbol, () => V.SYMBOL ], ...HOSTS.map(x => [ TYPES[x.toLowerCase()], a => objOf(a.host(x)) ]) ]);

const FLAG = [ [ U, x => x[0] === 'type' && x[1] === TYPES.undefined ], [ N, x => x[0] === 'null' ], [ V.BOOL, x => x[0] === 'type' && x[1] === TYPES.boolean ], [ I | D | NAN | NZ, x => x[0] === 'number' ],
  [ BIG, x => x[0] === 'type' && x[1] === TYPES.bigint ], [ SYM, x => x[0] === 'type' && x[1] === TYPES.symbol ] ];
const SIMPLE = new Set([ TYPES.undefined, TYPES.boolean, TYPES.number, TYPES.string, TYPES.bytestring, TYPES.bigint, TYPES.symbol ]);
const extend = (v, is) => {
  let yes = false, no = false;
  const saw = x => { if (x !== false) yes = true; if (x !== true) no = true; };
  for (const [ f, test ] of FLAG) if (v.f & f) saw(is.some(test) || (is.some(x => x[0] === 'int' || x[0] === 'nan' || x[0] === 'value') ? null : false));
  if (v.f & S) { const both = [ TYPES.string, TYPES.bytestring ].filter(t => is.some(x => x[0] === 'type' && x[1] === t)).length; saw(both === 2 || (both || is.some(x => x[0] === 'value') ? null : false)); }
  const objects = is.some(x => x[0] === 'object'), some = is.some(x => x[0] !== 'null' && x[0] !== 'number' && x[0] !== 'int' && x[0] !== 'nan' && x[0] !== 'value' && !(x[0] === 'type' && SIMPLE.has(x[1])));
  if (v.f & ~(V.PRIMITIVE.f)) saw(objects || (some ? null : false));
  for (const o of v.o) saw(objects || is.some(x => x[0] === 'array' ? o.kind === 'array' : x[0] === 'typeof' ? o.kind === 'native' && o.native === x[1] :
    x[0] === 'type' && (x[1] === TYPES.regexp ? o.kind === 'regexp' : o.kind === 'host' && x[1] === TYPES[o.type?.toLowerCase()])) || (some ? null : false));
  return [ yes, no ];
};

// i: where it is called
const one = (a, i, [ kind, x, y, yes, no ], thisv, args, depth) => {
  switch (kind) {
    case 'type': return TYPE.get(x)?.(a) ?? OBJECT;
    case 'null': return NULL;
    case 'number': return NUMBER;
    case 'int': return int(+x, +y);
    case 'nan': return new AV(NAN);
    case 'value': return typeof x === 'boolean' ? x ? V.TRUE : V.FALSE : constAV(x);
    case 'this': return !(thisv.f & ~O) && (thisv.o.length || thisv.f) ? thisv : join(OBJECT, V.withFlags(thisv, BIG | SYM, []));
    case 'element': return thisv.f & (O | S) || !thisv.o.length ? ANY : thisv.o.reduce((r, o) => join(r, o.kind !== 'host' ? known(o) && o.kind === 'array' ? a.read(o.elem) : ANY : V.ELEMENTS[o.type]?.av ?? (/^Big.*Array$/.test(o.type) ? V.BIGINT : ANY)), BOT);
    case 'arg': return args[+x] ?? UNDEF;
    case 'array': return x === null ? arr(a, i, depth) : list(a, i, gives(a, i, x, thisv, args, depth + 1), 'made' + (depth || ''));
    case 'tuple': {
      let r = BOT;
      for (const z of x) r = join(r, gives(a, i, z, thisv, args, depth + 1));
      return list(a, i, r, 'made' + (depth || ''));
    }
    case 'if': {
      const v = x === 'this' ? thisv : args[+x] ?? UNDEF;
      let [ is, not ] = extend(v, y);
      if (is && !not && v.o.some(o => { if (o.type !== 'Promise') return false; const k = a.lookup(o, 'constructor'); return !V.isStatic(k) || k.o[0]?.native !== 'Promise'; })) not = true;
      return join(is || !not ? gives(a, i, yes, thisv, args, depth) : BOT, not || !is ? gives(a, i, no, thisv, args, depth) : BOT);
    }
  }
  return OBJECT;
};
export const gives = (a, i, list, thisv, args, depth = 0) => {
  if (list === null) return ANY;
  let r = BOT;
  for (const x of list) r = join(r, one(a, i, x, thisv, args, depth));
  return r;
};

const plainer = list => list?.map(x => x[0] === 'array' ? [ 'object' ] : x[0] === 'if' ? [ 'if', x[1], x[2], plainer(x[3]), plainer(x[4]) ] : x) ?? null;
const results = new Map();
const typed = /^((Big)?(Int|Uint)\d+(Clamped)?|Float\d+)Array\./;
// undefined when not known
export const resultOf = (a, name) => {
  if (results.has(name)) return results.get(name);
  const own = libraryName(name);
  let r = name.includes('.') ? a.realm.resultOf(own) : a.realm.resultOf(name);
  if (r === undefined && ERRORS.includes(name.slice(0, name.indexOf('.')))) r = a.realm.resultOf('__Error' + own.slice(own.indexOf('Error') + 5));
  if (r === undefined && typed.test(name)) r = a.realm.resultOf('__TypedArray' + own.slice(own.indexOf('Array') + 5));
  if (r && name.startsWith('String.prototype.')) { const b = a.realm.resultOf('__Byte' + own.slice(2)); if (b !== undefined) r = b && [ ...r, ...b ]; }
  if (r && /^(RegExp\.prototype\.exec|String\.prototype\.match)$/.test(name)) r = plainer(r);
  results.set(name, r);
  return r;
};
