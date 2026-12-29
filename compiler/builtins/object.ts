export const Object = function (value: any): object | symbol | bigint {
  if (value == null) {
    // if nullish, return new empty object
    return Porffor.object.new();
  }

  // primitives into primitive objects
  if ((Porffor.type(value) | 0b10000000) == Porffor.TYPES.bytestring) return new String(value);
  if (Porffor.type(value) == Porffor.TYPES.number) return new Number(value);
  if (Porffor.type(value) == Porffor.TYPES.boolean) return new Boolean(value);

  // return input
  return value;
};

// proxies enumerate through their ownKeys and getOwnPropertyDescriptor traps
export const __Porffor_proxy_keys = (proxy: any, kind: i32): any[] => {
  const keys: any[] = __Porffor_proxy_ownKeys(proxy);
  const out: any[] = Porffor.array.new(4);
  for (let i: i32 = 0; i < keys.length; i++) {
    const key: any = keys[i];
    const isSymbol: boolean = Porffor.type(key) == Porffor.TYPES.symbol;
    if (kind == 2) {
      if (isSymbol) Porffor.array.fastPush(out, key);
      continue;
    }
    if (isSymbol) continue;
    if (kind == 0) {
      const desc: any = __Porffor_proxy_getOwnPropertyDescriptor(proxy, key);
      if (desc === undefined || !desc.enumerable) continue;
    }
    Porffor.array.fastPush(out, key);
  }
  return out;
};

export const __Porffor_object_ownKeys = (_obj: any, kind: i32): any[] => {
  const out: any[] = Porffor.array.new(4);
  const wantStrings: boolean = (kind & 1) != 0;
  const wantSymbols: boolean = (kind & 2) != 0;
  const enumerableOnly: boolean = (kind & 4) != 0;
  const wantIndices: boolean = Porffor.fastAnd(wantStrings, (kind & 8) == 0);

  const indices: any[] = Porffor.array.new(4);
  let indicesLen: i32 = 0;
  if (Porffor.fastAnd(wantIndices, Porffor.type(_obj) == Porffor.TYPES.array)) {
    const arrayLen: i32 = (_obj as any[]).length;
    for (let j: i32 = 0; j < arrayLen; j++) {
      if (__Porffor_array_has(_obj as any[], j)) indices[indicesLen++] = j;
    }
  }

  const taType: i32 = Porffor.type(_obj);
  if (Porffor.fastAnd(wantIndices, taType >= Porffor.TYPES.uint8clampedarray, taType <= Porffor.TYPES.float64array)) {
    const taLen: i32 = __Porffor_typedArray_length(_obj);
    for (let j: i32 = 0; j < taLen; j++) indices[indicesLen++] = j;
  }
  if (Porffor.fastAnd(wantStrings, __Porffor_object_isStringType(taType))) {
    const stringLen: i32 = Porffor.IR.loadI32(_obj, 0);
    for (let j: i32 = 0; j < stringLen; j++) indices[indicesLen++] = j;
  }
  const denseLen: i32 = indicesLen;

  const obj: any = Porffor.fastAnd(wantStrings, !enumerableOnly) ? __Porffor_object_underlying(_obj) : __Porffor_object_underlyingToRead(_obj, taType);
  if (Porffor.fastAnd(Porffor.type(obj) == Porffor.TYPES.object, Porffor.IR.ptr(obj) != 0)) {
    const size: i32 = __Porffor_object_size(obj);

    if (wantIndices) {
      let last: i32 = denseLen == 0 ? 0 : indices[denseLen - 1];
      let sorted: boolean = true;
      for (let n: i32 = 0; n < size; n++) {
        const key: any = __Porffor_object_slotKey(obj, n);
        if (Porffor.type(key) == Porffor.TYPES.symbol) continue;
        const flags: i32 = __Porffor_object_slotFlags(obj, n);
        if (flags & 0b10000) continue;
        if (enumerableOnly) if ((flags & 0b0100) == 0) continue;

        const index: i32 = __Porffor_array_propertyKeyIndex(key);
        if (index != -1) {
          if (Porffor.fastAnd(taType == Porffor.TYPES.stringobject, index < denseLen)) continue;
          if (index < last) sorted = false;
          last = index;
          indices[indicesLen++] = index;
        }
      }
      if (!sorted) {
        const entries: i32 = Porffor.IR.loadI32(indices, 4);
        Porffor.c`qsort(MEM + (u32)${entries}, (size_t)${indicesLen}, sizeof(jsbits), porf_num_cmp);`;
      }
    }

    let i: i32 = 0;
    for (let k: i32 = 0; k < indicesLen; k++) out[i++] = Porffor.callThis(__Number_prototype_toString, indices[k]);

    if (wantStrings) {
      for (let n: i32 = 0; n < size; n++) {
        const key: any = __Porffor_object_slotKey(obj, n);
        if (Porffor.type(key) == Porffor.TYPES.symbol) continue;
        const flags: i32 = __Porffor_object_slotFlags(obj, n);
        if (flags & 0b10000) continue;
        if (enumerableOnly) if ((flags & 0b0100) == 0) continue;

        if (__Porffor_array_propertyKeyIndex(key) == -1) out[i++] = key;
      }
    }

    if (wantSymbols) {
      for (let n: i32 = 0; n < size; n++) {
        const key: any = __Porffor_object_slotKey(obj, n);
        if (Porffor.type(key) != Porffor.TYPES.symbol) continue;
        const flags: i32 = __Porffor_object_slotFlags(obj, n);
        if (flags & 0b10000) continue;
        if (enumerableOnly) if ((flags & 0b0100) == 0) continue;

        out[i++] = key;
      }
    }

    out.length = i;
    return out;
  }

  for (let k: i32 = 0; k < denseLen; k++) out[k] = Porffor.callThis(__Number_prototype_toString, indices[k]);
  out.length = denseLen;
  return out;
};

// straight from the shape: keys (0), values (1) or pairs (2), undefined when getters could run
export const __Porffor_object_shapeList = (obj: any, what: i32): any => {
  if (Porffor.type(obj) != Porffor.TYPES.object) return undefined;
  if (Porffor.IR.ptr(obj) == 0) return undefined;
  const shape: i32 = Porffor.IR.loadU16(obj, 6);
  if (shape == 0) return undefined;
  const size: i32 = Porffor.IR.loadU16(obj, 0);
  if (size != 0) if ((__Porffor_object_shapeKind(shape) & (what == 0 ? 0b001 : 0b011)) != 0) return undefined;

  const out: any[] = Porffor.array.new(size);
  for (let n: i32 = 0; n < size; n++) {
    const d: i32 = __Porffor_object_shapeDescriptors(shape) + 8 + n * 12;
    const keyType: i32 = Porffor.IR.loadU8(d, 9);
    if (keyType == Porffor.TYPES.symbol) continue;
    if ((Porffor.IR.loadU8(d, 8) & 0b10100) != 0b00100) continue;
    const key: any = Porffor.as(Porffor.IR.loadI32(d, 4), keyType);
    if (what == 0) Porffor.array.fastPush(out, key);
      else if (what == 1) Porffor.array.fastPush(out, __Porffor_object_slotValue(obj, n));
      else {
        const entry: any[] = Porffor.array.new(2);
        Porffor.array.fastPush(entry, key);
        Porffor.array.fastPush(entry, __Porffor_object_slotValue(obj, n));
        Porffor.array.fastPush(out, entry);
      }
  }
  return out;
};

export const __Object_keys = (obj: any): (string | bytestring)[] => {
  const list: any = __Porffor_object_shapeList(obj, 0);
  if (list !== undefined) return list;
  if (obj == null) throw new TypeError('Argument is nullish, expected object');
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_keys(obj, 0);
  }

  return __Porffor_object_ownKeys(obj, 0b101);
};

export const __Object_values = (obj: any): any[] => {
  const list: any = __Porffor_object_shapeList(obj, 1);
  if (list !== undefined) return list;
  if (obj == null) throw new TypeError('Argument is nullish, expected object');

  const keys: any[] = __Object_keys(obj);
  const size: i32 = keys.length;
  const out: any[] = Porffor.array.new(size);

  out.length = size;
  for (let i: i32 = 0; i < size; i++) out[i] = __Porffor_object_get(obj, keys[i]);
  return out;
};

export const __Object_entries = (obj: any): [ string | bytestring, any ][] => {
  const list: any = __Porffor_object_shapeList(obj, 2);
  if (list !== undefined) return list;
  const keys: any[] = __Object_keys(obj);
  const size: i32 = keys.length;
  const out: any[] = Porffor.array.new(size);

  out.length = size;

  for (let i: i32 = 0; i < size; i++) {
    const entry: any[] = Porffor.array.new(2);

    entry.length = 2;
    entry[0] = keys[i];
    entry[1] = __Porffor_object_get(obj, keys[i]);

    out[i] = entry;
  }

  return out;
};

export const __Object_fromEntries = (iterable: any): object => {
  const out: object = {};

  for (const x of iterable) {
    if (!Porffor.object.isObject(x)) throw new TypeError('Iterator contains non-object');
    __Porffor_object_define(out, ecma262.ToPropertyKey(x[0]), x[1], 0b1110);
  }

  return out;
};


export const __Object_prototype_hasOwnProperty = function (this: any, prop: any): boolean {
  const p: any = ecma262.ToPropertyKey(prop);
  if (this == null) throw new TypeError('Argument is nullish, expected object');
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(this) == Porffor.TYPES.proxy) return __Porffor_proxy_getOwnPropertyDescriptor(this, p) !== undefined;
  }

  if (Porffor.type(this) == Porffor.TYPES.object) {
    const at: i32 = __Porffor_object_keyIndex(this, p);
    if (at != -1) return at != 0;
    return __Porffor_object_find(this, p, __Porffor_object_hash(p)) != 0;
  }

  if (Porffor.fastAnd(Porffor.type(this) >= Porffor.TYPES.uint8clampedarray, Porffor.type(this) <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(p);
    if (Porffor.type(n) == Porffor.TYPES.number) return __Porffor_typedArray_validIndex(this, n);
  }

  if (Porffor.type(this) == Porffor.TYPES.array) {
    const idx: i32 = __Porffor_array_propertyKeyIndex(p);
    if (idx != -1) {
      if (__Porffor_object_find(__Porffor_object_underlyingIfAny(this), p, __Porffor_object_hash(p)) != 0) return true;
      return __Porffor_array_has(this as any[], idx);
    }
    if (__Porffor_array_isLengthKey(p)) return true;
  }

  if (__Porffor_object_isStringType(Porffor.type(this))) if (__Porffor_string_ownGet(this, p) !== undefined) return true;

  return __Porffor_object_find(__Porffor_object_underlyingToRead(this, Porffor.type(this)), p, __Porffor_object_hash(p)) != 0;
};

export const __Object_hasOwn = (obj: any, prop: any): boolean => {
  if (obj == null) throw new TypeError('Argument is nullish, expected object');
  return Porffor.callThis(__Object_prototype_hasOwnProperty, obj, prop);
};

export const __Porffor_object_in = (obj: any, prop: any): boolean => {
  if (!Porffor.object.isObject(obj)) throw new TypeError("Cannot use 'in' operator to search for a property in a primitive");
  let seen: boolean = false;
  if (Porffor.type(obj) == Porffor.TYPES.object) if (Porffor.IR.ptr(obj) != 0) {
    const at: i32 = __Porffor_object_keyIndex(obj, prop);
    if (at > 0) return true;
    seen = at == 0;
    if (seen) if (__Porffor_object_knownAbsent(obj)) return false;
  }
  const start: any = obj;
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_has(obj, ecma262.ToPropertyKey(prop));
  }

  if (Porffor.fastAnd(Porffor.type(obj) >= Porffor.TYPES.uint8clampedarray, Porffor.type(obj) <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(ecma262.ToPropertyKey(prop));
    if (Porffor.type(n) == Porffor.TYPES.number) return __Porffor_typedArray_validIndex(obj, n);
  }

  if (Porffor.callThis(__Object_prototype_hasOwnProperty, obj, prop)) {
    return true;
  }

  let lastProto: any = obj;
  while (true) {
    obj = Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj));
    if (Porffor.comptime.flag`hasFunc.Proxy`) {
      if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_has(obj, ecma262.ToPropertyKey(prop));
    }
    if (Porffor.fastOr(obj == null, Porffor.IR.ptr(obj) == Porffor.IR.ptr(lastProto))) break;

    if (Porffor.callThis(__Object_prototype_hasOwnProperty, obj, prop)) return true;
    lastProto = obj;
  }

  if (seen) __Porffor_object_learnAbsent(start, prop);
  return false;
};

// 13.10.2 InstanceofOperator (V, target)
// https://tc39.es/ecma262/#sec-instanceofoperator
export const __Porffor_object_hasInstanceUsed = (): void => {};

export const __Porffor_object_instanceof = (obj: any, constr: any): boolean => {
  let proto: i32 = 0;
  if (Porffor.type(constr) == Porffor.TYPES.function) proto = __Porffor_object_instanceProto(constr);
  if (proto == 0) {
    if (!Porffor.object.isObject(constr)) throw new TypeError('instanceof right-hand side is not an object');

    // only programs mentioning Symbol.hasInstance can override it
    if (Porffor.comptime.flag`hasFunc.__Porffor_object_hasInstanceUsed`) {
      const handler: any = constr[Symbol.hasInstance];
      if (handler === __Function_prototype_Symbol_hasInstance) {
        __Porffor_object_instanceProtoLearn(constr);
        return __Porffor_object_ordinaryHasInstance(constr, obj);
      }
      if (handler != null) return !!Porffor.callThis(handler, constr, obj);
    }
    if (Porffor.type(constr) != Porffor.TYPES.function) throw new TypeError('instanceof right-hand side is not a function');

    __Porffor_object_instanceProtoLearn(constr);
    return __Porffor_object_ordinaryHasInstance(constr, obj);
  }

  if (!Porffor.object.isObject(obj)) return false;
  return __Porffor_object_inherits(obj, Porffor.as(proto, Porffor.TYPES.object));
};

// 7.3.22 OrdinaryHasInstance (C, O)
// https://tc39.es/ecma262/#sec-ordinaryhasinstance
export const __Porffor_object_ordinaryHasInstance = (constr: any, obj: any): boolean => {
  if (Porffor.fastOr(Porffor.type(constr) != Porffor.TYPES.function, !Porffor.object.isObject(obj))) return false;

  const checkProto: any = constr.prototype;
  if (!Porffor.object.isObject(checkProto)) throw new TypeError('instanceof prototype is not an object');
  return __Porffor_object_inherits(obj, checkProto);
};

export const __Porffor_object_inherits = (obj: any, proto: any): boolean => {
  let state: i32 = 0;
  const objectProto: i32 = Porffor.IR.ptr(__Object_prototype);
  Porffor.c`if (${obj}.type == 7 && ${proto}.type == 7) {
    u32 o = (u32)${obj}.val;
    const u32 p = (u32)${proto}.val;
    while (MEM[o + 5] == 7) {
      const u32 next = *(const u32*)(MEM + o + 8);
      if (next == p) { ${state} = 1; break; }
      if (next == 0 || next == o) { ${state} = 2; break; }
      o = next;
    }
    if (${state} == 0 && MEM[o + 5] == 0) ${state} = p == (u32)${objectProto} ? 1 : 2;
  }`;
  if (state != 0) return state == 1;

  let lastProto: any = obj;
  while (true) {
    obj = Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj));
    if (Porffor.fastOr(obj == null, Porffor.IR.ptr(obj) == Porffor.IR.ptr(lastProto))) break;

    if (obj === proto) return true;
    lastProto = obj;
  }

  return false;
};

// instanceof a builtin constructor, proto is 0 if nothing read its prototype
export const __Porffor_object_instanceofType = (obj: any, type: i32, proto: i32): boolean => {
  const t: i32 = Porffor.type(obj);
  if (t == type) {
    // nothing set on it, or on any other of its type
    let changed: i32 = 0;
    if (t == Porffor.TYPES.array) changed = Porffor.IR.loadI32(obj, 12);
      else Porffor.c`${changed} = porf_own_props[(u32)${t} & 255u];`;
    if (changed == 0) return true;
  }
  if (t == Porffor.TYPES.object) if (Porffor.IR.ptr(obj) != 0) if (Porffor.IR.loadU8(obj, 5) == Porffor.TYPES.undefined) return false;
  return __Porffor_object_instanceofTypeWalk(obj, type, proto);
};

export const __Porffor_object_instanceofTypeWalk = (obj: any, type: i32, proto: i32): boolean => {
  if (!Porffor.object.isObject(obj)) return false;

  while (true) {
    const t: i32 = Porffor.type(obj);
    let ptr: i32 = Porffor.IR.ptr(obj);
    if (t != Porffor.TYPES.object) ptr = Porffor.IR.ptr(__Porffor_object_underlyingIfAny(obj));

    let next: i32 = 0;
    let nextType: i32 = Porffor.TYPES.undefined;
    if (ptr != 0) {
      next = Porffor.IR.loadI32(ptr, 8);
      nextType = Porffor.IR.loadU8(ptr, 5);
    }
    if (nextType == Porffor.TYPES.undefined) {
      if (t == type) return true;
      if (t == Porffor.TYPES.object) return false;
      obj = __Porffor_object_getHiddenPrototype(t);
      next = Porffor.IR.ptr(obj);
      nextType = Porffor.type(obj);
    } else obj = Porffor.as(next, nextType);

    if (next == 0) return false;
    if (Porffor.fastAnd(next == proto, nextType == Porffor.TYPES.object)) return true;
  }
};

export const __Object_assign = <T>(target: T, ...sources: any[]): T | NumberObject | StringObject | BooleanObject => {
  target = ecma262.ToObject(target);

  for (let src of sources) {
    if (src == null) continue;

    if (Porffor.comptime.flag`hasFunc.Proxy`) {
      if (Porffor.type(src) == Porffor.TYPES.proxy) {
        for (const key of __Porffor_proxy_ownKeys(src)) {
          const desc: any = __Porffor_proxy_getOwnPropertyDescriptor(src, key);
          if (desc !== undefined && desc.enumerable) target[key] = __Porffor_proxy_get(src, key, src);
        }
        continue;
      }
    }

    if (Porffor.type(src) == Porffor.TYPES.array) {
      const arrayLen: i32 = (src as any[]).length;
      for (let j: i32 = 0; j < arrayLen; j++) {
        if (!__Porffor_array_has(src as any[], j)) continue;
        target[Porffor.callThis(__Number_prototype_toString, j)] = (src as any[])[j];
      }
    }

    if (__Porffor_object_isStringType(Porffor.type(src)) || Porffor.fastAnd(Porffor.type(src) >= Porffor.TYPES.uint8clampedarray, Porffor.type(src) <= Porffor.TYPES.float64array)) {
      for (const key of __Porffor_object_ownKeys(src, 0b111)) target[key] = src[key];
      continue;
    }

    src = __Porffor_object_underlying(src);
    if (Porffor.type(src) == Porffor.TYPES.object) {
      const plain: boolean = Porffor.type(target) == Porffor.TYPES.object;
      if (plain) if (__Porffor_object_merge(target, src)) continue;
      const from: i32 = plain ? Porffor.IR.loadU16(target, 6) : 0;
      const had: i32 = plain ? __Porffor_object_size(target) : 0;
      const size: i32 = __Porffor_object_size(src);
      // indexes go first, wherever they were added
      let indexed: boolean = false;
      for (let n: i32 = 1; n < size; n++) {
        const key: any = __Porffor_object_slotKey(src, n);
        if (Porffor.type(key) == Porffor.TYPES.bytestring) if (Porffor.IR.loadU8(key, 4) <= 57) if (__Porffor_array_propertyKeyIndex(key) != -1) {
          indexed = true;
          break;
        }
      }
      if (indexed) {
        for (const key of __Porffor_object_ownKeys(src, 0b111)) target[key] = __Porffor_object_get(src, key);
        continue;
      }

      for (let n: i32 = 0; n < size; n++) {
        if ((__Porffor_object_slotFlags(src, n) & 0b0100) == 0) continue; // not enumerable

        target[__Porffor_object_slotKey(src, n)] = __Porffor_object_slotRead(src, n, src);
      }
      if (from != 0) __Porffor_object_mergeLearn(target, src, from, had);
    }
  }

  return target;
};

export const __Object_prototype_propertyIsEnumerable = function (this: any, prop: any): boolean {
  const p: any = ecma262.ToPropertyKey(prop);
  if (this == null) throw new TypeError('Argument is nullish, expected object');
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(this) == Porffor.TYPES.proxy) {
      const desc: any = __Porffor_proxy_getOwnPropertyDescriptor(this, p);
      return desc !== undefined && desc.enumerable;
    }
  }
  if (Porffor.fastAnd(Porffor.type(this) >= Porffor.TYPES.uint8clampedarray, Porffor.type(this) <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(p);
    if (Porffor.type(n) == Porffor.TYPES.number) return __Porffor_typedArray_validIndex(this, n);
  }

  if (Porffor.type(this) == Porffor.TYPES.object) {
    const slot: i32 = __Porffor_object_find(this, p, __Porffor_object_hash(p));
    if (slot == 0) return false;

    return (__Porffor_object_slotFlags(this, slot - 1) & 0b0100) != 0;
  }

  if (Porffor.type(this) == Porffor.TYPES.array) {
    const idx: i32 = __Porffor_array_propertyKeyIndex(p);
    if (idx != -1) {
      const obj: any = __Porffor_object_underlyingIfAny(this);
      const slot: i32 = __Porffor_object_find(obj, p, __Porffor_object_hash(p));
      if (slot != 0) return (__Porffor_object_slotFlags(obj, slot - 1) & 0b0100) != 0;
      return __Porffor_array_has(this as any[], idx);
    }
  }

  if (__Porffor_object_isStringType(Porffor.type(this))) if (__Porffor_string_ownGet(this, p) !== undefined) return p != 'length';

  const obj: any = __Porffor_object_underlyingToRead(this, Porffor.type(this));
  const slot: i32 = __Porffor_object_find(obj, p, __Porffor_object_hash(p));
  return slot != 0 && (__Porffor_object_slotFlags(obj, slot - 1) & 0b0100) != 0;
};


export const __Object_is = (x: any, y: any): boolean => {
  if (x === y) {
    if (x === 0) {
      // check +0 vs -0
      return 1 / x == 1 / y;
    }

    return true;
  }

  // check NaN
  if (Porffor.type(x) == Porffor.TYPES.number && Number.isNaN(x)) {
    return Number.isNaN(y);
  }

  return false;
};


export const __Object_preventExtensions = <T>(obj: T): T => {
  Porffor.object.preventExtensions(obj);
  return obj;
};

export const __Object_isExtensible = (obj: any): boolean => {
  if (!Porffor.object.isObject(obj)) {
    return false;
  }

  return !Porffor.object.isInextensible(obj);
};


export const __Object_freeze = <T>(obj: T): T => {
  // make inextensible
  Porffor.object.preventExtensions(obj);

  // make all properties non-configurable and non-writable (if data descriptor)
  Porffor.object.overrideAllFlags(obj, 0b0000, 0b10101);
  if (Porffor.type(obj) == Porffor.TYPES.array) __Porffor_array_mark(obj, 0b0110);
  __Porffor_object_markAllSetKeys(obj);

  return obj;
};

export const __Object_isFrozen = (obj: any): boolean => {
  if (!Porffor.object.isObject(obj)) {
    return true;
  }

  // check obj is inextensible
  if (!Porffor.object.isInextensible(obj)) {
    return false;
  }

  if (Porffor.type(obj) == Porffor.TYPES.array) if (__Porffor_array_fixed(obj as any[]) != 2) if (__Porffor_array_anyElement(obj as any[])) return false;

  // check all properties are non-configurable and non-writable (if data descriptor)
  return Porffor.object.checkAllFlags(obj, 0b1010, 0b0010, 0, 0);
};


export const __Object_seal = <T>(obj: T): T => {
  // make inextensible
  Porffor.object.preventExtensions(obj);

  // make all properties non-configurable
  Porffor.object.overrideAllFlags(obj, 0b0000, 0b11101);
  if (Porffor.type(obj) == Porffor.TYPES.array) __Porffor_array_mark(obj, 0b0110);

  return obj;
};

export const __Object_isSealed = (obj: any): boolean => {
  if (!Porffor.object.isObject(obj)) {
    return true;
  }

  // check obj is inextensible
  if (!Porffor.object.isInextensible(obj)) {
    return false;
  }

  if (Porffor.type(obj) == Porffor.TYPES.array) if (__Porffor_array_fixed(obj as any[]) == 0) if (__Porffor_array_anyElement(obj as any[])) return false;

  // check all properties are non-configurable
  return Porffor.object.checkAllFlags(obj, 0b0010, 0b0010, 0, 0);
};


export const __Object_getOwnPropertyDescriptor = (obj: any, prop: any): object | undefined => {
  if (obj == null) throw new TypeError('Argument is nullish, expected object');
  const p: any = ecma262.ToPropertyKey(prop);
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_getOwnPropertyDescriptor(obj, p);
  }
  if (Porffor.fastAnd(Porffor.type(obj) >= Porffor.TYPES.uint8clampedarray, Porffor.type(obj) <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(p);
    if (Porffor.type(n) == Porffor.TYPES.number) {
      if (!__Porffor_typedArray_validIndex(obj, n)) return undefined;
      return { value: obj[n], writable: true, enumerable: true, configurable: true };
    }
  }

  const arr: any[] = obj as any[];
  let idx: i32 = -1;

  if (Porffor.type(obj) == Porffor.TYPES.array) {
    idx = __Porffor_array_propertyKeyIndex(p);
  }

  if (Porffor.type(obj) == Porffor.TYPES.array) if (__Porffor_array_isLengthKey(p)) __Porffor_array_lengthEntry(arr);
  if (__Porffor_object_isStringType(Porffor.type(obj))) {
    const own: any = __Porffor_string_ownGet(obj, p);
    if (own !== undefined) {
      const out: object = {};
      out.value = own;
      out.writable = false;
      out.enumerable = Porffor.type(own) != Porffor.TYPES.number;
      out.configurable = false;
      return out;
    }
  }
  obj = __Porffor_object_underlyingToRead(obj, Porffor.type(obj));
  const slot: i32 = __Porffor_object_find(obj, p, __Porffor_object_hash(p));
  if (slot == 0) {
    if (idx != -1) {
      if (!__Porffor_array_has(arr, idx)) return undefined;
      const fixed: i32 = __Porffor_array_fixed(arr);
      return { value: arr[idx], writable: fixed != 2, enumerable: true, configurable: fixed == 0 };
    }

    return undefined;
  }

  const tail: i32 = __Porffor_object_slotFlags(obj, slot - 1);
  const enumerable: boolean = !!(tail & 0b0100), configurable: boolean = !!(tail & 0b0010);
  if (tail & 0b0001) return { get: __Porffor_object_slotGetter(obj, slot - 1), set: __Porffor_object_slotSetter(obj, slot - 1), enumerable, configurable };
  return { value: __Porffor_object_slotValue(obj, slot - 1), writable: !!(tail & 0b1000), enumerable, configurable };
};

export const __Object_getOwnPropertyDescriptors = (obj: any): object => {
  if (obj == null) throw new TypeError('Argument is nullish, expected object');
  const out: object = {};

  const keys: any[] = Porffor.object.isObject(obj) ? Reflect.ownKeys(obj) : __Porffor_object_ownKeys(obj, 0b011);
  for (const x of keys) {
    out[x] = __Object_getOwnPropertyDescriptor(obj, x);
  }

  return out;
};


export const __Object_getOwnPropertyNames = (obj: any): (string | bytestring)[] => {
  if (obj == null) throw new TypeError('Argument is nullish, expected object');
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_keys(obj, 1);
  }

  return __Porffor_object_ownKeys(obj, 0b001);
};

export const __Object_getOwnPropertySymbols = (obj: any): symbol[] => {
  if (obj == null) throw new TypeError('Argument is nullish, expected object');
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) return __Porffor_proxy_keys(obj, 2);
  }

  return __Porffor_object_ownKeys(obj, 0b010);
};


export const __Object_defineProperty = <T>(target: T, prop: any, desc: any): T => {
  if (!Porffor.object.isObject(target)) throw new TypeError('Target is a non-object');
  if (!Porffor.object.isObject(desc)) throw new TypeError('Descriptor is a non-object');
  const p: any = ecma262.ToPropertyKey(prop);
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(target) == Porffor.TYPES.proxy) {
      if (!__Porffor_proxy_defineProperty(target, p, desc)) throw new TypeError('Proxy defineProperty trap returned false');
      return target;
    }
  }
  if (Porffor.fastAnd(Porffor.type(target) >= Porffor.TYPES.uint8clampedarray, Porffor.type(target) <= Porffor.TYPES.float64array)) {
    const n: any = __Porffor_typedArray_numericKey(p);
    if (Porffor.type(n) == Porffor.TYPES.number) {
      if (!__Porffor_typedArray_defineIndex(target, n, desc)) throw new TypeError('Cannot redefine typed array element');
      return target;
    }
  }

  let arrayIndex: i32 = -1;

  if (Porffor.type(target) == Porffor.TYPES.array) {
    // 10.4.2.1 [[DefineOwnProperty]] (P, Desc) of array exotic objects
    if (__Porffor_array_isLengthKey(p)) {
      __Porffor_array_defineLength(target as any[], desc);
      return target;
    }

    arrayIndex = __Porffor_array_propertyKeyIndex(p);
    if (arrayIndex != -1) if (arrayIndex >= (target as any[]).length) {
      const lengthEntry: i32 = __Porffor_array_lengthEntry(target as any[]);
      if (lengthEntry != 0) if ((Porffor.IR.loadU8(lengthEntry, 16) & 0b1000) == 0) throw new TypeError('Cannot define array index past non-writable length');
    }
  }

  // 6.2.6.5 ToPropertyDescriptor (Obj)
  const hasEnumerable: boolean = 'enumerable' in desc;
  let enumerable: any = hasEnumerable ? !!desc.enumerable : false;
  const hasConfigurable: boolean = 'configurable' in desc;
  let configurable: any = hasConfigurable ? !!desc.configurable : false;
  const hasValue: boolean = 'value' in desc;
  let value: any = hasValue ? desc.value : undefined;
  const hasWritable: boolean = 'writable' in desc;
  let writable: any = hasWritable ? !!desc.writable : false;
  const hasGet: boolean = 'get' in desc;
  let get: any = hasGet ? desc.get : undefined;
  if (hasGet) if (get !== undefined) if (Porffor.type(get) != Porffor.TYPES.function) throw new TypeError('Getter must be a function');
  const hasSet: boolean = 'set' in desc;
  let set: any = hasSet ? desc.set : undefined;
  if (hasSet) if (set !== undefined) if (Porffor.type(set) != Porffor.TYPES.function) throw new TypeError('Setter must be a function');
  if (Porffor.fastOr(hasGet, hasSet)) if (Porffor.fastOr(hasValue, hasWritable)) throw new TypeError('Descriptor cannot define both accessor and data descriptor attributes');

  let accessor: boolean = Porffor.fastOr(hasGet, hasSet);
  const existingDesc: any = __Object_getOwnPropertyDescriptor(target, p);
  if (existingDesc) {
    // generic descriptors keep the existing kind
    if (Porffor.fastAnd(!accessor, !hasValue, !hasWritable)) accessor = 'get' in existingDesc;

    // absent fields keep their existing values (if the kind does not change)
    if (!hasConfigurable) configurable = existingDesc.configurable;
    if (!hasEnumerable) enumerable = existingDesc.enumerable;

    const existingAccessor: boolean = 'get' in existingDesc;
    if (accessor) {
      if (existingAccessor) {
        if (!hasGet) get = existingDesc.get;
        if (!hasSet) set = existingDesc.set;
      }
    } else if (!existingAccessor) {
      if (!hasValue) value = existingDesc.value;
      if (!hasWritable) writable = existingDesc.writable;
    }
  }

  let flags: i32 = 0b0000;
  if (accessor) flags |= 0b0001;
  if (configurable) flags |= 0b0010;
  if (enumerable) flags |= 0b0100;
  if (writable) flags |= 0b1000;

  if (arrayIndex != -1) if (__Porffor_array_has(target as any[], arrayIndex)) {
    const fixed: i32 = __Porffor_array_fixed(target as any[]);
    if (fixed != 0) {
      if (Porffor.fastOr(accessor, (flags & 0b0110) != 0b0100, Porffor.fastAnd(fixed == 2, writable))) throw new TypeError('Cannot redefine property');
      if (fixed == 2) {
        if (!Object.is(value, (target as any[])[arrayIndex])) throw new TypeError('Cannot redefine property');
        return target;
      }
      if (writable) {
        (target as any[])[arrayIndex] = value;
        return target;
      }
    }
  }

  if (arrayIndex != -1) if (Porffor.fastAnd(!accessor, flags == 0b1110)) {
    // a default data property is kept as a dense element
    const u: any = __Porffor_object_underlying(target);
    const slot: i32 = __Porffor_object_find(u, p, __Porffor_object_hash(p));
    if (slot != 0) {
      if ((__Porffor_object_slotFlags(u, slot - 1) & 0b0010) == 0) throw new TypeError('Cannot redefine property');
      __Porffor_object_delete(u, p);
    } else if (!__Porffor_array_has(target as any[], arrayIndex)) {
      if (Porffor.object.isInextensible(u)) throw new TypeError('Cannot define property, object is inextensible');
    }

    (target as any[])[arrayIndex] = value;
    return target;
  }

  if (arrayIndex != -1) if (!__Porffor_array_has(target as any[], arrayIndex)) if (__Porffor_object_isInextensible(target)) {
    if (__Porffor_object_find(__Porffor_object_underlying(target), p, __Porffor_object_hash(p)) == 0) throw new TypeError('Cannot define property, object is inextensible');
  }

  if (accessor) Porffor.object.defineAccessor(target, p, get, set, flags);
    else Porffor.object.define(target, p, value, flags);

  if (arrayIndex != -1) {
    if (arrayIndex >= (target as any[]).length) __Porffor_array_setLength(target as any[], arrayIndex + 1);
    __Porffor_array_delete(target as any[], arrayIndex);
    __Porffor_array_mark(target, 0b0100);
  }

  return target;
};

export const __Object_defineProperties = <T>(target: T, props: any): T => {
  if (!Porffor.object.isObject(target)) throw new TypeError('Target is a non-object');

  // 20.1.2.3.1 ObjectDefineProperties (O, Properties)
  // 1. Let props be ? ToObject(Properties).
  const P: any = ecma262.ToObject(props);

  // 2. Let keys be ? props.[[OwnPropertyKeys]]().
  const keys: any[] = __Reflect_ownKeys(P);
  const keysLen: i32 = keys.length;

  // 3-4. Collect the descriptors of enumerable own props
  const descKeys: any[] = Porffor.array.new(keysLen);
  const descs: any[] = Porffor.array.new(keysLen);
  let n: i32 = 0;
  for (let i: i32 = 0; i < keysLen; i++) {
    const nextKey: any = keys[i];
    const propDesc: any = __Object_getOwnPropertyDescriptor(P, nextKey);
    if (propDesc === undefined) continue;
    if (!propDesc.enumerable) continue;

    const descObj: any = P[nextKey];
    if (!Porffor.object.isObject(descObj)) throw new TypeError('Property description must be an object');
    descKeys[n] = nextKey;
    descs[n++] = descObj;
  }

  // 5. For each element property of descriptors, do
  //   a. Perform ? DefinePropertyOrThrow(O, property.[[Key]], property.[[Descriptor]]).
  for (let i: i32 = 0; i < n; i++) __Object_defineProperty(target, descKeys[i], descs[i]);

  // 6. Return O.
  return target;
};

export const __Object_create = (proto: any, props: any): object => {
  if (!Porffor.object.isObjectOrNull(proto)) throw new TypeError('Prototype should be an object or null');

  const out: object = {};
  Porffor.object.setPrototype(out, proto);

  if (props !== undefined) __Object_defineProperties(out, props);

  return out;
};


export const __Object_groupBy = (items: any, callbackFn: any): object => {
  if (Porffor.type(callbackFn) != Porffor.TYPES.function) throw new TypeError('callbackFn is not a function');
  const out: object = {};
  Porffor.object.setPrototype(out, null);

  let i: i32 = 0;
  for (const x of items) {
    const k: any = ecma262.ToPropertyKey(callbackFn(x, i++));
    if (!__Object_hasOwn(out, k)) {
      const arr: any[] = Porffor.array.new(4);
      out[k] = arr;
    }

    Porffor.array.fastPush(out[k], x);
  }

  return out;
};



// whether for-in has inherited enumerable keys to visit
export const __Porffor_object_hasInheritedEnumerable = (obj: any): i32 => {
  // by prototype, while no chain changed
  let own: i32 = -1;
  if (Porffor.type(obj) == Porffor.TYPES.object) if (Porffor.IR.ptr(obj) != 0) {
    const protoType: i32 = Porffor.IR.loadU8(obj, 5);
    if (Porffor.fastOr(protoType == Porffor.TYPES.undefined, protoType == Porffor.TYPES.object)) own = Porffor.IR.loadI32(obj, 8);
    if (Porffor.fastAnd(own == 0, protoType == Porffor.TYPES.object)) return 0;
    if (own != -1) {
      const epoch: i32 = __Porffor_object_icEpoch() + 1;
      let none: i32 = 0;
      Porffor.c`{
        const u32* const e = porf_unlisted[(u32)${own} >> 4 & 15u];
        ${none} = e[0] == (u32)${own} && e[1] == (u32)${epoch} && (${own} == 0 || (MEM[(u32)${own} + 4] & 16) != 0);
      }`;
      if (none != 0) return 0;
    }
  }

  let proto: any = Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj));
  while (proto != null) {
    if (Porffor.type(proto) != Porffor.TYPES.object) return 1;
    const size: i32 = __Porffor_object_size(proto);
    for (let n: i32 = 0; n < size; n++) {
      if (__Porffor_object_slotFlags(proto, n) & 0b0100) if (Porffor.type(__Porffor_object_slotKey(proto, n)) != Porffor.TYPES.symbol) return 1;
    }
    proto = Porffor.object.getPrototypeWithHidden(proto, Porffor.type(proto));
  }
  if (own != -1) if (__Porffor_object_icFlagChain(obj)) {
    const epoch: i32 = __Porffor_object_icEpoch() + 1;
    Porffor.c`{ u32* const e = porf_unlisted[(u32)${own} >> 4 & 15u]; e[0] = (u32)${own}; e[1] = (u32)${epoch}; }`;
  }
  return 0;
};

// 14.7.5.9 EnumerateObjectProperties (O)
export const __Porffor_object_forInKeys = (obj: any): any[] => {
  if (obj == null) return Porffor.array.new(0);
  let none: boolean = __Porffor_object_hasInheritedEnumerable(obj) == 0;
  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(obj) == Porffor.TYPES.proxy) none = false;
  }
  if (none) {
    const list: any = __Porffor_object_shapeList(obj, 0);
    if (list !== undefined) return list;
  }
  const out: any[] = __Object_keys(obj);
  if (none) return out;

  const seen: object = {};
  for (const key of __Object_getOwnPropertyNames(obj)) __Porffor_object_add(seen, key, __Porffor_object_hash(key), 0b1110);
  let proto: any = Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj));
  while (proto != null) {
    const keys: any[] = __Object_getOwnPropertyNames(proto);
    const enumerable: any[] = __Object_keys(proto);
    // enumerable ones are in the same order
    let next: i32 = 0;
    for (let i: i32 = 0; i < keys.length; i++) {
      const key: any = keys[i];
      const visit: boolean = next < enumerable.length && enumerable[next] === key;
      if (visit) next++;
      const hash: i32 = __Porffor_object_hash(key);
      if (__Porffor_object_find(seen, key, hash) != 0) continue;
      __Porffor_object_add(seen, key, hash, 0b1110);
      if (visit) Porffor.array.fastPush(out, key);
    }
    proto = Porffor.object.getPrototypeWithHidden(proto, Porffor.type(proto));
  }
  return out;
};

export const __Object_getPrototypeOf = (obj: any): object | null => {
  if (obj == null) throw new TypeError('Object is nullish, expected object');
  return Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj));
};

export const __Object_setPrototypeOf = <T>(obj: T, proto: any): T => {
  if (obj == null) throw new TypeError('Object is nullish, expected object');
  if (!Porffor.object.isObjectOrNull(proto)) throw new TypeError('Prototype should be an object or null');
  if (!Porffor.object.isObject(obj)) return obj;

  // proxies run their own trap
  if (Porffor.type(obj) != Porffor.TYPES.proxy) {
    if (proto === Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj))) return obj;
    if (Porffor.object.isInextensible(obj)) throw new TypeError('Cannot set prototype of non-extensible object');
    if (obj === __Object_prototype) throw new TypeError('Cannot set prototype of Object.prototype');

    let p: any = proto;
    while (p != null) {
      if (p === obj) throw new TypeError('Cyclic prototype value');
      if (Porffor.type(p) == Porffor.TYPES.proxy) break;
      p = Porffor.object.getPrototypeWithHidden(p, Porffor.type(p));
    }
  }

  Porffor.object.setPrototype(obj, proto);
  return obj;
};

export const __Object_prototype___proto__$get = function (this: any): object | null {
  return __Object_getPrototypeOf(this);
};

export const __Object_prototype___proto__$set = function (this: any, proto: any): void {
  if (this == null) throw new TypeError('Object is nullish, expected object');
  if (Porffor.fastAnd(Porffor.object.isObject(this), Porffor.object.isObjectOrNull(proto))) __Object_setPrototypeOf(this, proto);
};

export const __Object_prototype_isPrototypeOf = function (this: any, obj: any): boolean {
  if (!Porffor.object.isObject(obj)) return false;
  if (this == null) throw new TypeError('This is nullish, expected object');

  let proto: any = Porffor.object.getPrototypeWithHidden(obj, Porffor.type(obj));
  while (proto != null) {
    if (this == proto) return true;
    proto = Porffor.object.getPrototypeWithHidden(proto, Porffor.type(proto));
  }

  return false;
};


export const __Object_prototype_toString = function (this: any): string | bytestring {
  // 1. If the this value is undefined, return "[object Undefined]".
  if (this === undefined) return '[object Undefined]';

  // 2. If the this value is null, return "[object Null]".
  if (this === null) return '[object Null]';

  const t: i32 = Porffor.type(this);
  let builtinTag: any = 'Object';
  if (__Array_isArray(this)) builtinTag = 'Array';
    else if (t == Porffor.TYPES.function) builtinTag = __Porffor_funcLut_coroKind(this) == 1 ? 'AsyncFunction' : 'Function';
    else if (Porffor.fastAnd(t >= Porffor.TYPES.error, t <= Porffor.TYPES.suppressederror)) builtinTag = 'Error';
    else if (Porffor.fastOr(t == Porffor.TYPES.boolean, t == Porffor.TYPES.booleanobject)) builtinTag = 'Boolean';
    else if (Porffor.fastOr(t == Porffor.TYPES.number, t == Porffor.TYPES.numberobject)) builtinTag = 'Number';
    else if (Porffor.fastOr((t | 0b10000000) == Porffor.TYPES.bytestring, t == Porffor.TYPES.stringobject)) builtinTag = 'String';
    else if (t == Porffor.TYPES.date) builtinTag = 'Date';
    else if (t == Porffor.TYPES.regexp) builtinTag = 'RegExp';

  const tag: any = this[Symbol.toStringTag];
  if (Porffor.type(tag) == Porffor.TYPES.bytestring) builtinTag = tag;
    else if (Porffor.type(tag) == Porffor.TYPES.string) builtinTag = tag;
    else if (Porffor.fastAnd(tag === undefined, __Porffor_object_getPrototypeWithHidden(this, t) === __Porffor_object_getHiddenPrototype(Porffor.TYPES.object))) {
      // builtin prototypes are built lazily: use their own toStringTag
      if (t == Porffor.TYPES.map) builtinTag = 'Map';
        else if (t == Porffor.TYPES.set) builtinTag = 'Set';
        else if (t == Porffor.TYPES.weakmap) builtinTag = 'WeakMap';
        else if (t == Porffor.TYPES.weakset) builtinTag = 'WeakSet';
        else if (t == Porffor.TYPES.weakref) builtinTag = 'WeakRef';
        else if (t == Porffor.TYPES.promise) builtinTag = 'Promise';
        else if (t == Porffor.TYPES.symbol) builtinTag = 'Symbol';
        else if (t == Porffor.TYPES.bigint) builtinTag = 'BigInt';
        else if (t == Porffor.TYPES.arraybuffer) builtinTag = 'ArrayBuffer';
        else if (t == Porffor.TYPES.sharedarraybuffer) builtinTag = 'SharedArrayBuffer';
        else if (t == Porffor.TYPES.dataview) builtinTag = 'DataView';
        else if (t == Porffor.TYPES.finalizationregistry) builtinTag = 'FinalizationRegistry';
        else if (t == Porffor.TYPES.disposablestack) builtinTag = 'DisposableStack';
        else if (t == Porffor.TYPES.asyncdisposablestack) builtinTag = 'AsyncDisposableStack';
    }

  return '[object ' + builtinTag + ']';
};

export const __Object_prototype_toLocaleString = function (this: any): any {
  if (this == null) throw new TypeError('Object.prototype.toLocaleString called on null or undefined');
  const fn: any = this.toString;
  if (Porffor.type(fn) != Porffor.TYPES.function) throw new TypeError('toString is not a function');
  return Porffor.callThis(fn, this);
};

// 20.1.3.7 Object.prototype.valueOf ()
// https://tc39.es/ecma262/#sec-object.prototype.valueof
export const __Object_prototype_valueOf = function (this: any): this | symbol | bigint {
  // 1. Return ? ToObject(this value).
  return ecma262.ToObject(this);
};

// B.2.2.2/3 Object.prototype.__defineGetter__/__defineSetter__ (P, getter)
export const __Porffor_object_defineGetterSetter = (_this: any, P: any, fn: any, setter: boolean): void => {
  // 1. Let O be ? ToObject(this value).
  const O: any = ecma262.ToObject(_this);

  // 2. If IsCallable(getter) is false, throw a TypeError exception.
  if (Porffor.type(fn) != Porffor.TYPES.function) {
    if (setter) throw new TypeError('Setter must be a function');
    throw new TypeError('Getter must be a function');
  }

  // 3. Let desc be PropertyDescriptor { [[Get]] (or [[Set]]): getter, [[Enumerable]]: true, [[Configurable]]: true }.
  const desc: object = {};
  if (setter) desc.set = fn;
    else desc.get = fn;
  desc.enumerable = true;
  desc.configurable = true;

  // 4. Let key be ? ToPropertyKey(P).
  // 5. Perform ? DefinePropertyOrThrow(O, key, desc).
  __Object_defineProperty(O, ecma262.ToPropertyKey(P), desc);
};

// B.2.2.2 Object.prototype.__defineGetter__ (P, getter)
// https://tc39.es/ecma262/#sec-object.prototype.__defineGetter__
export const __Object_prototype___defineGetter__ = function (this: any, P: any, getter: any): void {
  __Porffor_object_defineGetterSetter(this, P, getter, false);
};

// B.2.2.3 Object.prototype.__defineSetter__ (P, setter)
// https://tc39.es/ecma262/#sec-object.prototype.__defineSetter__
export const __Object_prototype___defineSetter__ = function (this: any, P: any, setter: any): void {
  __Porffor_object_defineGetterSetter(this, P, setter, true);
};

// B.2.2.4/5 Object.prototype.__lookupGetter__/__lookupSetter__ (P)
export const __Porffor_object_lookupAccessor = (_this: any, P: any, setter: boolean): any => {
  // 1. Let O be ? ToObject(this value).
  let O: any = ecma262.ToObject(_this);

  // 2. Let key be ? ToPropertyKey(P).
  const key: any = ecma262.ToPropertyKey(P);

  // 3. Repeat,
  while (true) {
    // a. Let desc be ? O.[[GetOwnProperty]](key).
    const desc: any = __Object_getOwnPropertyDescriptor(O, key);

    // b. If desc is not undefined, then
    if (desc !== undefined) {
      // i. If IsAccessorDescriptor(desc) is true, return desc.[[Get]] (or [[Set]]).
      // ii. Return undefined.
      // data descriptors have neither, unless Object.prototype does
      const fn: any = setter ? desc.set : desc.get;
      return Porffor.type(fn) == Porffor.TYPES.function ? fn : undefined;
    }

    // c. Set O to ? O.[[GetPrototypeOf]]().
    O = __Object_getPrototypeOf(O);

    // d. If O is null, return undefined.
    if (O == null) return undefined;
  }
};

// B.2.2.4 Object.prototype.__lookupGetter__ (P)
// https://tc39.es/ecma262/#sec-object.prototype.__lookupGetter__
export const __Object_prototype___lookupGetter__ = function (this: any, P: any): Function | undefined {
  return __Porffor_object_lookupAccessor(this, P, false);
};

// B.2.2.5 Object.prototype.__lookupSetter__ (P)
// https://tc39.es/ecma262/#sec-object.prototype.__lookupSetter__
export const __Object_prototype___lookupSetter__ = function (this: any, P: any): Function | undefined {
  return __Porffor_object_lookupAccessor(this, P, true);
};


export const __Porffor_object_spread = (dst: object, src: any): object => {
  if (src == null) return dst;
  if (Porffor.type(src) == Porffor.TYPES.object) if (__Porffor_object_clone(dst, src)) return dst;

  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(src) == Porffor.TYPES.proxy) {
      for (const key of __Porffor_proxy_ownKeys(src)) {
        const desc: any = __Porffor_proxy_getOwnPropertyDescriptor(src, key);
        if (desc !== undefined && desc.enumerable) Porffor.object.expr.init(dst, key, __Porffor_proxy_get(src, key, src));
      }
      return dst;
    }
  }

  if (Porffor.type(src) == Porffor.TYPES.array) {
    const arrayLen: i32 = (src as any[]).length;
    for (let j: i32 = 0; j < arrayLen; j++) {
      if (!__Porffor_array_has(src as any[], j)) continue;
      Porffor.object.expr.init(dst, Porffor.callThis(__Number_prototype_toString, j), (src as any[])[j]);
    }
  }

  if (__Porffor_object_isStringType(Porffor.type(src)) || Porffor.fastAnd(Porffor.type(src) >= Porffor.TYPES.uint8clampedarray, Porffor.type(src) <= Porffor.TYPES.float64array)) {
    for (const key of __Porffor_object_ownKeys(src, 0b111)) Porffor.object.expr.init(dst, key, src[key]);
    return dst;
  }

  src = __Porffor_object_underlying(src);
  if (Porffor.type(src) == Porffor.TYPES.object) {
    if (__Porffor_object_merge(dst, src)) return dst;
    const from: i32 = Porffor.IR.loadU16(dst, 6);
    const had: i32 = __Porffor_object_size(dst);
    const size: i32 = __Porffor_object_size(src);
    for (let n: i32 = 0; n < size; n++) {
      if ((__Porffor_object_slotFlags(src, n) & 0b0100) == 0) continue; // not enumerable

      Porffor.object.expr.init(dst, __Porffor_object_slotKey(src, n), __Porffor_object_slotRead(src, n, src));
    }
    __Porffor_object_mergeLearn(dst, src, from, had);
  }

  return dst;
};

export const __Porffor_object_rest = (dst: object, src: any, ...blocklist: any[]): object => {
  if (src == null) return dst;

  if (Porffor.comptime.flag`hasFunc.Proxy`) {
    if (Porffor.type(src) == Porffor.TYPES.proxy) {
      for (const key of __Porffor_proxy_ownKeys(src)) {
        if (Porffor.callThis(__Array_prototype_includes, blocklist, key)) continue;
        const desc: any = __Porffor_proxy_getOwnPropertyDescriptor(src, key);
        if (desc !== undefined && desc.enumerable) Porffor.object.expr.init(dst, key, __Porffor_proxy_get(src, key, src));
      }
      return dst;
    }
  }

  if (Porffor.type(src) == Porffor.TYPES.array) {
    const arrayLen: i32 = (src as any[]).length;
    for (let j: i32 = 0; j < arrayLen; j++) {
      if (!__Porffor_array_has(src as any[], j)) continue;
      const indexKey: any = Porffor.callThis(__Number_prototype_toString, j);
      if (Porffor.callThis(__Array_prototype_includes, blocklist, indexKey)) continue;
      Porffor.object.expr.init(dst, indexKey, (src as any[])[j]);
    }
  }

  if (__Porffor_object_isStringType(Porffor.type(src)) || Porffor.fastAnd(Porffor.type(src) >= Porffor.TYPES.uint8clampedarray, Porffor.type(src) <= Porffor.TYPES.float64array)) {
    for (const key of __Porffor_object_ownKeys(src, 0b111)) {
      if (!Porffor.callThis(__Array_prototype_includes, blocklist, key)) Porffor.object.expr.init(dst, key, src[key]);
    }
    return dst;
  }

  // todo: use ToPropertyKey on blocklist?
  src = __Porffor_object_underlying(src);
  if (Porffor.type(src) == Porffor.TYPES.object) {
    const size: i32 = __Porffor_object_size(src);
    const blocklistLen: i32 = blocklist.length;

    for (let n: i32 = 0; n < size; n++) {
      if ((__Porffor_object_slotFlags(src, n) & 0b0100) == 0) continue; // not enumerable

      // if key is a symbol skip it, matching __Object_keys
      const key: any = __Porffor_object_slotKey(src, n);
      if (Porffor.type(key) == Porffor.TYPES.symbol) continue;

      let blocked: boolean = false;
      for (let i: i32 = 0; i < blocklistLen; i++) {
        if (blocklist[i] === key) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      Porffor.object.expr.init(dst, key, __Porffor_object_slotRead(src, n, src));
    }
  }

  return dst;
};
