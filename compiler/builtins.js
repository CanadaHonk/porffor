import * as PrecompiledBuiltins from './builtins_precompiled.js';
import { TYPES, TYPE_NAMES, ERROR_NAMES } from './types.js';
import { Bin, Un, T, K, Const, JvConst, Box, JvType, JvNum, JvPtr, JvIsNum, Select, Convert, CONVERT_SIGNED, nKind, nType, N_A, N_B, Local, Assign, Call, CallDynamic, If, TypeSwitch, Return, RawC, BlockStmt, Store } from './ir.js';
import './prefs.js';

const f64FromBytes = bytes => {
  const floats = new Float64Array(1);
  const raw = new Uint8Array(floats.buffer);
  for (let i = 0; i < 8; i++) raw[i] = bytes[i];
  return floats[0];
};

export const BuiltinVars = ({ builtinFuncs }) => {
  const _ = Object.create(null);
  _.undefined = () => JvConst(TYPES.undefined, 0);
  _.undefined.type = TYPES.undefined;

  _.null = () => JvConst(TYPES.object, 0);
  _.null.type = TYPES.object;

  _.NaN = () => Box(Const(T.f64, NaN), Const(T.i32, TYPES.number));
  _.Infinity = () => Box(Const(T.f64, Infinity), Const(T.i32, TYPES.number));

  for (const x in TYPES) {
   _['__Porffor_TYPES_' + x] = () => Const(T.i32, TYPES[x]);
  }

  _.__performance_timeOrigin = () => Box(Call('porf_performance_time_origin', [], T.f64), Const(T.i32, TYPES.number));
  _.__performance_timeOrigin.type = TYPES.number;

  // builtin objects
  const makePrefix = name => (name.startsWith('__') ? '' : '__') + name + '_';

  const done = new Set();
  const toStringTags = {
    Math: 'Math', JSON: 'JSON', Atomics: 'Atomics', Reflect: 'Reflect'
  };
  for (const x of [ 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Promise', 'Symbol', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'BigInt', 'DisposableStack', 'AsyncDisposableStack', 'FinalizationRegistry' ])
    toStringTags[`__${x}_prototype`] = x;

  const object = (name, props) => {
    done.add(name);
    if (toStringTags[name]) props.Symbol_toStringTag = { value: toStringTags[name], writable: false, enumerable: false, configurable: true };

    const prefix = name === 'globalThis' ? '' : makePrefix(name);
    const existingFunc = name in builtinFuncs;
    const lazyKind = name === 'globalThis' ? 'global'
      : name.startsWith('__') && name.endsWith('_prototype') ? 'proto'
      : existingFunc ? 'static' : null;

    const getName = '#get_' + name;
    builtinFuncs[getName] = {
      params: [],
      localNames: [ 'obj' ],
      localTypes: [ T.jsval ],
      retType: T.ptr,
      returnType: existingFunc ? TYPES.function : TYPES.object,
      body: ({ includeBuiltin, funcRefPtr, global, makeString, globalThisUserSync, onFinalize, hasFunc }) => {
        if (globalThis.precompile) return [ Return(Const(T.ptr, 0)) ];

        includeBuiltin(existingFunc ? '__Porffor_object_underlying' : '__Porffor_object_new');

        const getPtr = global(`getptr_${name}`, T.ptr);
        const obj = Local('obj', T.jsval);

        const initial = [], sync = [];
        if (name === 'globalThis') globalThisUserSync(Box(getPtr, Const(T.i32, TYPES.object)), initial, sync);

        const funcValue = name => Box(funcRefPtr(name), Const(T.i32, TYPES.function));
        const out = existingFunc ? [
          If(getPtr, [ Return(funcRefPtr(name)) ]),
          Assign(getPtr, Const(T.ptr, 1)),
          Assign(obj, Call('__Porffor_object_underlying', [ funcValue(name) ], T.jsval))
        ] : [
          If(getPtr, [ BlockStmt(sync), Return(getPtr) ]),
          Assign(obj, Call('__Porffor_object_new', [ Const(T.i32, Object.keys(props).length) ])),
          Assign(getPtr, JvPtr(obj))
        ];
        // index keys on these are visible through array holes, see __Porffor_object_add
        if (name === '__Object_prototype' || name === '__Array_prototype') out.push(Store('u8', getPtr, 4, Const(T.i32, 0b0010)));
        const propValue = (key, d) => {
          if (key === name) return obj;
          const getter = '#get_' + key;
          if (getter in builtinFuncs) {
            includeBuiltin(getter);
            return Box(Call(getter, [], T.ptr), Const(T.i32, _[key]?.type ?? TYPES.object));
          }
          if (key in builtinFuncs) return funcValue(key);
          if (key === 'undefined') return JvConst(TYPES.undefined, 0);
          if (key === 'null') return JvConst(TYPES.object, 0);
          if (key === 'NaN') return Box(Const(T.f64, NaN), Const(T.i32, TYPES.number));
          if (key === 'Infinity') return Box(Const(T.f64, Infinity), Const(T.i32, TYPES.number));
          if ('value' in d) {
            const value = d.value;
            if (typeof value === 'function') return value(_, { includeBuiltin, funcRefPtr, makeString, global });
            if (typeof value === 'number') return Box(Const(T.f64, value), Const(T.i32, TYPES.number));
            if (typeof value === 'string') return makeString(value);
            if (value === null) return JvConst(TYPES.object, 0);
          }

          throw new Error(`unsupported builtin object property ${name}.${key}`);
        };

        includeBuiltin(existingFunc ? '__Porffor_object_define' : '__Porffor_object_fastAdd');
        const emitProp = (out, x, d) => {
          const key = prefix + (d.func ?? x);
          const value = propValue(key, d);

          if (x === '__proto__') {
            includeBuiltin('__Porffor_object_setPrototype');
            out.push(Call('__Porffor_object_setPrototype', [ obj, value ], T.none));
            return;
          }

          let flags = 0b0000;
          if (d.configurable) flags |= 0b0010;
          if (d.enumerable) flags |= 0b0100;
          if (d.writable) flags |= 0b1000;

          const propKey = x => x.startsWith('Symbol_') ? wellKnownSymbolProps[x.slice(7)].value(_, { includeBuiltin, makeString, global }) : makeString(x);

          // $get funcs (with an optional $set) are accessors, except spec data props only implemented as getters
          if (x.endsWith('$set') && Object.hasOwn(props, x.slice(0, -4) + '$get')) return;
          if (x.endsWith('$get') && (x === '__proto__$get' || !Object.hasOwn(props, x.slice(0, -4))) && ![ 'lastIndex', 'name', 'message' ].includes(x.slice(0, -4))) {
            const setter = x.slice(0, -4) + '$set';
            includeBuiltin('__Porffor_object_defineAccessor');
            out.push(Call('__Porffor_object_defineAccessor', [ obj, propKey(x.slice(0, -4)), value, Object.hasOwn(props, setter) ? propValue(prefix + (props[setter].func ?? setter), props[setter]) : JvConst(TYPES.undefined, 0), Const(T.i32, 0b0011) ], T.none));
            return;
          }

          out.push(Call(existingFunc ? '__Porffor_object_define' : '__Porffor_object_fastAdd', [ obj, propKey(x), value, Const(T.i32, flags) ], T.none));
        };

        if (lazyKind && Prefs.lazyObjects) {
          // entries only for included methods/globals, explicit X.prototype marks the proto full -> everything
          const ctorName = lazyKind === 'proto' ? name.slice(2, name.indexOf('_prototype')) : null;
          const adds = [];
          onFinalize(() => {
            adds.length = 0;
            for (const x in props) {
              const key = prefix + (props[x].func ?? x);
              if (lazyKind === 'proto') {
                if (key in builtinFuncs) {
                  if (fullPrototypes.has(getName)) includeBuiltin(key);
                    else if (!hasFunc(key)) continue;
                }
                if (x === 'constructor' && ctorName in builtinFuncs) {
                  if (fullPrototypes.has(getName)) includeBuiltin(ctorName);
                    else if (!hasFunc(ctorName)) continue;
                }
              } else {
                if (key in builtinFuncs) {
                  // symbol-keyed (species getters) and accessors (annex B RegExp.$1, ...) can be reached via computed keys
                  if (x.startsWith('Symbol_') || x.endsWith('$get') || x.endsWith('$set')) includeBuiltin(key);
                    else if (!hasFunc(key)) continue;
                } else if (('#get_' + key) in builtinFuncs && x !== 'prototype') {
                  if (!hasFunc('#get_' + key)) continue;
                }
              }
              emitProp(adds, x, props[x]);
            }
          });
          out.push(BlockStmt(adds));
        } else {
          for (const x in props) emitProp(out, x, props[x]);
        }

        out.push(BlockStmt(initial));
        out.push(Return(existingFunc ? funcRefPtr(name) : getPtr));
        return out;
      }
    };

   _[name] = (_scope, { includeBuiltin }) => {
      if (lazyKind === 'proto') {
        fullPrototypes.add(getName);
        if (typedArrayProtos.includes(name)) fullPrototypes.add('#get___TypedArray_prototype');
      }
      includeBuiltin('#get_' + name);
      return Box(Call('#get_' + name, [], T.ptr), Const(T.i32, existingFunc ? TYPES.function : TYPES.object));
    };
    _[name].type = existingFunc ? TYPES.function : TYPES.object;

    for (const x in props) {
      const d = props[x];
      const k = prefix + x;

      if ('value' in d && !(k in builtinFuncs) && !(k in _)) {
        if (Array.isArray(d.value) || typeof d.value === 'function') {
         _[k] = d.value;
          continue;
        }

        if (typeof d.value === 'number') {
         _[k] = () => Box(Const(T.f64, d.value), Const(T.i32, TYPES.number));
         _[k].type = TYPES.number;
          continue;
        }

        if (typeof d.value === 'string') {
         _[k] = (_scope, { makeString }) => makeString(d.value);
         _[k].type = TYPES.bytestring;
          continue;
        }

        if (d.value === null) {
         _[k] = _.null;
          continue;
        }

        throw new Error(`unsupported value type (${typeof d.value})`);
      }
    }
  };

  const props = (base, vals) => {
    const out = {};

    if (Array.isArray(vals)) {
      for (const x of vals) {
        out[x] = {
          ...base
        };
      }
    } else for (const x in vals) {
      out[x] = {
        ...base,
        value: vals[x]
      };
    }

    return out;
  };

  const builtinFuncKeys = Object.keys(builtinFuncs);
  // __Array_prototype_at -> __Array_prototype_: [ at ]
  const funcKeysByPrefix = Object.create(null);
  for (const x of builtinFuncKeys) {
    const ind = x.indexOf('_prototype_');
    const split = ind === -1 ? x.indexOf('_', 2) : ind + 10;
    (funcKeysByPrefix[x.slice(0, split + 1)] ??= []).push(x.slice(split + 1));
  }
  const autoFuncKeys = name => funcKeysByPrefix[makePrefix(name)] ?? [];
  const autoFuncs = name => ({
    ...props({
      writable: true,
      enumerable: false,
      configurable: true
    }, autoFuncKeys(name)),
    ...(_[`__${name}_prototype`] ? {
      prototype: {
        writable: false,
        enumerable: false,
        configurable: false
      }
    } : {})
  });

  object('Math', {
    ...props({
      writable: false,
      enumerable: false,
      configurable: false
    }, {
      E: Math.E,
      LN10: Math.LN10,
      LN2: Math.LN2,
      LOG10E: Math.LOG10E,
      LOG2E: Math.LOG2E,
      PI: Math.PI,
      SQRT1_2: Math.SQRT1_2,
      SQRT2: Math.SQRT2
    }),

    ...autoFuncs('Math')
  });

  const typedArrayBytesPerElement = {
    Uint8Array: 1,
    Int8Array: 1,
    Uint8ClampedArray: 1,
    Uint16Array: 2,
    Int16Array: 2,
    Uint32Array: 4,
    Int32Array: 4,
    Float16Array: 2,
    Float32Array: 4,
    Float64Array: 8,
    BigInt64Array: 8,
    BigUint64Array: 8
  };

  const wellKnownSymbols = [
    'asyncIterator', 'hasInstance',
    'isConcatSpreadable', 'iterator',
    'match', 'matchAll', 'replace',
    'search', 'species', 'split',
    'toPrimitive', 'toStringTag', 'unscopables',
    'dispose', 'asyncDispose', 'metadata'
  ];

  const wellKnownSymbolProps = props({
    writable: false,
    enumerable: false,
    configurable: false
  }, Object.fromEntries(wellKnownSymbols.map(x => [x, (_scope, { includeBuiltin, makeString, global }) => {
    return global(`#wellknown_${x}`, T.jsval, Call(includeBuiltin('Symbol').index, [ JvConst(TYPES.undefined, 0), JvConst(TYPES.undefined, 0), makeString(`Symbol.${x}`) ], T.jsval));
  }])));

  for (const x of wellKnownSymbols) {
    wellKnownSymbolProps[x].value.type = TYPES.symbol;
  }

  const protoValue = name => {
    const value = (_scope, { includeBuiltin }) => {
      includeBuiltin('#get_' + name);
      return Box(Call('#get_' + name, [], T.ptr), Const(T.i32, TYPES.object));
    };
    value.type = TYPES.object;
    return value;
  };

  const iteratorProtos = {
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

  const generatorFunctionProtos = {
    __Porffor_GeneratorFunction_prototype: [ '__Porffor_Generator_prototype', 'GeneratorFunction' ],
    __Porffor_AsyncGeneratorFunction_prototype: [ '__Porffor_AsyncGenerator_prototype', 'AsyncGeneratorFunction' ]
  };

  // automatically generate objects for prototypes
  const typedArrayProtos = Object.keys(typedArrayBytesPerElement).map(x => `__${x}_prototype`);
  const errorProtos = ERROR_NAMES.map(x => `__${x}_prototype`);
  for (const x of builtinFuncKeys.reduce((acc, x) => {
    const ind = x.indexOf('_prototype_');
    if (ind === -1) return acc;

    acc.add(x.slice(0, ind + 10));
    return acc;
  }, new Set([ ...typedArrayProtos, ...errorProtos ]))) {
    const props = autoFuncs(x);

    if (errorProtos.includes(x)) {
      const name = x.slice(2, -'_prototype'.length);
      props.name = { value: name, writable: true, enumerable: false, configurable: true };
      props.message = { value: '', writable: true, enumerable: false, configurable: true };
      if (name !== 'Error') Object.defineProperty(props, '__proto__', { value: { value: protoValue('__Error_prototype') }, enumerable: true });
    }

    if (typedArrayProtos.includes(x)) {
      props.BYTES_PER_ELEMENT = {
        value: typedArrayBytesPerElement[x.slice(2, -'_prototype'.length)],
        writable: false,
        enumerable: false,
        configurable: false
      };

      const value = (_scope, { includeBuiltin }) => {
        includeBuiltin('#get___TypedArray_prototype');
        return Box(Call('#get___TypedArray_prototype', [], T.ptr), Const(T.i32, TYPES.object));
      };
      Object.defineProperty(props, '__proto__', { value: { value }, enumerable: true });
    }

    // Function.prototype[@@hasInstance] is fixed
    if (props.Symbol_hasInstance) props.Symbol_hasInstance.writable = props.Symbol_hasInstance.configurable = false;
    // @@toPrimitive methods are read-only
    if (props.Symbol_toPrimitive) props.Symbol_toPrimitive.writable = false;

    // special case: Object.prototype.__proto__ = null
    if (x === '__Object_prototype') {
      Object.defineProperty(props, '__proto__', { value: { value: null, configurable: true }, enumerable: true });
    }

    // special case: Function.prototype.length = 0
    // special case: Function.prototype.name = ''
    if (x === '__Function_prototype') {
      props.length = { value: 0, configurable: true };
      props.name = { value: '', configurable: true };
      props.caller$set = props.arguments$get = props.arguments$set = { ...props.caller$get, func: 'caller$get' };
    }

    // per spec Array.prototype is an array exotic object with length = 0
    if (x === '__Array_prototype') {
      props.length = { value: 0, writable: true, configurable: false };

      const value = (_scope, { includeBuiltin }) => {
        includeBuiltin('__Porffor_array_unscopables');
        return Call('__Porffor_array_unscopables', [], T.jsval);
      };
      props.Symbol_unscopables = { value, writable: false, configurable: true };
    }

    if (x in iteratorProtos) {
      const [ parent, tag ] = iteratorProtos[x];
      Object.defineProperty(props, '__proto__', { value: { value: protoValue(parent) }, enumerable: true });
      if (tag) props.Symbol_toStringTag = { value: tag, configurable: true };

      const fnProto = Object.keys(generatorFunctionProtos).find(y => generatorFunctionProtos[y][0] === x);
      if (fnProto) props.constructor = { value: protoValue(fnProto), configurable: true };
    }

    // add constructor for constructors
    const name = x.slice(2, x.indexOf('_', 2));
    if (name in builtinFuncs && !(`${x}_constructor$set` in builtinFuncs)) {
      const value = (scope, helpers) => _[name](scope, helpers);
      value.type = TYPES.function;

      props.constructor = {
        value,
        writable: true,
        enumerable: false,
        configurable: true
      };
    }

    object(x, props);
  }

  for (const x in generatorFunctionProtos) {
    const [ instanceProto, tag ] = generatorFunctionProtos[x];
    const props = {
      prototype: { value: protoValue(instanceProto), configurable: true },
      Symbol_toStringTag: { value: tag, configurable: true }
    };
    Object.defineProperty(props, '__proto__', { value: { value: protoValue('__Function_prototype') }, enumerable: true });
    object(x, props);
  }

  object('Number', {
    ...props({
      writable: false,
      enumerable: false,
      configurable: false
    }, {
      NaN: NaN,
      POSITIVE_INFINITY: Infinity,
      NEGATIVE_INFINITY: -Infinity,
      MAX_VALUE: f64FromBytes([ 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xef, 0x7f ]),
      MIN_VALUE: f64FromBytes([ 1, 0, 0, 0, 0, 0, 0, 0 ]),
      MAX_SAFE_INTEGER: 9007199254740991,
      MIN_SAFE_INTEGER: -9007199254740991,
      EPSILON: f64FromBytes([ 0, 0, 0, 0, 0, 0, 0xb0, 0x3c ])
    }),

    ...autoFuncs('Number')
  });

  // these technically not spec compliant as it should be classes or non-enumerable but eh
  object('navigator', {
    ...props({
      writable: false,
      enumerable: true,
      configurable: false
    }, {
      userAgent: `Porffor/${globalThis.version}`
    })
  });

  for (const x of [
    'console',
    'performance',
  ]) {
    object(x, props({
      writable: true,
      enumerable: true,
      configurable: true
    }, autoFuncKeys(x)));
  }

  for (const x of [ 'Array', 'ArrayBuffer', 'Atomics', 'Date', 'Error', 'JSON', 'Object', 'Promise', 'Reflect', 'String', 'Symbol', 'TypedArray', 'Uint8Array', 'Int8Array', 'Uint8ClampedArray', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'SharedArrayBuffer', 'BigInt', 'Boolean', 'DataView', 'AggregateError', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'EvalError', 'URIError', 'SuppressedError', 'DisposableStack', 'AsyncDisposableStack', 'FinalizationRegistry', 'Proxy', 'Function', 'Iterator', 'Map', 'RegExp', 'Set', 'WeakMap', 'WeakRef', 'WeakSet' ]) {
    const ctorProps = {
      ...(typedArrayBytesPerElement[x] == null ? {} : props({
        writable: false,
        enumerable: false,
        configurable: false
      }, {
        BYTES_PER_ELEMENT: typedArrayBytesPerElement[x]
      })),
      ...(x === 'Symbol' ? wellKnownSymbolProps : {}),
      ...autoFuncs(x)
    };
    if (typedArrayBytesPerElement[x] != null) Object.defineProperty(ctorProps, '__proto__', { value: { value: _.TypedArray }, enumerable: true });
    if (ERROR_NAMES.includes(x) && x !== 'Error') Object.defineProperty(ctorProps, '__proto__', { value: { value: _.Error }, enumerable: true });
    // annex B legacy RegExp statics without identifier names share their long-named getters
    if (x === 'RegExp') for (const [ short, long ] of [ [ '$&', 'lastMatch' ], [ '$+', 'lastParen' ], [ '$`', 'leftContext' ], [ "$'", 'rightContext' ] ]) {
      if (ctorProps[long + '$get']) ctorProps[short + '$get'] = { ...ctorProps[long + '$get'], func: long + '$get' };
    }
    object(x, ctorProps);
  }

  const enumerableGlobals = [ 'atob', 'btoa', 'performance', 'navigator' ];
  object('globalThis', {
    // 19.1 Value Properties of the Global Object
    // https://tc39.es/ecma262/#sec-value-properties-of-the-global-object
    // 19.1.1 globalThis
    globalThis: {
      writable: true,
      enumerable: false,
      configurable: true
    },

    // 19.1.2 Infinity
    // 19.1.3 NaN
    // 19.1.4 undefined
    ...props({
      writable: false,
      enumerable: false,
      configurable: false
    }, [ 'Infinity', 'NaN', 'undefined' ]),

    // 19.2 Function Properties of the Global Object
    // https://tc39.es/ecma262/#sec-function-properties-of-the-global-object
    // 19.3 Constructor Properties of the Global Object
    // https://tc39.es/ecma262/#sec-constructor-properties-of-the-global-object
    ...props({
      writable: true,
      enumerable: false,
      configurable: true
    }, builtinFuncKeys.filter(x => !x.startsWith('__') && !enumerableGlobals.includes(x) && !x.startsWith('f64') && !x.startsWith('i32') && x !== 'TypedArray').concat([ 'Atomics', 'JSON', 'Math', 'Reflect' ])),

    ...props({
      writable: true,
      enumerable: true,
      configurable: true
    }, enumerableGlobals)
  });

  return _;
};

export const fullPrototypes = new Set();

export const BuiltinFuncs = () => {
  const _ = Object.create(null);
  // libm-backed Math: jsval params so public methods do ToNumber, boxed returns for builtin callers
  const nativeMathArg = name => Select(JvIsNum(Local(name, T.jsval)), JvNum(Local(name, T.jsval)), JvNum(Call('__ecma262_ToNumber', [ Local(name, T.jsval) ])));
  const n = Local('n', T.f64);
  const xNum = Local('xNum', T.f64), yNum = Local('yNum', T.f64);
  const baseNum = Local('baseNum', T.f64), exponentNum = Local('exponentNum', T.f64);
  const nativeMathUnary = name => {
    _[`__Math_${name}`] = {
      params: [ { name: 'x', type: T.jsval } ],
      localNames: [ 'n' ],
      localTypes: [ T.f64 ],
      retType: T.jsval,
      returnType: TYPES.number,
      body: [
        Assign(n, nativeMathArg('x')),
        RawC`return porf_box_num(${name}(${n}));`
      ]
    };
  };

  for (const name of [
    'exp', 'log2', 'log', 'log10', 'expm1', 'log1p', 'sqrt', 'cbrt',
    'sin', 'cos', 'tan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh',
    'atanh', 'asin', 'acos', 'atan'
  ]) nativeMathUnary(name);

  _.__Math_atan2 = {
    params: [ { name: 'y', type: T.jsval }, { name: 'x', type: T.jsval } ],
    localNames: [ 'yNum', 'xNum' ],
    localTypes: [ T.f64, T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(yNum, nativeMathArg('y')),
      Assign(xNum, nativeMathArg('x')),
      RawC`return porf_box_num(atan2(${yNum}, ${xNum}));`
    ]
  };

  // C pow() returns 1 where JS requires NaN
  _.__Math_pow = {
    params: [ { name: 'base', type: T.jsval }, { name: 'exponent', type: T.jsval } ],
    localNames: [ 'baseNum', 'exponentNum' ],
    localTypes: [ T.f64, T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(baseNum, nativeMathArg('base')),
      Assign(exponentNum, nativeMathArg('exponent')),
      RawC`if (${exponentNum} != ${exponentNum}) return porf_box_num(NAN);
if ((${baseNum} == 1.0 || ${baseNum} == -1.0) && isinf(${exponentNum})) return porf_box_num(NAN);
return porf_box_num(pow(${baseNum}, ${exponentNum}));`
    ]
  };

  for (const [ name, op ] of [
    [ 'abs', 'abs' ],
    [ 'floor', 'floor' ],
    [ 'ceil', 'ceil' ],
    [ 'round', 'round' ],
    [ 'trunc', 'trunc' ]
  ]) {
   _[`__Math_${name}`] = {
      params: [ { name: 'x', type: T.jsval } ],
      localNames: [ 'n' ],
      localTypes: [ T.f64 ],
      retType: T.jsval,
      returnType: TYPES.number,
      body: [
        Assign(n, nativeMathArg('x')),
        Return(Box(Un(op, T.f64, n), Const(T.i32, TYPES.number)))
      ]
    };
  }

  _.__Math_sign = {
    params: [ { name: 'x', type: T.jsval } ],
    localNames: [ 'n' ],
    localTypes: [ T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(n, nativeMathArg('x')),
      RawC`if (${n} != ${n} || ${n} == 0.0) return porf_box_num(${n});
return porf_box_num(copysign(1.0, ${n}));`
    ]
  };

  _.__Math_clz32 = {
    params: [ { name: 'x', type: T.jsval } ],
    localNames: [ 'n' ],
    localTypes: [ T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(n, nativeMathArg('x')),
      RawC`if (${n} != ${n} || ${n} == INFINITY || ${n} == -INFINITY) return porf_box_num(32.0);
f64 m = fmod(trunc(${n}), 4294967296.0);
if (m < 0.0) m += 4294967296.0;
return porf_box_num((f64)porf_clz32((u32)m));`
    ]
  };

  _.__Math_fround = {
    params: [ { name: 'x', type: T.jsval } ],
    localNames: [ 'n' ],
    localTypes: [ T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(n, nativeMathArg('x')),
      RawC`return porf_box_num((f64)(f32)${n});`
    ]
  };

  _.__Math_f16round = {
    params: [ { name: 'x', type: T.jsval } ],
    localNames: [ 'n' ],
    localTypes: [ T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(n, nativeMathArg('x')),
      // round to binary16 precision, ties to even
      RawC`f64 a = fabs(${n});
if (a != a || a == 0.0 || a == INFINITY) return porf_box_num(${n});
if (a >= 65520.0) return porf_box_num(copysign(INFINITY, ${n}));
int e;
frexp(a, &e);
if (e < -13) e = -13;
f64 ulp = ldexp(1.0, e - 11);
return porf_box_num(copysign(nearbyint(a / ulp) * ulp, ${n}));`
    ]
  };

  _.__Math_imul = {
    params: [ { name: 'x', type: T.jsval }, { name: 'y', type: T.jsval } ],
    localNames: [ 'xNum', 'yNum' ],
    localTypes: [ T.f64, T.f64 ],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [
      Assign(xNum, nativeMathArg('x')),
      Assign(yNum, nativeMathArg('y')),
      RawC`return porf_box_num((f64)(i32)(porf_to_uint32(${xNum}) * porf_to_uint32(${yNum})));`
    ]
  };

  _.__Porffor_prng = {
    params: [],
    localNames: [ 's1', 's0', 'result' ],
    localTypes: [ T.u64, T.u64, T.u64 ],
    retType: T.u64,
    body: ({ global }) => {
      const state0 = global('state0', T.u64);
      const state1 = global('state1', T.u64);
      const s1 = Local('s1', T.u64);
      const s0 = Local('s0', T.u64);
      const result = Local('result', T.u64);

      return [
        // seeded from the os on first use
        If(Bin('==', T.u64, Bin('|', T.u64, state0, state1), Const(T.u64, 0)), [
          RawC`if (getentropy(&${state0}, sizeof ${state0}) || getentropy(&${state1}, sizeof ${state1})) abort(); ${state1} |= 1;`
        ]),
        Assign(s1, state1),
        Assign(s0, state0),
        Assign(result, Bin('+', T.u64, s0, s1)),
        Assign(s1, Bin('^', T.u64, s1, s0)),
        Assign(state0, Bin('^', T.u64,
          Bin('^', T.u64, Bin('rotl', T.u64, s0, Const(T.u64, 24)), s1),
          Bin('<<', T.u64, s1, Const(T.u64, 16)))),
        Assign(state1, Bin('rotl', T.u64, s1, Const(T.u64, 37))),
        Return(result)
      ];
    }
  };

  _.__Math_random = {
    params: [],
    retType: T.f64,
    returnType: TYPES.number,
    body: [ Return(Bin('*', T.f64, Convert(T.f64, Bin('>>', T.u64, Call('__Porffor_prng', [], T.u64), Const(T.u64, 11)), 0), Const(T.f64, 2 ** -53))) ]
  };

  _.__performance_now = {
    params: [],
    retType: T.jsval,
    returnType: TYPES.number,
    body: [ Return(Box(Call('porf_performance_now', [], T.f64), Const(T.i32, TYPES.number))) ]
  };

  _.__Porffor_bytestring_char = {
    params: [ { name: 'c', type: T.i32 } ],
    retType: T.jsval,
    returnType: TYPES.bytestring,
    body: ({ charString }) => [ Return(Box(charString(Local('c', T.i32)), Const(T.i32, TYPES.bytestring))) ]
  };

  _.__Porffor_typeName = {
    params: [ { name: 'type', type: T.i32 } ],
    retType: T.jsval,
    returnType: TYPES.bytestring,
    body: ({ makeString }) => [
      TypeSwitch(Local('type', T.i32),
        Object.entries(TYPE_NAMES).map(([ type, name ]) => [ [ +type ], [ Return(makeString(name)) ] ]),
        [ Return(makeString('unknown')) ])
    ]
  };

  _.__Porffor_bytestringToString = {
    params: [ { name: 'src', type: T.ptr } ],
    retType: T.jsval,
    returnType: TYPES.string,
    body: [ RawC`u32 len = *(u32*)(MEM + ${Local('src', T.ptr)});
u32 dst = porf_alloc(6u + len * 2u, ${TYPES.string});
*(u32*)(MEM + dst) = len;
for (u32 i = 0; i < len; i++) *(u16*)(MEM + dst + 4u + i * 2u) = *(u8*)(MEM + ${Local('src', T.ptr)} + 4u + i);
return porf_box((f64)dst, ${TYPES.string});` ]
  };

  // Function.prototype.length/flags/name from render-emitted tables (porf_fnlen/fnflags/fnname),
  // indexed by fn index: `*(u32*)(MEM + (u32)fn.val)`, same decode as porf_call_dynamic
  const lutFn = (returnType, body) => ({
    params: [ { name: 'fn', type: T.jsval } ],
    retType: T.jsval,
    returnType,
    body: [ RawC`u32 idx = *(u32*)(MEM + (u32)${Local('fn', T.jsval)}.val);
${body}` ]
  });

  _.__Porffor_funcLut_length = lutFn(TYPES.number, 'return porf_box_num((f64)porf_fnlen[idx]);');
  _.__Porffor_funcLut_flags = lutFn(TYPES.number, 'return porf_box_num((f64)(porf_fnflags[idx] >> 3));');

  // FN_ASYNC 1, FN_GENERATOR 2, FN_ASYNC_GENERATOR 4
  _.__Porffor_funcLut_coroKind = lutFn(TYPES.number, 'return porf_box_num((f64)(porf_fnflags[idx] & 7u));');
  _.__Porffor_funcLut_name = lutFn(TYPES.bytestring, `return porf_box((f64)porf_fnname[idx], ${TYPES.bytestring});`);

  // heap BigInts are 2^51 + a pointer to: u32 sign, u32 limb count, u32 limbs (least significant first)
  const limbsOf = (name, value) => `const u32* ${name} = (u32*)(MEM + (u32)(${value} - 2251799813685248.0));`;
  const allocI64 = (negative, magnitude) => `const u32 ptr = porf_alloc(16, ${TYPES.bigint});
u32* out = (u32*)(MEM + ptr);
out[0] = ${negative};
out[1] = ${magnitude} >> 32 ? 2 : 1;
out[2] = (u32)${magnitude};
out[3] = (u32)(${magnitude} >> 32);`;
  const returnI64 = (negative, magnitude) => `if (${magnitude} < 1ull << 51) return porf_box(${negative} ? -(f64)${magnitude} : (f64)${magnitude}, ${TYPES.bigint});
${allocI64(negative, magnitude)}
return porf_box((f64)ptr + 2251799813685248.0, ${TYPES.bigint});`;

  const x64 = Local('x', T.i64);
  _.__Porffor_bigint_fromU64 = {
    params: [ { name: 'x', type: T.i64 } ],
    retType: T.jsval,
    returnType: TYPES.bigint,
    body: [ RawC`const u64 magnitude = (u64)${x64};
${returnI64('0', 'magnitude')}` ]
  };

  _.__Porffor_bigint_fromS64 = {
    params: [ { name: 'x', type: T.i64 } ],
    retType: T.jsval,
    returnType: TYPES.bigint,
    body: [ RawC`const int negative = ${x64} < 0;
const u64 magnitude = negative ? 0 - (u64)${x64} : (u64)${x64};
${returnI64('negative', 'magnitude')}` ]
  };

  _.__Porffor_bigint_toI64 = {
    params: [ { name: 'x', type: T.jsval } ],
    retType: T.i64,
    returnType: TYPES.bigint,
    body: [ RawC`const f64 value = ${Local('x', T.jsval)}.val;
if (value < 2251799813685248.0) return (i64)value;
${limbsOf('limbs', 'value')}
const u64 low = limbs[1] > 1 ? (u64)limbs[3] << 32 | limbs[2] : limbs[2];
return (i64)(limbs[0] ? 0 - low : low);` ]
  };

  // nearest double, ties to even
  _.__Porffor_bigint_toNumber = {
    params: [ { name: 'x', type: T.f64 } ],
    retType: T.f64,
    returnType: TYPES.number,
    body: [ RawC`const f64 value = ${Local('x', T.f64)};
if (value < 2251799813685248.0) return value;
${limbsOf('limbs', 'value')}
const u32 len = limbs[1];
const u32* top = limbs + 1 + len;
f64 number = (f64)*top;
if (len == 2) number = (f64)((u64)top[0] << 32 | top[-1]);
if (len > 2) {
  const u32 shift = porf_clz32(*top);
  u64 high = (u64)top[0] << 32 | top[-1];
  if (shift) high = high << shift | top[-2] >> (32 - shift);
  u32 rest = top[-2] << shift;
  for (u32 i = 2; !rest && i < len - 1; i++) rest = limbs[i];
  number = ldexp((f64)(high | (rest != 0)), (int)((len - 2) * 32 - shift));
}
return limbs[0] ? -number : number;` ]
  };

  // undefined when an operand or the result needs more than 63 bits
  const loadI64 = (to, from) => `i64 ${to};
if (${from} < 2251799813685248.0) ${to} = (i64)${from};
else {
  ${limbsOf('limbs', from)}
  if (limbs[1] > 2 || (limbs[1] == 2 && limbs[3] >> 31)) return porf_box(0, ${TYPES.undefined});
  ${to} = limbs[1] == 2 ? (i64)((u64)limbs[3] << 32 | limbs[2]) : (i64)limbs[2];
  if (limbs[0]) ${to} = -${to};
}`;
  _.__Porffor_bigint_arith64 = {
    params: [ { name: 'op', type: T.i32 }, { name: 'a', type: T.f64 }, { name: 'b', type: T.f64 } ],
    retType: T.jsval,
    body: [ RawC`const f64 a = ${Local('a', T.f64)}, b = ${Local('b', T.f64)};
${loadI64('x', 'a')}
${loadI64('y', 'b')}
i64 r = 0;
int fits = 1;
switch (${Local('op', T.i32)}) {
  case 0: r = (i64)((u64)x + (u64)y); fits = ((x ^ r) & (y ^ r)) >= 0; break;
  case 1: r = (i64)((u64)x - (u64)y); fits = ((x ^ y) & (x ^ r)) >= 0; break;
  case 2: r = (i64)((u64)x * (u64)y); fits = fabs((f64)x * (f64)y) < 9e18; break;
  case 3: r = x / y; break;
  case 4: r = x % y; break;
  case 6: r = x & y; break;
  case 7: r = x | y; break;
  case 8: r = x ^ y; break;
  case 9: fits = y >= 0 && y < 63; if (fits) { r = (i64)((u64)x << y); fits = r >> y == x; } break;
  case 10: fits = y >= 0; r = x >> (y < 63 ? y : 63); break;
  default: fits = 0;
}
if (!fits) return porf_box(0, ${TYPES.undefined});
const int negative = r < 0;
const u64 magnitude = negative ? 0 - (u64)r : (u64)r;
${returnI64('negative', 'magnitude')}` ]
  };

  _.__Porffor_bigint_alloc = {
    params: [ { name: 'count', type: T.u32 } ],
    retType: T.u32,
    returnType: TYPES.number,
    body: [ RawC`const u32 count = ${Local('count', T.u32)};
const u32 ptr = porf_alloc(8 + count * 4, ${TYPES.bigint});
*(u32*)(MEM + ptr + 4) = count;
return ptr;` ]
  };

  _.__Porffor_bigint_pointer = {
    params: [ { name: 'x', type: T.f64 } ],
    retType: T.u32,
    returnType: TYPES.number,
    body: [ RawC`const f64 value = ${Local('x', T.f64)};
if (value >= 2251799813685248.0) return (u32)(value - 2251799813685248.0);
const u64 magnitude = (u64)fabs(value);
${allocI64('value < 0', 'magnitude')}
if (magnitude == 0) out[1] = 0;
return ptr;` ]
  };

  _.__Porffor_bigint_fromPointer = {
    params: [ { name: 'ptr', type: T.u32 }, { name: 'negative', type: T.i32 } ],
    retType: T.jsval,
    returnType: TYPES.bigint,
    body: [ RawC`const u32 ptr = ${Local('ptr', T.u32)};
const int negative = ${Local('negative', T.i32)};
u32* limbs = (u32*)(MEM + ptr);
const u32 len = limbs[1];
if (len == 0) return porf_box(0, ${TYPES.bigint});
if (len == 1 || (len == 2 && limbs[3] < 1u << 19)) {
  const f64 value = (len == 2 ? limbs[3] * 4294967296.0 : 0) + limbs[2];
  return porf_box(negative ? -value : value, ${TYPES.bigint});
}
limbs[0] = negative;
return porf_box((f64)ptr + 2251799813685248.0, ${TYPES.bigint});` ]
  };

  // limb kernels, callers allocate the outputs
  const limbFn = (pointers, numbers, retType, body) => ({
    params: [ ...pointers, ...numbers ].map(name => ({ name, type: T.u32 })),
    retType,
    returnType: retType === T.none ? TYPES.undefined : TYPES.number,
    body: [
      ...pointers.map(name => RawC`u32* ${name} = (u32*)(MEM + ${Local(name, T.u32)});`),
      ...numbers.map(name => RawC`const u32 ${name} = ${Local(name, T.u32)};`),
      RawC`${body}`
    ]
  });
  const trim = name => `while (${name}[1] && ${name}[${name}[1] + 1] == 0) ${name}[1]--;`;

  _.__Porffor_bigint_compareLimbs = limbFn([ 'a', 'b' ], [], T.i32, `if (a[1] != b[1]) return a[1] < b[1] ? -1 : 1;
for (u32 i = a[1] + 1; i > 1; i--) if (a[i] != b[i]) return a[i] < b[i] ? -1 : 1;
return 0;`);

  // a is the longer
  _.__Porffor_bigint_addLimbs = limbFn([ 'out', 'a', 'b' ], [], T.none, `const u32 an = a[1], bn = b[1];
u64 sum = 0;
for (u32 i = 2; i < an + 2; i++) {
  sum += (u64)a[i] + (i < bn + 2 ? b[i] : 0);
  out[i] = (u32)sum;
  sum >>= 32;
}
out[an + 2] = (u32)sum;
out[1] = an + (u32)sum;`);

  // a is the larger
  _.__Porffor_bigint_subLimbs = limbFn([ 'out', 'a', 'b' ], [], T.none, `const u32 an = a[1], bn = b[1];
i64 diff = 0;
for (u32 i = 2; i < an + 2; i++) {
  diff += (i64)a[i] - (i < bn + 2 ? b[i] : 0);
  out[i] = (u32)diff;
  diff >>= 32;
}
out[1] = an;
${trim('out')}`);

  _.__Porffor_bigint_mulLimbs = limbFn([ 'out', 'a', 'b' ], [], T.none, `const u32 an = a[1], bn = b[1];
memset(out + 2, 0, (size_t)(an + bn) * 4);
for (u32 i = 0; i < an; i++) {
  const u64 limb = a[i + 2];
  u32* row = out + 2 + i;
  u64 carry = 0;
  for (u32 j = 0; j < bn; j++) {
    carry += limb * b[j + 2] + row[j];
    row[j] = (u32)carry;
    carry >>= 32;
  }
  row[bn] = (u32)carry;
}
out[1] = an + bn;
${trim('out')}`);

  // x = x * by + add
  _.__Porffor_bigint_mulSmall = limbFn([ 'x' ], [ 'by', 'add' ], T.none, `u64 carry = add;
for (u32 i = 2; i < x[1] + 2; i++) {
  carry += (u64)x[i] * by;
  x[i] = (u32)carry;
  carry >>= 32;
}
if (carry) x[2 + x[1]++] = (u32)carry;`);

  // out = a / by, returns the remainder
  _.__Porffor_bigint_divSmall = limbFn([ 'out', 'a' ], [ 'by' ], T.u32, `u64 rest = 0;
for (u32 i = a[1] + 1; i > 1; i--) {
  rest = rest << 32 | a[i];
  out[i] = (u32)(rest / by);
  rest %= by;
}
out[1] = a[1];
${trim('out')}
return (u32)rest;`);

  // knuth's algorithm D for b of two limbs or more, rest has a limb more than a
  _.__Porffor_bigint_divLimbs = limbFn([ 'quotient', 'rest', 'scratch', 'a', 'b' ], [], T.none, `const u32 n = b[1], m = a[1] - n;
const u32 shift = porf_clz32(b[n + 1]);
u32* u = rest + 2;
u32* v = scratch + 2;
u32 carry = 0;
for (u32 i = 0; i < n; i++) {
  v[i] = b[i + 2] << shift | carry;
  carry = (u32)((u64)b[i + 2] << shift >> 32);
}
carry = 0;
for (u32 i = 0; i < m + n; i++) {
  u[i] = a[i + 2] << shift | carry;
  carry = (u32)((u64)a[i + 2] << shift >> 32);
}
u[m + n] = carry;

for (u32 j = m + 1; j-- > 0;) {
  const u64 top = (u64)u[j + n] << 32 | u[j + n - 1];
  u64 q = top / v[n - 1], r = top % v[n - 1];
  while (q >> 32 || q * v[n - 2] > (r << 32 | u[j + n - 2])) {
    q--;
    r += v[n - 1];
    if (r >> 32) break;
  }

  u64 product = 0;
  i64 diff = 0;
  for (u32 i = 0; i < n; i++) {
    product += q * v[i];
    diff += (i64)u[i + j] - (u32)product;
    u[i + j] = (u32)diff;
    product >>= 32;
    diff >>= 32;
  }
  diff += (i64)u[j + n] - (i64)product;
  u[j + n] = (u32)diff;

  if (diff < 0) {
    q--;
    u64 sum = 0;
    for (u32 i = 0; i < n; i++) {
      sum += (u64)u[i + j] + v[i];
      u[i + j] = (u32)sum;
      sum >>= 32;
    }
    u[j + n] += (u32)sum;
  }
  quotient[j + 2] = (u32)q;
}

for (u32 i = 0; i < n; i++) u[i] = (u32)(((u64)u[i + 1] << 32 | u[i]) >> shift);
quotient[1] = m + 1;
rest[1] = n;
${trim('quotient')}
${trim('rest')}`);

  _.__Porffor_bigint_shlLimbs = limbFn([ 'out', 'a' ], [ 'bits' ], T.none, `const u32 skip = bits >> 5, shift = bits & 31;
u32 carry = 0;
memset(out + 2, 0, (size_t)skip * 4);
for (u32 i = 2; i < a[1] + 2; i++) {
  out[i + skip] = a[i] << shift | carry;
  carry = (u32)((u64)a[i] << shift >> 32);
}
out[1] = a[1] + skip;
if (carry) out[2 + out[1]++] = carry;`);

  // returns if any set bits were shifted out
  _.__Porffor_bigint_shrLimbs = limbFn([ 'out', 'a' ], [ 'bits' ], T.i32, `const u32 skip = bits >> 5, shift = bits & 31, len = a[1];
u32 lost = a[skip + 2] & ((1u << shift) - 1);
for (u32 i = 0; !lost && i < skip; i++) lost = a[i + 2];
for (u32 i = skip; i < len; i++) out[i - skip + 2] = (u32)(((u64)(i + 1 < len ? a[i + 3] : 0) << 32 | a[i + 2]) >> shift);
out[1] = len - skip;
${trim('out')}
return lost != 0;`);

  // two's complement op of a and b into len limbs
  _.__Porffor_bigint_bitLimbs = limbFn([ 'out', 'a', 'b' ], [ 'op', 'len', 'negative' ], T.none, `const u32 an = a[0] && a[1], bn = b[0] && b[1];
u32 ac = an, bc = bn, oc = negative;
for (u32 i = 0; i < len; i++) {
  u32 x = i < a[1] ? a[i + 2] : 0, y = i < b[1] ? b[i + 2] : 0;
  if (an) { x = ~x + ac; ac = ac && x == 0; }
  if (bn) { y = ~y + bc; bc = bc && y == 0; }
  u32 z = op == 6 ? x & y : op == 7 ? x | y : x ^ y;
  if (negative) { z = ~z + oc; oc = oc && z == 0; }
  out[i + 2] = z;
}
out[1] = len;
${trim('out')}`);

  _.__Porffor_gc = {
    params: [],
    retType: T.none,
    returnType: TYPES.undefined,
    body: [ RawC`porf_gc_collect(0);` ]
  };

  // allow non-comptime redefinition later in precompiled
  const comptime = (name, returnType, comptime, jsLength = 0) => {
    let v = {
      returnType,
      comptime,
      jsLength,
      params: [],
      locals: [],
      returns: []
    };

    Object.defineProperty(_, name, {
      enumerable: true,
      get() {
        return v;
      },
      set(x) {
        x.comptime = comptime;
        x.returnType = returnType;
        v = x;
      }
    });
  };

  comptime('__Array_of', TYPES.array, (scope, decl, { generate }) => generate(scope, {
    type: 'ArrayExpression',
    elements: decl.arguments
  }));

  const fastBoolArg = x => nType(x) === T.i32 ? x :
    nKind(x) === K.Box && nKind(x[N_B]) === K.Const && x[N_B][N_A] === TYPES.boolean && (nType(x[N_A]) === T.i32 || nType(x[N_A]) === T.u32) ? Un('!', T.i32, Un('!', T.i32, x[N_A])) :
    Convert(T.i32, JvNum(x), CONVERT_SIGNED);
  const fastBool = x => Box(x, Const(T.i32, TYPES.boolean));

  comptime('__Porffor_fastOr', TYPES.boolean, (scope, decl, { generate }) =>
    fastBool(decl.arguments.map(a => fastBoolArg(generate(scope, a))).reduce((x, y) => Bin('|', T.i32, x, y))));

  comptime('__Porffor_fastAnd', TYPES.boolean, (scope, decl, { generate }) =>
    fastBool(decl.arguments.map(a => fastBoolArg(generate(scope, a))).reduce((x, y) => Bin('&', T.i32, x, y))));

  // array storage is the C runtime's porf_arr_*
  const rawPtr = x => nType(x) === T.jsval ? JvPtr(x) : x;
  const rawNum = x => nType(x) === T.jsval ? JvNum(x) : x;
  const rawI32 = x => nType(x) === T.i32 ? x : Convert(T.i32, rawNum(x));

  comptime('__Porffor_array_new', TYPES.array, (scope, decl, { generate }) =>
    Box(Call('porf_arr_new', [ Const(T.i32, 0), rawI32(generate(scope, decl.arguments[0])) ], T.u32), Const(T.i32, TYPES.array)));

  comptime('__Porffor_array_ensure', TYPES.number, (scope, decl, { generate }) =>
    Call('porf_arr_grow', [ rawPtr(generate(scope, decl.arguments[0])), rawI32(generate(scope, decl.arguments[1])) ], T.u32));

  comptime('__Porffor_array_has', TYPES.boolean, (scope, decl, { generate }) =>
    Box(Call('porf_arr_has_own', [ rawPtr(generate(scope, decl.arguments[0])), rawI32(generate(scope, decl.arguments[1])) ], T.i32), Const(T.i32, TYPES.boolean)));

  comptime('__Porffor_array_delete', TYPES.undefined, (scope, decl, { generate, exprStmt }) => {
    exprStmt(scope, Call('porf_arr_delete', [ rawPtr(generate(scope, decl.arguments[0])), rawI32(generate(scope, decl.arguments[1])) ], T.none));
    return JvConst(TYPES.undefined, 0);
  });

  comptime('__Porffor_array_setLength', TYPES.undefined, (scope, decl, { generate, exprStmt }) => {
    exprStmt(scope, Call('porf_arr_set_len', [ rawPtr(generate(scope, decl.arguments[0])), Convert(T.u32, rawNum(generate(scope, decl.arguments[1])), 0) ], T.none));
    return JvConst(TYPES.undefined, 0);
  });

  comptime('__Porffor_printStatic', TYPES.undefined, (scope, decl, { printStaticStr }) => {
    const str = decl.arguments[0].value;
    const out = printStaticStr(scope, str);
    out.push(JvConst(TYPES.undefined, 0));
    return out;
  });

  comptime('__Porffor_type', TYPES.number, (scope, decl, { generate, getNodeType, knownType }) => {
    const type = knownType(scope, getNodeType(scope, decl.arguments[0]));
    if (type != null) return Const(T.i32, type);
    return JvType(generate(scope, decl.arguments[0]));
  });

  comptime('__Porffor_as', undefined, (scope, decl, { generate }) => {
    const typeArg = decl.arguments[1];
    if (typeArg?.type === 'Identifier' && typeArg.name.startsWith('__Porffor_TYPES_')) {
      return Box(generate(scope, decl.arguments[0]), Const(T.i32, TYPES[typeArg.name.slice('__Porffor_TYPES_'.length)]));
    }

    return Box(generate(scope, decl.arguments[0]), generate(scope, typeArg));
  });

  // Porffor.call(func, argArray, this, newTarget)
  comptime('__Porffor_call', undefined, (scope, decl, { generate, createThisArg }) => {
    const noNewTarget = decl.arguments[3].value === null ||
      (decl.arguments[3].type === 'Identifier' && decl.arguments[3].name === 'undefined');
    const newTarget = noNewTarget ? null : generate(scope, decl.arguments[3]);
    const thisArg = decl.arguments[2].value === null
      ? createThisArg(scope, noNewTarget
        ? { type: 'CallExpression', callee: decl.arguments[0], arguments: [] }
        : { type: 'NewExpression', callee: decl.arguments[3], arguments: [], _new: true, _forceCreateThis: true })
      : generate(scope, decl.arguments[2]);

    return CallDynamic(generate(scope, decl.arguments[0]), thisArg, [], newTarget, generate(scope, decl.arguments[1]));
  });

  // Porffor.callThis(func, this, ...args)
  comptime('__Porffor_callThis', undefined, (scope, decl, { generate }) => generate(scope, {
    type: 'CallExpression',
    callee: decl.arguments[0],
    arguments: decl.arguments.slice(2),
    _thisArg: decl.arguments[1]
  }));

  // compile-time aware console.log to optimize fast paths
  // todo: this breaks console.group, etc - disable this if those are used but edge case for now
  comptime('__console_log', TYPES.undefined, (scope, decl, { generate, getNodeType, knownType, printStaticStr, exprStmt }) => {
    const slow = () => {
      decl._noComptime = true;
      return generate(scope, decl);
    };
    const fast = (name, before = '', after = '\n') => {
      if (before) for (const x of printStaticStr(scope, before)) exprStmt(scope, x);
      if (name) exprStmt(scope, generate(scope, {
          ...decl,
          callee: {
            type: 'Identifier',
            name
          }
        }));
      if (after) for (const x of printStaticStr(scope, after)) exprStmt(scope, x);
      return JvConst(TYPES.undefined, 0);
    };

    if (decl.arguments.length === 0) return fast();
    if (decl.arguments.length !== 1 || decl.arguments[0].type === 'SpreadElement') return slow();

    const type = knownType(scope, getNodeType(scope, decl.arguments[0]));

    // if we know the type skip the entire print logic, use type's func directly
    if (type === TYPES.string || type === TYPES.bytestring) {
      return fast('__Porffor_printString');
    } else if (type === TYPES.number) {
      return fast('__Porffor_print');
    }

    // one arg, skip most of console to avoid rest arg etc
    return fast('__Porffor_consolePrint');
  });

  PrecompiledBuiltins.BuiltinFuncs(_);

  return _;
};
