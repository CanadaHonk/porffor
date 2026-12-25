export const __Porffor_strcmp = (a: any, b: any): boolean => {
  // a and b must be string or bytestring
  let eq: i32 = 0;
  Porffor.c`${eq} = porf_str_eq(${a}, ${b});`;
  return eq != 0;
};

export const __Porffor_strcat = (a: any, b: any): any => {
  // a and b must be string or bytestring
  let out: any = a;
  Porffor.c`${out} = porf_str_concat(${a}, ${b});`;
  return out;
};


export const __String_prototype_at = function (this: string, _index: any) {
  const len: i32 = this.length;
  let index: number = ecma262.ToIntegerOrInfinity(_index);

  if (index < 0) index = len + index;
  if (Porffor.fastOr(index < 0, index >= len)) return undefined;

  const out: string = Porffor.malloc(8);
  Porffor.IR.storeI32(out, 0, 1); // out.length = 1

  Porffor.IR.storeU16(Porffor.IR.ptr(out), 4, Porffor.IR.loadU16(Porffor.IR.ptr(this) + index * 2, 4));
  return out;
};

export const __ByteString_prototype_at = function (this: bytestring, _index: any) {
  const len: i32 = this.length;
  let index: number = ecma262.ToIntegerOrInfinity(_index);

  if (index < 0) index = len + index;
  if (Porffor.fastOr(index < 0, index >= len)) return undefined;

  return __Porffor_bytestring_char(Porffor.IR.loadU8(Porffor.IR.ptr(this) + index, 4));
};

export const __String_prototype_charAt = function (this: string, _index: any) {
  const len: i32 = this.length;
  const index: number = ecma262.ToIntegerOrInfinity(_index);

  if (Porffor.fastOr(index < 0, index >= len)) return '';

  const out: string = Porffor.malloc(8);
  Porffor.IR.storeI32(out, 0, 1); // out.length = 1

  Porffor.IR.storeU16(Porffor.IR.ptr(out), 4, Porffor.IR.loadU16(Porffor.IR.ptr(this) + index * 2, 4));
  return out;
};

export const __ByteString_prototype_charAt = function (this: bytestring, _index: any) {
  const len: i32 = this.length;
  const index: number = ecma262.ToIntegerOrInfinity(_index);

  if (Porffor.fastOr(index < 0, index >= len)) return '';

  return __Porffor_bytestring_char(Porffor.IR.loadU8(Porffor.IR.ptr(this) + index, 4));
};

// str[index], out of range or non-integer indices are property lookups
export const __Porffor_string_get = (str: any, index: number): any => {
  if (Porffor.fastOr(index < 0, index >= str.length, Math.trunc(index) != index)) return __Porffor_object_get(str, index);

  if (Porffor.type(str) == Porffor.TYPES.bytestring) return __Porffor_bytestring_char(Porffor.IR.loadU8(Porffor.IR.ptr(str) + index, 4));

  const out: string = Porffor.malloc(8);
  Porffor.IR.storeI32(out, 0, 1);
  Porffor.IR.storeU16(Porffor.IR.ptr(out), 4, Porffor.IR.loadU16(Porffor.IR.ptr(str) + index * 2, 4));
  return out;
};

// Σ is ς after a cased letter and not before one, skipping case ignorables
export const __Porffor_string_finalSigma = (str: string, i: i32): boolean => {
  const len: i32 = str.length;
  const ptr: i32 = Porffor.IR.ptr(str);
  const cased: i32 = Porffor.IR.ptr(__Porffor_regex_ucdCased()) + 4;
  const ignorable: i32 = Porffor.IR.ptr(__Porffor_regex_ucdCaseIgnorable()) + 4;
  let k: i32 = i - 1;
  let after: boolean = false;
  while (k >= 0) {
    let cp: i32 = Porffor.IR.loadU16(ptr + k * 2, 4);
    k--;
    if (Porffor.fastAnd(cp >= 0xDC00, cp <= 0xDFFF, k >= 0)) {
      const hi: i32 = Porffor.IR.loadU16(ptr + k * 2, 4);
      if (Porffor.fastAnd(hi >= 0xD800, hi <= 0xDBFF)) {
        cp = 0x10000 + ((hi - 0xD800) << 10) + (cp - 0xDC00);
        k--;
      }
    }
    if (!__Porffor_regex_inRanges(ignorable, cp)) {
      after = __Porffor_regex_inRanges(cased, cp);
      break;
    }
  }
  if (!after) return false;

  k = i + 1;
  while (k < len) {
    let cp: i32 = Porffor.IR.loadU16(ptr + k * 2, 4);
    k++;
    if (Porffor.fastAnd(cp >= 0xD800, cp <= 0xDBFF, k < len)) {
      const lo: i32 = Porffor.IR.loadU16(ptr + k * 2, 4);
      if (Porffor.fastAnd(lo >= 0xDC00, lo <= 0xDFFF)) {
        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
        k++;
      }
    }
    if (!__Porffor_regex_inRanges(ignorable, cp)) return !__Porffor_regex_inRanges(cased, cp);
  }
  return true;
};

// case mappings of cps below 0x600, 0 for multi-cp ones
let __Porffor_string_upperTable: any = 0;
let __Porffor_string_lowerTable: any = 0;

export const __Porffor_string_caseTable = (upper: i32): i32 => {
  let table: any = upper ? __Porffor_string_upperTable : __Porffor_string_lowerTable;
  if (table == 0) {
    // typed so the gc marks it through the global
    table = __Porffor_regex_alloc(0x600 * 2);
    const ptr: i32 = Porffor.IR.ptr(table);
    for (let cp: i32 = 0; cp < 0x600; cp++) {
      let mapped: i32 = cp;
      if (cp < 128) {
        if (upper) {
          if (Porffor.fastAnd(cp >= 97, cp <= 122)) mapped -= 32;
        } else if (Porffor.fastAnd(cp >= 65, cp <= 90)) mapped += 32;
      } else {
        mapped = __Porffor_regex_mapCp(upper ? 2 : 3, cp);
        if (mapped > 0x10FFFF) mapped = 0;
      }
      Porffor.IR.storeU16(ptr + cp * 2, 0, mapped);
    }
    if (upper) __Porffor_string_upperTable = table;
      else __Porffor_string_lowerTable = table;
  }
  return Porffor.IR.ptr(table);
};

export const __Porffor_string_caseMap = (str: any, upper: i32): string => {
  const len: i32 = str.length;
  let wide: i32 = 0;
  if (Porffor.type(str) == Porffor.TYPES.string) wide = 1;
  const src: i32 = Porffor.IR.ptr(str);
  // only multi-cp mappings grow, to at most 3 units
  let cap: i32 = len;
  let out: string = Porffor.malloc(6 + cap * 2);
  if (wide) {
    // all ascii: plain loops that vectorize
    let acc: i32 = 0;
    let p: i32 = src;
    const end: i32 = src + len * 2;
    while (p < end) {
      acc |= Porffor.IR.loadU16(p, 4);
      p += 2;
    }
    if (acc < 128) {
      p = src;
      let q: i32 = Porffor.IR.ptr(out);
      if (upper) while (p < end) {
        let chr: i32 = Porffor.IR.loadU16(p, 4);
        if (Porffor.fastAnd(chr >= 97, chr <= 122)) chr -= 32;
        Porffor.IR.storeU16(q, 4, chr);
        p += 2;
        q += 2;
      } else while (p < end) {
        let chr: i32 = Porffor.IR.loadU16(p, 4);
        if (Porffor.fastAnd(chr >= 65, chr <= 90)) chr += 32;
        Porffor.IR.storeU16(q, 4, chr);
        p += 2;
        q += 2;
      }
      Porffor.IR.storeI32(out, 0, len);
      return out;
    }
  }
  const table: i32 = __Porffor_string_caseTable(upper);
  let i: i32 = 0;
  if (wide) {
    // ascii prefix, the rest below
    let p: i32 = src;
    let q: i32 = Porffor.IR.ptr(out);
    const end: i32 = src + len * 2;
    while (p < end) {
      let chr: i32 = Porffor.IR.loadU16(p, 4);
      if (chr >= 128) break;
      if (upper) {
        if (Porffor.fastAnd(chr >= 97, chr <= 122)) chr -= 32;
      } else if (Porffor.fastAnd(chr >= 65, chr <= 90)) chr += 32;
      Porffor.IR.storeU16(q, 4, chr);
      p += 2;
      q += 2;
    }
    i = (p - src) >> 1;
  }
  let j: i32 = i;
  for (; i < len; i++) {
    let cp: i32 = 0;
    if (wide) cp = Porffor.IR.loadU16(src + i * 2, 4);
      else cp = Porffor.IR.loadU8(src + i, 4);
    if (cp < 128) {
      if (upper) {
        if (Porffor.fastAnd(cp >= 97, cp <= 122)) cp -= 32;
      } else if (Porffor.fastAnd(cp >= 65, cp <= 90)) cp += 32;
      Porffor.IR.storeU16(Porffor.IR.ptr(out) + j * 2, 4, cp);
      j++;
      continue;
    }
    let mapped: i32 = 0x110000;
    if (cp < 0x600) {
      mapped = Porffor.IR.loadU16(table + cp * 2, 0);
      if (Porffor.fastAnd(mapped == 0, cp != 0)) mapped = 0x110000;
      if (Porffor.fastAnd(cp == 0x3A3, !upper)) if (__Porffor_string_finalSigma(str, i)) mapped = 0x3C2;
      if (mapped < 0x600) {
        Porffor.IR.storeU16(Porffor.IR.ptr(out) + j * 2, 4, mapped);
        j++;
        continue;
      }
    } else {
      if (Porffor.fastAnd(cp >= 0xD800, cp <= 0xDBFF, i + 1 < len)) {
        const lo: i32 = Porffor.IR.loadU16(src + (i + 1) * 2, 4);
        if (Porffor.fastAnd(lo >= 0xDC00, lo <= 0xDFFF)) {
          cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
          i++;
        }
      }
      // lone surrogates stay
      if (Porffor.fastAnd(cp >= 0xD800, cp <= 0xDFFF)) mapped = cp;
        else mapped = __Porffor_regex_mapCp(upper ? 2 : 3, cp);
    }

    if (mapped > 0x10FFFF) {
      if (j + 3 + (len - i - 1) > cap) {
        cap = j + 3 + (len - i - 1) * 3;
        const grown: string = Porffor.malloc(6 + cap * 2);
        Porffor.IR.copy(Porffor.IR.ptr(grown) + 4, Porffor.IR.ptr(out) + 4, j * 2);
        out = grown;
      }
      j += __Porffor_regex_caseSpecial(upper, cp, Porffor.IR.ptr(out) + 4 + j * 2);
    } else if (mapped >= 0x10000) {
      mapped -= 0x10000;
      Porffor.IR.storeU16(Porffor.IR.ptr(out) + j * 2, 4, 0xD800 + (mapped >> 10));
      Porffor.IR.storeU16(Porffor.IR.ptr(out) + j * 2, 6, 0xDC00 + (mapped & 0x3FF));
      j += 2;
    } else {
      Porffor.IR.storeU16(Porffor.IR.ptr(out) + j * 2, 4, mapped);
      j++;
    }
  }

  Porffor.IR.storeI32(out, 0, j);
  return out;
};

export const __String_prototype_toUpperCase = function (this: string) {
  return __Porffor_string_caseMap(this, 1);
};

export const __ByteString_prototype_toUpperCase = function (this: bytestring) {
  const len: i32 = this.length;

  const out: bytestring = Porffor.malloc(6 + len);
  Porffor.IR.storeI32(out, 0, len);

  let i: i32 = Porffor.IR.ptr(this),
      j: i32 = Porffor.IR.ptr(out);

  const endPtr: i32 = i + len;
  while (i < endPtr) {
    let chr: i32 = Porffor.IR.loadU8(i++, 4);

    if (chr >= 97) {
      if (chr <= 122) chr -= 32;
        else if (chr >= 224) {
          // à-þ except ÷, ÿ µ ß leave latin-1
          if (chr == 255) return __Porffor_string_caseMap(this, 1);
          if (chr != 247) chr -= 32;
        } else if (Porffor.fastOr(chr == 181, chr == 223)) return __Porffor_string_caseMap(this, 1);
    }

    Porffor.IR.storeU8(j++, 4, chr);
  }

  return out;
};

export const __String_prototype_toLowerCase = function (this: string) {
  return __Porffor_string_caseMap(this, 0);
};

export const __ByteString_prototype_toLowerCase = function (this: bytestring) {
  const len: i32 = this.length;

  const out: bytestring = Porffor.malloc(6 + len);
  Porffor.IR.storeI32(out, 0, len);

  let i: i32 = Porffor.IR.ptr(this),
      j: i32 = Porffor.IR.ptr(out);

  const endPtr: i32 = i + len;
  while (i < endPtr) {
    let chr: i32 = Porffor.IR.loadU8(i++, 4);

    // A-Z, À-Þ but ×
    if (chr <= 90) {
      if (chr >= 65) chr += 32;
    } else if (chr >= 192) if (Porffor.fastAnd(chr <= 222, chr != 215)) chr += 32;

    Porffor.IR.storeU8(j++, 4, chr);
  }

  return out;
};

export const __String_prototype_toLocaleUpperCase = function (this: string) { return Porffor.callThis(__String_prototype_toUpperCase, this); };
export const __ByteString_prototype_toLocaleUpperCase = function (this: bytestring) { return Porffor.callThis(__ByteString_prototype_toUpperCase, this); };
export const __String_prototype_toLocaleLowerCase = function (this: string) { return Porffor.callThis(__String_prototype_toLowerCase, this); };
export const __ByteString_prototype_toLocaleLowerCase = function (this: bytestring) { return Porffor.callThis(__ByteString_prototype_toLowerCase, this); };

export const __String_prototype_codePointAt = function (this: string, _index: any) {
  const len: i32 = this.length;
  const index: number = ecma262.ToIntegerOrInfinity(_index);

  if (Porffor.fastOr(index < 0, index >= len)) return undefined;

  const c1: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(this) + index * 2, 4);
  if (Porffor.fastAnd(c1 >= 0xD800, c1 <= 0xDBFF)) {
    // 1st char is leading surrogate, handle 2nd char
    // check oob
    if (index + 1 >= len) return c1;

    const c2: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(this) + index * 2 + 2, 4);
    if (Porffor.fastAnd(c2 >= 0xDC00, c2 <= 0xDFFF)) {
      // 2nd char is trailing surrogate, return code point
      return (c1 << 10) + c2 - 56613888;
    }
  }

  return c1;
};

export const __ByteString_prototype_codePointAt = function (this: bytestring, _index: any) {
  const len: i32 = this.length;
  const index: number = ecma262.ToIntegerOrInfinity(_index);

  if (Porffor.fastOr(index < 0, index >= len)) return undefined;

  // bytestrings cannot have surrogates, so just do charCodeAt
  return Porffor.IR.loadU8(Porffor.IR.ptr(this) + index, 4);
};

export const __Porffor_string_searchArg = (searchString: any): any => {
  if (Porffor.object.isObject(searchString)) {
    let isRegExp: boolean = false;
    if (Porffor.comptime.flag`hasType.regexp`) {
      isRegExp = __Porffor_regex_isRegExp(searchString);
    } else {
      const matcher: any = Porffor.object.get(searchString, Symbol.match);
      isRegExp = matcher !== undefined && !!matcher;
    }
    if (isRegExp) throw new TypeError('First argument must not be a regular expression');
  }
  if ((Porffor.type(searchString) | 0b10000000) == Porffor.TYPES.bytestring) return searchString;
  return ecma262.ToString(searchString);
};

// a utf-16 string as latin-1, undefined if a char does not fit
export const __Porffor_string_toLatin1 = (str: string): any => {
  const len: i32 = str.length;
  const out: bytestring = Porffor.malloc(6 + len);
  for (let i: i32 = 0; i < len; i++) {
    const c: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(str) + i * 2, 4);
    if (c > 0xff) return undefined;
    Porffor.IR.storeU8(Porffor.IR.ptr(out) + i, 4, c);
  }

  out.length = len;
  return out;
};

export const __Porffor_string_clampPos = (pos: any, len: i32): i32 => {
  const n: number = ecma262.ToIntegerOrInfinity(pos);
  if (n <= 0) return 0;
  if (n >= len) return len;
  return n;
};

export const __String_prototype_startsWith = function (this: string, searchString: any, position: any = undefined) {
  searchString = __Porffor_string_searchArg(searchString);
  const len: i32 = this.length;
  const start: i32 = __Porffor_string_clampPos(position, len);
  if (Porffor.type(searchString) == Porffor.TYPES.bytestring) searchString = Porffor.bytestringToString(searchString);

  const searchLen: i32 = searchString.length;
  if (searchLen > len - start) return false;

  const thisPtr: i32 = Porffor.IR.ptr(this) + start * 2;
  const searchPtr: i32 = Porffor.IR.ptr(searchString);
  for (let i: i32 = 0; i < searchLen * 2; i += 2) {
    if (Porffor.IR.loadU16(thisPtr + i, 4) != Porffor.IR.loadU16(searchPtr + i, 4)) return false;
  }
  return true;
};

export const __ByteString_prototype_startsWith = function (this: bytestring, searchString: any, position: any = undefined) {
  searchString = __Porffor_string_searchArg(searchString);
  const len: i32 = this.length;
  const start: i32 = __Porffor_string_clampPos(position, len);
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) searchString = __Porffor_string_toLatin1(searchString);
  if (searchString === undefined) return false;

  const searchLen: i32 = searchString.length;
  if (searchLen > len - start) return false;

  const thisPtr: i32 = Porffor.IR.ptr(this) + start;
  const searchPtr: i32 = Porffor.IR.ptr(searchString);
  for (let i: i32 = 0; i < searchLen; i++) {
    if (Porffor.IR.loadU8(thisPtr + i, 4) != Porffor.IR.loadU8(searchPtr + i, 4)) return false;
  }
  return true;
};

export const __String_prototype_endsWith = function (this: string, searchString: any, endPosition: any = undefined) {
  searchString = __Porffor_string_searchArg(searchString);
  const len: i32 = this.length;
  const end: i32 = endPosition === undefined ? len : __Porffor_string_clampPos(endPosition, len);
  if (Porffor.type(searchString) == Porffor.TYPES.bytestring) searchString = Porffor.bytestringToString(searchString);

  const searchLen: i32 = searchString.length;
  const start: i32 = end - searchLen;
  if (start < 0) return false;

  const thisPtr: i32 = Porffor.IR.ptr(this) + start * 2;
  const searchPtr: i32 = Porffor.IR.ptr(searchString);
  for (let i: i32 = 0; i < searchLen * 2; i += 2) {
    if (Porffor.IR.loadU16(thisPtr + i, 4) != Porffor.IR.loadU16(searchPtr + i, 4)) return false;
  }
  return true;
};

export const __ByteString_prototype_endsWith = function (this: bytestring, searchString: any, endPosition: any = undefined) {
  searchString = __Porffor_string_searchArg(searchString);
  const len: i32 = this.length;
  const end: i32 = endPosition === undefined ? len : __Porffor_string_clampPos(endPosition, len);
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) searchString = __Porffor_string_toLatin1(searchString);
  if (searchString === undefined) return false;

  const searchLen: i32 = searchString.length;
  const start: i32 = end - searchLen;
  if (start < 0) return false;

  const thisPtr: i32 = Porffor.IR.ptr(this) + start;
  const searchPtr: i32 = Porffor.IR.ptr(searchString);
  for (let i: i32 = 0; i < searchLen; i++) {
    if (Porffor.IR.loadU8(thisPtr + i, 4) != Porffor.IR.loadU8(searchPtr + i, 4)) return false;
  }
  return true;
};


export const __String_prototype_indexOf = function (this: string, searchString: any, position: any = 0) {
  searchString = ecma262.ToString(searchString);
  if (Porffor.type(searchString) == Porffor.TYPES.bytestring) {
    searchString = Porffor.bytestringToString(searchString);
  }
  position = ecma262.ToIntegerOrInfinity(position);

  let thisPtr: i32 = Porffor.IR.ptr(this);
  const searchPtr: i32 = Porffor.IR.ptr(searchString);

  const searchLenX2: i32 = searchString.length * 2;

  // todo/perf: make position oob handling optional (via pref or fast variant?)
  const len: i32 = this.length;
  if (position > 0) {
    if (position > len) position = len;
  } else position = 0;

  // longer search than rest: negative end would saturate (i32) and scan all memory
  if (searchString.length > len) return -1;

  const thisPtrEnd: i32 = thisPtr + (len * 2) - searchLenX2;

  thisPtr += position * 2;

  while (thisPtr <= thisPtrEnd) {
    let match: boolean = true;
    for (let i: i32 = 0; i < searchLenX2; i += 2) {
      let chr: i32 = Porffor.IR.loadU16(thisPtr + i, 4);
      let expected: i32 = Porffor.IR.loadU16(searchPtr + i, 4);

      if (chr != expected) {
        match = false;
        break;
      }
    }

    if (match) return (thisPtr - Porffor.IR.ptr(this)) / 2;

    thisPtr += 2;
  }

  return -1;
};

export const __ByteString_prototype_indexOf = function (this: bytestring, searchString: any, position: any = 0) {
  searchString = ecma262.ToString(searchString);
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) searchString = __Porffor_string_toLatin1(searchString);
  position = ecma262.ToIntegerOrInfinity(position);
  if (searchString === undefined) return -1;

  let thisPtr: i32 = Porffor.IR.ptr(this);
  const searchPtr: i32 = Porffor.IR.ptr(searchString);

  const searchLen: i32 = searchString.length;

  // todo/perf: make position oob handling optional (via pref or fast variant?)
  const len: i32 = this.length;
  if (position > 0) {
    if (position > len) position = len;
  } else position = 0;

  // longer search than rest: negative end would saturate (i32) and scan all memory
  if (searchLen > len) return -1;

  const thisPtrEnd: i32 = thisPtr + len - searchLen;

  thisPtr += position;

  while (thisPtr <= thisPtrEnd) {
    let match: boolean = true;
    for (let i: i32 = 0; i < searchLen; i++) {
      let chr: i32 = Porffor.IR.loadU8(thisPtr + i, 4);
      let expected: i32 = Porffor.IR.loadU8(searchPtr + i, 4);

      if (chr != expected) {
        match = false;
        break;
      }
    }

    if (match) return thisPtr - Porffor.IR.ptr(this);

    thisPtr++;
  }

  return -1;
};


export const __Porffor_string_lastPos = (position: any): number => {
  const n: number = ecma262.ToNumber(position);
  if (n != n) return Infinity;
  return ecma262.ToIntegerOrInfinity(n);
};

export const __String_prototype_lastIndexOf = function (this: string, searchString: any, position: any = undefined) {
  searchString = ecma262.ToString(searchString);
  const pos: number = __Porffor_string_lastPos(position);
  if (Porffor.type(searchString) == Porffor.TYPES.bytestring) searchString = Porffor.bytestringToString(searchString);

  const len: i32 = this.length;
  const searchLen: i32 = searchString.length;
  if (searchLen > len) return -1;

  let start: i32 = len - searchLen;
  if (pos < start) start = pos < 0 ? 0 : pos;

  const thisPtr: i32 = Porffor.IR.ptr(this);
  const searchPtr: i32 = Porffor.IR.ptr(searchString);
  for (let k: i32 = start; k >= 0; k--) {
    let match: boolean = true;
    for (let i: i32 = 0; i < searchLen; i++) {
      if (Porffor.IR.loadU16(thisPtr + (k + i) * 2, 4) != Porffor.IR.loadU16(searchPtr + i * 2, 4)) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return -1;
};

export const __ByteString_prototype_lastIndexOf = function (this: bytestring, searchString: any, position: any = undefined) {
  searchString = ecma262.ToString(searchString);
  const pos: number = __Porffor_string_lastPos(position);
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) searchString = __Porffor_string_toLatin1(searchString);
  if (searchString === undefined) return -1;

  const len: i32 = this.length;
  const searchLen: i32 = searchString.length;
  if (searchLen > len) return -1;

  let start: i32 = len - searchLen;
  if (pos < start) start = pos < 0 ? 0 : pos;

  const thisPtr: i32 = Porffor.IR.ptr(this);
  const searchPtr: i32 = Porffor.IR.ptr(searchString);
  for (let k: i32 = start; k >= 0; k--) {
    let match: boolean = true;
    for (let i: i32 = 0; i < searchLen; i++) {
      if (Porffor.IR.loadU8(thisPtr + k + i, 4) != Porffor.IR.loadU8(searchPtr + i, 4)) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return -1;
};


export const __String_prototype_includes = function (this: string, searchString: any, position: any = undefined) {
  searchString = __Porffor_string_searchArg(searchString);
  position = __Porffor_string_clampPos(position, this.length);
  if (Porffor.type(searchString) == Porffor.TYPES.bytestring) {
    searchString = Porffor.bytestringToString(searchString);
  }

  let thisPtr: i32 = Porffor.IR.ptr(this);
  const searchPtr: i32 = Porffor.IR.ptr(searchString);

  const searchLenX2: i32 = searchString.length * 2;

  // todo/perf: make position oob handling optional (via pref or fast variant?)
  const len: i32 = this.length;
  if (position > 0) {
    if (position > len) position = len;
  } else position = 0;

  // longer search than rest: negative end would saturate (i32) and scan all memory
  if (searchString.length > len) return false;

  const thisPtrEnd: i32 = thisPtr + (len * 2) - searchLenX2;

  thisPtr += position * 2;

  while (thisPtr <= thisPtrEnd) {
    let match: boolean = true;
    for (let i: i32 = 0; i < searchLenX2; i += 2) {
      let chr: i32 = Porffor.IR.loadU16(thisPtr + i, 4);
      let expected: i32 = Porffor.IR.loadU16(searchPtr + i, 4);

      if (chr != expected) {
        match = false;
        break;
      }
    }

    if (match) return true;

    thisPtr += 2;
  }

  return false;
};

export const __ByteString_prototype_includes = function (this: bytestring, searchString: any, position: any = undefined) {
  searchString = __Porffor_string_searchArg(searchString);
  position = __Porffor_string_clampPos(position, this.length);
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) searchString = __Porffor_string_toLatin1(searchString);
  if (searchString === undefined) return false;

  let thisPtr: i32 = Porffor.IR.ptr(this);
  const searchPtr: i32 = Porffor.IR.ptr(searchString);

  const searchLen: i32 = searchString.length;

  // todo/perf: make position oob handling optional (via pref or fast variant?)
  const len: i32 = this.length;
  if (position > 0) {
    if (position > len) position = len;
  } else position = 0;

  // longer search than rest: negative end would saturate (i32) and scan all memory
  if (searchLen > len) return false;

  const thisPtrEnd: i32 = thisPtr + len - searchLen;

  thisPtr += position;

  while (thisPtr <= thisPtrEnd) {
    let match: boolean = true;
    for (let i: i32 = 0; i < searchLen; i++) {
      let chr: i32 = Porffor.IR.loadU8(thisPtr + i, 4);
      let expected: i32 = Porffor.IR.loadU8(searchPtr + i, 4);

      if (chr != expected) {
        match = false;
        break;
      }
    }

    if (match) return true;

    thisPtr++;
  }

  return false;
};


export const __String_prototype_padStart = function (this: string, _targetLength: any, padString: any = undefined) {
  const len: i32 = this.length;
  const targetLength: number = ecma262.ToLength(_targetLength);
  const todo: i32 = targetLength - len;
  const out: string = Porffor.malloc((todo > 0 ? len + todo : len) * 2 + 6);

  let outPtr: i32 = Porffor.IR.ptr(out);
  let thisPtr: i32 = Porffor.IR.ptr(this);

  if (todo > 0) {
    if (Porffor.type(padString) == Porffor.TYPES.undefined) {
      for (let i: i32 = 0; i < todo; i++) {
        Porffor.IR.storeU16(outPtr, 4, 32);
        outPtr += 2;
      }

      out.length = targetLength;
    } else {
      padString = ecma262.ToString(padString);
      // utf-16 access below needs a full string
      if (Porffor.type(padString) == Porffor.TYPES.bytestring) {
        padString = Porffor.bytestringToString(padString);
      }
      const padStringLen: i32 = padString.length;
      if (padStringLen > 0) {
        for (let i: i32 = 0; i < todo; i++) {
          Porffor.IR.storeU16(outPtr, 4, Porffor.IR.loadU16(Porffor.IR.ptr(padString) + (i % padStringLen) * 2, 4));
          outPtr += 2;
        }
        out.length = targetLength;
      } else out.length = len;
    }
  } else out.length = len;

  const thisPtrEnd: i32 = thisPtr + len * 2;

  while (thisPtr < thisPtrEnd) {
    Porffor.IR.storeU16(outPtr, 4, Porffor.IR.loadU16(thisPtr, 4));

    thisPtr += 2;
    outPtr += 2;
  }

  return out;
};

export const __ByteString_prototype_padStart = function (this: bytestring, _targetLength: any, padString: any = undefined) {
  const len: i32 = this.length;
  const targetLength: number = ecma262.ToLength(_targetLength);
  const todo: i32 = targetLength - len;
  const out: bytestring = Porffor.malloc((todo > 0 ? len + todo : len) + 5);

  let outPtr: i32 = Porffor.IR.ptr(out);
  let thisPtr: i32 = Porffor.IR.ptr(this);

  if (todo > 0) {
    if (Porffor.type(padString) == Porffor.TYPES.undefined) {
      for (let i: i32 = 0; i < todo; i++) {
        Porffor.IR.storeU8(outPtr++, 4, 32);
      }

      out.length = targetLength;
    } else {
      padString = ecma262.ToString(padString);
      // non-bytestring pad: delegate to the string version
      if (Porffor.type(padString) != Porffor.TYPES.bytestring) {
        return Porffor.callThis(__String_prototype_padStart, Porffor.bytestringToString(this), targetLength, padString);
      }
      const padStringLen: i32 = padString.length;
      if (padStringLen > 0) {
        for (let i: i32 = 0; i < todo; i++) {
          Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(Porffor.IR.ptr(padString) + (i % padStringLen), 4));
        }

        out.length = targetLength;
      } else out.length = len;
    }
  } else out.length = len;

  const thisPtrEnd: i32 = thisPtr + len;

  while (thisPtr < thisPtrEnd) {
    Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(thisPtr++, 4));
  }

  return out;
};


export const __String_prototype_padEnd = function (this: string, _targetLength: any, padString: any = undefined) {
  const len: i32 = this.length;
  const targetLength: number = ecma262.ToLength(_targetLength);
  const todo: i32 = targetLength - len;
  const out: string = Porffor.malloc((todo > 0 ? len + todo : len) * 2 + 6);

  let outPtr: i32 = Porffor.IR.ptr(out);
  let thisPtr: i32 = Porffor.IR.ptr(this);

  const thisPtrEnd: i32 = thisPtr + len * 2;

  while (thisPtr < thisPtrEnd) {
    Porffor.IR.storeU16(outPtr, 4, Porffor.IR.loadU16(thisPtr, 4));

    thisPtr += 2;
    outPtr += 2;
  }

  if (todo > 0) {
    if (Porffor.type(padString) == Porffor.TYPES.undefined) {
      for (let i: i32 = 0; i < todo; i++) {
        Porffor.IR.storeU16(outPtr, 4, 32);
        outPtr += 2;
      }

      out.length = targetLength;
    } else {
      padString = ecma262.ToString(padString);
      // utf-16 access below needs a full string
      if (Porffor.type(padString) == Porffor.TYPES.bytestring) {
        padString = Porffor.bytestringToString(padString);
      }
      const padStringLen: i32 = padString.length;
      if (padStringLen > 0) {
        for (let i: i32 = 0; i < todo; i++) {
          Porffor.IR.storeU16(outPtr, 4, Porffor.IR.loadU16(Porffor.IR.ptr(padString) + (i % padStringLen) * 2, 4));
          outPtr += 2;
        }
        out.length = targetLength;
      } else out.length = len;
    }
  } else out.length = len;
  return out;
};

export const __ByteString_prototype_padEnd = function (this: bytestring, _targetLength: any, padString: any = undefined) {
  const len: i32 = this.length;
  const targetLength: number = ecma262.ToLength(_targetLength);
  const todo: i32 = targetLength - len;
  const out: bytestring = Porffor.malloc((todo > 0 ? len + todo : len) + 5);

  let outPtr: i32 = Porffor.IR.ptr(out);
  let thisPtr: i32 = Porffor.IR.ptr(this);

  const thisPtrEnd: i32 = thisPtr + len;

  while (thisPtr < thisPtrEnd) {
    Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(thisPtr++, 4));
  }

  if (todo > 0) {
    if (Porffor.type(padString) == Porffor.TYPES.undefined) {
      for (let i: i32 = 0; i < todo; i++) {
        Porffor.IR.storeU8(outPtr++, 4, 32);
      }

      out.length = targetLength;
    } else {
      padString = ecma262.ToString(padString);
      // non-bytestring pad: delegate to the string version
      if (Porffor.type(padString) != Porffor.TYPES.bytestring) {
        return Porffor.callThis(__String_prototype_padEnd, Porffor.bytestringToString(this), targetLength, padString);
      }
      const padStringLen: i32 = padString.length;
      if (padStringLen > 0) {
        for (let i: i32 = 0; i < todo; i++) {
          Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(Porffor.IR.ptr(padString) + (i % padStringLen), 4));
        }

        out.length = targetLength;
      } else out.length = len;
    }
  } else out.length = len;
  return out;
};


export const __Porffor_string_substringToBest = (str: string, start: number, end: number): bytestring|string => {
  const outLen: i32 = end - start;
  let thisPtr: i32 = Porffor.IR.ptr(str);
  const thisPtrEnd: i32 = thisPtr + end * 2;
  thisPtr += start * 2;

  let string: boolean = false;
  let scanPtr: i32 = thisPtr;
  while (scanPtr < thisPtrEnd) {
    if (Porffor.IR.loadU16(scanPtr, 4) > 0xff) {
      string = true;
      break;
    }

    scanPtr += 2;
  }

  if (!string) {
    const out: bytestring = Porffor.malloc(6 + outLen);
    let outPtr: i32 = Porffor.IR.ptr(out);
    while (thisPtr < thisPtrEnd) {
      Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU16(thisPtr, 4));
      thisPtr += 2;
    }

    out.length = outLen;
    return out;
  }

  const out: string = Porffor.malloc(6 + outLen * 2);
  if (outLen > 0) Porffor.IR.copy(Porffor.IR.ptr(out) + 4, Porffor.IR.ptr(str) + 4 + start * 2, outLen * 2);

  out.length = outLen;
  return out;
};

export const __String_prototype_substring = function (this: string, _start: any, _end: any) {
  const len: i32 = this.length;
  if (Porffor.type(_end) == Porffor.TYPES.undefined) _end = len;

  let start: number = ecma262.ToIntegerOrInfinity(_start);
  let end: number = ecma262.ToIntegerOrInfinity(_end);

  if (start < 0) start = 0;
  if (start > len) start = len;
  if (end < 0) end = 0;
  if (end > len) end = len;

  if (start > end) {
    const tmp: i32 = end;
    end = start;
    start = tmp;
  }

  return __Porffor_string_substringToBest(this, start, end);
};

export const __ByteString_prototype_substring = function (this: bytestring, _start: any, _end: any) {
  const len: i32 = this.length;
  if (Porffor.type(_end) == Porffor.TYPES.undefined) _end = len;

  let start: number = ecma262.ToIntegerOrInfinity(_start);
  let end: number = ecma262.ToIntegerOrInfinity(_end);

  if (start < 0) start = 0;
  if (start > len) start = len;
  if (end < 0) end = 0;
  if (end > len) end = len;

  if (start > end) {
    const tmp: i32 = end;
    end = start;
    start = tmp;
  }

  return __Porffor_bytestring_sub(this, start, end);
};


export const __String_prototype_substr = function (this: string, _start: any, _length: any) {
  const len: i32 = this.length;
  let start: number = ecma262.ToIntegerOrInfinity(_start);
  if (start < 0) {
    start = len + start;
    if (start < 0) start = 0;
  }

  if (Porffor.type(_length) == Porffor.TYPES.undefined) _length = len - start;

  let length: number = ecma262.ToIntegerOrInfinity(_length);
  if (start + length > len) length = len - start;

  return __Porffor_string_substringToBest(this, start, start + length);
};

export const __ByteString_prototype_substr = function (this: bytestring, _start: any, _length: any) {
  const len: i32 = this.length;
  let start: number = ecma262.ToIntegerOrInfinity(_start);
  if (start < 0) {
    start = len + start;
    if (start < 0) start = 0;
  }

  if (Porffor.type(_length) == Porffor.TYPES.undefined) _length = len - start;

  if (start > len) start = len;
  let length: number = ecma262.ToIntegerOrInfinity(_length);
  if (start + length > len) length = len - start;
  if (length < 0) length = 0;

  return __Porffor_bytestring_sub(this, start, start + length);
};


export const __String_prototype_slice = function (this: string, _start: any, _end: any) {
  const len: i32 = this.length;
  if (Porffor.type(_end) == Porffor.TYPES.undefined) _end = len;

  let start: number = ecma262.ToIntegerOrInfinity(_start);
  let end: number = ecma262.ToIntegerOrInfinity(_end);

  if (start < 0) {
    start = len + start;
    if (start < 0) start = 0;
  }
  if (start > len) start = len;
  if (end < 0) {
    end = len + end;
    if (end < 0) end = 0;
  }
  if (end > len) end = len;

  if (start > end) end = start;

  return __Porffor_string_substringToBest(this, start, end);
};

export const __ByteString_prototype_slice = function (this: bytestring, _start: any, _end: any) {
  const len: i32 = this.length;
  if (Porffor.type(_end) == Porffor.TYPES.undefined) _end = len;

  let start: number = ecma262.ToIntegerOrInfinity(_start);
  let end: number = ecma262.ToIntegerOrInfinity(_end);

  if (start < 0) {
    start = len + start;
    if (start < 0) start = 0;
  }
  if (start > len) start = len;
  if (end < 0) {
    end = len + end;
    if (end < 0) end = 0;
  }
  if (end > len) end = len;

  if (start > end) end = start;

  return __Porffor_bytestring_sub(this, start, end);
};


// WhiteSpace and LineTerminator code units
export const __Porffor_string_isSpace = (c: i32): boolean =>
  Porffor.fastOr(c == 0x20, Porffor.fastAnd(c >= 0x9, c <= 0xd), c == 0xa0, c == 0x1680, Porffor.fastAnd(c >= 0x2000, c <= 0x200a), c == 0x2028, c == 0x2029, c == 0x202f, c == 0x205f, c == 0x3000, c == 0xfeff);

export const __Porffor_string_sub = (str: string, start: i32, end: i32): string => {
  if (Porffor.fastAnd(start == 0, end == str.length)) return str;
  const out: string = Porffor.malloc(6 + (end - start) * 2);
  Porffor.IR.copy(Porffor.IR.ptr(out) + 4, Porffor.IR.ptr(str) + 4 + start * 2, (end - start) * 2);
  out.length = end - start;
  return out;
};

export const __Porffor_bytestring_sub = (str: bytestring, start: i32, end: i32): bytestring => {
  if (Porffor.fastAnd(start == 0, end == str.length)) return str;
  const out: bytestring = Porffor.malloc(6 + (end - start));
  Porffor.IR.copy(Porffor.IR.ptr(out) + 4, Porffor.IR.ptr(str) + 4 + start, end - start);
  out.length = end - start;
  return out;
};

export const __String_prototype_trimStart = function (this: string) {
  const len: i32 = this.length, ptr: i32 = Porffor.IR.ptr(this);
  let start: i32 = 0;
  while (start < len && __Porffor_string_isSpace(Porffor.IR.loadU16(ptr + start * 2, 4))) start++;
  return __Porffor_string_sub(this, start, len);
};

export const __ByteString_prototype_trimStart = function (this: bytestring) {
  const len: i32 = this.length, ptr: i32 = Porffor.IR.ptr(this);
  let start: i32 = 0;
  while (start < len && __Porffor_string_isSpace(Porffor.IR.loadU8(ptr + start, 4))) start++;
  return __Porffor_bytestring_sub(this, start, len);
};

export const __String_prototype_trimEnd = function (this: string) {
  const ptr: i32 = Porffor.IR.ptr(this);
  let end: i32 = this.length;
  while (end > 0 && __Porffor_string_isSpace(Porffor.IR.loadU16(ptr + end * 2 - 2, 4))) end--;
  return __Porffor_string_sub(this, 0, end);
};

export const __ByteString_prototype_trimEnd = function (this: bytestring) {
  const ptr: i32 = Porffor.IR.ptr(this);
  let end: i32 = this.length;
  while (end > 0 && __Porffor_string_isSpace(Porffor.IR.loadU8(ptr + end - 1, 4))) end--;
  return __Porffor_bytestring_sub(this, 0, end);
};

export const __String_prototype_trim = function (this: string) {
  const ptr: i32 = Porffor.IR.ptr(this);
  let start: i32 = 0, end: i32 = this.length;
  while (start < end && __Porffor_string_isSpace(Porffor.IR.loadU16(ptr + start * 2, 4))) start++;
  while (end > start && __Porffor_string_isSpace(Porffor.IR.loadU16(ptr + end * 2 - 2, 4))) end--;
  return __Porffor_string_sub(this, start, end);
};

export const __ByteString_prototype_trim = function (this: bytestring) {
  const ptr: i32 = Porffor.IR.ptr(this);
  let start: i32 = 0, end: i32 = this.length;
  while (start < end && __Porffor_string_isSpace(Porffor.IR.loadU8(ptr + start, 4))) start++;
  while (end > start && __Porffor_string_isSpace(Porffor.IR.loadU8(ptr + end - 1, 4))) end--;
  return __Porffor_bytestring_sub(this, start, end);
};


export const __String_prototype_concat = function (this: string, ...vals: any[]) {
  let out: any = this;
  const valsLen: i32 = vals.length;
  for (let i: i32 = 0; i < valsLen; i++) {
    out = __Porffor_concatStrings(out, vals[i]);
  }

  return out;
};

export const __ByteString_prototype_concat = function (this: bytestring, ...vals: any[]) {
  let out: any = this;
  const valsLen: i32 = vals.length;
  for (let i: i32 = 0; i < valsLen; i++) {
    out = __Porffor_concatStrings(out, vals[i]);
  }

  return out;
};

export const __String_prototype_repeat = function (this: string, cnt: any) {
  const count: number = ecma262.ToIntegerOrInfinity(cnt);
  if (Porffor.fastOr(count < 0, count == Infinity)) throw new RangeError('Invalid count value');

  const thisLen: i32 = this.length * 2;
  if (thisLen == 0) return '';

  const out: string = Porffor.malloc(6 + thisLen * count);
  for (let i: i32 = 0; i < count; i++) {
    Porffor.IR.copy(Porffor.IR.ptr(out) + 4 + i * thisLen, Porffor.IR.ptr(this) + 4, thisLen);
  }

  Porffor.IR.storeI32(out, 0, this.length * count);
  return out;
};

export const __ByteString_prototype_repeat = function (this: bytestring, cnt: any) {
  const count: number = ecma262.ToIntegerOrInfinity(cnt);
  if (Porffor.fastOr(count < 0, count == Infinity)) throw new RangeError('Invalid count value');

  const thisLen: i32 = this.length;
  if (thisLen == 0) return '';

  const out: bytestring = Porffor.malloc(6 + thisLen * count);
  for (let i: i32 = 0; i < count; i++) {
    Porffor.IR.copy(Porffor.IR.ptr(out) + 4 + i * thisLen, Porffor.IR.ptr(this) + 4, thisLen);
  }

  Porffor.IR.storeI32(out, 0, thisLen * count);
  return out;
};

export const __Porffor_string_substringLike = (str: any, start: number, end: number) => {
  if (Porffor.type(str) == Porffor.TYPES.bytestring) {
    return Porffor.callThis(__ByteString_prototype_substring, str, start, end);
  }

  return Porffor.callThis(__String_prototype_substring, str, start, end);
};

export const __Porffor_string_indexOfLike = (str: any, searchString: any, position: any = 0) => {
  if (Porffor.type(str) == Porffor.TYPES.bytestring) {
    return Porffor.callThis(__ByteString_prototype_indexOf, str, searchString, position);
  }

  return Porffor.callThis(__String_prototype_indexOf, str, searchString, position);
};

export const __Porffor_string_replacement = (str: any, matched: any, position: number, replaceValue: any): any => {
  if (Porffor.type(replaceValue) == Porffor.TYPES.function) return ecma262.ToString(replaceValue(matched, position, str));
  if (!__Porffor_regex_flagIn(replaceValue, 36)) return replaceValue; // no $
  return __Porffor_regex_getSubstitution(matched, str, position, Porffor.array.new(0), undefined, replaceValue);
};

export const __Porffor_string_replace = (str: any, searchValue: any, replaceValue: any) => {
  if (Porffor.object.isObject(searchValue)) {
    const replacer: any = __Porffor_regex_getData(searchValue, Symbol.replace);
    if (Porffor.comptime.flag`hasType.regexp`) {
      if (replacer === __RegExp_prototype_Symbol_replace) return Porffor.callThis(__RegExp_prototype_Symbol_replace, searchValue, str, replaceValue);
    }
    if (replacer != null) return Porffor.callThis(replacer, searchValue, str, replaceValue);
  }

  if ((Porffor.type(str) | 0b10000000) != Porffor.TYPES.bytestring) str = ecma262.ToString(str);
  const thisLen: i32 = str.length;
  searchValue = ecma262.ToString(searchValue);
  if (Porffor.type(replaceValue) != Porffor.TYPES.function) replaceValue = ecma262.ToString(replaceValue);
  const searchLen: i32 = searchValue.length;
  const matchIndex: i32 = searchLen == 0 ? 0 : __Porffor_string_indexOfLike(str, searchValue, 0);
  if (matchIndex == -1) return str;

  const out: any = __Porffor_strcat(__Porffor_string_substringLike(str, 0, matchIndex), __Porffor_string_replacement(str, searchValue, matchIndex, replaceValue));
  return __Porffor_strcat(out, __Porffor_string_substringLike(str, matchIndex + searchLen, thisLen));
};

export const __String_prototype_replace = function (this: any, searchValue: any, replaceValue: any) {
  if (this == null) throw new TypeError('String.prototype.replace called on null or undefined');
  return __Porffor_string_replace(this, searchValue, replaceValue);
};

export const __ByteString_prototype_replace = function (this: bytestring, searchValue: any, replaceValue: any) {
  return __Porffor_string_replace(this, searchValue, replaceValue);
};

export const __Porffor_string_replaceAll = (str: any, searchValue: any, replaceValue: any) => {
  if (Porffor.object.isObject(searchValue)) {
    if (__Porffor_regex_isRegExp(searchValue)) {
      const flags: any = __Porffor_regex_getData(searchValue, 'flags');
      if (flags == null) throw new TypeError('RegExp flags is null or undefined');
      if (!__Porffor_regex_flagIn(ecma262.ToString(flags), 103)) throw new TypeError('String.prototype.replaceAll called with a non-global RegExp argument');
    }

    const replacer: any = __Porffor_regex_getData(searchValue, Symbol.replace);
    if (Porffor.comptime.flag`hasType.regexp`) {
      if (replacer === __RegExp_prototype_Symbol_replace) return Porffor.callThis(__RegExp_prototype_Symbol_replace, searchValue, str, replaceValue);
    }
    if (replacer != null) return Porffor.callThis(replacer, searchValue, str, replaceValue);
  }

  if ((Porffor.type(str) | 0b10000000) != Porffor.TYPES.bytestring) str = ecma262.ToString(str);
  const thisLen: i32 = str.length;
  searchValue = ecma262.ToString(searchValue);
  if (Porffor.type(replaceValue) != Porffor.TYPES.function) replaceValue = ecma262.ToString(replaceValue);
  const searchLen: i32 = searchValue.length;

  let out: any = '';
  let appendIndex: i32 = 0;
  let searchIndex: i32 = 0;
  let matched: boolean = false;

  while (searchIndex <= thisLen) {
    const matchIndex: i32 = searchLen == 0 ? searchIndex : __Porffor_string_indexOfLike(str, searchValue, searchIndex);
    if (matchIndex == -1) break;

    matched = true;
    out = __Porffor_strappend(out, __Porffor_string_substringLike(str, appendIndex, matchIndex));
    out = __Porffor_strappend(out, __Porffor_string_replacement(str, searchValue, matchIndex, replaceValue));

    appendIndex = matchIndex + searchLen;
    if (searchLen == 0) {
      if (matchIndex >= thisLen) break;
      searchIndex = matchIndex + 1;
      continue;
    }

    searchIndex = appendIndex;
  }

  if (!matched) return str;
  return __Porffor_strseal(__Porffor_strappend(out, __Porffor_string_substringLike(str, appendIndex, thisLen)));
};

export const __String_prototype_replaceAll = function (this: any, searchValue: any, replaceValue: any) {
  if (this == null) throw new TypeError('String.prototype.replaceAll called on null or undefined');
  return __Porffor_string_replaceAll(this, searchValue, replaceValue);
};

export const __ByteString_prototype_replaceAll = function (this: bytestring, searchValue: any, replaceValue: any) {
  return __Porffor_string_replaceAll(this, searchValue, replaceValue);
};



// regex split per spec: split between separator matches, splicing captures in, uses the engine's positions mode
export const __Porffor_string_splitRegex = (str: any, separator: any, limit: number, out: any[]): any[] => {
  let outLen: i32 = 0;
  const strType: i32 = Porffor.type(str);
  const thisLen: i32 = str.length;
  const nCaps: i32 = Porffor.IR.loadU16(separator, 6);
  const uv: boolean = (Porffor.IR.loadU16(separator, 4) & 0b10010000) != 0;

  if (thisLen == 0) {
    const e0: i32 = __Porffor_regex_interpretFrom(separator, str, 2, 0);
    out.length = 0;
    if (e0 == -1) Porffor.array.fastPush(out, str);
    return out;
  }

  let p: i32 = 0;
  let q: i32 = 0;
  while (q < thisLen) {
    const e: i32 = __Porffor_regex_interpretFrom(separator, str, 2, q);
    if (e == -1) break;
    const mi: i32 = __Porffor_regex_matchStart();
    if (mi >= thisLen) break; // only matches starting before the end split
    if (e == p) { // empty match at previous split point: advance
      q = mi + 1;
      if (uv && strType == Porffor.TYPES.string && q < thisLen) {
        const u1: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(str) + (q - 1) * 2, 4);
        const u2: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(str) + q * 2, 4);
        if (u1 >= 0xD800 && u1 <= 0xDBFF && u2 >= 0xDC00 && u2 <= 0xDFFF) q += 1;
      }
      continue;
    }

    outLen = Porffor.array.fastPush(out, __Porffor_regex_inputSubstring(str, strType, p, mi));
    if (outLen >= limit) { out.length = outLen; return out; }
    for (let k: i32 = 0; k < nCaps; k++) {
      const cs: i32 = __Porffor_regex_capsRead(k * 2);
      const ce: i32 = __Porffor_regex_capsRead(k * 2 + 1);
      if (cs != -1 && ce != -1) outLen = Porffor.array.fastPush(out, __Porffor_regex_inputSubstring(str, strType, cs, ce));
        else outLen = Porffor.array.fastPush(out, undefined);
      if (outLen >= limit) { out.length = outLen; return out; }
    }
    p = e;
    q = e;
  }

  outLen = Porffor.array.fastPush(out, __Porffor_regex_inputSubstring(str, strType, p, thisLen));
  out.length = outLen;
  return out;
};

export const __String_prototype_split = function (this: string, separator: any, limit: any) {
  if (Porffor.object.isObject(separator)) {
    const splitter: any = __Porffor_regex_getData(separator, Symbol.split);
    if (Porffor.comptime.flag`hasType.regexp`) {
      if (splitter === __RegExp_prototype_Symbol_split) return Porffor.callThis(__RegExp_prototype_Symbol_split, separator, this, limit);
    }
    if (splitter != null) return Porffor.callThis(splitter, separator, this, limit);
  }

  const out: any[] = Porffor.array.new(4);
  let outLen: i32 = 0;
  limit = __Porffor_regex_splitLimit(limit);

  if (Porffor.type(separator) == Porffor.TYPES.undefined) {
    if (limit == 0) {
      out.length = 0;
      return out;
    }

    out.length = 1;
    Porffor.IR.storeJv(Porffor.IR.loadI32(out, 4), 0, this);
    return out;
  }

  separator = ecma262.ToString(separator);
  if (limit == 0) {
    out.length = 0;
    return out;
  }

  const thisLen: i32 = this.length, sepLen: i32 = separator.length;
  if (sepLen == 1) {
    // fast path: single char separator
    const sepChar: i32 = separator.charCodeAt(0);
    let start: i32 = 0;
    for (let i: i32 = 0; i < thisLen; i++) {
      const x: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(this) + i * 2, 4);

      if (x == sepChar) {
        if (outLen >= limit) {
          out.length = outLen;
          return out;
        }

        outLen = Porffor.array.fastPush(out, Porffor.callThis(__String_prototype_substring, this, start, i));
        start = i + 1;
      }
    }

    if (outLen < limit) {
      outLen = Porffor.array.fastPush(out, Porffor.callThis(__String_prototype_substring, this, start, thisLen));
    }
  } else if (sepLen == 0) {
    let produced: i32 = 0;
    for (let i = 0; i < thisLen && produced < limit; i++) {
      outLen = Porffor.array.fastPush(out, Porffor.callThis(__String_prototype_substring, this, i, i + 1));
      produced++;
    }
  } else if (sepLen > thisLen) {
    outLen = Porffor.array.fastPush(out, this);
  } else {
    let start: i32 = 0;
    const maxStart: i32 = thisLen - sepLen;
    let i: i32 = 0;
    while (i <= maxStart) {
      let match: boolean = true;
      for (let j: i32 = 0; j < sepLen; j++) {
        const x: i32 = Porffor.IR.loadU16(Porffor.IR.ptr(this) + (i + j) * 2, 4);
        if (x != separator.charCodeAt(j)) {
          match = false;
          break;
        }
      }

      if (match) {
        if (outLen >= limit) {
          out.length = outLen;
          return out;
        }

        outLen = Porffor.array.fastPush(out, Porffor.callThis(__String_prototype_substring, this, start, i));
        i += sepLen;
        start = i;
        continue;
      }

      i++;
    }

    if (outLen < limit) {
      outLen = Porffor.array.fastPush(out, Porffor.callThis(__String_prototype_substring, this, start, thisLen));
    }
  }

  out.length = outLen;
  return out;
};

export const __ByteString_prototype_split = function (this: bytestring, separator: any, limit: any) {
  if (Porffor.object.isObject(separator)) {
    const splitter: any = __Porffor_regex_getData(separator, Symbol.split);
    if (Porffor.comptime.flag`hasType.regexp`) {
      if (splitter === __RegExp_prototype_Symbol_split) return Porffor.callThis(__RegExp_prototype_Symbol_split, separator, this, limit);
    }
    if (splitter != null) return Porffor.callThis(splitter, separator, this, limit);
  }

  const out: any[] = Porffor.array.new(4);
  let outLen: i32 = 0;
  limit = __Porffor_regex_splitLimit(limit);

  if (Porffor.type(separator) == Porffor.TYPES.undefined) {
    if (limit == 0) {
      out.length = 0;
      return out;
    }

    out.length = 1;
    Porffor.IR.storeJv(Porffor.IR.loadI32(out, 4), 0, this);
    return out;
  }

  separator = ecma262.ToString(separator);
  if (limit == 0) {
    out.length = 0;
    return out;
  }

  const thisLen: i32 = this.length, sepLen: i32 = separator.length;
  if (sepLen == 1) {
    // fast path: single char separator
    const sepChar: i32 = separator.charCodeAt(0);
    let start: i32 = 0;
    for (let i: i32 = 0; i < thisLen; i++) {
      const x: i32 = Porffor.IR.loadU8(Porffor.IR.ptr(this) + i, 4);

      if (x == sepChar) {
        if (outLen >= limit) {
          out.length = outLen;
          return out;
        }

        outLen = Porffor.array.fastPush(out, Porffor.callThis(__ByteString_prototype_substring, this, start, i));
        start = i + 1;
      }
    }

    if (outLen < limit) {
      outLen = Porffor.array.fastPush(out, Porffor.callThis(__ByteString_prototype_substring, this, start, thisLen));
    }
  } else if (sepLen == 0) {
    let produced: i32 = 0;
    for (let i = 0; i < thisLen && produced < limit; i++) {
      outLen = Porffor.array.fastPush(out, Porffor.callThis(__ByteString_prototype_substring, this, i, i + 1));
      produced++;
    }
  } else if (sepLen > thisLen) {
    outLen = Porffor.array.fastPush(out, this);
  } else {
    let start: i32 = 0;
    const maxStart: i32 = thisLen - sepLen;
    let i: i32 = 0;
    while (i <= maxStart) {
      let match: boolean = true;
      for (let j: i32 = 0; j < sepLen; j++) {
        const x: i32 = Porffor.IR.loadU8(Porffor.IR.ptr(this) + i + j, 4);
        if (x != separator.charCodeAt(j)) {
          match = false;
          break;
        }
      }

      if (match) {
        if (outLen >= limit) {
          out.length = outLen;
          return out;
        }

        outLen = Porffor.array.fastPush(out, Porffor.callThis(__ByteString_prototype_substring, this, start, i));
        i += sepLen;
        start = i;
        continue;
      }

      i++;
    }

    if (outLen < limit) {
      outLen = Porffor.array.fastPush(out, Porffor.callThis(__ByteString_prototype_substring, this, start, thisLen));
    }
  }

  out.length = outLen;
  return out;
};


// decoded normalization data: page number per cp >> 8 (u8), pages of record indices (u16),
// records (i32 mapping length << 10 | not composed back << 9 | compat << 8 | ccc, then its cps), hash of composed cps (i32)
let __Porffor_string_normData: any = 0;
let __Porffor_string_normPages: i32 = 0;
let __Porffor_string_normRecords: i32 = 0;
let __Porffor_string_normPairs: i32 = 0;
let __Porffor_string_normPos: i32 = 0;

export const __Porffor_string_normVarint = (): i32 => {
  let v: i32 = 0;
  let shift: i32 = 0;
  while (true) {
    const b: i32 = Porffor.IR.loadU8(__Porffor_string_normPos, 0);
    __Porffor_string_normPos += 1;
    v |= (b & 127) << shift;
    if (b < 128) return v;
    shift += 7;
  }
};

export const __Porffor_string_normSetRecord = (cp: i32, index: i32): void => {
  const data: i32 = Porffor.IR.ptr(__Porffor_string_normData);
  let page: i32 = Porffor.IR.loadU8(data + (cp >> 8), 0);
  if (page == 0) {
    page = ++__Porffor_string_normPages;
    Porffor.IR.storeU8(data + (cp >> 8), 0, page);
  }
  Porffor.IR.storeU16(data + 768 + page * 512 + (cp & 255) * 2, 0, index);
};

// address of cp's record, an empty one for most
export const __Porffor_string_normRecord = (cp: i32): i32 => {
  if (cp >= 0x30000) return __Porffor_string_normRecords;
  const data: i32 = Porffor.IR.ptr(__Porffor_string_normData);
  return __Porffor_string_normRecords + Porffor.IR.loadU16(data + 768 + Porffor.IR.loadU8(data + (cp >> 8), 0) * 512 + (cp & 255) * 2, 0) * 4;
};

export const __Porffor_string_normPair = (a: i32, b: i32): i32 => (a * 67 + b * 3) & 2047;

// see compiler/gen/unicode.mjs for the encoding
export const __Porffor_string_normInit = (): void => {
  if (__Porffor_string_normData != 0) return;
  __Porffor_string_normPos = Porffor.IR.ptr(__Porffor_regex_ucdNorm()) + 4;
  const pagesSize: i32 = 768 + (__Porffor_string_normVarint() + 1) * 512;
  const recordsSize: i32 = __Porffor_string_normVarint() * 4;
  __Porffor_string_normData = __Porffor_regex_alloc(pagesSize + recordsSize + 2048 * 4);
  const data: i32 = Porffor.IR.ptr(__Porffor_string_normData);
  Porffor.IR.fill(data, 0, pagesSize + recordsSize + 2048 * 4);
  __Porffor_string_normRecords = data + pagesSize;
  __Porffor_string_normPairs = data + pagesSize + recordsSize;

  const column: i32 = Porffor.malloc(18 * 4);
  Porffor.IR.fill(column, 0, 18 * 4);
  let next: i32 = 1;
  let cp: i32 = 0;
  for (let runs: i32 = __Porffor_string_normVarint(); runs > 0; runs--) {
    cp += __Porffor_string_normVarint();
    const flags: i32 = __Porffor_string_normVarint();
    const count: i32 = __Porffor_string_normVarint() + 1;
    const len: i32 = (flags >> 2) + 1;
    for (let i: i32 = 0; i < count; i++) {
      __Porffor_string_normSetRecord(cp + i, next + i * (len + 1));
      Porffor.IR.storeI32(__Porffor_string_normRecords + (next + i * (len + 1)) * 4, 0, len << 10 | (flags & 3) << 8);
    }

    for (let j: i32 = 0; j < len; j++) {
      let x: i32 = Porffor.IR.loadI32(column + j * 4, 0);
      let delta: i32 = 0;
      let repeats: i32 = 0;
      for (let i: i32 = 0; i < count; i++) {
        if (repeats > 0) repeats--;
          else {
            delta = __Porffor_string_normVarint();
            if (delta == 1) {
              delta = __Porffor_string_normVarint();
              repeats = __Porffor_string_normVarint() + 2;
            } else if (delta > 0) delta--;
          }

        if (delta & 1) x -= (delta + 1) >> 1;
          else x += delta >> 1;
        Porffor.IR.storeI32(__Porffor_string_normRecords + (next + i * (len + 1) + j) * 4, 4, x);
      }
      Porffor.IR.storeI32(column + j * 4, 0, x);
    }

    if ((flags & 3) == 0) for (let i: i32 = 0; i < count; i++) {
      const record: i32 = __Porffor_string_normRecord(cp + i);
      let slot: i32 = __Porffor_string_normPair(Porffor.IR.loadI32(record, 4), Porffor.IR.loadI32(record, 8));
      while (Porffor.IR.loadI32(__Porffor_string_normPairs + slot * 4, 0) != 0) slot = (slot + 1) & 2047;
      Porffor.IR.storeI32(__Porffor_string_normPairs + slot * 4, 0, cp + i);
    }

    next += count * (len + 1);
    cp += count;
  }

  cp = 0;
  for (let runs: i32 = __Porffor_string_normVarint(); runs > 0; runs--) {
    cp += __Porffor_string_normVarint();
    const end: i32 = cp + __Porffor_string_normVarint() + 1;
    // starters here can follow in a composition
    const ccc: i32 = Porffor.IR.loadU8(__Porffor_string_normPos, 0);
    __Porffor_string_normPos += 1;
    Porffor.IR.storeI32(__Porffor_string_normRecords + next * 4, 0, 0x200 | ccc);
    for (; cp < end; cp++) __Porffor_string_normSetRecord(cp, next);
    next++;
  }
};

// buffer: count, capacity, then cp << 8 | ccc in canonical order, moves to grow
export const __Porffor_string_normPush = (_buffer: i32, cp: i32, ccc: i32): i32 => {
  let buffer: i32 = _buffer;
  let i: i32 = Porffor.IR.loadI32(buffer, 0);
  if (i == Porffor.IR.loadI32(buffer, 4)) {
    buffer = Porffor.malloc(8 + i * 8);
    Porffor.IR.copy(buffer, _buffer, 8 + i * 4);
    Porffor.IR.storeI32(buffer, 4, i * 2);
  }
  Porffor.IR.storeI32(buffer, 0, i + 1);

  if (ccc != 0) while (i > 0) {
    const last: i32 = Porffor.IR.loadI32(buffer + i * 4, 4);
    if ((last & 255) <= ccc) break;
    Porffor.IR.storeI32(buffer + i * 4, 8, last);
    i--;
  }
  Porffor.IR.storeI32(buffer + i * 4, 8, cp << 8 | ccc);
  return buffer;
};

export const __Porffor_string_normDecompose = (_buffer: i32, cp: i32, compat: boolean): i32 => {
  let buffer: i32 = _buffer;
  if (Porffor.fastAnd(cp >= 0xAC00, cp <= 0xD7A3)) {
    const s: i32 = cp - 0xAC00;
    const t: i32 = s % 28;
    buffer = __Porffor_string_normPush(buffer, 0x1100 + Math.floor(s / 588), 0);
    buffer = __Porffor_string_normPush(buffer, 0x1161 + Math.floor((s % 588) / 28), 0);
    if (t != 0) buffer = __Porffor_string_normPush(buffer, 0x11A7 + t, 0);
    return buffer;
  }

  const record: i32 = __Porffor_string_normRecord(cp);
  const flags: i32 = Porffor.IR.loadI32(record, 0);
  const len: i32 = flags >> 10;
  if (len == 0 || ((flags & 0x100) != 0 && !compat)) return __Porffor_string_normPush(buffer, cp, flags & 255);
  for (let i: i32 = 0; i < len; i++) buffer = __Porffor_string_normDecompose(buffer, Porffor.IR.loadI32(record + i * 4, 4), compat);
  return buffer;
};

// 0 if a and b do not compose
export const __Porffor_string_normCompose = (a: i32, b: i32): i32 => {
  if (Porffor.fastAnd(a >= 0x1100, a <= 0x1112, b >= 0x1161, b <= 0x1175)) return 0xAC00 + ((a - 0x1100) * 21 + (b - 0x1161)) * 28;
  if (Porffor.fastAnd(a >= 0xAC00, a <= 0xD7A3, b >= 0x11A8, b <= 0x11C2)) return (a - 0xAC00) % 28 == 0 ? a + (b - 0x11A7) : 0;

  let slot: i32 = __Porffor_string_normPair(a, b);
  while (true) {
    const cp: i32 = Porffor.IR.loadI32(__Porffor_string_normPairs + slot * 4, 0);
    if (cp == 0) return 0;
    const record: i32 = __Porffor_string_normRecord(cp);
    if (Porffor.fastAnd(Porffor.IR.loadI32(record, 4) == a, Porffor.IR.loadI32(record, 8) == b)) return cp;
    slot = (slot + 1) & 2047;
  }
};

export const __Porffor_string_cpAt = (str: string, i: i32): i32 => {
  const c: i32 = str.charCodeAt(i);
  if (Porffor.fastAnd(c >= 0xD800, c <= 0xDBFF, i + 1 < str.length)) {
    const lo: i32 = str.charCodeAt(i + 1);
    if (Porffor.fastAnd(lo >= 0xDC00, lo <= 0xDFFF)) return 0x10000 + ((c - 0xD800) << 10) + (lo - 0xDC00);
  }
  return c;
};

// may miss some normalized strings
export const __Porffor_string_isNormalized = (str: string, i: i32, compat: boolean, compose: boolean): boolean => {
  const len: i32 = str.length;
  for (; i < len; i++) {
    const cp: i32 = __Porffor_string_cpAt(str, i);
    if (cp > 0xFFFF) i++;
    if (Porffor.fastAnd(!compose, cp >= 0xAC00, cp <= 0xD7A3)) return false;
    let record: i32 = __Porffor_string_normRecord(cp);
    let flags: i32 = Porffor.IR.loadI32(record, 0);
    while (flags != 0) {
      if (compat || !compose || (flags & 0x300) != 0) return false;
      // composed, but its first part could follow in another composition
      record = __Porffor_string_normRecord(Porffor.IR.loadI32(record, 4));
      flags = Porffor.IR.loadI32(record, 0);
    }
  }
  return true;
};

export const __Porffor_string_normalize = (_str: any, form: any): any => {
  let compat: boolean = false;
  let compose: boolean = true;
  if (form !== undefined) {
    form = ecma262.ToString(form);
    compat = form == 'NFKC' || form == 'NFKD';
    compose = form == 'NFC' || form == 'NFKC';
    if (!compat && !compose && form != 'NFD') throw new RangeError('Invalid normalization form');
  }

  // the first char the form could change
  let limit: i32 = 0xC0;
  if (compat) limit = 0xA0;
    else if (compose) limit = 0x300;

  const len: i32 = _str.length;
  let start: i32 = 0;
  while (start < len && _str.charCodeAt(start) < limit) start++;
  if (start == len) return _str;

  __Porffor_string_normInit();
  let str: string = _str;
  if (Porffor.type(_str) == Porffor.TYPES.bytestring) str = Porffor.bytestringToString(_str);
  if (__Porffor_string_isNormalized(str, start, compat, compose)) return _str;

  let buffer: i32 = Porffor.malloc(8 + (len + 16) * 4);
  Porffor.IR.storeI32(buffer, 0, 0);
  Porffor.IR.storeI32(buffer, 4, len + 16);
  for (let i: i32 = 0; i < len; i++) {
    const cp: i32 = __Porffor_string_cpAt(str, i);
    if (cp > 0xFFFF) i++;
    if (cp < 0xA0) buffer = __Porffor_string_normPush(buffer, cp, 0);
      else buffer = __Porffor_string_normDecompose(buffer, cp, compat);
  }

  let count: i32 = Porffor.IR.loadI32(buffer, 0);
  if (compose) {
    const all: i32 = count;
    let starter: i32 = 0; // address of the last starter
    let lastCcc: i32 = 0;
    count = 0;
    for (let i: i32 = 0; i < all; i++) {
      const x: i32 = Porffor.IR.loadI32(buffer + i * 4, 8);
      const ccc: i32 = x & 255;
      // blocked by a mark of the same or a higher class in between
      if (starter != 0 && (lastCcc == 0 || lastCcc < ccc)) {
        const cp: i32 = __Porffor_string_normCompose(Porffor.IR.loadI32(starter, 8) >> 8, x >> 8);
        if (cp != 0) {
          Porffor.IR.storeI32(starter, 8, cp << 8);
          continue;
        }
      }

      Porffor.IR.storeI32(buffer + count * 4, 8, x);
      if (ccc == 0) starter = buffer + count * 4;
      lastCcc = ccc;
      count++;
    }
  }

  let units: i32 = count;
  let bits: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    const cp: i32 = Porffor.IR.loadI32(buffer + i * 4, 8) >> 8;
    bits |= cp;
    if (cp > 0xFFFF) units++;
  }

  if (bits < 0x100) {
    const out: bytestring = Porffor.malloc(6 + units);
    for (let i: i32 = 0; i < count; i++) Porffor.IR.storeU8(Porffor.IR.ptr(out) + i, 4, Porffor.IR.loadI32(buffer + i * 4, 8) >> 8);
    out.length = units;
    return out;
  }

  const out: string = Porffor.malloc(6 + units * 2);
  let ptr: i32 = Porffor.IR.ptr(out);
  for (let i: i32 = 0; i < count; i++) {
    let cp: i32 = Porffor.IR.loadI32(buffer + i * 4, 8) >> 8;
    if (cp > 0xFFFF) {
      cp -= 0x10000;
      Porffor.IR.storeU16(ptr, 4, 0xD800 + (cp >> 10));
      ptr += 2;
      cp = 0xDC00 + (cp & 0x3FF);
    }
    Porffor.IR.storeU16(ptr, 4, cp);
    ptr += 2;
  }
  out.length = units;
  return out;
};

// 22.1.3.15 String.prototype.normalize ([ form ])
// https://tc39.es/ecma262/#sec-string.prototype.normalize
export const __String_prototype_normalize = function (this: string, form: any = undefined) { return __Porffor_string_normalize(this, form); };
export const __ByteString_prototype_normalize = function (this: bytestring, form: any = undefined) { return __Porffor_string_normalize(this, form); };


// replaced by intl when the program names localeCompare
export const __Porffor_string_compare = (a: any, b: any): i32 => {
  const aLen: i32 = a.length;
  const bLen: i32 = b.length;
  const len: i32 = aLen < bLen ? aLen : bLen;
  for (let i: i32 = 0; i < len; i++) {
    const x: i32 = a.charCodeAt(i);
    const y: i32 = b.charCodeAt(i);
    if (x > y) return 1;
    if (y > x) return -1;
  }

  if (aLen > bLen) return 1;
  if (bLen > aLen) return -1;
  return 0;
};

export const __String_prototype_localeCompare = function (this: string, compareString: any) { return __Porffor_string_compare(this, ecma262.ToString(compareString)); };
export const __ByteString_prototype_localeCompare = function (this: bytestring, compareString: any) { return __Porffor_string_compare(this, ecma262.ToString(compareString)); };


export const __String_prototype_isWellFormed = function (this: string) {
  let ptr: i32 = Porffor.IR.ptr(this);
  const endPtr: i32 = ptr + this.length * 2;
  while (ptr < endPtr) {
    const c1: i32 = Porffor.IR.loadU16(ptr, 4);

    if (Porffor.fastAnd(c1 >= 0xDC00, c1 <= 0xDFFF)) {
      // lone trailing surrogate, bad
      return false;
    }

    if (Porffor.fastAnd(c1 >= 0xD800, c1 <= 0xDBFF)) {
      // leading surrogate, peek if next is trailing
      const c2: i32 = ptr + 2 < endPtr ? Porffor.IR.loadU16(ptr + 2, 4) : 0;

      if (Porffor.fastAnd(c2 >= 0xDC00, c2 <= 0xDFFF)) {
        // next is trailing surrogate, skip it too
        ptr += 2;
      } else {
        // lone leading surrogate, bad
        return false;
      }
    }

    ptr += 2;
  }

  return true;
};

export const __ByteString_prototype_isWellFormed = function (this: bytestring) {
  // bytestrings cannot have surrogates, so always true
  return true;
};

export const __String_prototype_toWellFormed = function (this: string) {
  const len: i32 = this.length;
  const out: string = Porffor.malloc(6 + len * 2);
  Porffor.IR.copy(out, this, 4 + len * 2);

  let ptr: i32 = Porffor.IR.ptr(out);
  const endPtr: i32 = ptr + len * 2;
  while (ptr < endPtr) {
    const c1: i32 = Porffor.IR.loadU16(ptr, 4);

    if (Porffor.fastAnd(c1 >= 0xDC00, c1 <= 0xDFFF)) {
      // lone trailing surrogate, bad
      Porffor.IR.storeU16(ptr, 4, 0xFFFD);
    }

    if (Porffor.fastAnd(c1 >= 0xD800, c1 <= 0xDBFF)) {
      // leading surrogate, peek if next is trailing
      const c2: i32 = ptr + 2 < endPtr ? Porffor.IR.loadU16(ptr + 2, 4) : 0;

      if (Porffor.fastAnd(c2 >= 0xDC00, c2 <= 0xDFFF)) {
        // next is trailing surrogate, skip it too
        ptr += 2;
      } else {
        // lone leading surrogate, bad
        Porffor.IR.storeU16(ptr, 4, 0xFFFD);
      }
    }

    ptr += 2;
  }

  return out;
};

export const __ByteString_prototype_toWellFormed = function (this: bytestring) {
  // bytestrings cannot have surrogates, so just return this
  return this;
};


// 22.1.3.29 String.prototype.toString ()
// https://tc39.es/ecma262/#sec-string.prototype.tostring
export const __String_prototype_toString = function (this: any) {
  // 1. Return ? ThisStringValue(this value).
  if (Porffor.type(this) == Porffor.TYPES.stringobject) return this as string;
  if ((Porffor.type(this) | 0b10000000) != Porffor.TYPES.bytestring) throw new TypeError('String.prototype.toString requires that \'this\' be a String');
  return this;
};

export const __ByteString_prototype_toString = function (this: bytestring) {
  // 1. Return ? ThisStringValue(this value).
  return this;
};

export const __String_prototype_toLocaleString = function (this: string) { return Porffor.callThis(__String_prototype_toString, this); };
export const __ByteString_prototype_toLocaleString = function (this: bytestring) { return Porffor.callThis(__ByteString_prototype_toString, this); };

// 22.1.3.35 String.prototype.valueOf ()
// https://tc39.es/ecma262/#sec-string.prototype.valueof
export const __String_prototype_valueOf = function (this: any) {
  // 1. Return ? ThisStringValue(this value).
  if (Porffor.type(this) == Porffor.TYPES.stringobject) return this as string;
  if ((Porffor.type(this) | 0b10000000) != Porffor.TYPES.bytestring) throw new TypeError('String.prototype.valueOf requires that \'this\' be a String');
  return this;
};

export const __ByteString_prototype_valueOf = function (this: bytestring) {
  // 1. Return ? ThisStringValue(this value).
  return this;
};

export const __String_prototype_Symbol_iterator = function (this: string) {
  return __Porffor_StringIterator_new(this);
};
