export default () => [ false, true ].map(strict => {
  const name = strict ? '__Porffor_object_setStrict' : '__Porffor_object_set';
  const fail = message => strict ? `throw new TypeError('${message}');` : 'return value;';

  const proxySet = key => `${strict ? 'if (!' : ''}__Porffor_proxy_set(_obj, ${key}, value, _obj)${strict ? ") throw new TypeError('Cannot assign to read only property of proxy')" : ''};`;

  // writable data and adds nothing can intercept, dynamic keys can be __proto__
  const fast = dynamic => `    let slot: i32 = __Porffor_object_find(_obj, key, hash);
    if (slot != 0) {
      if ((__Porffor_object_slotFlags(_obj, slot - 1) & 0b1001) == 0b1000) {
        __Porffor_object_slotWrite(_obj, slot - 1, value);
        return value;
      }
    } else if (Porffor.fastAnd(${dynamic ? 'hash != 212292208, ' : ''}!__Porffor_object_mayHaveSetter(hash), (Porffor.IR.loadU8(_obj, 4) & 0b0001) == 0)) {
      slot = __Porffor_object_add(_obj, key, hash, 0b1110);
      __Porffor_object_slotWrite(_obj, slot, value);
      return value;
    }`;

  const ordinary = dynamic => `  let slot: i32 = __Porffor_object_find(obj, key, hash);
  if (slot == 0) {
    // builtin-typed values inherit setters and getter-only accessors from their hidden prototype
    let proto: any = trueType == Porffor.TYPES.object ? __Porffor_object_getPrototype(obj) : __Porffor_object_getPrototypeWithHidden(obj, trueType);
${dynamic ? `    if (hash == 212292208) if (Porffor.fastAnd(Porffor.strcmp(key, '__proto__'), proto !== null)) {
      if (Porffor.object.isObjectOrNull(value)) __Object_setPrototypeOf(_obj, value);
      return value;
    }
` : ''}
    if (Porffor.fastAnd(proto != null, __Porffor_object_mayHaveSetter(hash))) {
      if (Porffor.comptime.flag\`hasFunc.Proxy\`) {
        if (Porffor.type(proto) == Porffor.TYPES.proxy) {
          __Porffor_proxy_set(proto, key, value, _obj);
          return value;
        }
      }
      if (Porffor.type(proto) != Porffor.TYPES.object) proto = __Porffor_object_underlying(proto);
      let lastProto: any = proto;
      while (true) {
        if ((slot = __Porffor_object_find(proto, key, hash)) != 0) break;

        proto = __Porffor_object_getPrototype(proto);
        if (Porffor.comptime.flag\`hasFunc.Proxy\`) {
          if (Porffor.type(proto) == Porffor.TYPES.proxy) {
            __Porffor_proxy_set(proto, key, value, _obj);
            return value;
          }
        }
        if (Porffor.type(proto) != Porffor.TYPES.object) proto = __Porffor_object_underlying(proto);
        if (Porffor.fastOr(proto == null, Porffor.IR.ptr(proto) == Porffor.IR.ptr(lastProto))) break;
        lastProto = proto;
      }

      if (slot != 0) {
        const tail: i32 = __Porffor_object_slotFlags(proto, slot - 1);
        if (tail & 0b0001) {
          const set: Function = __Porffor_object_slotSetter(proto, slot - 1);
          if (Porffor.IR.ptr(set) == 0) ${fail('Cannot set property with only getter')}

          Porffor.callThis(set, _obj, value);
          return value;
        }
        if ((tail & 0b1000) == 0) ${fail('Cannot assign to read only property')}
      }
    }

    if (__Porffor_object_isInextensible(obj)) {
      ${fail('Cannot add property to inextensible object')}
    }

    slot = __Porffor_object_add(obj, key, hash, 0b1110) + 1;
  } else {
    const tail: i32 = __Porffor_object_slotFlags(obj, slot - 1);

    if (tail & 0b0001) {
      const set: Function = __Porffor_object_slotSetter(obj, slot - 1);
      if (Porffor.IR.ptr(set) == 0) ${fail('Cannot set property with only getter')}

      Porffor.callThis(set, _obj, value);
      return value;
    }

    if (!(tail & 0b1000)) {
      ${fail('Cannot modify read-only property of object')}
    }
  }

  __Porffor_object_slotWrite(obj, slot - 1, value);

  return value;`;

  return `
export const ${name} = (_obj: any, key: any, value: any): any => {
  const trueType: i32 = Porffor.type(_obj);${strict ? `
  if (Porffor.fastAnd(trueType == Porffor.TYPES.object, Porffor.IR.ptr(_obj) != 0, (Porffor.type(key) | 0b10000000) == Porffor.TYPES.bytestring)) {
    const hash: i32 = __Porffor_object_hash(key);
${fast(true)}
  }` : ''}
  if (Porffor.comptime.flag\`hasFunc.Proxy\`) {
    if (trueType == Porffor.TYPES.proxy) {
      ${proxySet('ecma262.ToPropertyKey(key)')}
      return value;
    }
  }
  let obj: any = _obj;
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    if (Porffor.fastAnd(trueType >= Porffor.TYPES.uint8clampedarray, trueType <= Porffor.TYPES.float64array)) {
      key = ecma262.ToPropertyKey(key);
      const n: any = __Porffor_typedArray_numericKey(key);
      if (Porffor.type(n) == Porffor.TYPES.number) return __Porffor_typedArray_setIndex(_obj, n, value);
    }
    if (trueType == Porffor.TYPES.regexp) if (__Porffor_object_regexLiKey(_obj, key)) if (__Porffor_object_regexLiStore(_obj, value)) return value;
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return value;
  }

  if (Porffor.IR.ptr(obj) == 0) throw new TypeError('Cannot set property of null');

  key = ecma262.ToPropertyKey(key);
  if (trueType == Porffor.TYPES.stringobject) if (__Porffor_string_ownGet(_obj, key) !== undefined) ${fail('Cannot modify read-only property of object')}
  const hash: i32 = __Porffor_object_hash(key);
  if (trueType == Porffor.TYPES.array) {
    if (__Porffor_array_isLengthKey(key)) {
      __Porffor_array_setLengthValue(_obj as any[], value, ${strict});
      return value;
    }

    const index: i32 = __Porffor_array_propertyKeyIndex(key);
    if (Porffor.fastAnd(index != -1, __Porffor_object_find(obj, key, hash) == 0)) {
      // a new index may hit setters or read-only props on the prototype chain
      if (Porffor.fastOr(__Porffor_object_indexKeysUsed() != 0, Porffor.IR.loadU8(obj, 5) != 0)) if (!__Porffor_array_has(_obj as any[], index)) if (__Porffor_object_setIndexProto(_obj, key, hash, value, ${strict})) return value;

      if (!__Porffor_array_has(_obj as any[], index)) if (__Porffor_object_isInextensible(obj)) ${fail('Cannot add property to inextensible object')}
      let arr: i32 = Porffor.IR.ptr(_obj);
      const needed: i32 = index + 1;
      const entries: i32 = __Porffor_array_ensure(arr, needed);
      if (needed > Porffor.IR.loadI32(arr, 0)) Porffor.IR.storeI32(arr, 0, needed);

      const entry: i32 = entries + index * 8;
      // 1 / an object would run its valueOf
      if (Porffor.type(value) == Porffor.TYPES.number && Porffor.fastAnd(value === 0, 1 / value == Infinity)) {
        Porffor.IR.storeU64(entry, 0, -2243003720663040);
      } else {
        Porffor.IR.storeJv(entry, 0, value);
      }
      Porffor.IR.gcBarrierValue(arr, Porffor.TYPES.array, value);
      return value;
    }
  }
${ordinary(true)}
};

export const ${name}_withHash = (_obj: any, key: any, value: any, hash: i32): any => {
  const trueType: i32 = Porffor.type(_obj);${strict ? `
  if (Porffor.fastAnd(trueType == Porffor.TYPES.object, Porffor.IR.ptr(_obj) != 0)) {
${fast(false)}
  }` : ''}
  if (Porffor.comptime.flag\`hasFunc.Proxy\`) {
    if (trueType == Porffor.TYPES.proxy) {
      ${proxySet('key')}
      return value;
    }
  }
  let obj: any = _obj;
  if (trueType == Porffor.TYPES.regexp) if (__Porffor_object_regexLiKey(_obj, key)) if (__Porffor_object_regexLiStore(_obj, value)) return value;
  if (Porffor.type(obj) != Porffor.TYPES.object) {
    // integer-indexed exotic objects take numeric keys without the prototype chain
    if (Porffor.fastAnd(trueType >= Porffor.TYPES.uint8clampedarray, trueType <= Porffor.TYPES.float64array)) return ${name}(_obj, key, value);
    if (trueType == Porffor.TYPES.stringobject) if (__Porffor_string_ownGet(_obj, key) !== undefined) ${fail('Cannot modify read-only property of object')}
    obj = __Porffor_object_underlying(obj);
    if (Porffor.type(obj) != Porffor.TYPES.object) return value;
  }

  if (Porffor.IR.ptr(obj) == 0) throw new TypeError('Cannot set property of null');
${ordinary(false)}
};
`;
}).join('');
