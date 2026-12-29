// the objects of the language: their properties and constants
// a property: { key, symbol, flags, function | object | value | wellKnown | made, get, set }
import { ERROR_NAMES } from '../types.js';
import '../prefs.js';

const CONFIGURABLE = 2, ENUMERABLE = 4, WRITABLE = 8;
const METHOD = CONFIGURABLE | WRITABLE, ALL = METHOD | ENUMERABLE;
const BYTES = { __proto__: null, Uint8Array: 1, Int8Array: 1, Uint8ClampedArray: 1, Uint16Array: 2, Int16Array: 2, Uint32Array: 4, Int32Array: 4, Float16Array: 2, Float32Array: 4, Float64Array: 8, BigInt64Array: 8, BigUint64Array: 8 };
export const TYPED_ARRAY_NAMES = Object.keys(BYTES);
const SYMBOLS = [ 'asyncIterator', 'hasInstance', 'isConcatSpreadable', 'iterator', 'match', 'matchAll', 'replace', 'search', 'species', 'split', 'toPrimitive', 'toStringTag', 'unscopables', 'dispose', 'asyncDispose', 'metadata' ];
const TAGS = { __proto__: null, Math: 'Math', JSON: 'JSON', Atomics: 'Atomics', Reflect: 'Reflect' };
for (const x of [ 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Promise', 'Symbol', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'BigInt', 'DisposableStack', 'AsyncDisposableStack', 'FinalizationRegistry' ]) TAGS[`__${x}_prototype`] = x;
const ITERATORS = {
  __proto__: null,
  __Porffor_Generator_prototype: [ '__Iterator_prototype', 'Generator' ],
  __Porffor_AsyncGenerator_prototype: [ '__Porffor_AsyncIterator_prototype', 'AsyncGenerator' ],
  __Porffor_IteratorHelper_prototype: [ '__Iterator_prototype', 'Iterator Helper' ],
  __Porffor_WrapForValidIterator_prototype: [ '__Iterator_prototype', null ],
  __Porffor_ArrayIterator_prototype: [ '__Iterator_prototype', 'Array Iterator' ],
  __Porffor_MapIterator_prototype: [ '__Iterator_prototype', 'Map Iterator' ],
  __Porffor_SetIterator_prototype: [ '__Iterator_prototype', 'Set Iterator' ],
  __Porffor_StringIterator_prototype: [ '__Iterator_prototype', 'String Iterator' ],
  __Porffor_RegExpStringIterator_prototype: [ '__Iterator_prototype', 'RegExp String Iterator' ]
};
const GENERATOR_FUNCTIONS = {
  __proto__: null,
  __Porffor_GeneratorFunction_prototype: [ '__Porffor_Generator_prototype', 'GeneratorFunction' ],
  __Porffor_AsyncGeneratorFunction_prototype: [ '__Porffor_AsyncGenerator_prototype', 'AsyncGeneratorFunction' ]
};
const CONSTRUCTORS = [ 'Array', 'ArrayBuffer', 'Atomics', 'Date', 'Error', 'JSON', 'Object', 'Promise', 'Reflect', 'String', 'Symbol', 'TypedArray', ...TYPED_ARRAY_NAMES, 'SharedArrayBuffer', 'BigInt', 'Boolean', 'DataView', ...ERROR_NAMES.filter(x => x !== 'Error'),
  'DisposableStack', 'AsyncDisposableStack', 'FinalizationRegistry', 'Proxy', 'Function', 'Iterator', 'Map', 'RegExp', 'Set', 'WeakMap', 'WeakRef', 'WeakSet', '__Porffor_AsyncLocalStorage' ];

export default functions => {
  const all = new Set(functions), objects = new Map(), constants = new Map();
  const prefixOf = name => name === 'globalThis' ? '' : (name.startsWith('__') ? '' : '__') + name + '_';
  constants.set('undefined', { value: undefined }).set('null', { value: null }).set('NaN', { value: NaN }).set('Infinity', { value: Infinity });
  constants.set('__performance_timeOrigin', { c: 'porf_performance_time_origin()' });

  // the functions named after an object: __Array_prototype_at -> __Array_prototype_: [ at ]
  const named = new Map();
  for (const x of functions) {
    const at = x.indexOf('_prototype_'), split = (at === -1 ? x.indexOf('_', 2) : at + 10) + 1, prefix = x.slice(0, split);
    if (!named.has(prefix)) named.set(prefix, []);
    named.get(prefix).push(x.slice(split));
  }
  const functionsOf = (name, flags = METHOD) => Object.fromEntries((named.get(prefixOf(name)) ?? []).map(key => [ key, { flags } ]));
  const valuesOf = values => Object.fromEntries(Object.entries(values).map(([ key, value ]) => [ key, { value, flags: 0 } ]));
  const staticsOf = name => {
    const props = functionsOf(name);
    if (objects.has(`${prefixOf(name)}prototype`)) props.prototype = { flags: 0 };
    return props;
  };

  const object = (name, props, proto = undefined) => {
    if (TAGS[name]) props.Symbol_toStringTag = { value: TAGS[name], flags: CONFIGURABLE };
    const prefix = prefixOf(name), list = [];
    for (const x in props) {
      const d = props[x], full = prefix + (d.func ?? x);
      if ('value' in d || d.wellKnown || d.made || d.object) if (!all.has(prefix + x) && !constants.has(prefix + x)) constants.set(prefix + x, d);
      const symbol = x.startsWith('Symbol_'), accessor = /\$(get|set)$/.exec(x)?.[1], key = (accessor ? x.slice(0, -4) : x).slice(symbol ? 7 : 0);
      if (x === 'lastIndex$get' || accessor === 'set' && Object.hasOwn(props, `${x.slice(0, -4)}$get`)) continue;
      const p = { key, symbol, flags: d.flags, name: full, ...('value' in d ? { value: d.value } : d.wellKnown ? { wellKnown: d.wellKnown } : d.made ? { made: d.made } : d.object ? { object: d.object } : {}) };
      if (accessor) {
        if (accessor === 'set' || key !== '__proto__' && Object.hasOwn(props, (symbol ? 'Symbol_' : '') + key) || key === 'name' || key === 'message') continue;
        p.accessor = true;
        p.flags = CONFIGURABLE | 1;
        const set = props[`${x.slice(0, -4)}$set`];
        if (set) p.set = prefix + (set.func ?? `${x.slice(0, -4)}$set`);
      }
      list.push(p);
    }
    if (proto !== undefined) constants.set(prefix + '__proto__', proto === null ? { value: null } : { object: proto });
    objects.set(name, { name, function: all.has(name), kind: name === 'globalThis' ? 'global' : name.startsWith('__') && name.endsWith('_prototype') ? 'prototype' : all.has(name) ? 'constructor' : null, proto, props: list });
  };

  object('Math', { ...valuesOf({ E: Math.E, LN10: Math.LN10, LN2: Math.LN2, LOG10E: Math.LOG10E, LOG2E: Math.LOG2E, PI: Math.PI, SQRT1_2: Math.SQRT1_2, SQRT2: Math.SQRT2 }), ...functionsOf('Math') });

  const prototypes = new Set([ ...TYPED_ARRAY_NAMES, ...ERROR_NAMES ].map(x => `__${x}_prototype`));
  for (const x of functions) { const at = x.indexOf('_prototype_'); if (at !== -1) prototypes.add(x.slice(0, at + 10)); }
  for (const x of prototypes) {
    const props = functionsOf(x), own = x.slice(0, -'_prototype'.length), owner = all.has(own) ? own : x.slice(2, x.indexOf('_', 2)), type = x.slice(2, -'_prototype'.length);
    let proto;
    if (ERROR_NAMES.includes(type)) {
      props.name = { value: type, flags: METHOD };
      props.message = { value: '', flags: METHOD };
      if (type !== 'Error') proto = '__Error_prototype';
    }
    if (type in BYTES) {
      props.BYTES_PER_ELEMENT = { value: BYTES[type], flags: 0 };
      proto = '__TypedArray_prototype';
    }
    if (props.Symbol_hasInstance) props.Symbol_hasInstance.flags = 0;
    if (props.Symbol_toPrimitive) props.Symbol_toPrimitive.flags = CONFIGURABLE;
    if (x === '__Object_prototype') proto = null;
    if (x === '__Function_prototype') {
      props.length = { value: 0, flags: CONFIGURABLE };
      props.name = { value: '', flags: CONFIGURABLE };
      props.caller$set = props.arguments$get = props.arguments$set = { ...props.caller$get, func: 'caller$get' };
    }
    if (x === '__Array_prototype') {
      props.length = { value: 0, flags: WRITABLE };
      props.Symbol_unscopables = { made: '__Porffor_array_unscopables', flags: CONFIGURABLE };
    }
    if (x in ITERATORS) {
      const [ parent, tag ] = ITERATORS[x], of = Object.keys(GENERATOR_FUNCTIONS).find(y => GENERATOR_FUNCTIONS[y][0] === x);
      proto = parent;
      if (tag) props.Symbol_toStringTag = { value: tag, flags: CONFIGURABLE };
      if (of) props.constructor = { object: of, flags: CONFIGURABLE };
    }
    if (all.has(owner) && !all.has(`${x}_constructor$set`)) props.constructor = { object: owner, flags: METHOD };
    object(x, props, proto);
  }
  for (const x in GENERATOR_FUNCTIONS) {
    const [ of, tag ] = GENERATOR_FUNCTIONS[x];
    object(x, { prototype: { object: of, flags: CONFIGURABLE }, Symbol_toStringTag: { value: tag, flags: CONFIGURABLE } }, '__Function_prototype');
  }

  object('Number', { ...valuesOf({ NaN, POSITIVE_INFINITY: Infinity, NEGATIVE_INFINITY: -Infinity, MAX_VALUE: Number.MAX_VALUE, MIN_VALUE: Number.MIN_VALUE, MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER, MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER, EPSILON: Number.EPSILON }), ...staticsOf('Number') });
  object('navigator', { userAgent: { value: `Porffor/${globalThis.version}`, flags: ENUMERABLE } });
  for (const x of [ 'console', 'performance' ]) object(x, functionsOf(x, ALL));
  for (const x of CONSTRUCTORS) {
    const props = { ...(x in BYTES ? valuesOf({ BYTES_PER_ELEMENT: BYTES[x] }) : {}), ...(x === 'Symbol' ? Object.fromEntries(SYMBOLS.map(s => [ s, { wellKnown: s, flags: 0 } ])) : {}), ...staticsOf(x) };
    if (x === 'RegExp') for (const [ short, long ] of [ [ '$&', 'lastMatch' ], [ '$+', 'lastParen' ], [ '$`', 'leftContext' ], [ "$'", 'rightContext' ] ]) if (props[long + '$get']) props[short + '$get'] = { ...props[long + '$get'], func: long + '$get' };
    object(x, props, x in BYTES ? 'TypedArray' : ERROR_NAMES.includes(x) && x !== 'Error' ? 'Error' : undefined);
  }

  const shown = [ 'atob', 'btoa', 'performance', 'navigator' ], globals = { globalThis: { flags: METHOD } };
  for (const x of [ 'Infinity', 'NaN', 'undefined' ]) globals[x] = { ...constants.get(x), flags: 0 };
  for (const x of [ ...functions.filter(x => !x.startsWith('__') && !x.startsWith('#') && x !== 'TypedArray' && !shown.includes(x)), 'Atomics', 'JSON', 'Math', 'Reflect' ]) globals[x] = { flags: METHOD };
  for (const x of shown) globals[x] = { flags: ALL };
  object('globalThis', globals);

  for (const [ name, o ] of objects) for (const p of o.props) {
    if ('value' in p || p.wellKnown || p.made || p.object) continue;
    if (objects.has(p.name)) p.object = p.name; else if (all.has(p.name)) p.function = p.name; else throw new Error(`nothing for ${name}.${p.key}`);
  }
  return { objects, constants };
};
