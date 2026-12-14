import type {} from './porffor.d.ts';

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
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) return Porffor.callThis(__String_prototype_startsWith, Porffor.bytestringToString(this), searchString, start);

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
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) return Porffor.callThis(__String_prototype_endsWith, Porffor.bytestringToString(this), searchString, end);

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
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) {
    return Porffor.callThis(__String_prototype_indexOf, Porffor.bytestringToString(this), searchString, position);
  }
  position = ecma262.ToIntegerOrInfinity(position);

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
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) return Porffor.callThis(__String_prototype_lastIndexOf, Porffor.bytestringToString(this), searchString, pos);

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
  if (Porffor.type(searchString) != Porffor.TYPES.bytestring) {
    return Porffor.callThis(__String_prototype_includes, Porffor.bytestringToString(this), searchString, position);
  }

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

export const __Porffor_string_emptyLike = (str: any) => __Porffor_string_substringLike(str, 0, 0);

export const __Porffor_string_getSubstitution = (str: any, match: any[], position: number, replacement: any) => {
  replacement = ecma262.ToString(replacement);

  let out: any = __Porffor_string_emptyLike(replacement);
  let i: i32 = 0;
  const len: i32 = replacement.length;

  while (i < len) {
    if (replacement.charCodeAt(i) != 36 || i + 1 >= len) {
      out = __Porffor_strcat(out, __Porffor_string_substringLike(replacement, i, i + 1));
      i++;
      continue;
    }

    const next: i32 = replacement.charCodeAt(i + 1);
    if (next == 36) {
      out = __Porffor_strcat(out, __Porffor_string_substringLike(replacement, i, i + 1));
      i += 2;
      continue;
    }

    if (next == 38) {
      const matchValue: any = match[0];
      out = __Porffor_strcat(out, matchValue);
      i += 2;
      continue;
    }

    if (next == 96) {
      out = __Porffor_strcat(out, __Porffor_string_substringLike(str, 0, position));
      i += 2;
      continue;
    }

    if (next == 39) {
      const matchValue: any = match[0];
      const matchLen: i32 = matchValue.length;
      const thisLen: i32 = str.length;
      out = __Porffor_strcat(out, __Porffor_string_substringLike(str, position + matchLen, thisLen));
      i += 2;
      continue;
    }

    if (next == 60) { // $<name>
      const groups: any = match.groups;
      if (groups !== undefined) {
        let gt: i32 = -1;
        for (let j: i32 = i + 2; j < len; j++) {
          if (replacement.charCodeAt(j) == 62) { gt = j; break; }
        }
        if (gt != -1) {
          const name: any = __Porffor_string_substringLike(replacement, i + 2, gt);
          const capture: any = Porffor.object.get(groups, name);
          if (capture !== undefined) out = __Porffor_strcat(out, ecma262.ToString(capture));
          i = gt + 1;
          continue;
        }
      }
    }

    if (next >= 48 && next <= 57) {
      let captureIndex: i32 = next - 48;
      let consumed: i32 = 2;

      if (i + 2 < len) {
        const nextNext: i32 = replacement.charCodeAt(i + 2);
        if (captureIndex != 0 && nextNext >= 48 && nextNext <= 57) {
          const twoDigit: i32 = captureIndex * 10 + nextNext - 48;
          if (twoDigit < match.length) {
            captureIndex = twoDigit;
            consumed = 3;
          }
        }
      }

      if (captureIndex > 0 && captureIndex < match.length) {
        const capture: any = match[captureIndex];
        if (capture !== undefined) out = __Porffor_strcat(out, capture);
        i += consumed;
        continue;
      }
    }

    out = __Porffor_strcat(out, __Porffor_string_substringLike(replacement, i, i + 1));
    i++;
  }

  return out;
};

export const __Porffor_array_getI32 = (arr: any[], index: i32): any => {
  return arr[index];
};

export const __Porffor_string_applyReplacer = (str: any, match: any[], position: number, replaceValue: any) => {
  if (Porffor.type(replaceValue) == Porffor.TYPES.function) {
    const len: i32 = match.length;
    const m0: any = __Porffor_array_getI32(match, 0);
    if (len <= 1) return ecma262.ToString(replaceValue(m0, position, str));
    const m1: any = __Porffor_array_getI32(match, 1);
    if (len == 2) return ecma262.ToString(replaceValue(m0, m1, position, str));
    const m2: any = __Porffor_array_getI32(match, 2);
    if (len == 3) return ecma262.ToString(replaceValue(m0, m1, m2, position, str));
    const m3: any = __Porffor_array_getI32(match, 3);
    if (len == 4) return ecma262.ToString(replaceValue(m0, m1, m2, m3, position, str));
    const m4: any = __Porffor_array_getI32(match, 4);
    if (len == 5) return ecma262.ToString(replaceValue(m0, m1, m2, m3, m4, position, str));

    throw new RangeError('String.prototype.replace callback supports up to 4 capture groups');
  }

  return __Porffor_string_getSubstitution(str, match, position, replaceValue);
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

  const match: any[] = Porffor.array.new(1);
  match[0] = searchValue;
  match.index = matchIndex;
  match.input = str;

  let out: any = __Porffor_string_emptyLike(str);
  out = __Porffor_strcat(out, __Porffor_string_substringLike(str, 0, matchIndex));
  out = __Porffor_strcat(out, __Porffor_string_applyReplacer(str, match, matchIndex, replaceValue));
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
  const match: any[] = Porffor.array.new(1);
  match[0] = searchValue;
  match.input = str;

  let out: any = __Porffor_string_emptyLike(str);
  let appendIndex: i32 = 0;
  let searchIndex: i32 = 0;
  let matched: boolean = false;

  while (searchIndex <= thisLen) {
    const matchIndex: i32 = searchLen == 0 ? searchIndex : __Porffor_string_indexOfLike(str, searchValue, searchIndex);
    if (matchIndex == -1) break;

    matched = true;
    match.index = matchIndex;
    out = __Porffor_strappend(out, __Porffor_string_substringLike(str, appendIndex, matchIndex));
    out = __Porffor_strappend(out, __Porffor_string_applyReplacer(str, match, matchIndex, replaceValue));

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


// todo: unicode normalization
export const __Porffor_string_normalizeForm = (form: any): void => {
  if (Porffor.type(form) == Porffor.TYPES.undefined) return;
  form = ecma262.ToString(form);
  if (form != 'NFC' && form != 'NFD' && form != 'NFKC' && form != 'NFKD') throw new RangeError('Invalid normalization form');
};

export const __String_prototype_normalize = function (this: string, form: any = undefined) {
  __Porffor_string_normalizeForm(form);
  return this;
};
export const __ByteString_prototype_normalize = function (this: bytestring, form: any = undefined) {
  __Porffor_string_normalizeForm(form);
  return this;
};


export const __String_prototype_localeCompare = function (this: string, compareString: any) {
  compareString = ecma262.ToString(compareString);

  const thisLen: i32 = this.length;
  const compareLen: i32 = compareString.length;
  const maxLen: i32 = thisLen > compareLen ? thisLen : compareLen;
  const thisPtr: i32 = Porffor.IR.ptr(this);
  const comparePtr: i32 = Porffor.IR.ptr(compareString);
  const thisString: boolean = Porffor.type(this) == Porffor.TYPES.string;
  const compareStringType: i32 = Porffor.type(compareString);
  const compareStringString: boolean = compareStringType == Porffor.TYPES.string;

  for (let i: i32 = 0; i < maxLen; i++) {
    const a: i32 = thisString ? Porffor.IR.loadU16(thisPtr + i * 2, 4) : Porffor.IR.loadU8(thisPtr + i, 4);
    const b: i32 = compareStringString ? Porffor.IR.loadU16(comparePtr + i * 2, 4) : Porffor.IR.loadU8(comparePtr + i, 4);

    if (a > b) return 1;
    if (b > a) return -1;
  }

  if (thisLen > compareLen) return 1;
  if (compareLen > thisLen) return -1;

  return 0;
};

export const __ByteString_prototype_localeCompare = function (this: bytestring, compareString: any) {
  compareString = ecma262.ToString(compareString);

  const thisLen: i32 = this.length;
  const compareLen: i32 = compareString.length;
  const maxLen: i32 = thisLen > compareLen ? thisLen : compareLen;
  const thisPtr: i32 = Porffor.IR.ptr(this);
  const comparePtr: i32 = Porffor.IR.ptr(compareString);
  const compareStringType: i32 = Porffor.type(compareString);
  const compareStringString: boolean = compareStringType == Porffor.TYPES.string;

  for (let i: i32 = 0; i < maxLen; i++) {
    const a: i32 = Porffor.IR.loadU8(thisPtr + i, 4);
    const b: i32 = compareStringString ? Porffor.IR.loadU16(comparePtr + i * 2, 4) : Porffor.IR.loadU8(comparePtr + i, 4);

    if (a > b) return 1;
    if (b > a) return -1;
  }

  if (thisLen > compareLen) return 1;
  if (compareLen > thisLen) return -1;

  return 0;
};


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
