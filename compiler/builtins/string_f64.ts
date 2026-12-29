export const __Porffor_concatStrings = (a: any, b: any): any => {
  if (Porffor.fastAnd(Porffor.type(b) == Porffor.TYPES.number, Porffor.type(a) == Porffor.TYPES.bytestring)) if ((a as bytestring).length != 0) {
    let joined: any = a;
    Porffor.c`{ jsval parts[2] = { ${a}, ${b} }; ${joined} = porf_str_join(2, parts); }`;
    return joined;
  }

  if ((Porffor.type(a) | 0b10000000) != Porffor.TYPES.bytestring) {
    // a is not string or bytestring
    a = ecma262.ToString(a);
  }

  if ((Porffor.type(b) | 0b10000000) != Porffor.TYPES.bytestring) {
    // b is not string or bytestring
    b = ecma262.ToString(b);
  }

  return Porffor.strcat(a, b);
};


// 22.1.1.1 String (value)
// https://tc39.es/ecma262/#sec-string-constructor-string-value
export const String = function (_argc: i32, value: any): string | bytestring | StringObject {
  let s: bytestring|string = '';

  // 1. If value is not present, then
  // a. Let s be the empty String.
  // s is already empty

  // 2. Else,
  if (_argc > 0) {
    // a. If NewTarget is undefined and value is a Symbol, return SymbolDescriptiveString(value).
    if (!new.target && Porffor.type(value) == Porffor.TYPES.symbol) return Porffor.callThis(__Symbol_prototype_toString, value);

    // b. Let s be ? ToString(value).
    s = (Porffor.type(value) | 0b10000000) == Porffor.TYPES.bytestring ? value : ecma262.ToString(value);
  }

  // 3. If NewTarget is undefined, return s.
  if (!new.target) return s;

  // 4. Return StringCreate(s, ? GetPrototypeFromConstructor(NewTarget, "%String.prototype%")).

  // always a new string, objects compare by address
  if (Porffor.type(s) == Porffor.TYPES.bytestring) return Porffor.bytestringToString(s) as StringObject;

  const bytes: i32 = 4 + s.length * 2;
  const out: string = Porffor.malloc(bytes);
  Porffor.IR.copy(Porffor.IR.ptr(out), Porffor.IR.ptr(s), bytes);
  return out as StringObject;
};

export const __String_fromCharCode = (...codes: any[]): bytestring|string => {
  const len: i32 = codes.length;
  const out: string = Porffor.malloc(len * 2 + 6);
  out.length = len;

  let bytestringable: boolean = true;
  for (let i: i32 = 0; i < len; i++) {
    const v: i32 = __ecma262_ToNumber(codes[i]) & 0xFFFF;
    if (v > 0xFF) bytestringable = false;

    Porffor.IR.storeU16(Porffor.IR.ptr(out) + i * 2, 4, v);
  }

  if (bytestringable) {
    let out2: bytestring = Porffor.IR.ptr(out);
    for (let i: i32 = 0; i < len; i++) {
      Porffor.IR.storeU8(Porffor.IR.ptr(out) + i, 4, Porffor.IR.loadU8(Porffor.IR.ptr(out) + i * 2, 4));
    }

    return out2;
  }

  return out;
};

export const __String_fromCodePoint = (...codePoints: any[]): string => {
  const len: i32 = codePoints.length;
  const out: string = Porffor.malloc(len * 4 + 6);
  let outIndex: i32 = 0;

  for (let i: i32 = 0; i < len; i++) {
    const codepoint: number = ecma262.ToNumber(codePoints[i]);

    if (codepoint != Math.trunc(codepoint)) {
      throw new RangeError('Invalid code point');
    }

    if (Porffor.fastOr(codepoint < 0, codepoint > 0x10FFFF)) {
      throw new RangeError('Invalid code point');
    }

    if (codepoint <= 0xFFFF) {
      Porffor.IR.storeU16(Porffor.IR.ptr(out) + outIndex * 2, 4, codepoint);
      outIndex++;
    } else {
      // supplementary: surrogate pair
      const cpMinusBase: i32 = codepoint - 0x10000;
      const highSurrogate: i32 = 0xD800 + (cpMinusBase >> 10);
      const lowSurrogate: i32 = 0xDC00 + (cpMinusBase & 0x3FF);

      Porffor.IR.storeU16(Porffor.IR.ptr(out) + outIndex * 2, 4, highSurrogate);
      Porffor.IR.storeU16(Porffor.IR.ptr(out) + outIndex * 2, 6, lowSurrogate);
      outIndex += 2;
    }
  }

  out.length = outIndex;
  return out;
};

// in f64 file as returns NaN which returns 0 in i32
export const __String_prototype_charCodeAt = function (this: string, _index: any): u16 | NaN {
  const len: i32 = this.length;
  if (Porffor.type(_index) == Porffor.TYPES.number) {
    const fast: number = _index;
    if (Porffor.fastAnd(fast >= 0, fast < len)) return Porffor.IR.loadU16(Porffor.IR.ptr(this) + (fast | 0) * 2, 4);
  }

  const index: number = ecma262.ToIntegerOrInfinity(_index);

  if (Porffor.fastOr(index < 0, index >= len)) return NaN;

  return Porffor.IR.loadU16(Porffor.IR.ptr(this) + index * 2, 4);
};

export const __ByteString_prototype_charCodeAt = function (this: bytestring, _index: any): u8 | NaN {
  const len: i32 = this.length;
  if (Porffor.type(_index) == Porffor.TYPES.number) {
    const fast: number = _index;
    if (Porffor.fastAnd(fast >= 0, fast < len)) return Porffor.IR.loadU8(Porffor.IR.ptr(this) + (fast | 0), 4);
  }

  const index: number = ecma262.ToIntegerOrInfinity(_index);

  if (Porffor.fastOr(index < 0, index >= len)) return NaN;

  return Porffor.IR.loadU8(Porffor.IR.ptr(this) + index, 4);
};

// 22.1.2.4 String.raw ( template, ...substitutions )
// https://tc39.es/ecma262/#sec-string.raw
export const __String_raw = (template: any, ...substitutions: any[]): string | bytestring => {
  // 1. Let substitutionCount be the number of elements in substitutions.
  const substitutionCount: i32 = substitutions.length;

  // 2. Let cooked be ? ToObject(template).
  // 3. Let literals be ? ToObject(? Get(cooked, "raw")).
  const literals: any = template.raw;
  if (literals == null) throw new TypeError('Cannot convert undefined or null to object');

  // 4. Let literalCount be ? LengthOfArrayLike(literals).
  const literalCount: number = ecma262.ToIntegerOrInfinity(Porffor.type(literals) == Porffor.TYPES.object ? (literals as object)['length'] : literals.length);

  // 5. If literalCount ≤ 0, return the empty String.
  if (literalCount <= 0) return '';

  // 6. Let R be the empty String.
  let R: any = '';

  // 7. Let nextIndex be 0.
  let nextIndex: i32 = 0;

  // 8. Repeat,
  while (true) {
    // a. Let nextLiteralVal be ? Get(literals, ! ToString(𝔽(nextIndex))).
    // b. Let nextLiteral be ? ToString(nextLiteralVal).
    // c. Set R to the string-concatenation of R and nextLiteral.
    R = __Porffor_concatStrings(R, literals[nextIndex]);

    // d. If nextIndex + 1 = literalCount, return R.
    if (nextIndex + 1 == literalCount) return R;

    // e. If nextIndex < substitutionCount, then
    if (nextIndex < substitutionCount) {
      // i. Let nextSubVal be substitutions[nextIndex].
      // ii. Let nextSub be ? ToString(nextSubVal).
      // iii. Set R to the string-concatenation of R and nextSub.
      R = __Porffor_concatStrings(R, substitutions[nextIndex]);
    }

    // f. Set nextIndex to nextIndex + 1.
    nextIndex += 1;
  }
};
