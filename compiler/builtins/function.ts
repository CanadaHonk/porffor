// `eval` is invalid syntax so work around
export const _eval = (): never => {
  throw new SyntaxError('Dynamic code evaluation is not supported');
};

export { _eval as eval };

export const Function = function (_argc: i32): Function {
  if (_argc == 0) return function anonymous() {};
  throw new SyntaxError('Dynamic code evaluation is not supported');
};

export const __Porffor_function_setName = (fn: any, key: any, prefix: any): void => {
  let name: any = key;
  if (Porffor.type(key) == Porffor.TYPES.symbol) {
    const description: any = (key as Symbol).description;
    name = description === undefined ? '' : '[' + description + ']';
  }

  __Porffor_object_define(__Porffor_object_underlying(fn), 'name', prefix + name, 0b0010);
};

export const __Function_prototype_toString = function (this: Function): bytestring {
  let name: bytestring = '';
  if (Porffor.type(this as any) == Porffor.TYPES.function) name = __Porffor_funcLut_name(this);
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(this as any) == Porffor.TYPES.proxy) if (!__Porffor_proxy_isCallable(this)) throw new TypeError("Function.prototype.toString expects 'this' to be a Function");
  }

  const out: bytestring = Porffor.malloc(name.length + 64);
  Porffor.IR.storeI32(out, 0, 0);

  Porffor.bytestring.appendStr(out, 'function ');
  Porffor.bytestring.appendStr(out, name);
  Porffor.bytestring.appendStr(out, '() { [native code] }');
  return out;
};

// %ThrowTypeError%, sloppy functions read null
export const __Function_prototype_caller$get = function (this: any): null {
  if (Porffor.type(this) == Porffor.TYPES.function && (__Porffor_funcLut_flags(this) & 0b1000) != 0) return null;
  throw new TypeError("'caller' and 'arguments' cannot be accessed on strict functions");
};
export const __Function_prototype_arguments$get = function (this: any): null { return Porffor.callThis(__Function_prototype_caller$get, this); };

// 7.3.20 CreateListFromArrayLike (obj)
// https://tc39.es/ecma262/#sec-createlistfromarraylike
export const __ecma262_CreateListFromArrayLike = (obj: any): any[] => {
  if (!Porffor.object.isObject(obj)) throw new TypeError('CreateListFromArrayLike called on non-object');
  const len: i32 = __Porffor_array_lengthOf(obj);
  const out: any[] = Porffor.array.new(len);
  for (let i: i32 = 0; i < len; i++) Porffor.array.fastPush(out, obj[i]);
  return out;
};

export const __Function_prototype_apply = function (this: Function, thisArg: any, argsArray: any): any {
  return Porffor.call(this, argsArray == null ? [] : __ecma262_CreateListFromArrayLike(argsArray), thisArg, null);
};

export const __Function_prototype_call = function (this: Function, thisArg: any, ...args: any[]): any {
  return Porffor.call(this, args, thisArg, null);
};

export const __Function_prototype_Symbol_hasInstance = function (this: any, V: any): boolean {
  return __Porffor_object_ordinaryHasInstance(this, V);
};

export const __Porffor_function_boundArgs = (args: any[], callArgs: any[]): any[] => {
  const n: i32 = args.length;
  if (n == 0) return callArgs;
  const m: i32 = callArgs.length;
  const out: any[] = Porffor.array.new(n + m);
  for (let i: i32 = 0; i < n; i++) Porffor.array.fastPush(out, args[i]);
  for (let i: i32 = 0; i < m; i++) Porffor.array.fastPush(out, callArgs[i]);
  return out;
};

export const __Function_prototype_bind = function (this: Function, thisArg: any, ...args: any[]): Function {
  // capture the receiver before bound's own `this` shadows it
  const target: any = this;
  // only constructors bind to a constructor
  const bound: any = ecma262.IsConstructor(target) ? function (...callArgs: any[]) {
    // new.target passes through, bound itself maps to the target
    if (new.target === undefined) return Porffor.call(target, __Porffor_function_boundArgs(args, callArgs), thisArg, undefined);
    return Porffor.call(target, __Porffor_function_boundArgs(args, callArgs), null, new.target === bound ? target : new.target);
  } : (...callArgs: any[]) => Porffor.call(target, __Porffor_function_boundArgs(args, callArgs), thisArg, undefined);

  let name: any;
  let length: number = 0;
  if (Porffor.fastAnd(Porffor.type(target) == Porffor.TYPES.function, __Porffor_object_underlyingPtr(target) == 0)) {
    name = __Porffor_funcLut_name(target);
    length = __Porffor_funcLut_length(target) - args.length;
  } else {
    // chained binds see the bound name and length
    name = (target as any).name;
    const lengthDesc: any = Object.getOwnPropertyDescriptor(target, 'length');
    if (lengthDesc !== undefined && Porffor.type(lengthDesc.value) == Porffor.TYPES.number) length = ecma262.ToIntegerOrInfinity(lengthDesc.value) - args.length;
  }
  if ((Porffor.type(name) | 0b10000000) != Porffor.TYPES.bytestring) name = '';
  if (length < 0) length = 0;

  const underlying: any = __Porffor_object_underlyingOfBound(bound);
  __Porffor_object_slotWrite(underlying, 0, length);
  __Porffor_object_slotWrite(underlying, 1, 'bound ' + name);
  return bound;
};
