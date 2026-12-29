// map container with keys restricted to objects/symbols (identity hash), the gc
// sweep tombstones dead keys via a C mirror of __Porffor_hashIdentity - keep in sync

export const __WeakMap_prototype_has = function (this: WeakMap, key: any): boolean {
  if (!Porffor.object.isObjectOrSymbol(key)) return false;
  return Porffor.callThis(__Map_prototype_has, this as Map, key);
};

export const __WeakMap_prototype_get = function (this: WeakMap, key: any): any {
  if (!Porffor.object.isObjectOrSymbol(key)) return undefined;
  return Porffor.callThis(__Map_prototype_get, this as Map, key);
};

export const __WeakMap_prototype_set = function (this: WeakMap, key: any, value: any): this {
  if (!Porffor.object.isObjectOrSymbol(key)) throw new TypeError('Value in WeakMap needs to be an object or symbol');

  // growing can collect
  Porffor.IR.gcBarrier(this, Porffor.TYPES.weakmap);
  __Porffor_hashtableSet(this, key, value);
  // minor gcs rescan from the lowest written entry
  const index: i32 = __Porffor_hashtableLookup(this, key);
  if (index < Porffor.IR.loadI32(this, 20)) Porffor.IR.storeI32(this, 20, index);
  Porffor.IR.gcBarrier(this, Porffor.TYPES.weakmap);
  return this;
};

export const __WeakMap_prototype_delete = function (this: WeakMap, key: any): boolean {
  if (!Porffor.object.isObjectOrSymbol(key)) return false;
  return Porffor.callThis(__Map_prototype_delete, this as Map, key);
};

export const WeakMap = function (iterable: any): WeakMap {
  if (!new.target) throw new TypeError("Constructor WeakMap requires 'new'");

  const out: WeakMap = __Porffor_hashtableNew(true);
  Porffor.IR.gcBarrier(out, Porffor.TYPES.weakmap);

  if (iterable != null) for (const x of iterable) {
    if (!Porffor.object.isObject(x)) throw new TypeError('Iterator contains non-object');
    Porffor.callThis(__WeakMap_prototype_set, out, x[0], x[1]);
  }

  return out;
};

// https://github.com/tc39/proposal-upsert
export const __WeakMap_prototype_getOrInsert = function (this: WeakMap, key: any, value: any): any {
  if (!Porffor.callThis(__WeakMap_prototype_has, this, key)) {
    Porffor.callThis(__WeakMap_prototype_set, this, key, value);
  }

  return Porffor.callThis(__WeakMap_prototype_get, this, key);
};

export const __WeakMap_prototype_getOrInsertComputed = function (this: WeakMap, key: any, callbackFn: any): any {
  if (!Porffor.callThis(__WeakMap_prototype_has, this, key)) {
    Porffor.callThis(__WeakMap_prototype_set, this, key, callbackFn(key));
  }

  return Porffor.callThis(__WeakMap_prototype_get, this, key);
};

export const __Porffor_private_define = (obj: any, key: any, value: any): void => {
  if (!Porffor.object.isObject(obj)) throw new TypeError('Cannot add private element to a primitive');
  const holder: any = Porffor.type(obj) == Porffor.TYPES.object ? obj : __Porffor_object_underlying(obj);
  const hash: i32 = __Porffor_object_hash(key);
  if (__Porffor_object_find(holder, key, hash) != 0) throw new TypeError('Cannot initialize private element twice on the same object');
  if (!__Object_isExtensible(obj)) throw new TypeError('Cannot add private element to non-extensible object');
  __Porffor_object_slotWrite(holder, __Porffor_object_add(holder, key, hash, 0b11000), value);
};
// gives its shape so the site can remember it
export const __Porffor_private_check = (obj: any, key: any): i32 => {
  const holder: any = Porffor.type(obj) == Porffor.TYPES.object ? obj : __Porffor_object_underlyingIfAny(obj);
  if (holder == null || __Porffor_object_find(holder, key, __Porffor_object_hash(key)) == 0) throw new TypeError('Cannot access a private member of an object whose class did not declare it');
  return Porffor.type(obj) == Porffor.TYPES.object ? Porffor.IR.loadU16(obj, 6) : 0;
};
export const __Porffor_private_load = (obj: any, key: any): any => {
  const holder: any = __Porffor_object_underlying(obj);
  return __Porffor_object_slotRead(holder, __Porffor_object_find(holder, key, __Porffor_object_hash(key)) - 1, obj);
};
export const __Porffor_private_store = (obj: any, key: any, value: any): void => {
  const holder: any = __Porffor_object_underlying(obj);
  const i: i32 = __Porffor_object_find(holder, key, __Porffor_object_hash(key)) - 1;
  if ((__Porffor_object_slotFlags(holder, i) & 0b0001) == 0) __Porffor_object_slotWrite(holder, i, value);
    else Porffor.callThis(__Porffor_object_slotSetter(holder, i), obj, value);
};
export const __Porffor_private_in = (obj: any, key: any): boolean => {
  if (!Porffor.object.isObject(obj)) throw new TypeError("Cannot use 'in' operator to search for a private field in a primitive");
  const holder: any = Porffor.type(obj) == Porffor.TYPES.object ? obj : __Porffor_object_underlyingIfAny(obj);
  return holder != null && __Porffor_object_find(holder, key, __Porffor_object_hash(key)) != 0;
};

export const __Porffor_private_accessor = (obj: any, key: any, fn: any, setter: boolean): void => {
  const holder: any = Porffor.type(obj) == Porffor.TYPES.object ? obj : __Porffor_object_underlying(obj);
  const hash: i32 = __Porffor_object_hash(key);
  let i: i32 = __Porffor_object_find(holder, key, hash) - 1;
  if (i >= 0 && (setter ? __Porffor_object_slotSetter(holder, i) : __Porffor_object_slotGetter(holder, i)) !== undefined) throw new TypeError('Cannot initialize private element twice on the same object');
  if (setter) __Porffor_object_class_set(obj, key, fn);
    else __Porffor_object_class_get(obj, key, fn);
  i = __Porffor_object_find(holder, key, hash) - 1;
  __Porffor_object_setSlotFlags(holder, i, __Porffor_object_slotFlags(holder, i) | 0b10000);
};
