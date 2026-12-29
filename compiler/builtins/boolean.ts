// 20.3.1.1 Boolean (value)
// https://tc39.es/ecma262/#sec-boolean-constructor-boolean-value
export const Boolean = function (value: any): boolean | BooleanObject {
  // 1. Let b be ToBoolean(value).
  const b: boolean = !!value;

  // 2. If NewTarget is undefined, return b.
  if (!new.target) return b;

  const out: BooleanObject = Porffor.malloc(8);
  Porffor.IR.storeJv(out, 0, b);
  return out;
};

// 20.3.3.2 Boolean.prototype.toString ()
// https://tc39.es/ecma262/#sec-boolean.prototype.tostring
export const __Boolean_prototype_toString = function (this: boolean): 'true' | 'false' {
  // 1. Let b be ? ThisBooleanValue(this value).
  // 2. If b is true, return "true"; else return "false".
  if (Porffor.IR.ptr(this) != 0) return 'true';
  return 'false';
};

// 20.3.3.3 Boolean.prototype.valueOf ()
// https://tc39.es/ecma262/#sec-boolean.prototype.valueof
export const __Boolean_prototype_valueOf = function (this: boolean): boolean {
  // 1. Return ? ThisBooleanValue(this value).
  return Porffor.IR.ptr(this) != 0;
};
